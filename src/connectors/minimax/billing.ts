/**
 * 账号面：签到与积分。
 *
 * 成功判据统一为 `HTTP 200 && base_resp.status_code === 0`；
 * `timezone_id` 是签到两个端点的必需参数（缺了回 1406010011）。
 */

import { isPlainObject } from "../../core/fields.ts";
import { requestJson } from "../../core/http.ts";
import type { CheckinOutcome, Credential, Result, UsageSnapshot } from "../../core/types.ts";
import { CLOUD_BASE, HOSTS, JSON_TIMEOUT_MS, TIMEZONE } from "./facts.ts";

export interface SigninStatus {
  /** 今日已领（status 3）。 */
  claimedToday: boolean;
  /** 今日可领（status 1）。 */
  claimableToday: boolean;
  todayPoints?: number;
  days: number;
}

function headers(credential: Credential): Record<string, string> {
  return {
    Authorization: `Bearer ${credential.accessToken}`,
    accept: "application/json",
    "content-type": "application/json",
  };
}

function businessOk(body: Record<string, unknown>): boolean {
  const base = body["base_resp"];
  return isPlainObject(base) && base["status_code"] === 0;
}

function businessMessage(body: Record<string, unknown>): string {
  const base = body["base_resp"];
  return isPlainObject(base) && typeof base["status_msg"] === "string" ? base["status_msg"] : "上游未说明";
}

function query(path: string): string {
  return `${CLOUD_BASE}${path}?timezone_id=${encodeURIComponent(TIMEZONE)}`;
}

export async function fetchSigninStatus(credential: Credential, signal?: AbortSignal): Promise<Result<SigninStatus>> {
  const answer = await requestJson({
    url: query("/signin/status"),
    hosts: HOSTS,
    method: "GET",
    headers: headers(credential),
    timeoutMs: JSON_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  });
  if (!answer.ok) return { ok: false, reason: `签到状态查询失败：${answer.reason}`, retryable: true };
  if (answer.status === 401) return { ok: false, reason: "登录态失效（http 401），需要在 MiniMax Code 重新登录", fatal: true };
  if (answer.status !== 200 || !businessOk(answer.body)) {
    return {
      ok: false,
      reason: `签到状态查询失败（http ${answer.status}）：${businessMessage(answer.body)}`,
      retryable: answer.status >= 500,
    };
  }

  const data = isPlainObject(answer.body["data"]) ? answer.body["data"] : {};
  const days = Array.isArray(data["days"]) ? data["days"] : [];
  const today = days.find((day) => isPlainObject(day) && day["is_today"] === true);
  const status = isPlainObject(today) ? today["status"] : undefined;
  const points = isPlainObject(today) && typeof today["points"] === "number" ? today["points"] : undefined;
  return {
    ok: true,
    value: {
      // status 3 = 已领；1 = 可领；2 = 今日可领（客户端「签到得 400」按钮对应此状态，实测）；0/其它 = 不可领
      claimedToday: status === 3,
      claimableToday: status === 1 || status === 2,
      ...(points === undefined ? {} : { todayPoints: points }),
      days: days.length,
    },
  };
}

/** 仅供显式需要时代领；自动/主动签到链路当前不使用（见 checkin 的注释）。 */
export async function claimSignin(credential: Credential, signal?: AbortSignal): Promise<Result<void>> {
  const answer = await requestJson({
    url: query("/signin/claim"),
    hosts: HOSTS,
    method: "POST",
    headers: headers(credential),
    // 空 body 与官方客户端一致
    body: {},
    timeoutMs: JSON_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  });
  if (!answer.ok) return { ok: false, reason: `签到请求失败：${answer.reason}`, retryable: true };
  if (answer.status === 401) return { ok: false, reason: "登录态失效（http 401），需要在 MiniMax Code 重新登录", fatal: true };
  if (answer.status !== 200 || !businessOk(answer.body)) {
    return {
      ok: false,
      reason: `签到失败（http ${answer.status}）：${businessMessage(answer.body)}`,
      retryable: answer.status >= 500,
    };
  }
  return { ok: true, value: undefined };
}

/**
 * MiniMax 签到：**只读**上报状态，不发 claim。
 *
 * 实测：`POST /signin/claim` 每次都回 `claim_result:1` 并在 `credit/details` 里发放积分，
 * 但 `GET /signin/status` 的 7 天面板 status 只由官方客户端自己的签到动作推进
 * （claim 后今日仍 status 2）。两者是两套记录；tandem 若发 claim 会「报签到成功 +
 * 积分」而官方 agent 的面板/余额不变，且反复主动签到会重复领另一路积分。
 * 因此这里只把官方状态如实映射，签到动作留给官方客户端。
 */
export async function checkin(credential: Credential, signal?: AbortSignal): Promise<CheckinOutcome> {
  const status = await fetchSigninStatus(credential, signal);
  if (!status.ok) return { state: "failed", reason: status.reason, retryable: status.retryable === true };
  const value = status.value;
  const points = value.todayPoints === undefined ? "" : ` +${value.todayPoints} 积分`;

  if (value.claimedToday) return { state: "already", message: `官方客户端今日已签到${points}` };
  if (value.claimableToday) {
    return {
      state: "unavailable",
      reason: `官方客户端今日签到待领${points}；tandem 只读取状态、不代领，请在 MiniMax Code 里完成签到`,
    };
  }
  return { state: "unavailable", reason: "当前没有可领取的签到" };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 积分余额（只读）。读不到给原因，不给 0。 */
export async function fetchCredits(credential: Credential, signal?: AbortSignal): Promise<UsageSnapshot> {
  const answer = await requestJson({
    url: `${CLOUD_BASE}/credit/details`,
    hosts: HOSTS,
    method: "GET",
    headers: headers(credential),
    timeoutMs: JSON_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  });
  if (!answer.ok) return { unit: "积分", reason: `积分查询失败：${answer.reason}` };
  if (answer.status !== 200 || !businessOk(answer.body)) {
    return { unit: "积分", reason: `积分查询失败（http ${answer.status}）：${businessMessage(answer.body)}` };
  }
  const rows = Array.isArray(answer.body["details"]) ? answer.body["details"] : [];
  if (rows.length === 0) return { unit: "积分", reason: "上游返回里没有积分明细" };

  let remaining = 0;
  let granted = 0;
  let consumed = 0;
  let readable = false;
  let expireAtMs: number | undefined;
  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    if (row["remaining_amount"] !== undefined) readable = true;
    remaining += Number(row["remaining_amount"] ?? 0) || 0;
    granted += Number(row["granted_amount"] ?? 0) || 0;
    consumed += Number(row["consumed_amount"] ?? 0) || 0;
    const expiry = row["expire_at_ms"];
    if (typeof expiry === "number" && (expireAtMs === undefined || expiry < expireAtMs)) expireAtMs = expiry;
  }
  if (!readable) return { unit: "积分", reason: "上游积分明细里没有剩余额度字段" };
  return {
    unit: "积分",
    balance: round2(remaining),
    detail: { granted: round2(granted), consumed: round2(consumed), rows: rows.length, ...(expireAtMs === undefined ? {} : { expireAtMs }) },
  };
}
