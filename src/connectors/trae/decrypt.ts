/**
 * byteCrypto 信封解密（纯 JS 自包含，无钥匙串/设备私钥/NATIVE 调用）。
 *
 * 信封 = hdr(6) ‖ key32 ‖ AES-128-CBC( SHA512(明文) ‖ 明文 )，前 64 字节是完整性校验。
 * KDF：n = SHA512(key32) ‖ mask(64)，n[0:64] = SHA512(n)，aesKey = n[0:16]，iv = n[16:32]。
 * 「读不了」是明确结论，不伪装成「未登录」。
 */

import { createDecipheriv, createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isPlainObject } from "../../core/fields.ts";
import type { Credential, Result } from "../../core/types.ts";
import { DIGEST_LEN, HDR, KEY_LEN, MAGIC, STORAGE_KEYS, maskBytes, storageFile } from "./facts.ts";

function sha512(bytes: Buffer): Buffer {
  return createHash("sha512").update(bytes).digest();
}

function kdf(key32: Buffer, mode: "aes" | "private"): { aesKey: Buffer; iv: Buffer } {
  const n = Buffer.alloc(DIGEST_LEN + 64);
  n.set(sha512(key32), 0);
  n.set(maskBytes(mode), DIGEST_LEN);
  n.set(sha512(n), 0);
  return { aesKey: n.subarray(0, 16), iv: n.subarray(16, 32) };
}

/** 解开一个加密字段；校验不过返回 undefined。 */
export function unseal(base64: string): string | undefined {
  if (!base64.startsWith(MAGIC)) return undefined;
  const blob = Buffer.from(base64, "base64");
  if (blob.length < HDR.length + KEY_LEN + 16 || !blob.subarray(0, 6).equals(HDR)) return undefined;
  const { aesKey, iv } = kdf(blob.subarray(6, 6 + KEY_LEN), "aes");
  let plain: Buffer;
  try {
    const decipher = createDecipheriv("aes-128-cbc", aesKey, iv);
    plain = Buffer.concat([decipher.update(blob.subarray(6 + KEY_LEN)), decipher.final()]);
  } catch {
    return undefined;
  }
  return sha512(plain.subarray(DIGEST_LEN)).equals(plain.subarray(0, DIGEST_LEN))
    ? plain.subarray(DIGEST_LEN).toString("utf8")
    : undefined;
}

export interface TraeRecord {
  accessToken: string;
  refreshToken?: string;
  expiresAtMs?: number;
  refreshExpiredAtMs?: number;
  userId: string;
  host: string;
  region: string;
  username: string;
  tenantId: string;
  deviceId: string;
  devicePrivateKey?: string;
  devicePublicKey?: string;
}

function parseTime(value: unknown): number | undefined {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof value === "number" && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  return undefined;
}

/** 读一份 storage.json，取出登录态与设备密钥对。 */
export function readStorage(): Result<TraeRecord> {
  const path = storageFile();
  if (!existsSync(path)) return { ok: false, reason: `找不到 Trae CN 的 storage.json（${path}）` };
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { ok: false, reason: "storage.json 读不了或不是 JSON" };
  }
  if (!isPlainObject(doc)) return { ok: false, reason: "storage.json 不是对象" };

  const authValue = doc[STORAGE_KEYS.auth];
  const authText = typeof authValue === "string" ? unseal(authValue) : undefined;
  if (authText === undefined) return { ok: false, reason: "登录态字段读不了或已加密但解不开" };
  let auth: unknown;
  try {
    auth = JSON.parse(authText);
  } catch {
    return { ok: false, reason: "登录态解出来不是 JSON" };
  }
  if (!isPlainObject(auth) || typeof auth["token"] !== "string" || auth["token"] === "") {
    return { ok: false, reason: "登录态里没有 token" };
  }

  let deviceId = "";
  let devicePrivateKey: string | undefined;
  let devicePublicKey: string | undefined;
  for (const [key, value] of Object.entries(doc)) {
    if (!key.startsWith(STORAGE_KEYS.devicePrefix) || typeof value !== "string") continue;
    deviceId = key.slice(STORAGE_KEYS.devicePrefix.length);
    const text = unseal(value);
    if (text === undefined) continue;
    try {
      const keys: unknown = JSON.parse(text);
      if (!isPlainObject(keys)) continue;
      if (typeof keys["privateKeyPEM"] === "string") devicePrivateKey = keys["privateKeyPEM"];
      if (typeof keys["publicKeyPEM"] === "string") devicePublicKey = keys["publicKeyPEM"];
    } catch {
      // 密钥字段解出来不是 JSON：忽略，但 deviceId 已拿到
    }
    break;
  }

  const account = isPlainObject(auth["account"]) ? auth["account"] : {};
  const userRegion = isPlainObject(auth["userRegion"]) ? auth["userRegion"] : {};
  const refreshToken = auth["refreshToken"];
  return {
    ok: true,
    value: {
      accessToken: auth["token"],
      ...(typeof refreshToken === "string" && refreshToken !== "" ? { refreshToken } : {}),
      ...(parseTime(auth["expiredAt"]) === undefined ? {} : { expiresAtMs: parseTime(auth["expiredAt"]) }),
      ...(parseTime(auth["refreshExpiredAt"]) === undefined ? {} : { refreshExpiredAtMs: parseTime(auth["refreshExpiredAt"]) }),
      userId: typeof auth["userId"] === "string" ? auth["userId"] : "",
      host: typeof auth["host"] === "string" && auth["host"] !== "" ? auth["host"] : "https://api.trae.cn",
      region: typeof userRegion["region"] === "string" ? userRegion["region"] : "CN",
      username: typeof account["username"] === "string" ? account["username"] : "",
      tenantId: typeof account["tenant_id"] === "string" ? account["tenant_id"] : "",
      deviceId,
      ...(devicePrivateKey === undefined ? {} : { devicePrivateKey }),
      ...(devicePublicKey === undefined ? {} : { devicePublicKey }),
    },
  };
}

function accountIdOf(record: TraeRecord): string {
  return createHash("sha256").update(`cn:${record.userId}`, "utf8").digest("hex").slice(0, 16);
}

/** 归一到 Credential；extra 保留 wire/refresh 需要的平台字段。 */
export function toCredential(record: TraeRecord): Credential {
  return {
    accountId: accountIdOf(record),
    label: record.username !== "" ? record.username : record.userId,
    accessToken: record.accessToken,
    ...(record.refreshToken === undefined ? {} : { refreshToken: record.refreshToken }),
    ...(record.expiresAtMs === undefined ? {} : { expiresAtMs: record.expiresAtMs }),
    source: "desktop",
    extra: {
      userId: record.userId,
      host: record.host,
      region: record.region,
      tenantId: record.tenantId,
      deviceId: record.deviceId,
      ...(record.devicePrivateKey === undefined ? {} : { devicePrivateKey: record.devicePrivateKey }),
      ...(record.devicePublicKey === undefined ? {} : { devicePublicKey: record.devicePublicKey }),
      ...(record.refreshExpiredAtMs === undefined ? {} : { refreshExpiredAtMs: record.refreshExpiredAtMs }),
      appId: "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",
      appVersionCode: 20261124,
    },
  };
}

export function discoverTrae(): Result<Credential[]> {
  const result = readStorage();
  if (!result.ok) return result;
  if (result.value.userId === "") return { ok: false, reason: "登录态里没有 userId" };
  return { ok: true, value: [toCredential(result.value)] };
}
