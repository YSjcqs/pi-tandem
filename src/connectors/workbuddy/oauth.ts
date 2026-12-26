/**
 * 扫码登录：不装桌面端也能加账号。
 *
 * 流程（对上游实测）：
 *   1. POST `{base}/v2/plugin/auth/state?platform=workbuddy` → `{state, authUrl}`
 *   2. 用户在浏览器打开授权链接并登录
 *   3. 轮询 GET `{base}/v2/plugin/auth/token?state={state}` 直到带 token
 *   4. 取账号资料（`GET /v2/plugin/account`，旧 `/v2/plugin/login/account` 作回退）；
 *      都拿不到时从 access token 的 JWT payload 取身份（`sub`/`nickname`/`uin`）
 *
 * 登录会话只活在进程内存里：重启即作废。
 */

import { randomUUID } from "node:crypto";
import { envelopeData, expiryToMs, intOf } from "../../core/fields.ts";
import { requestJson } from "../../core/http.ts";
import type { Credential } from "../../core/types.ts";
import { CN_BILLING_BASES, GLOBAL_BASE, HOSTS, OAUTH_PREFIX, accountIdOf, type Region } from "./facts.ts";

export const LOGIN_TIMEOUT_SECONDS = 1800;

interface LoginSession {
  base: string;
  state: string;
  expiresAtMs: number;
}

const sessions = new Map<string, LoginSession>();

export type LoginStart =
  | { ok: true; loginId: string; url: string; expiresIn: number }
  | { ok: false; reason: string };

export type LoginPoll =
  | { done: false }
  | { done: true; credential: Credential }
  | { done: true; reason: string };

function firstString(source: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

function loginBase(region: Region): string {
  return region === "cn" ? (CN_BILLING_BASES[0] ?? GLOBAL_BASE) : GLOBAL_BASE;
}

export async function startLogin(region: Region, signal?: AbortSignal): Promise<LoginStart> {
  const base = loginBase(region);
  const answer = await requestJson({
    url: `${base}${OAUTH_PREFIX}/auth/state?platform=workbuddy`,
    hosts: HOSTS,
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: {},
    ...(signal === undefined ? {} : { signal }),
  });
  if (!answer.ok) return { ok: false, reason: `无法开始登录：${answer.reason}` };
  if (!answer.json) return { ok: false, reason: `登录服务返回了非 JSON（http ${answer.status}）` };

  const data = envelopeData(answer.body);
  const state = firstString(data, ["state", "State"]);
  if (state === "") return { ok: false, reason: `登录服务没有签发 state（http ${answer.status}）` };

  const url = firstString(data, ["authUrl", "auth_url", "url", "Url"]) || `${base}/login?state=${encodeURIComponent(state)}`;
  const loginId = `wb_${randomUUID().replaceAll("-", "")}`;
  sessions.set(loginId, { base, state, expiresAtMs: Date.now() + LOGIN_TIMEOUT_SECONDS * 1000 });
  return { ok: true, loginId, url, expiresIn: LOGIN_TIMEOUT_SECONDS };
}

export function forgetLogin(loginId: string): void {
  sessions.delete(loginId);
}

/**
 * 读 access token 的 JWT payload 取身份（**不是鉴权**）：token 已被 /auth/token 接受，
 * 这些字段只当展示名与稳定账号 id 的种子用。畸形的 token 返回空。
 */
export function jwtIdentityOf(token: string): { sub: string; nickname: string; uin: string; preferredUsername: string; enterpriseId: string } {
  const empty = { sub: "", nickname: "", uin: "", preferredUsername: "", enterpriseId: "" };
  const parts = token.split(".");
  if (parts.length < 2) return empty;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return empty;
    const payload = parsed as Record<string, unknown>;
    return {
      sub: firstString(payload, ["sub", "Sub"]),
      nickname: firstString(payload, ["nickname", "NickName"]),
      uin: firstString(payload, ["uin", "Uin"]),
      preferredUsername: firstString(payload, ["preferred_username", "preferredUsername", "PreferredUsername"]),
      enterpriseId: firstString(payload, ["enterprise_id", "enterpriseId", "EnterpriseId"]),
    };
  } catch {
    return empty;
  }
}

