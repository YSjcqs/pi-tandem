/**
 * 桌面端 at-rest 加密字段的解密。
 *
 * 外壳：`{ "$wbEncrypted": 1, "envelope": "<base64(JSON)>" }`，
 * envelope = `{ suite, keyId, nonce, authTag, ciphertext }`，
 * key = SHA-256(utf8(atRestSecretKey))，AES-256-GCM + 逐字节重建的 AAD。
 *
 * 密钥来源按优先级：环境变量 `WORKBUDDY_AT_REST_KEY`、`<agent-dir>/tandem/workbuddy-at-rest-key`、
 * 客户端生态已有的 `~/.workbuddy-account-hub/at-rest-key` / `~/.workbuddy/at-rest-key`。
 * 都没有时由 `desktop-key.ts` 的 `/tandem key` 显式 spawn 桌面端提取（导入时也会自动兜底一次）。

 */

import { createDecipheriv, createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { dataDir } from "../../core/paths.ts";

export const AT_REST_ENV = "WORKBUDDY_AT_REST_KEY";

interface EncryptedField {
  $wbEncrypted: number;
  envelope: string;
}

interface Envelope {
  suite: number;
  keyId: string;
  nonce: Buffer;
  authTag: Buffer;
  ciphertext: Buffer;
}

const FRAMING: Readonly<Record<"field" | "file", { id: string; code: number }>> = {
  field: { id: "WBEV1", code: 0x02 },
  file: { id: "WBEF1", code: 0x01 },
};

/** 只看文件里有没有加密字段（不需要密钥），用于给出准确提示。 */
export function containsEncryptedField(text: string): boolean {
  return text.includes("$wbEncrypted");
}

function keyFromSecret(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

function keyIdOf(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

/**
 * 密钥来源按优先级取到即止：
 *   1. `WORKBUDDY_AT_REST_KEY` 环境变量；
 *   2. `<agent-dir>/tandem/workbuddy-at-rest-key`（`/tandem key` 从桌面端提取后落这里）；
 *   3. 参考实现/桌面端生态已有的 `~/.workbuddy-account-hub/at-rest-key`、`~/.workbuddy/at-rest-key`。
 * 三条路拿到的都是同一个原始 secret，派生方式完全一样。
 */
export function atRestKey(): Buffer | undefined {
  const fromEnv = process.env[AT_REST_ENV]?.trim();
  if (fromEnv !== undefined && fromEnv !== "") return keyFromSecret(fromEnv);
  const home = process.env["HOME"] ?? homedir();
  const files = [
    join(dataDir(), "workbuddy-at-rest-key"),
    join(home, ".workbuddy-account-hub", "at-rest-key"),
    join(home, ".workbuddy", "at-rest-key"),
  ];
  for (const file of files) {
    if (!existsSync(file)) continue;
    try {
      const secret = readFileSync(file, "utf8").trim();
      if (secret !== "") return keyFromSecret(secret);
    } catch {
      // 权限不足就试下一个
    }
  }
  return undefined;
}

function lengthPrefixed(value: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function buildAad(keyId: string, framing: "field" | "file"): Buffer {
  const frame = FRAMING[framing];
  const suite = Buffer.allocUnsafe(4);
  suite.writeUInt32BE(1, 0);
  return Buffer.concat([
    Buffer.from("WB-AAD\0", "latin1"),
    Buffer.from([0x01]),
    lengthPrefixed(frame.id),
    lengthPrefixed("sym-v1"),
    suite,
    lengthPrefixed(keyId),
    Buffer.from([frame.code, 0x00, 0x00]),
  ]);
}

function isEncryptedField(value: unknown): value is EncryptedField {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const wrapper = value as Record<string, unknown>;
  return wrapper["$wbEncrypted"] === 1 && typeof wrapper["envelope"] === "string";
}

function parseEnvelope(field: EncryptedField): Envelope | undefined {
  let json = field.envelope;
  try {
    const decoded = Buffer.from(field.envelope, "base64").toString("utf8");
    if (decoded.trimStart().startsWith("{")) json = decoded;
  } catch {
    // envelope 本来就是 JSON 字符串的形态
  }
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    raw = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (typeof raw["nonce"] !== "string" || typeof raw["authTag"] !== "string" || typeof raw["ciphertext"] !== "string") {
    return undefined;
  }
  let ciphertext = Buffer.from(raw["ciphertext"], "base64");
  // 密文可能带 6 字节 WBE 帧前缀（"WBEV1\n" / "WBEF1 "），去掉
  if (ciphertext.length > 6 && ciphertext.subarray(0, 3).toString("latin1") === "WBE") {
    ciphertext = ciphertext.subarray(6);
  }
  return {
    suite: typeof raw["suite"] === "number" ? raw["suite"] : 1,
    keyId: typeof raw["keyId"] === "string" ? raw["keyId"] : "",
    nonce: Buffer.from(raw["nonce"], "base64"),
    authTag: Buffer.from(raw["authTag"], "base64"),
    ciphertext,
  };
}

function openEncryptedField(field: EncryptedField, key: Buffer): string | undefined {
  const envelope = parseEnvelope(field);
  if (envelope === undefined) return undefined;
  // suite 1 = AES-256-GCM；别的值说明上游换了算法，宁可报「读不了」
  if (envelope.suite !== 1 || envelope.nonce.length !== 12 || envelope.authTag.length !== 16) return undefined;
  const keyId = envelope.keyId === "" ? keyIdOf(key) : envelope.keyId;
  // field / file 两种帧各试一次（GCM 认证失败即密钥或帧不对）
  for (const framing of ["field", "file"] as const) {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, envelope.nonce);
      decipher.setAAD(buildAad(keyId, framing));
      decipher.setAuthTag(envelope.authTag);
      return Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()]).toString("utf8");
    } catch {
      // 认证失败：换下一个帧
    }
  }
  return undefined;
}

/** 把「可能是字符串、也可能是加密外壳」的字段读成明文；没有密钥时加密字段一律 undefined。 */
export function readField(value: unknown, key: Buffer | undefined): string | undefined {
  if (typeof value === "string") return value === "" ? undefined : value;
  if (!isEncryptedField(value) || key === undefined) return undefined;
  return openEncryptedField(value, key);
}
