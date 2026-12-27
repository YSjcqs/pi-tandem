/**
 * WorkBuddy 国内版成长体系（成长中心）：任务领取、连登、猫猫旅行、每日活跃。
 *
 * 仅国内个人账号（`enterpriseId` 为空）生效；企业账号无个人成长体系，直接跳过。
 *
 * 边界：**不做「事件伪造点亮任务树」**——那是上报虚假行为数据刷积分，有封号风险。
 * 本模块只帮用户领取其**已满足条件**的任务奖励，以及操作其真实拥有的
 * 连登（补签/档位兑换/抽奖）、猫猫旅行、每日活跃权益。
 *
 * 协议事实来源：connect/magpie-workbuddy-growth/core/growth.mjs（对线上服务实测）。
 */

import { randomUUID } from "node:crypto";
import { isPlainObject } from "../../core/fields.ts";
import { requestJson } from "../../core/http.ts";
import type { Credential } from "../../core/types.ts";
import { CLIENT_UA, CN_CHAT_BASE, HOSTS, JSON_TIMEOUT_MS, regionOf, str } from "./facts.ts";

const GROWTH_WRITE_GAP_MS = 1200;
const MAX_DRAWS = 20;
const TRAVEL_LOCATION_ID = 4;
const TIERS = ["7d", "14d", "28d"] as const;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 国内个人账号才走成长体系（企业账号、国际版都跳过）。 */
export function supportsGrowth(credential: Credential): boolean {
  if (regionOf(str(credential, "domain")) !== "cn") return false;
  if (str(credential, "enterpriseId") !== "") return false;
  return credential.accessToken !== "";
}

interface GrowthAnswer {
  ok: boolean;
  status: number;
  code: number | null;
  msg: string;
  data: Record<string, unknown>;
}

