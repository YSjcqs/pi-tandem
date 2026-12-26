/**
 * Trae CN 上游事实（实测常量）。
 *
 * 事实来源：connect/dsh-connect-trae/src/*、connect/dsh-workbuddy-trae-qoder-connect/
 * lib/providers/trae/index.js 与 docs/TRAE-*.md。只放事实，策略在内核。
 */

import { homedir } from "node:os";
import { join } from "node:path";

/** 出站域名白名单：推理网关、账号网关。 */
export const HOSTS: readonly string[] = ["trae-api-cn.mchost.guru", "api.trae.cn"];

export const GATEWAY = "https://trae-api-cn.mchost.guru";
export const ACCOUNT_BASE = "https://api.trae.cn";
export const CHAT_PATH = "/api/agent/v3/llm_utils_chat";
export const CHECKIN_STATUS_PATH = "/trae/api/v2/ug/checkin_credits/status";
export const CHECKIN_CLAIM_PATH = "/trae/api/v2/ug/checkin_credits/claim";
export const ENTITLEMENT_USAGE_PATH = "/trae/api/v2/pay/ide_user_ent_usage";
export const REFRESH_PATH = "/trae/api/v3/oauth/ExchangeToken";
export const REFRESH_LEGACY_PATH = "/cloudide/api/v3/trae/oauth/ExchangeToken";

/** 产品级身份（bootConfig.hub.appId / agent.appId 同一个串）。 */
export const APP_ID = "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8";
/** body 里的 `app_version_code` 必须是纯数字版本码（上游按该值选 roster），不是 buildId。
 * 2026-12-20 实测当前 IDE 发 `20261124`（81 个 config）。 */
export const APP_VERSION_CODE = 20261124;
export const APP_VERSION = "3.4.38";
export const USER_AGENT = "TraeClient/TTNet";
/** 签到 claim 的 req_source：TRAE_CN = 1，漏了回 9004。 */
export const REQ_SOURCE = 1;

/** 现役 IDE 的三个分组 = 可推理 function = 倍率查询键 = 目录分组。 */
export const FUNCTIONS: readonly string[] = ["solo_agent", "chat_v3", "builder_v3"];
export const DEFAULT_FUNCTION = "solo_agent";

/** 按 edition 分叉的续期契约（分叉按「是否 SOLO 包」，不按 region）。 */
export const CLIENT_ID = "ono9krqynydwx5";
export const PLATFORM_CODE = "IDE_PC";

export const JSON_TIMEOUT_MS = 20_000;
export const CHAT_TIMEOUT_MS = 300_000;
export const REFRESH_MARGIN_MS = 5 * 60_000;

/** Trae 线上思考档位 → pi 键空间；反向查表由 catalog.ts 生成。 */
export const EFFORT_TO_LEVEL: Readonly<Record<string, string>> = {
  light: "low",
  high: "high",
  extra_high: "xhigh",
};

/** byteCrypto 信封常量。 */
export const MAGIC = "dGMF";
export const HDR = Buffer.from([116, 99, 5, 16, 0, 0]);
export const KEY_LEN = 32;
export const DIGEST_LEN = 64;
const JOE = Buffer.from([191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176, 135, 99, 96, 18, 127, 101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156, 51, 229, 121, 35, 17, 153, 141, 177, 110, 131, 150, 128, 172, 255, 254, 6, 18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209]);
const HOE = Buffer.from([246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145, 50, 196, 165, 42, 254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106, 175, 148, 31, 204, 186, 186, 165, 182, 87, 142, 49, 10, 39, 110, 26, 154, 86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170]);
const WOE = Buffer.from([82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251, 124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203, 84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78, 8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37]);
const VOE = Buffer.from([31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95, 96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239, 160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97, 23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125]);

/** AES 模式掩码 = WOE ⊕ VOE；private 模式 = JOE ⊕ HOE。 */
export function maskBytes(mode: "aes" | "private"): Buffer {
  const out = Buffer.alloc(64);
  const left = mode === "aes" ? WOE : JOE;
  const right = mode === "aes" ? VOE : HOE;
  for (let i = 0; i < 64; i += 1) out[i] = (left[i] as number) ^ (right[i] as number);
  return out;
}

/** 客户端数据根目录（TRAE_STORAGE_DIR 可覆盖，便于测试与自定义安装位置）。 */
export function storageDir(): string {
  const override = process.env["TRAE_STORAGE_DIR"];
  if (override !== undefined && override.trim() !== "") return override.trim();
  const appName = "Trae CN";
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", appName, "User", "globalStorage");
  if (process.platform === "win32") {
    const roaming = process.env["APPDATA"];
    return join(roaming ?? join(homedir(), "AppData", "Roaming"), appName, "User", "globalStorage");
  }
  return join(process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"), appName, "User", "globalStorage");
}

export function storageFile(): string {
  return join(storageDir(), "storage.json");
}

export function vscdbFile(): string {
  return join(storageDir(), "state.vscdb");
}

export const STORAGE_KEYS = {
  auth: "iCubeAuthInfo://icube.cloudide",
  devicePrefix: "iCubeAuthInfo://icube-dc:",
} as const;
