/**
 * 计费面：签到、积分、token 续期。
 *
 * 顺序严格照客户端：先查活动状态（只读、无副作用），活动没开或今天已签就**不发领奖请求**；
 * 业务码是「关于今天的答案」，不是可重试的失败。
 */

import { boolOf, envelopeCode, envelopeData, envelopeMessage, intOf, isPlainObject, optional, strOf } from "../../core/fields.ts";
import { requestJson, type HttpAnswer } from "../../core/http.ts";
import type { CheckinOutcome, Credential, Result, UsageSnapshot } from "../../core/types.ts";
import {
  CHECKIN_STATUS_PATHS,
  CLIENT_UA,
  CODE_ALREADY,
  CODE_CLAIM_GENERIC,
  CODE_ENDED,
  CODE_INELIGIBLE,
  CREDITS_PATH,
  DAILY_CHECKIN_PATH,
  ENTERPRISE_CREDITS_PATH,
  HOSTS,
  JSON_TIMEOUT_MS,
  REFRESH_PATH,
  billingBases,
  str,
} from "./facts.ts";

export interface BillingAnswer {
  status: number;
  code: number;
  message?: string;
  data: Record<string, unknown>;
  /** false = 网关回的不是 JSON（WAF 挑战页等），绝不能按业务成功解释。 */
  json: boolean;
}

export interface CheckinStatus {
  active: boolean;
  todayCheckedIn: boolean;
  streakDays?: number;
  dailyCredit?: number;
  todayCredit?: number;
}

export interface ClaimResult {
  claimed: boolean;
  code: number;
  message?: string;
  data: Record<string, unknown>;
}

function toBilling(answer: HttpAnswer): BillingAnswer | undefined {
  if (!answer.ok) return undefined;
  if (!answer.json) {
    return { status: answer.status, code: 0, message: answer.text.slice(0, 120), data: {}, json: false };
  }
  return {
    status: answer.status,
    code: envelopeCode(answer.body),
    ...optional("message", envelopeMessage(answer.body)),
    data: envelopeData(answer.body),
    json: true,
  };
}