/** 成长体系统一传输：域名白名单 + 超时 + 不抛异常。 */
async function growthCall(
  credential: Credential,
  method: "GET" | "POST",
  base: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<GrowthAnswer> {
  const uid = str(credential, "uid");
  const domain = str(credential, "domain");
  const answer = await requestJson({
    url: `${base}${path}`,
    hosts: HOSTS,
    method,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${credential.accessToken}`,
      "User-Agent": CLIENT_UA,
      ...(uid === "" ? {} : { "X-User-Id": uid }),
      ...(domain === "" ? {} : { "X-Domain": domain }),
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body }),
    timeoutMs: JSON_TIMEOUT_MS,
  });
  if (!answer.ok) return { ok: false, status: 0, code: null, msg: answer.reason, data: {} };
  const data = isPlainObject(answer.body["data"]) ? answer.body["data"] : {};
  const code = typeof answer.body["code"] === "number" ? answer.body["code"] : null;
  const msg = typeof answer.body["msg"] === "string"
    ? answer.body["msg"]
    : typeof answer.body["message"] === "string" ? answer.body["message"] : "";
  // 非 JSON 的 200（HTML/WAF 挑战页）绝不能按业务成功解释
  const ok = answer.json && answer.status >= 200 && answer.status < 300 && (code === 0 || code === null);
  return { ok, status: answer.status, code, msg, data };
}

const chatCall = (credential: Credential, method: "GET" | "POST", path: string, body?: unknown) =>
  growthCall(credential, method, CN_CHAT_BASE, path, body);

// ─── 只读盘点 ─────────────────────────────────────────────────────────

export interface GrowthStatus {
  uid: string;
  tasks: { code: string; status: string; current: number; target: number; locked: boolean }[];
  tasksError?: string;
  energy: number | null;
  streak: { days: number; makeupCards: number } | null;
  travel: { hasBuddy: boolean; state: string; dailyLimitReached: boolean } | { error: string } | null;
}

async function listTasks(credential: Credential): Promise<Record<string, unknown>[]> {
  const r = await chatCall(credential, "GET", "/v2/activity/growth/tasks");
  if (!r.ok) throw new Error(`任务列表拉取失败（HTTP ${r.status} code=${r.code}）`);
  return Array.isArray(r.data["tasks"]) ? r.data["tasks"] as Record<string, unknown>[] : [];
}

async function energyBalance(credential: Credential): Promise<number | null> {
  const r = await chatCall(credential, "GET", "/v2/activity/growth/energy");
  return r.ok && typeof r.data["balance"] === "number" ? r.data["balance"] as number : null;
}

async function streakSummary(credential: Credential): Promise<{ days: number; makeupCards: number } | null> {
  const r = await chatCall(credential, "GET", "/activity/growth/streak");
  if (!r.ok) return null;
  const streak = isPlainObject(r.data["streak"]) ? r.data["streak"] : {};
  const cards = isPlainObject(r.data["makeup_cards"]) ? r.data["makeup_cards"] : {};
  return {
    days: typeof streak["days"] === "number" ? streak["days"] as number : 0,
    makeupCards: typeof cards["balance"] === "number" ? cards["balance"] as number : 0,
  };
}

async function buddyInfo(credential: Credential): Promise<boolean> {
  const r = await chatCall(credential, "GET", "/activity/growth/buddy/info");
  if (!r.ok) throw new Error(`buddy info HTTP ${r.status}`);
  const b = r.data["buddy"];
  return isPlainObject(b) && Object.keys(b).length > 0;
}

async function travelStatus(credential: Credential): Promise<Record<string, unknown>> {
  const r = await chatCall(credential, "GET", "/activity/growth/buddy/travel/status");
  if (!r.ok) throw new Error(`travel status HTTP ${r.status}`);
  return r.data;
}

export async function growthStatus(credential: Credential): Promise<GrowthStatus> {
  const out: GrowthStatus = {
    uid: str(credential, "uid").slice(0, 6) + "…",
    tasks: [], energy: null, streak: null, travel: null,
  };
  try {
    out.tasks = (await listTasks(credential)).map((t) => {
      const progress = isPlainObject(t["progress"]) ? t["progress"] : {};
      return {
        code: typeof t["task_code"] === "string" ? t["task_code"] : "",
        status: typeof t["accept_status"] === "string" ? t["accept_status"] : "-",
        current: typeof progress["current"] === "number" ? progress["current"] as number : 0,
        target: typeof progress["target"] === "number" ? progress["target"] as number : 0,
        locked: t["locked"] === true,
      };
    });
  } catch (e) { out.tasksError = e instanceof Error ? e.message : String(e); }
  try { out.energy = await energyBalance(credential); } catch { /* 只读失败不影响盘点 */ }
  try { out.streak = await streakSummary(credential); } catch { /* 同上 */ }
  try {
    const hasBuddy = await buddyInfo(credential);
    const st = await travelStatus(credential);
    out.travel = {
      hasBuddy,
      state: typeof st["state"] === "string" ? st["state"] : "-",
      dailyLimitReached: st["daily_limit_reached"] === true,
    };
  } catch (e) { out.travel = { error: e instanceof Error ? e.message : String(e) }; }
  return out;
}

// ─── 任务领取（只领已满足条件的，不伪造点亮） ────────────────────────

export interface TaskReport {
  code: string;
  outcome: "done" | "already" | "skipped" | "failed";
  message: string;
  credit: number;
  energy: number;
}

async function acceptTask(credential: Credential, code: string): Promise<boolean> {
  const r = await chatCall(credential, "POST", "/v2/activity/growth/tasks/accept", { task_codes: [code] });
  const status = Array.isArray(r.data["results"]) && isPlainObject(r.data["results"][0])
    ? String((r.data["results"][0] as Record<string, unknown>)["status"] ?? "")
    : r.msg;
  return r.ok && status === "accepted";
}

async function claimTask(credential: Credential, code: string): Promise<[number, number, number, string]> {
  const r = await chatCall(credential, "POST", `/activity/growth/tasks/${code}/claim`);
  if (!r.ok) return [0, 0, 0, `claim HTTP ${r.status} code=${r.code} msg=${r.msg}`];
  const credit = typeof r.data["credit"] === "number" ? r.data["credit"] as number : 0;
  const energy = typeof r.data["energy"] === "number" ? r.data["energy"] as number : 0;
  if (r.data["already_claimed"] === true) return [2, credit, energy, `已领取（credit+${credit} energy+${energy}）`];
  return [1, credit, energy, `领取成功（credit+${credit} energy+${energy}）`];
}

/** 领取已满足条件的成长任务奖励；未完成/被锁定的任务跳过（不做事件伪造）。 */
export async function runGrowthTasks(credential: Credential, only = ""): Promise<TaskReport[]> {
  const reports: TaskReport[] = [];
  const tasks = await listTasks(credential);
  for (const t of tasks) {
    const code = typeof t["task_code"] === "string" ? t["task_code"] : "";
    if (code === "") continue;
    if (only !== "" && code !== only) continue;
    const progress = isPlainObject(t["progress"]) ? t["progress"] : {};
    const current = typeof progress["current"] === "number" ? progress["current"] as number : 0;
    const target = typeof progress["target"] === "number" ? progress["target"] as number : 0;
    const ast = typeof t["accept_status"] === "string" ? t["accept_status"] : "";

    if (ast === "claimed") { reports.push({ code, outcome: "already", message: `已领取（${current}/${target}）`, credit: 0, energy: 0 }); continue; }
    if (t["locked"] === true) { reports.push({ code, outcome: "skipped", message: "未到解锁时间", credit: 0, energy: 0 }); continue; }
    // 未完成的任务不伪造点亮：跳过，等用户真实完成后再领
    if (ast !== "completed" && current < target) {
      reports.push({ code, outcome: "skipped", message: `未完成（${current}/${target}），不伪造点亮`, credit: 0, energy: 0 });
      continue;
    }
    if (ast === "not_accepted" || ast === "") {
      const verified = await acceptTask(credential, code);
      if (!verified) { reports.push({ code, outcome: "failed", message: "accept 未登记生效", credit: 0, energy: 0 }); continue; }
      await sleep(GROWTH_WRITE_GAP_MS);
    }
    const [result, credit, energy, msg] = await claimTask(credential, code);
    reports.push({
      code,
      outcome: result === 1 ? "done" : result === 2 ? "already" : "failed",
      message: msg, credit, energy,
    });
    await sleep(GROWTH_WRITE_GAP_MS);
  }
  return reports;
}

// ─── 连登（补签 / 档位兑换 / 抽奖） ──────────────────────────────────

const bjDayKey = (offsetDays = 0) => {
  const d = new Date(Date.now() + 8 * 3600 * 1000 - offsetDays * 86400000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
};

async function yesterdayMissed(credential: Credential): Promise<boolean> {
  const r = await chatCall(credential, "GET", "/activity/growth/heatmap");
  if (!r.ok) return false;
  const y = bjDayKey(1);
  const cells = Array.isArray(r.data["cells"]) ? r.data["cells"] as Record<string, unknown>[] : [];
  const cell = cells.find((c) => String(c["date"] ?? "").slice(0, 10) === y);
  if (!cell) return false;
  return Number(cell["score"] ?? 0) === 0;
}

export interface StreakResult {
  lines: string[];
  credit: number;
}

export async function runGrowthStreak(credential: Credential): Promise<StreakResult> {
  const lines: string[] = [];
  let credit = 0;
  let missed = false;
  try { missed = await yesterdayMissed(credential); } catch { /* 只读失败不阻断 */ }
  let full = await streakSummary(credential);

  if (missed && full !== null) {
    if (full.makeupCards > 0) {
      const r = await chatCall(credential, "POST", "/activity/growth/makeup-cards/use", { target_date: bjDayKey(1) });
      lines.push(r.ok ? "已用补签卡补回昨日" : `补签失败（HTTP ${r.status} ${r.msg}）`);
    } else {
      lines.push("昨日漏签但无补签卡，连登可能中断");
    }
  }

  // 档位兑换：只有 unlocked 状态才兑换
  try {
    const r = await chatCall(credential, "GET", "/activity/growth/streak");
    if (r.ok) {
      const tiers = r.data["redemption_status"];
      const listed = isPlainObject(tiers) && Array.isArray(tiers["tiers"]) ? tiers["tiers"] as Record<string, unknown>[] : null;
      for (const tier of TIERS) {
        const entry = listed?.find((x) => x["tier"] === tier);
        const flat = isPlainObject(tiers) ? String(tiers[`tier_${tier}_status`] ?? "") : "";
        const status = entry !== undefined ? String(entry["status"] ?? "") : flat;
        if (status !== "unlocked") continue;
        const redeem = await chatCall(credential, "POST", "/activity/growth/redeem", { tier, client_token: randomUUID() });
        if (redeem.ok) {
          const entryCredit = entry !== undefined && typeof entry["credit"] === "number" ? entry["credit"] as number : 0;
          const c = typeof redeem.data["credit"] === "number" ? redeem.data["credit"] as number : entryCredit;
          credit += c;
          lines.push(`兑换 ${tier}（积分+${c}）`);
        } else {
          lines.push(`兑换 ${tier} 失败（HTTP ${redeem.status} ${redeem.msg}）`);
        }
        await sleep(GROWTH_WRITE_GAP_MS);
      }
    }
  } catch { /* 兑换失败不阻断 */ }

  // 抽奖：有次数就抽，最多 20 发
  try {
    const summary = await chatCall(credential, "GET", "/activity/growth/lottery/summary");
    let chances = summary.ok && typeof summary.data["chances"] === "number" ? summary.data["chances"] as number : 0;
    let drawn = 0;
    while (chances > 0 && drawn < MAX_DRAWS) {
      const draw = await chatCall(credential, "POST", "/activity/growth/lottery/draw", { client_token: randomUUID() });
      if (!draw.ok) { lines.push("抽奖失败，停止"); break; }
      drawn += 1;
      const prize = typeof draw.data["prize_name"] === "string"
        ? draw.data["prize_name"]
        : typeof draw.data["prize"] === "string" ? draw.data["prize"] : JSON.stringify(draw.data).slice(0, 160);
      lines.push(`抽奖：${prize}`);
      const left = typeof draw.data["chance_balance"] === "number" ? draw.data["chance_balance"] as number
        : typeof draw.data["chances"] === "number" ? draw.data["chances"] as number : 0;
      if (left >= chances) break;
      chances = left;
      await sleep(GROWTH_WRITE_GAP_MS);
    }
    if (drawn > 0) lines.push(`抽奖完成 ${drawn} 次`);
  } catch { /* 抽奖失败不阻断 */ }

  return { lines, credit };
}

// ─── 猫猫旅行 ────────────────────────────────────────────────────────

async function adoptBuddy(credential: Credential): Promise<[boolean, string]> {
  await chatCall(credential, "POST", "/activity/growth/buddy/agreement", { agree: true });
  await sleep(600);
  const r = await chatCall(credential, "POST", "/activity/growth/buddy/first", {});
  if (r.ok) {
    const credit = typeof r.data["credit"] === "number" ? r.data["credit"] as number : 0;
    return [true, `领养成功（credit+${credit}）`];
  }
  if (/first_buddy task not completed/iu.test(r.msg)) return [false, "领养门槛未达（需先完成当日对话量），明天再试"];
  return [false, `领养失败（HTTP ${r.status} ${r.msg}）`];
}

export interface TravelResult {
  outcome: "done" | "skipped" | "failed";
  message: string;
  credit: number;
}

export async function runGrowthTravel(credential: Credential): Promise<TravelResult> {
  let hasBuddy: boolean;
  try { hasBuddy = await buddyInfo(credential); } catch (e) {
    return { outcome: "failed", message: e instanceof Error ? e.message : String(e), credit: 0 };
  }
  if (!hasBuddy) {
    const [ok, msg] = await adoptBuddy(credential);
    if (!ok) return { outcome: "skipped", message: msg, credit: 0 };
    return { outcome: "done", message: msg, credit: 300 };
  }
  let st: Record<string, unknown>;
  try { st = await travelStatus(credential); } catch (e) {
    return { outcome: "failed", message: e instanceof Error ? e.message : String(e), credit: 0 };
  }
  const state = typeof st["state"] === "string" ? st["state"] : "";
  if (state === "arrived") {
    const rid = Number(st["record_id"] ?? 0);
    if (!rid) return { outcome: "skipped", message: "旅行已到达但缺少 record_id", credit: 0 };
    const r = await chatCall(credential, "POST", "/activity/growth/buddy/travel/claim", { record_id: rid });
    if (r.ok) {
      const c = typeof r.data["reward_credit"] === "number" ? r.data["reward_credit"] as number
        : typeof st["reward_credit"] === "number" ? st["reward_credit"] as number : 0;
      return { outcome: "done", message: `旅行奖励已领取（积分+${c}）`, credit: c };
    }
    return { outcome: "failed", message: `领奖失败（HTTP ${r.status} ${r.msg}）`, credit: 0 };
  }
  if (state === "idle") {
    if (st["daily_limit_reached"] === true) return { outcome: "skipped", message: "今日旅行次数已达上限", credit: 0 };
    const r = await chatCall(credential, "POST", "/activity/growth/buddy/travel/depart", { location_id: TRAVEL_LOCATION_ID });
    return r.ok
      ? { outcome: "done", message: "猫猫已派出旅行", credit: 0 }
      : { outcome: "failed", message: `派出失败（HTTP ${r.status} ${r.msg}）`, credit: 0 };
  }
  if (state === "traveling") return { outcome: "skipped", message: "猫猫旅行中", credit: 0 };
  return { outcome: "skipped", message: `未知旅行状态：${state}`, credit: 0 };
}
