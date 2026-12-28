/**
 * 账号面：签到与额度（`https://api.trae.cn`，`/trae/api/v2/**` 全部 POST）。
 *
 * ⚠️ claim 必须同时带 `req_source` 与 `x-device-id`：漏任一个都是 **HTTP 200 + code:9004**，
 * 而 status/额度只读接口不校验 —— 「只读能过、写入被拒」极易误判成鉴权问题。
 * `checked_in` 是账号维度、`did_checked_in` 是设备维度，不能混为「今日已领」。
 */

import { isPlainObject } from "../../core/fields.ts";
import { requestJson } from "../../core/http.ts";
import type { CheckinOutcome, Credential, UsageSnapshot } from "../../core/types.ts";
import {
  ACCOUNT_BASE,
  CHECKIN_CLAIM_PATH,
  CHECKIN_STATUS_PATH,
  ENTITLEMENT_USAGE_PATH,
  HOSTS,
  JSON_TIMEOUT_MS,
  REQ_SOURCE,
  USER_AGENT,
} from "./facts.ts";

function extraString(credential: Credential, key: string): string {
  const value = credential.extra[key];
  return typeof value === "string" ? value : "";
}

function headers(credential: Credential): Record<string, string> {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    Authorization: `Cloud-IDE-JWT ${credential.accessToken}`,
    "x-ide-token": credential.accessToken,
    "x-device-id": extraString(credential, "deviceId"),
    "User-Agent": USER_AGENT,
  };
}

function post(path: string, credential: Credential, body: Record<string, unknown>, signal?: AbortSignal) {
  return requestJson({
    url: `${ACCOUNT_BASE}${path}`,
    hosts: HOSTS,
    method: "POST",
    headers: headers(credential),
    body,
    timeoutMs: JSON_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  });
}

function businessCode(body: Record<string, unknown>): number {
  return typeof body["code"] === "number" ? body["code"] as number : -1;
}

function businessMessage(body: Record<string, unknown>): string {
  return typeof body["message"] === "string" ? body["message"] : "上游未说明";
}

