/**
 * WorkBuddy 上游事实（实测常量）。
 *
 * 只放事实：域名、路径、业务码、UA、区域判定。策略（重试、换号、缓存）在内核。
 * 事实来源：connect/pi-workbuddy/src/protocol/upstream.ts（两个独立实现取交集）。
 */

import { createHash } from "node:crypto";
import type { Credential } from "../../core/types.ts";

export type Region = "cn" | "global";

/** 出站域名白名单。 */
export const HOSTS: readonly string[] = [
  "copilot.tencent.com",
  "www.codebuddy.cn",
  "www.workbuddy.ai",
  "www.codebuddy.ai",
];

export const CN_CHAT_BASE = "https://copilot.tencent.com";
/** 国内版计费基址候选，按优先级尝试。 */
export const CN_BILLING_BASES: readonly string[] = ["https://www.codebuddy.cn", "https://copilot.tencent.com"];
export const GLOBAL_BASE = "https://www.workbuddy.ai";
/** 国际版第二个品牌域：与上面是一套栈，但一个域签发的 token 会被另一个域拒绝。 */
export const GLOBAL_CODEBUDDY_BASE = "https://www.codebuddy.ai";

export const OAUTH_PREFIX = "/v2/plugin";
export const CONFIG_PATH = "/v3/config";
export const MODELS_CATALOG_PATH = "/v2/enterprises/personal/models";
export const REFRESH_PATH = "/v2/plugin/auth/token/refresh";
export const CHECKIN_STATUS_PATHS: readonly string[] = [
  "/v2/billing/meter/checkin-activity-status",
  "/v2/billing/meter/checkin-status",
];
export const DAILY_CHECKIN_PATH = "/v2/billing/meter/daily-checkin";
export const CREDITS_PATH = "/v2/billing/meter/get-user-resource";
export const ENTERPRISE_CREDITS_PATH = "/billing/meter/get-enterprise-user-usage";

/** 聊天通道的 UA：上游按 CLI agent 计费与限流。 */
export const CLIENT_UA = "CLI/2.63.2 CodeBuddy/2.63.2";
/** 产品配置通道的 UA：决定 `/v3/config` 返回哪份文档。 */
export const PRODUCT_UA = "WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0";

export const JSON_TIMEOUT_MS = 20_000;
export const CHAT_TIMEOUT_MS = 120_000;

/** 签到：今天已经领过 / 该账号不能参与 / 活动已结束。 */
export const CODE_ALREADY = 1001;
export const CODE_INELIGIBLE = 1002;
export const CODE_ENDED = 1003;
/** 个人号「今天已签到」/ 国际版「活动未开启或已过期」/ 企业号「不支持该操作」共用码，按文案分流。 */
export const CODE_CLAIM_GENERIC = 10001;

/** 读凭据里的平台字符串字段（没有就是空串，不猜）。 */
export function str(credential: Credential, key: string): string {
  const value = credential.extra[key];
  return typeof value === "string" ? value : "";
}

/** 账号稳定身份：`sha256(uin‖uid)` 前 16 位 —— 同一账号从不同来源读进来会自然合并。 */
export function accountIdOf(uid: string, uin: string): string {
  return createHash("sha256").update(`${uin}${uid}`, "utf8").digest("hex").slice(0, 16);
}

/** 登录域 → 区域。空域按国内版处理。 */
export function regionOf(domain: string): Region {
  const lowered = domain.trim().toLowerCase();
  if (lowered === "workbuddy.ai" || lowered.endsWith(".workbuddy.ai")) return "global";
  if (lowered === "codebuddy.ai" || lowered.endsWith(".codebuddy.ai")) return "global";
  return "cn";
}

export function globalBase(domain: string): string {
  const lowered = domain.trim().toLowerCase();
  return lowered === "codebuddy.ai" || lowered.endsWith(".codebuddy.ai") ? GLOBAL_CODEBUDDY_BASE : GLOBAL_BASE;
}

/** 聊天基址：国际版跟随签发域，国内版固定一个网关。 */
export function chatBase(credential: Credential): string {
  const domain = str(credential, "domain");
  return regionOf(domain) === "global" ? globalBase(domain) : CN_CHAT_BASE;
}

export function billingBases(credential: Credential): readonly string[] {
  const domain = str(credential, "domain");
  return regionOf(domain) === "global" ? [globalBase(domain)] : CN_BILLING_BASES;
}

/** Origin / Referer：网关会校验请求来源与登录域一致。 */
export function originReferer(credential: Credential): string {
  return billingBases(credential)[0] ?? CN_CHAT_BASE;
}
