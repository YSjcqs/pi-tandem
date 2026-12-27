/**
 * WorkBuddy 成长体系：企业账号跳过、只领取已完成任务、不伪造行为事件。
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "tandem-growth-"));

const {
  supportsGrowth,
  growthStatus,
  runGrowthTasks,
  runGrowthStreak,
  runGrowthTravel,
} = await import("../src/connectors/workbuddy/growth.ts");

const cred = (extra = {}) => ({
  accountId: "g1", label: "G", accessToken: "tk", source: "login",
  extra: { uid: "u-123456", ...extra },
});

function stubFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, method: init?.method ?? "GET", body: init?.body });
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    for (const [match, handler] of routes) {
      if (u.includes(match)) return handler(json, u, init);
    }
    return json({ code: -1, msg: "not stubbed" }, 404);
  };
  return calls;
}

test("growth: supportsGrowth 仅国内个人账号", () => {
  assert.equal(supportsGrowth(cred({ enterpriseId: "ent-1" })), false, "企业账号不支持");
  assert.equal(supportsGrowth(cred({ domain: "workbuddy.ai" })), false, "国际版不支持");
  assert.equal(supportsGrowth(cred({})), true, "国内个人账号支持");
  assert.equal(supportsGrowth({ ...cred({}), accessToken: "" }), false, "无 token 不支持");
});

test("growth: runGrowthTasks 只领取已完成任务，未完成的不伪造点亮", async () => {
  const calls = stubFetch([
    ["/v2/activity/growth/tasks", (json) => json({ code: 0, data: { tasks: [
      { task_code: "done_task", accept_status: "completed", progress: { current: 3, target: 3 } },
      { task_code: "half_task", accept_status: "accepted", progress: { current: 1, target: 5 } },
      { task_code: "claimed_task", accept_status: "claimed", progress: { current: 2, target: 2 } },
    ] } })],
    ["/activity/growth/tasks/done_task/claim", (json) => json({ code: 0, data: { credit: 10, energy: 2 } })],
  ]);
  try {
    const reports = await runGrowthTasks(cred());
    const byCode = Object.fromEntries(reports.map((r) => [r.code, r]));
    assert.equal(byCode.done_task.outcome, "done", "已完成任务被领取");
    assert.equal(byCode.done_task.credit, 10);
    assert.equal(byCode.half_task.outcome, "skipped", "未完成任务跳过");
    assert.match(byCode.half_task.message, /不伪造点亮/u);
    assert.equal(byCode.claimed_task.outcome, "already");
    // 未完成任务绝不触发 claim 或事件上报
    assert.equal(calls.some((c) => c.url.includes("/half_task/claim")), false);
    assert.equal(calls.some((c) => c.url.includes("/v2/report")), false, "不做事件伪造");
  } finally {
    globalThis.fetch = undefined;
  }
});

test("growth: growthStatus 只读盘点", async () => {
  stubFetch([
    ["/v2/activity/growth/tasks", (json) => json({ code: 0, data: { tasks: [{ task_code: "a", accept_status: "completed", progress: { current: 1, target: 1 } }] } })],
    ["/v2/activity/growth/energy", (json) => json({ code: 0, data: { balance: 42 } })],
    ["/activity/growth/streak", (json) => json({ code: 0, data: { streak: { days: 7 }, makeup_cards: { balance: 1 } } })],
    ["/activity/growth/buddy/info", (json) => json({ code: 0, data: { buddy: {} } })],
    ["/activity/growth/buddy/travel/status", (json) => json({ code: 0, data: { state: "traveling" } })],
  ]);
  try {
    const s = await growthStatus(cred());
    assert.equal(s.tasks.length, 1);
    assert.equal(s.energy, 42);
    assert.equal(s.streak.days, 7);
    assert.equal("state" in s.travel, true);
  } finally {
    globalThis.fetch = undefined;
  }
});

test("growth: runGrowthTravel 猫猫旅行（派出）", async () => {
  stubFetch([
    ["/activity/growth/buddy/info", (json) => json({ code: 0, data: { buddy: { id: 1 } } })],
    ["/activity/growth/buddy/travel/status", (json) => json({ code: 0, data: { state: "idle" } })],
    ["/activity/growth/buddy/travel/depart", (json) => json({ code: 0, data: {} })],
  ]);
  try {
    const r = await runGrowthTravel(cred());
    assert.equal(r.outcome, "done");
    assert.match(r.message, /派出/u);
  } finally {
    globalThis.fetch = undefined;
  }
});

test("growth: runGrowthStreak 无补签卡时给出提示", async () => {
  stubFetch([
    ["/activity/growth/heatmap", (json) => json({ code: 0, data: { cells: [] } })],
    ["/activity/growth/streak", (json) => json({ code: 0, data: { streak: { days: 3 }, makeup_cards: { balance: 0 }, redemption_status: {} } })],
    ["/activity/growth/lottery/summary", (json) => json({ code: 0, data: { chances: 0 } })],
  ]);
  try {
    const r = await runGrowthStreak(cred());
    assert.equal(r.credit, 0);
  } finally {
    globalThis.fetch = undefined;
  }
});