/** 一个账号的完整签到：先只读查状态，已领就不发领奖请求。 */
export async function checkin(credential: Credential, signal?: AbortSignal): Promise<CheckinOutcome> {
  const status = await post(CHECKIN_STATUS_PATH, credential, { req_source: REQ_SOURCE }, signal);
  if (!status.ok) return { state: "failed", reason: `签到状态查询失败：${status.reason}`, retryable: true };
  if (!status.json) return { state: "failed", reason: `签到状态返回了非 JSON（http ${status.status}）`, retryable: true };
  const code = businessCode(status.body);
  if (status.status >= 400 || code !== 0) {
    const authFailed = status.status === 401 || code === 1001 || code === 4014;
    return {
      state: "failed",
      reason: `签到状态查询失败（http ${status.status}, code ${code}）：${businessMessage(status.body)}${authFailed ? "；凭据已失效，需在 Trae 客户端登录该账号后重新 /tandem import trae" : ""}`,
      retryable: !authFailed && status.status >= 500,
      ...(authFailed ? { terminal: true } : {}),
    };
  }
  const doc = status.body;
  const credits = typeof doc["credits"] === "number" ? doc["credits"] as number : undefined;
  const extra = typeof doc["extra_credits"] === "number" ? doc["extra_credits"] as number : 0;
  const gained = credits === undefined ? undefined : credits + extra;
  // 官方面板显示基础 credits；extra_credits 是额外奖励。合计才是真正到账数，
  // 但文案要拆开说，避免用户拿官方的 50 对我们的 150 时以为多报了。
  const points = gained === undefined
    ? ""
    : extra > 0 ? `，今日 +${credits} 积分（含额外 +${extra}）` : `，今日 +${gained} 积分`;

  // checked_in 是账号维度；did_checked_in 是设备维度（同一 x-device-id 可能被多个账号共用）。
  // 参考实现 dsh-connect-trae/account-pool-run.ts 明确禁止用 did_checked_in 跳过 claim。
  if (doc["checked_in"] === true) {
    return { state: "already", message: `今天已经签到过了${points}` };
  }
  if (doc["enable"] === false) return { state: "unavailable", reason: "当前没有进行中的签到活动" };
  // 缺 deviceId 时上游必回 9004，本地短路并给出可执行提示
  if (extraString(credential, "deviceId") === "") {
    return { state: "failed", reason: "凭据缺少 x-device-id，需在 Trae 客户端登录该账号后重新 /tandem import trae", retryable: false, terminal: true };
  }

  const claim = await post(CHECKIN_CLAIM_PATH, credential, { req_source: REQ_SOURCE }, signal);
  if (!claim.ok) return { state: "failed", reason: `签到请求失败：${claim.reason}`, retryable: true };
  if (!claim.json) return { state: "failed", reason: `签到返回了非 JSON（http ${claim.status}）`, retryable: true };
  const claimCode = businessCode(claim.body);
  if (claimCode === 0) {
    // claim 响应若带实际发放数字则优先采用（上游实测形状；参考实现未解析 claim 响应字段）
    const claimCredits = typeof claim.body["credits"] === "number" ? claim.body["credits"] as number : undefined;
    const claimExtra = typeof claim.body["extra_credits"] === "number" ? claim.body["extra_credits"] as number : 0;
    const actual = claimCredits === undefined ? gained : claimCredits + claimExtra;
    const actualPoints = actual === undefined
      ? ""
      : claimExtra > 0 ? `，今日 +${claimCredits} 积分（含额外 +${claimExtra}）` : `，今日 +${actual} 积分`;
    return { state: "claimed", ...(actual === undefined ? {} : { gained: actual }), message: `签到成功${actualPoints}` };
  }
  // 9095 = 该设备今日已签到；上游按北京自然日幂等，重复 claim 仍 code:0 且不重复发放
  if (claimCode === 9095 || /已签到|already/iu.test(businessMessage(claim.body))) {
    return { state: "already", message: `今天已经签到过了${points}` };
  }
  if (claimCode === 9074) return { state: "unavailable", reason: "参与用户太多，当天不再放行" };
  return {
    state: "failed",
    reason: `签到失败（code ${claimCode}）：${businessMessage(claim.body)}`,
    retryable: claim.status >= 500,
  };
}

/** 额度：没有 remain 字段，剩余 = max(0, total-consumed)。读不到给原因，不给 0。 */
export async function fetchQuota(credential: Credential, signal?: AbortSignal): Promise<UsageSnapshot> {
  const answer = await post(ENTITLEMENT_USAGE_PATH, credential, { req_source: REQ_SOURCE }, signal);
  if (!answer.ok) return { unit: "积分", reason: `额度查询失败：${answer.reason}` };
  if (answer.status >= 400) {
    return { unit: "积分", reason: `额度查询失败（http ${answer.status}，${businessMessage(answer.body)}）` };
  }
  if (!answer.json) return { unit: "积分", reason: "额度查询失败（上游不是 JSON）" };
  // 额度接口的成功响应没有 code 字段，只有 usage_summary；签到/领奖才用 code 判成功
  const summary = isPlainObject(answer.body["usage_summary"]) ? answer.body["usage_summary"] : undefined;
  if (summary === undefined) {
    return { unit: "积分", reason: `额度查询失败（code ${businessCode(answer.body)}）：${businessMessage(answer.body)}` };
  }
  const consumed = typeof summary["consumed_amount"] === "number" ? summary["consumed_amount"] as number : undefined;
  const total = typeof summary["total_amount"] === "number" ? summary["total_amount"] as number : undefined;
  if (consumed === undefined || total === undefined) return { unit: "积分", reason: "上游返回里没有额度数字" };
  const balance = Math.round(Math.max(0, total - consumed) * 100) / 100;
  return { unit: "积分", balance, detail: { consumed, total } };
}
