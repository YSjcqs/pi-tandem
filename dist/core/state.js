/** 运行态落盘：签到记录（幂等第 1 层）、用户偏好、北京日计算。 */
import { readJsonObject, writeJsonAtomic } from "./jsonfile.js";
import { withFileLockSync } from "./lock.js";
import { lockPath, statePath } from "./paths.js";
const DAY_FORMAT = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
});
const CLOCK_FORMAT = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
});
/** 签到以北京日为准（上游活动按北京时区结算）。 */
export function beijingDay(now = Date.now()) {
    return DAY_FORMAT.format(new Date(now));
}
/** 下一个北京零点的毫秒时间戳。 */
export function nextBeijingMidnight(now = Date.now()) {
    const parts = CLOCK_FORMAT.formatToParts(new Date(now));
    const value = (type) => Number(parts.find((part) => part.type === type)?.value ?? "0");
    const elapsed = ((value("hour") * 60 + value("minute")) * 60 + value("second")) * 1000;
    return now - elapsed + 24 * 60 * 60 * 1000;
}
export function recordKey(connectorId, accountId) {
    return `${connectorId}:${accountId}`;
}
function objectOf(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}
export function readState() {
    const raw = readJsonObject(statePath());
    return {
        version: 1,
        checkin: objectOf(raw["checkin"]),
        prefs: objectOf(raw["prefs"]),
    };
}
export function getRecord(key) {
    return readState().checkin[key];
}
/** 所有读改写都在同一把锁内重读，避免并发丢签到结论/偏好/池结论。 */
function mutateState(mutate) {
    withFileLockSync(lockPath("state"), () => {
        const state = readState();
        mutate(state);
        writeJsonAtomic(statePath(), state);
    });
}
export function setRecord(key, record) {
    mutateState((state) => { state.checkin[key] = record; });
}
/** 读一个偏好；未设置返回 undefined（与「false」严格区分）。 */
export function getPref(key) {
    return readState().prefs[key];
}
export function setPref(key, value) {
    mutateState((state) => { state.prefs[key] = value; });
}
