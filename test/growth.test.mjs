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

test("growth: runGrowthStreak 昨日漏签且无补签卡时给出提示、不发补签请求", async () => {
  const y = (() => {
    const d = new Date(Date.now() + 8 * 3600 * 1000 - 86400000);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
  })();
  const calls = stubFetch([
    ["/activity/growth/heatmap", (json) => json({ code: 0, data: { cells: [{ date: y, score: 0 }] } })],
    ["/activity/growth/streak", (json) => json({ code: 0, data: { streak: { days: 3 }, makeup_cards: { balance: 0 }, redemption_status: {} } })],
    ["/activity/growth/lottery/summary", (json) => json({ code: 0, data: { chances: 0 } })],
  ]);
  try {
    const r = await runGrowthStreak(cred());
    assert.ok(r.lines.some((l) => /无补签卡/u.test(l)), "必须真的进入漏签分支并提示");
    assert.equal(calls.some((c) => c.url.includes("/makeup-cards/use")), false, "无卡时不能发补签请求");
  } finally {
    globalThis.fetch = undefined;
  }
});

test("growth: runGrowthStreak 兑换 unlocked 档位", async () => {
  const calls = stubFetch([
    ["/activity/growth/heatmap", (json) => json({ code: 0, data: { cells: [] } })],
    ["/activity/growth/streak", (json) => json({ code: 0, data: {
      streak: { days: 7 }, makeup_cards: { balance: 0 },
      redemption_status: { tiers: [{ tier: "7d", status: "unlocked", credit: 20 }] },
    } })],
    ["/activity/growth/redeem", (json) => json({ code: 0, data: { credit: 20 } })],
    ["/activity/growth/lottery/summary", (json) => json({ code: 0, data: { chances: 0 } })],
  ]);
  try {
    const r = await runGrowthStreak(cred());
    assert.equal(calls.some((c) => c.url.includes("/activity/growth/redeem")), true, "unlocked 档位要兑换");
    assert.equal(r.credit, 20);
  } finally {
    globalThis.fetch = undefined;
  }
});

test("growth: 非 JSON 200 不当作业务成功（不出现假「领取成功」）", async () => {
  globalThis.fetch = async () => new Response("<html>WAF</html>", { status: 200 });
  try {
    const reports = await runGrowthTasks(cred()).catch(() => []);
    assert.equal(reports.some((r) => /领取成功/u.test(r.message)), false);
  } finally {
    globalThis.fetch = undefined;
  }
});

test("growth: 扁平 tier_7d_status 也能兑换", async () => {
  const calls = stubFetch([
    ["/activity/growth/heatmap", (json) => json({ code: 0, data: { cells: [] } })],
    ["/activity/growth/streak", (json) => json({ code: 0, data: {
      streak: { days: 7 }, makeup_cards: { balance: 0 },
      redemption_status: { tier_7d_status: "unlocked", tier_14d_status: "locked" },
    } })],
    ["/activity/growth/redeem", (json) => json({ code: 0, data: { credit: 15 } })],
    ["/activity/growth/lottery/summary", (json) => json({ code: 0, data: { chances: 0 } })],
  ]);
  try {
    const r = await runGrowthStreak(cred());
    assert.equal(calls.filter((c) => c.url.includes("/activity/growth/redeem")).length, 1, "只兑换 unlocked 的 7d");
    assert.equal(r.credit, 15);
  } finally {
    globalThis.fetch = undefined;
  }
});

test("growth: 请求头带 CLI UA 与用户身份头", async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: init?.headers });
    return new Response(JSON.stringify({ code: 0, data: { tasks: [] } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await growthStatus(cred({ domain: "www.codebuddy.cn" }));
    const first = calls[0].headers;
    assert.equal(first.Authorization, "Bearer tk");
    assert.match(first["User-Agent"], /CodeBuddy/);
    assert.equal(first["X-User-Id"], "u-123456");
    assert.equal(first["X-Domain"], "www.codebuddy.cn");
  } finally {
    globalThis.fetch = undefined;
  }
});
