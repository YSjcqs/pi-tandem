/**
 * 从 MiniMax Code 客户端凭据文件**只读**发现账号。
 *
 * `records` 是对象（不是数组），取第一条记录。记录里没有用户 id，
 * 账号身份用记录键的哈希 —— 续期不会换键，所以稳定；重新登录会换键（= 新账号槽位）。
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isPlainObject } from "../../core/fields.ts";
import type { Credential, Result } from "../../core/types.ts";
import { authFile } from "./facts.ts";

export interface ClientRecord {
  file: string;
  parsed: Record<string, unknown>;
  key: string;
  record: Record<string, unknown>;
}

export function readClientRecord(file: string = authFile()): ClientRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  const records = parsed["records"];
  if (!isPlainObject(records)) return undefined;
  const key = Object.keys(records)[0];
  if (key === undefined) return undefined;
  const record = records[key];
  if (!isPlainObject(record)) return undefined;
  return { file, parsed, key, record };
}

export function accountIdOf(recordKey: string): string {
  return createHash("sha256").update(recordKey, "utf8").digest("hex").slice(0, 16);
}

/** 记录键形如 `com.minimax.mcode.oauth.prod.cn\0<随机串>`，取随机串前 6 位做展示名。 */
function labelOf(recordKey: string): string {
  const suffix = recordKey.split("\0").pop() ?? recordKey;
  return `mcode-${suffix.slice(0, 6)}`;
}

export function credentialOf(client: ClientRecord): Credential | undefined {
  const record = client.record;
  const accessToken = record["accessToken"];
  if (typeof accessToken !== "string" || accessToken === "") return undefined;
  const refreshToken = record["refreshToken"];
  const expiresAtMs = record["expiresAtMs"];
  const generation = record["generation"];
  return {
    accountId: accountIdOf(client.key),
    label: labelOf(client.key),
    accessToken,
    ...(typeof refreshToken === "string" && refreshToken !== "" ? { refreshToken } : {}),
    ...(typeof expiresAtMs === "number" ? { expiresAtMs } : {}),
    source: "desktop",
    extra: {
      recordKey: client.key,
      ...(typeof generation === "number" ? { generation } : {}),
      ...(typeof record["tokenType"] === "string" ? { tokenType: record["tokenType"] } : {}),
    },
  };
}

/** 发现本机已登录的 MiniMax Code 账号；读不了给明确原因。 */
export function discoverClient(): Result<Credential[]> {
  const client = readClientRecord();
  if (client === undefined) {
    return { ok: false, reason: `读不到 MiniMax Code 凭据文件（${authFile()}），或里面没有记录` };
  }
  const credential = credentialOf(client);
  if (credential === undefined) return { ok: false, reason: "凭据记录里没有 accessToken" };
  return { ok: true, value: [credential] };
}