/**
 * 取账号资料。
 *
 * 上游的 `/v2/plugin/login/account` 现在对任何凭据都回 `code 12151` 空信封（not choose login account），
 * 真正能拿到身份的是 `GET /v2/plugin/account`。先试新端点，旧端点作回退，
 * 没有 `uid` 的空资料一律不认。
 */
async function fetchProfile(base: string, accessToken: string, domain: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    ...(domain === "" ? {} : { "X-Domain": domain }),
  };
  for (const path of [`${OAUTH_PREFIX}/account`, `${OAUTH_PREFIX}/login/account`]) {
    const answer = await requestJson({
      url: `${base}${path}`,
      hosts: HOSTS,
      method: "GET",
      headers,
      ...(signal === undefined ? {} : { signal }),
    });
    if (!answer.ok || !answer.json) continue;
    const candidate = envelopeData(answer.body);
    if (firstString(candidate, ["uid", "Uid", "userId", "UserID"]) !== "") return candidate;
  }
  return {};
}

/** 轮询一次登录结果。`done` 是唯一的停止信号。 */
export async function pollLogin(loginId: string, signal?: AbortSignal): Promise<LoginPoll> {
  const session = sessions.get(loginId);
  if (session === undefined) return { done: true, reason: "登录会话不存在，请重新发起" };
  if (Date.now() > session.expiresAtMs) {
    sessions.delete(loginId);
    return { done: true, reason: "登录已超时，请重新发起" };
  }

  const answer = await requestJson({
    url: `${session.base}${OAUTH_PREFIX}/auth/token?state=${encodeURIComponent(session.state)}`,
    hosts: HOSTS,
    method: "GET",
    headers: { Accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  // 传输抖动不等于登录死了：用户可能还在扫码
  if (!answer.ok || !answer.json) return { done: false };
  const code = typeof answer.body["code"] === "number" ? answer.body["code"] : -1;
  if (code !== 0 && code !== 200) return { done: false };

  const data = envelopeData(answer.body);
  const accessToken = firstString(data, ["accessToken", "access_token", "AccessToken"]);
  if (accessToken === "") return { done: false };
  sessions.delete(loginId);

  const tokenDomain = firstString(data, ["domain", "Domain"]);
  const profile = await fetchProfile(session.base, accessToken, tokenDomain, signal);
  // 两个资料端点都空时从 token 自己的 JWT payload 取身份（上游资料接口已改成只回 12151）
  const jwt = jwtIdentityOf(accessToken);
  const uid = firstString(profile, ["uid", "Uid", "userId", "UserID"]) || jwt.sub;
  const uin = firstString(profile, ["uin", "Uin"]) || jwt.uin;
  if (uid === "" && uin === "") return { done: true, reason: "登录成功但拿不到账号身份（资料接口未返回资料，令牌里也没有可用身份），无法建立账号槽位" };

  const expiresAt = intOf(data, "expiresAt", "expires_at");
  const expiresIn = intOf(data, "expiresIn", "expires_in");
  return {
    done: true,
    credential: {
      accountId: accountIdOf(uid, uin),
      label:
        firstString(profile, ["nickname", "NickName", "ScreenName"])
        || jwt.nickname || jwt.preferredUsername
        || (uin !== "" ? uin : uid),
      accessToken,
      refreshToken: firstString(data, ["refreshToken", "refresh_token", "RefreshToken"]),
      expiresAtMs: expiresAt !== undefined
        ? expiryToMs(expiresAt)
        : expiresIn !== undefined && expiresIn > 0
          ? Date.now() + expiresIn * 1000
          : 0,
      source: "login",
      extra: {
        // token 自己的域优先：它决定哪个网关认这份凭据
        domain: tokenDomain !== "" ? tokenDomain : firstString(profile, ["domain", "Domain"]),
        uid,
        uin,
        enterpriseId: firstString(profile, ["enterpriseId", "EnterpriseId"]) || jwt.enterpriseId,
      },
    },
  };
}

/** 上游给的 authUrl 不可信：先过白名单再决定要不要打开。 */
export function isAllowedLoginUrl(url: string): boolean {
  try {
    return HOSTS.includes(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}
