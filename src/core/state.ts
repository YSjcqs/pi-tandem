/** 运行态落盘：签到记录（幂等第 1 层）、用户偏好、北京日计算。 */

import { readJsonObject, writeJsonAtomic } from "./jsonfile.ts";
import { withFileLockSync } from "./lock.ts";
import { lockPath, statePath } from "./paths.ts";

export interface CheckinRecord {
  day: string;
  state: string;
  message: string;
  at: number;
  /** 凭据类永久失效（401 / 4014 / fatal）：当天自动签到不再重试、不再重复报警。 */
  terminal?: boolean;
}

export interface StateData {
  version: 1;
  checkin: Record<string, CheckinRecord>;
  /** 用户偏好（如 minimax.shareClientStore）。未设置的键返回 undefined。 */
  prefs: Record<string, unknown>;
}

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
export function beijingDay(now: number = Date.now()): string {
  return DAY_FORMAT.format(new Date(now));
}

/** 下一个北京零点的毫秒时间戳。 */
export function nextBeijingMidnight(now: number = Date.now()): number {
  const parts = CLOCK_FORMAT.formatToParts(new Date(now));
  const value = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? "0");
  const elapsed = ((value("hour") * 60 + value("minute")) * 60 + value("second")) * 1000;
  return now - elapsed + 24 * 60 * 60 * 1000;
}

export function recordKey(connectorId: string, accountId: string): string {
  return `${connectorId}:${accountId}`;
}

function objectOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function readState(): StateData {
  const raw = readJsonObject(statePath());
  return {
    version: 1,
    checkin: objectOf(raw["checkin"]) as Record<string, CheckinRecord>,
    prefs: objectOf(raw["prefs"]),
  };
}

export function getRecord(key: string): CheckinRecord | undefined {
  return readState().checkin[key];
}

/** 所有读改写都在同一把锁内重读，避免并发丢签到结论/偏好/池结论。 */
function mutateState(mutate: (state: StateData) => void): void {
  withFileLockSync(lockPath("state"), () => {
    const state = readState();
    mutate(state);
    writeJsonAtomic(statePath(), state);
  });
}

export function setRecord(key: string, record: CheckinRecord): void {
  mutateState((state) => { state.checkin[key] = record; });
}

/** 读一个偏好；未设置返回 undefined（与「false」严格区分）。 */
export function getPref(key: string): unknown {
  return readState().prefs[key];
}

export function setPref(key: string, value: unknown): void {
  mutateState((state) => { state.prefs[key] = value; });
}
