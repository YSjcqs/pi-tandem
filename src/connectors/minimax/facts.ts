/**
 * MiniMax Code（Mavis）上游事实（实测常量）。
 *
 * 事实来源：connect/dsh-minimax-connect（对线上服务实测）。
 * 只放事实；策略（重试、退避、缓存）在内核与 refresh.ts。
 */

import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** 出站域名白名单。 */
export const HOSTS: readonly string[] = ["agent.minimax.cn", "account.minimax.cn"];

/** 推理基址：Anthropic Messages，SDK 自己补 `/v1/messages`（多一层 `/v1` 会回 503）。 */
export const LLM_BASE = "https://agent.minimax.cn/mavis/api/v1/llm";
/** 账号/积分/签到面。 */
export const CLOUD_BASE = "https://agent.minimax.cn/minimax-cloud/api/v1";
export const TOKEN_ENDPOINT = "https://account.minimax.cn/oauth2/token";

export const OAUTH_CLIENT_ID = "mcode-public";
export const OAUTH_SCOPE = "agent.default";
export const OAUTH_AUDIENCE = "agent-backend";

/** 签到接口必须带 timezone_id，缺了回 1406010011 "invalid timezone_id"。 */
export const TIMEZONE = "Asia/Shanghai";

export const JSON_TIMEOUT_MS = 20_000;
/** 提前这么多续期，别让流开在一个将死的 token 上。 */
export const RENEW_MARGIN_MS = 5 * 60_000;
/** 续期被拒后的退避（绑定当前 refresh token，token 一变立即解除）。 */
export const RENEW_BACKOFF_MS = 5 * 60_000;
/** 锁争用不是端点的错，退避短得多。 */
export const LOCK_RETRY_MS = 30_000;
/** 与客户端 proper-lockfile 的 staleMs 一致，双方都不会抢对方还持有的锁。 */
export const LOCK_STALE_MS = 30_000;
export const LOCK_WAIT_MS = 20_000;

export const AUTH_FILE_ENV = "MINIMAX_AUTH_FILE";
export const CONFIG_FILE_ENV = "MINIMAX_CONFIG_FILE";
/** 共享轮换开关：环境变量优先于偏好设置。 */
export const SHARE_ENV = "TANDEM_MINIMAX_SHARE";
export const SHARE_PREF = "minimax.shareClientStore";
/** 广告最宽上下文档（默认关闭）：客户端把 1M 标为「用量较高」，参考实现也是开关默认 false。 */
export const MAX_CONTEXT_ENV = "TANDEM_MINIMAX_MAX_CONTEXT";
export const MAX_CONTEXT_SETTING = "minimaxMaximumContext";

function home(): string {
  return process.env["USERPROFILE"] ?? process.env["HOME"] ?? homedir();
}

/** 客户端凭据文件（明文 JSON，`records` 是对象）。 */
export function authFile(): string {
  const override = process.env[AUTH_FILE_ENV]?.trim();
  return override !== undefined && override !== ""
    ? override
    : join(home(), ".minimax", "auth", "prod", "cn", "mcode-public", "auth.json");
}

export function authDir(): string {
  return dirname(authFile());
}

export function authStateFile(): string {
  return join(authDir(), "auth-state.json");
}

/** 客户端自己的锁路径；实际锁是 `<path>.lock` 目录（proper-lockfile 约定）。 */
export function authLockPath(): string {
  return join(authDir(), "auth.lock");
}

/** 模型目录来自客户端的 config.yaml（上游 `/v1/models` 回 503）。 */
export function configFile(): string {
  const override = process.env[CONFIG_FILE_ENV]?.trim();
  return override !== undefined && override !== "" ? override : join(home(), ".minimax", "config.yaml");
}
