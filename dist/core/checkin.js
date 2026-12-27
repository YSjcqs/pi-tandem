/**
 * 签到编排：三层幂等 + 并发。
 *
 * 第 1 层在本地（北京日记录），第 2/3 层在 connector 内（上游只读状态 + 业务码）。
 * 今日已有结论的账号零网络请求。
 */
import { beijingDay, getRecord, recordKey, setRecord } from "./state.js";
import { withFileLock } from "./lock.js";
import { lockPath } from "./paths.js";
export function outcomeMessage(outcome) {
    return outcome.state === "failed" || outcome.state === "unavailable" ? outcome.reason : outcome.message;
}
function replay(state, message) {
    if (state === "claimed")
        return { state: "claimed", message };
    if (state === "already")
        return { state: "already", message };
    if (state === "unavailable")
        return { state: "unavailable", reason: message };
    return { state: "already", message };
}
/** 一个账号的完整签到：读判定 → claim → 写记录全程持锁，锁内重读防并发重复领奖。 */
export async function checkinAccount(connector, credential, signal) {
    if (connector.checkin === undefined)
        return { state: "unavailable", reason: "该平台不支持签到" };
    const key = recordKey(connector.id, credential.accountId);
    const day = beijingDay();
    return withFileLock(lockPath(`checkin-${connector.id}-${credential.accountId}`), async () => {
        const record = getRecord(key);
        // claimed/already 是终态，今天不再发请求；unavailable 是「上游当时没有活动/不可领」，
        // 状态可能变化（活动开始、status 2→1），显式命令或补签时允许再查一次。
        if (record !== undefined && record.day === day
            && (record.state === "claimed" || record.state === "already")) {
            return replay(record.state, record.message);
        }
        const outcome = await connector.checkin(credential, signal ?? AbortSignal.timeout(60_000));
        setRecord(key, { day, state: outcome.state, message: outcomeMessage(outcome), at: Date.now() });
        return outcome;
    });
}
/** 固定并发的批处理；单项失败不影响其余（worker 自身不抛）。 */
export async function runPool(items, worker, concurrency) {
    const results = new Array(items.length);
    let cursor = 0;
    const runners = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
        for (;;) {
            const index = cursor++;
            if (index >= items.length)
                return;
            results[index] = await worker(items[index]);
        }
    });
    await Promise.all(runners);
    return results;
}
