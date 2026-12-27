/**
 * 签到编排：三层幂等 + 并发。
 *
 * 第 1 层在本地（北京日记录），第 2/3 层在 connector 内（上游只读状态 + 业务码）。
 * 今日已有结论的账号零网络请求。
 */

import { beijingDay, getRecord, recordKey, setRecord } from "./state.ts";
import { withFileLock } from "./lock.ts";
import { lockPath } from "./paths.ts";
import type { CheckinOutcome, Connector, Credential } from "./types.ts";

export function outcomeMessage(outcome: CheckinOutcome): string {
  return outcome.state === "failed" || outcome.state === "unavailable" ? outcome.reason : outcome.message;
}

function replay(state: string, message: string): CheckinOutcome {
  if (state === "claimed") return { state: "claimed", message };
  if (state === "already") return { state: "already", message };
  if (state === "unavailable") return { state: "unavailable", reason: message };
  return { state: "already", message };
}

/**
 * 一次失败是否「当天不用再试」：
 *  · 凭据类永久失效（HTTP 401 / Trae 鉴权码 / 明确的需重登文案）—— 直到用户重登都不会变；
 *  · retryable:false —— 上游给的是「关于今天的明确答案」，与参考实现 pi-workbuddy 一致，落盘为终态。
 * 真正临时的失败（网络/5xx/WAF）保持 retryable:true，允许下次启动重试。
 */
export function isTerminalFailure(outcome: CheckinOutcome): boolean {
  if (outcome.state !== "failed") return false;
  if (outcome.terminal === true) return true;
  if (!outcome.retryable) return true;
  return /\b401\b|4014|1001:not able|not able to authenticate|登录态失效|重新登录|unauthori/iu.test(outcome.reason);
}

/** 一个账号的完整签到：读判定 → claim → 写记录全程持锁，锁内重读防并发重复领奖。 */
export async function checkinAccount(
  connector: Connector,
  credential: Credential,
  signal?: AbortSignal,
  options: { force?: boolean } = {},
): Promise<CheckinOutcome> {
  if (connector.checkin === undefined) return { state: "unavailable", reason: "该平台不支持签到" };
  const key = recordKey(connector.id, credential.accountId);
  const day = beijingDay();
  return withFileLock(lockPath(`checkin-${connector.id}-${credential.accountId}`), async () => {
    const record = getRecord(key);
    // claimed/already 是终态，今天不再发请求；unavailable 是「上游当时没有活动/不可领」，
    // 状态可能变化（活动开始、status 2→1），显式命令或补签时允许再查一次。
    if (options.force !== true && record !== undefined && record.day === day
      && (record.state === "claimed" || record.state === "already" || record.terminal === true)) {
      return record.terminal === true
        ? { state: "failed", reason: record.message, retryable: false, terminal: true }
        : replay(record.state, record.message);
    }
    const outcome = await connector.checkin!(credential, signal ?? AbortSignal.timeout(60_000));
    setRecord(key, {
      day, state: outcome.state, message: outcomeMessage(outcome), at: Date.now(),
      ...(isTerminalFailure(outcome) ? { terminal: true } : {}),
    });
    return outcome;
  });
}

/** 固定并发的批处理；单项失败不影响其余（worker 自身不抛）。 */
export async function runPool<T, R>(
  items: readonly T[],
  worker: (item: T) => Promise<R>,
  concurrency: number,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!);
    }
  });
  await Promise.all(runners);
  return results;
}
