/**
 * 从桌面端登录态文件**只读**发现账号。
 *
 * 覆盖国内版（`workbuddy-desktop.info`）与国际版（`workbuddy-desktop-ai.info`），
 * 区域由凭据自身的 `domain` 决定，不靠文件名猜。永不回写桌面端文件。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appDataDirs } from "../../core/appdata.ts";
import { isPlainObject } from "../../core/fields.ts";
import { dataDir } from "../../core/paths.ts";
import type { Credential, Result } from "../../core/types.ts";
import { AT_REST_ENV, atRestKey, containsEncryptedField, readField } from "./at-rest.ts";
import { probeAtRestKey } from "./desktop-key.ts";
import { accountIdOf, regionOf, type Region } from "./facts.ts";

const AUTH_TAIL = join("CodeBuddyExtension", "Data", "Public", "auth");
const FILENAMES: readonly string[] = ["workbuddy-desktop.info", "workbuddy-desktop-ai.info"];

/** 单文件覆盖（排障/多开用）；设置后只读这一个文件。 */
export const AUTH_FILE_ENV = "WORKBUDDY_AUTH_FILE";

export function desktopAuthCandidates(): string[] {
  const override = process.env[AUTH_FILE_ENV]?.trim();
  if (override !== undefined && override !== "") return [override];
  const candidates: string[] = [];
  for (const dir of appDataDirs(AUTH_TAIL)) {
    for (const name of FILENAMES) candidates.push(join(dir, name));
  }
  return candidates;
}

export interface ParsedDesktop {
  credential?: Credential;
  /** 文件里有加密字段但没有密钥 —— 「读不了」，不是「未登录」。 */
  encrypted: boolean;
}

/** 两种形态都吃：嵌套 `{auth:{…}, account:{…}}` 与扁平 `{accessToken, uid, …}`。 */
export function parseDesktopDocument(text: string, key: Buffer | undefined): ParsedDesktop {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { encrypted: false };
  }
  if (!isPlainObject(parsed)) return { encrypted: false };

  const nested = isPlainObject(parsed["auth"]);
  const auth = nested ? (parsed["auth"] as Record<string, unknown>) : parsed;
  const identity = nested && isPlainObject(parsed["account"]) ? (parsed["account"] as Record<string, unknown>) : parsed;

  const accessToken = readField(auth["accessToken"], key);
  if (accessToken === undefined) return { encrypted: containsEncryptedField(text) };

  const uid = readField(identity["uid"], key) ?? "";
  const uin = readField(identity["uin"], key) ?? "";
  // 没有稳定身份的裸 token 会算出同一个 id，后存的静默覆盖先存的 —— 不导入
  if (uid === "" && uin === "") return { encrypted: false };

  const expiresAt = typeof auth["expiresAt"] === "number" ? auth["expiresAt"] : 0;
  const nickname = readField(identity["nickname"], key) ?? readField(identity["displayName"], key);
  return {
    encrypted: false,
    credential: {
      accountId: accountIdOf(uid, uin),
      label: nickname ?? (uin !== "" ? uin : uid),
      accessToken,
      refreshToken: readField(auth["refreshToken"], key) ?? "",
      expiresAtMs: expiresAt > 1e12 ? expiresAt : expiresAt > 0 ? expiresAt * 1000 : 0,
      source: "desktop",
      extra: {
        domain: readField(auth["domain"], key) ?? "",
        uid,
        uin,
        enterpriseId: readField(identity["enterpriseId"], key) ?? "",
      },
    },
  };
}

/** 发现该区域的桌面端账号；失败带明确原因。 */
export async function discoverDesktop(region: Region): Promise<Result<Credential[]>> {
  // 文件里有加密字段且还没有密钥时，尝试问桌面端要一次（显式导入动作，不在启动路径）
  const needsKey = desktopAuthCandidates().some((path) => existsSync(path) && containsEncryptedField(safeRead(path) ?? ""));
  if (needsKey && atRestKey() === undefined) {
    const probe = await probeAtRestKey();
    if (probe.ok && probe.secret !== undefined) saveExtractedKey(probe.secret);
  }

  const key = atRestKey();
  const credentials: Credential[] = [];
  let encryptedWithoutKey = 0;
  let unreadable = 0;

  for (const path of desktopAuthCandidates()) {
    if (!existsSync(path)) continue;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      unreadable += 1;
      continue;
    }
    const parsed = parseDesktopDocument(text, key);
    if (parsed.credential === undefined) {
      if (parsed.encrypted) encryptedWithoutKey += 1;
      else unreadable += 1;
      continue;
    }
    const domain = parsed.credential.extra["domain"];
    if (regionOf(typeof domain === "string" ? domain : "") !== region) continue;
    credentials.push(parsed.credential);
  }

  if (credentials.length > 0) return { ok: true, value: credentials };
  if (encryptedWithoutKey > 0) {
    return {
      ok: false,
      reason: `桌面端登录态已加密，缺少 at-rest 密钥（设置 ${AT_REST_ENV} 或写入 <agent-dir>/tandem/workbuddy-at-rest-key），或改用扫码登录`,
    };
  }
  if (unreadable > 0) return { ok: false, reason: "桌面端凭据文件读不了，或里面没有带身份的账号" };
  return { ok: true, value: [] };
}

function safeRead(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** 把桌面端提取到的 secret 落到 tandem 数据目录（0600），后续无需再 spawn。 */
function saveExtractedKey(secret: string): void {
  const dir = dataDir();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "workbuddy-at-rest-key");
  writeFileSync(path, secret, { mode: 0o600 });
  chmodSync(path, 0o600);
}