/** 账务接口认的 header（客户端的，不是 CLI 的）。 */
function billingHeaders(credential: Credential): Record<string, string> {
  const uid = str(credential, "uid");
  const enterpriseId = str(credential, "enterpriseId");
  const domain = str(credential, "domain");
  return {
    Authorization: `Bearer ${credential.accessToken}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": CLIENT_UA,
    ...(uid === "" ? {} : { "X-User-Id": uid }),
    ...(enterpriseId === "" ? {} : { "X-Enterprise-Id": enterpriseId, "X-Tenant-Id": enterpriseId }),
    ...(domain === "" ? {} : { "X-Domain": domain }),
  };
}

/**
 * 依次试基址/路径，只对**网关层失败**（404/405/5xx/非 JSON）换下一个候选；
 * 401 和业务码是真实答案，换基址只会把同一个答案再问一遍。
 */
async function billingWithFallback(
  credential: Credential,
  paths: readonly string[],
  signal: AbortSignal | undefined,
  label: string = "计费",
): Promise<Result<BillingAnswer>> {
  let lastAnswer: BillingAnswer | undefined;
  let networkFailures = 0;
  for (const base of billingBases(credential)) {
    for (const path of paths) {
      const answer = toBilling(await requestJson({
        url: `${base}${path}`,
        hosts: HOSTS,
        headers: billingHeaders(credential),
        body: {},
        timeoutMs: JSON_TIMEOUT_MS,
        ...(signal === undefined ? {} : { signal }),
      }));
      if (answer === undefined) {
        networkFailures += 1;
        continue;
      }
      const gatewayBroken = answer.status === 404 || answer.status === 405 || answer.status >= 500 || !answer.json;
      if (gatewayBroken) {
        lastAnswer = answer;
        continue;
      }
      return { ok: true, value: answer };
    }
  }
  // JSON 的「坏答案」是真实答案，交给调用方分类；非 JSON 的只能是网关/WAF 拦截
  if (lastAnswer !== undefined && lastAnswer.json) return { ok: true, value: lastAnswer };
  const detail = lastAnswer === undefined
    ? `网络错误或超时 ${networkFailures} 次`
    : lastAnswer.status === 401
      ? "http 401，该账号的登录态已失效，需重新登录"
      : `http ${lastAnswer.status}，可能是网关/WAF 拦截`;
  return { ok: false, reason: `${label}接口不可用（${detail}）`, retryable: lastAnswer?.status !== 401 };
}

/** 上游把明细包在 `Response.Data` 里（两层信封）；取不到就原样返回。 */
function innerData(data: Record<string, unknown>): Record<string, unknown> {
  const response = data["Response"];
  if (!isPlainObject(response)) return data;
  const inner = response["Data"];
  return isPlainObject(inner) ? inner : data;
}

export function parseStatus(data: Record<string, unknown>): CheckinStatus {
  return {
    active: boolOf(data, "active", "Active"),
    todayCheckedIn: boolOf(data, "today_checked_in", "todayCheckedIn"),
    ...optional("streakDays", intOf(data, "streak_days", "streakDays")),
    ...optional("dailyCredit", intOf(data, "daily_credit", "dailyCredit")),
    ...optional("todayCredit", intOf(data, "today_credit", "todayCredit")),
  };
}

export async function fetchCheckinStatus(credential: Credential, signal?: AbortSignal): Promise<Result<CheckinStatus>> {
  const result = await billingWithFallback(credential, CHECKIN_STATUS_PATHS, signal, "签到状态查询");
  if (!result.ok) return result;
  const answer = result.value;
  if (answer.status === 401) return { ok: false, reason: "登录态失效（http 401），需要重新登录该账号", fatal: true };
  if (answer.status >= 400) {
    return { ok: false, reason: `查询签到状态失败（http ${answer.status}）：${answer.message ?? `code=${answer.code}`}`, retryable: true };
  }
  if (answer.code !== 0) {
    return { ok: false, reason: `查询签到状态失败（code=${answer.code}）：${answer.message ?? "上游未说明"}` };
  }
  return { ok: true, value: parseStatus(innerData(answer.data)) };
}

export async function claimDaily(credential: Credential, signal?: AbortSignal): Promise<Result<ClaimResult>> {
  const result = await billingWithFallback(credential, [DAILY_CHECKIN_PATH], signal, "签到请求");
  if (!result.ok) return result;
  const answer = result.value;
  if (answer.status === 401) return { ok: false, reason: "签到请求被拒（http 401），登录态已失效", fatal: true };
  // 10001 是「关于今天的明确答案」，不是请求失败：交给 checkinAccount 按文案分流
  if (answer.status >= 400 && answer.code !== CODE_CLAIM_GENERIC) {
    return { ok: false, reason: `签到失败（http ${answer.status}）：${answer.message ?? `code=${answer.code}`}`, retryable: answer.status >= 500 };
  }
  return { ok: true, value: { claimed: answer.code === 0, code: answer.code, ...optional("message", answer.message), data: answer.data } };
}

function streakText(days: number | undefined): string {
  return days === undefined ? "" : `（连签 ${days} 天）`;
}

/** 一个账号的完整签到。幂等：今天已签就只读不写。 */
export async function checkinAccount(credential: Credential, signal?: AbortSignal): Promise<CheckinOutcome> {
  // 企业号在发任何请求前短路：参考实现 dsh-connect-workbuddy/account-pool-run.ts 直接跳过
  if (str(credential, "enterpriseId") !== "") {
    return { state: "unavailable", reason: "企业账号不支持每日签到" };
  }
  const status = await fetchCheckinStatus(credential, signal);
  if (!status.ok) return { state: "failed", reason: status.reason, retryable: status.retryable === true };
  const value = status.value;

  if (!value.active) return { state: "unavailable", reason: "当前没有进行中的签到活动（或活动已结束）" };
  if (value.todayCheckedIn) {
    const gained = value.todayCredit === undefined ? "" : `，今日 +${value.todayCredit} 积分`;
    return { state: "already", message: `今天已经签到过了${streakText(value.streakDays)}${gained}` };
  }

  const claim = await claimDaily(credential, signal);
  if (!claim.ok) return { state: "failed", reason: claim.reason, retryable: claim.retryable === true };
  const result = claim.value;
  const credit = intOf(result.data, "credit", "Credit") ?? value.dailyCredit;
  const streakDays = intOf(result.data, "streak_days", "streakDays") ?? value.streakDays;

  if (result.claimed) {
    return {
      state: "claimed",
      ...optional("gained", credit),
      ...optional("streakDays", streakDays),
      message: `签到成功，今日 +${credit ?? "（上游未说明）"} 积分${streakText(streakDays)}`,
    };
  }
  switch (result.code) {
    case CODE_ALREADY:
      return { state: "already", message: `今天已经签到过了${streakText(streakDays)}（上游 code ${CODE_ALREADY}）` };
    case CODE_INELIGIBLE:
      return { state: "unavailable", reason: `该账号不能参与本次签到：${result.message ?? `code ${CODE_INELIGIBLE}`}` };
    case CODE_ENDED:
      return { state: "unavailable", reason: `签到活动已结束：${result.message ?? `code ${CODE_ENDED}`}` };
    case CODE_CLAIM_GENERIC:
      // 同一码三种语义（实测/参考实现 variants-CnrmSn0Q.js）：活动类文案按 unavailable，其余按已领
      return /不支持|未开启|已过期|not supported|unsupported|not available|no longer/iu.test(result.message ?? "")
        ? { state: "unavailable", reason: `该账号当前没有可领取的签到：${result.message ?? `code ${CODE_CLAIM_GENERIC}`}` }
        : { state: "already", message: `今天已经签到过了${streakText(streakDays)}（上游 code ${CODE_CLAIM_GENERIC}）` };
    default:
      return { state: "failed", reason: `签到失败（code=${result.code}）：${result.message ?? "上游未说明"}`, retryable: false };
  }
}

/** 资源包条目里「还剩多少」：优先 Precise 字段，月度包按本周期算。 */
function packageRemain(raw: Record<string, unknown>): number {
  const precise = (key: string): number | undefined => {
    const value = raw[`${key}Precise`];
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
    if (typeof value === "number" && Number.isFinite(value)) return value;
    return intOf(raw, key);
  };
  const hasCycle = raw["CycleCapacityRemain"] !== undefined || raw["CycleCapacityRemainPrecise"] !== undefined;
  return Math.max(0, precise(hasCycle ? "CycleCapacityRemain" : "CapacityRemain") ?? 0);
}

function balanceOfUserResource(data: Record<string, unknown>): number | undefined {
  const accounts = innerData(data)["Accounts"];
  if (!Array.isArray(accounts)) return undefined;
  let remaining = 0;
  let readable = false;
  for (const entry of accounts) {
    if (!isPlainObject(entry)) continue;
    const value = packageRemain(entry);
    if (value > 0 || Object.keys(entry).some((key) => /CapacityRemain/u.test(key))) readable = true;
    remaining += value;
  }
  // 有条目但没有任何「剩余」字段 = 上游没给数，不能把空明细折算成 0
  return readable ? remaining : undefined;
}

function balanceOfEnterprise(data: Record<string, unknown>): number | undefined {
  const wrapper = isPlainObject(data["Data"]) ? (data["Data"] as Record<string, unknown>) : data;
  const limit = intOf(wrapper, "limitNum", "LimitNum");
  const used = intOf(wrapper, "credit", "Credit");
  return limit === undefined || used === undefined ? undefined : Math.max(0, limit - used);
}

/** 查剩余积分（只读、不花钱）。读不到给原因，不给 0。 */
export async function fetchCredits(credential: Credential, signal?: AbortSignal): Promise<UsageSnapshot> {
  const enterprise = str(credential, "enterpriseId") !== "";
  const result = await billingWithFallback(credential, [enterprise ? ENTERPRISE_CREDITS_PATH : CREDITS_PATH], signal, "积分查询");
  if (!result.ok) return { unit: "积分", reason: result.reason };
  const answer = result.value;
  if (answer.status >= 400 || answer.code !== 0) {
    const reason = answer.status === 401
      ? "登录态失效（http 401）"
      : answer.status === 429
        ? "上游限流（http 429）"
        : `http ${answer.status}，业务码 ${answer.code}`;
    return { unit: "积分", reason };
  }
  const balance = enterprise ? balanceOfEnterprise(answer.data) : balanceOfUserResource(answer.data);
  if (balance === undefined) return { unit: "积分", reason: "上游返回里没有资源包明细" };
  return { unit: "积分", balance: Math.round(balance * 100) / 100, detail: { enterprise } };
}

/** 用 refreshToken 换新 access token。refreshToken 只出现在这里，绝不进聊天请求。 */
export async function refreshToken(credential: Credential, signal?: AbortSignal): Promise<Result<Credential>> {
  if (credential.refreshToken === undefined || credential.refreshToken === "") {
    return { ok: false, reason: "没有 refreshToken，需要重新登录", fatal: true };
  }
  const enterpriseId = str(credential, "enterpriseId");
  const headers: Record<string, string> = {
    Accept: "application/json, text/plain, */*",
    "X-Requested-With": "XMLHttpRequest",
    "X-Refresh-Token": credential.refreshToken,
    "X-Auth-Refresh-Source": "workbuddy",
    "Content-Type": "application/json",
    ...(enterpriseId === "" ? {} : { "X-Enterprise-Id": enterpriseId }),
  };

  for (const base of billingBases(credential)) {
    const answer = toBilling(await requestJson({
      url: `${base}${REFRESH_PATH}`,
      hosts: HOSTS,
      headers,
      body: {},
      timeoutMs: JSON_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    }));
    if (answer === undefined) continue;
    // 网关不认识这个路径/挂了：换基址，别把「网关坏」当成「token 坏」
    if (answer.status === 404 || answer.status === 405 || answer.status >= 500) continue;
    // JSON 的 401 才是上游的明确拒绝；HTML 401 可能是 WAF，按「不知道」继续试
    if (answer.status === 401 && answer.json) {
      return { ok: false, reason: "refreshToken 已被上游拒绝（http 401），需要重新登录该账号", fatal: true };
    }
    if (answer.code !== 0) continue;
    const accessToken = typeof answer.data["accessToken"] === "string" ? answer.data["accessToken"] : undefined;
    if (accessToken === undefined) continue;
    const expiresIn = intOf(answer.data, "expiresIn");
    const domain = strOf(answer.data, "domain");
    return {
      ok: true,
      value: {
        ...credential,
        accessToken,
        refreshToken: strOf(answer.data, "refreshToken") ?? credential.refreshToken,
        expiresAtMs: expiresIn === undefined || expiresIn <= 0
          ? credential.expiresAtMs
          : Date.now() + expiresIn * 1000,
        extra: domain === undefined ? credential.extra : { ...credential.extra, domain },
      },
    };
  }
  return { ok: false, reason: "续期失败（网关不可达或端点不认）", retryable: true };
}
