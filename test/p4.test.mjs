import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "tandem-p4-"));

const { rankPool, pickAccount, cooledOutcome, scoreMember, autoSwitchWorthwhile } = await import("../src/core/failover.ts");
const { recordPoolOutcome } = await import("../src/core/credentials.ts");
const { getPref } = await import("../src/core/state.ts");

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

test("failover: 打分（余额 / 快过期 / 结论）", () => {
  const members = [
    { accountId: "a", balance: 1000, outcome: "ok", outcomeAt: NOW },
    { accountId: "b", balance: 100 },
    { accountId: "c", balance: 500, outcome: "rate_limited", outcomeAt: NOW },
    { accountId: "d", balance: 50, expiresAtMs: NOW + DAY / 2 },
    { accountId: "e", balance: 999, outcome: "auth", outcomeAt: NOW },
  ];
  const ranked = rankPool(members, NOW);
  assert.equal(ranked[0].accountId, "a", "余额多且结论 ok 排第一");
  assert.equal(ranked[ranked.length - 1].accountId, "e", "凭据失效排最后");
  const d = ranked.find((r) => r.accountId === "d");
  assert.ok(d.score > scoreMember({ accountId: "x", balance: 50 }, NOW, 1000).score, "快过期加成生效");

  // 未知 ≠ 劣等：未测过仍是候选
  assert.ok(rankPool([{ accountId: "x" }], NOW)[0].score > 0);
  assert.equal(autoSwitchWorthwhile([{ accountId: "a" }]), false);
  assert.equal(autoSwitchWorthwhile([{ accountId: "a" }, { accountId: "b" }]), true);
});

test("failover: 冷却窗口（限流只是暂时出池）", () => {
  assert.equal(cooledOutcome({ accountId: "a", outcome: "rate_limited", outcomeAt: NOW }, NOW), "rate_limited");
  assert.equal(cooledOutcome({ accountId: "a", outcome: "rate_limited", outcomeAt: NOW - 6 * 60_000 }, NOW), "unknown", "5 分钟后恢复");
  assert.equal(cooledOutcome({ accountId: "a", outcome: "model_busy", outcomeAt: NOW - 2 * 60_000 }, NOW), "unknown", "1 分钟后恢复");
  assert.equal(cooledOutcome({ accountId: "a", outcome: "quota", outcomeAt: NOW }, NOW), "quota");
  assert.equal(cooledOutcome({ accountId: "a", outcome: "auth", outcomeAt: NOW - DAY }, NOW), "auth", "凭据失效无冷却");
});

test("failover: 换号排除已试过的账号、auth 永不被选中", () => {
  const members = [
    { accountId: "a", outcome: "auth", outcomeAt: NOW, balance: 9999 },
    { accountId: "b", balance: 500 },
    { accountId: "c", balance: 100 },
  ];
  assert.equal(pickAccount(members, [], NOW)?.accountId, "b");
  assert.equal(pickAccount(members, ["b"], NOW)?.accountId, "c", "换号时排除当前号");
  assert.equal(pickAccount(members, ["b", "c"], NOW), undefined);
});

test("credentials: 结论落盘供打分读取", () => {
  recordPoolOutcome("workbuddy", "acc1", "rate_limited");
  const map = getPref("pool.outcomes");
  assert.equal(map["workbuddy:acc1"].outcome, "rate_limited");
  assert.ok(map["workbuddy:acc1"].at > 0);
  recordPoolOutcome("workbuddy", "acc1", "ok");
  assert.equal(getPref("pool.outcomes")["workbuddy:acc1"].outcome, "ok");
});

test("cli: 无头入口 status / doctor / checkin --all 可执行", () => {
  const cli = join(process.cwd(), "bin", "tandem.mjs");
  const run = (...args) => execFileSync(process.execPath, ["--experimental-strip-types", cli, ...args], {
    encoding: "utf8", timeout: 60_000, env: { ...process.env },
  });
  assert.match(run("status"), /tandem · 平台总览/u);
  assert.equal(run("status").trim(), "tandem · 平台总览", "无账号时总览只留 header，不列未登录平台");
  assert.match(run("doctor"), /tandem · 体检/u);
  assert.match(run("checkin", "--all"), /自动签到：0 成功 \/ 0 个账号|没有可签到的账号/u);
  assert.match(run("help"), /用法/u);
});

test("cli: 未知平台/子命令退出码为 2", () => {
  const cli = join(process.cwd(), "bin", "tandem.mjs");
  const run = (...args) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, ["--experimental-strip-types", cli, ...args], { encoding: "utf8", timeout: 60_000 }) };
    } catch (error) {
      return { code: error.status, out: String(error.stderr ?? "") + String(error.stdout ?? "") };
    }
  };
  assert.equal(run("checkin", "nope").code, 2);
  assert.equal(run("bogus").code, 2);
});

test("failover: 同类型模型优先，无匹配再按打分", () => {
  const members = [
    // 打分最高，但目录里没有当前模型
    { accountId: "rich", balance: 9999, outcome: "ok", outcomeAt: NOW, modelIds: ["glm-5.3", "claude-opus"] },
    // 打分较低，但有当前模型
    { accountId: "same", balance: 10, outcome: "unknown", modelIds: ["deepseek-4.1", "glm-5.3"] },
    // 也有当前模型，但结论是限流
    { accountId: "same-limited", balance: 500, outcome: "rate_limited", outcomeAt: NOW, modelIds: ["deepseek-4.1"] },
  ];
  const ranked = rankPool(members, NOW, "deepseek-4.1");
  assert.equal(ranked[0].accountId, "same", "命中同模型的账号整体排前");
  assert.equal(ranked[0].modelMatch, true);
  assert.match(ranked[0].reason, /同模型可用/u);
  assert.equal(ranked[1].accountId, "same-limited", "同模型内部仍按打分排序");
  assert.equal(ranked[2].accountId, "rich", "不命中的按原有打分排最后");
  assert.equal(ranked[2].modelMatch, false);

  // 换号时排除当前号，仍优先同模型
  assert.equal(pickAccount(members, ["same"], NOW, "deepseek-4.1")?.accountId, "same-limited");
  // 没有任何账号有当前模型 → 完全退回打分
  assert.equal(pickAccount(members, [], NOW, "unknown-model")?.accountId, "rich");
  // 没记录当前模型 → 也退回打分（不猜）
  assert.equal(pickAccount(members, [], NOW)?.accountId, "rich");
  // modelIds 未知按不匹配处理
  const unknown = [{ accountId: "x", balance: 10 }, { accountId: "y", balance: 9999 }];
  assert.equal(rankPool(unknown, NOW, "m")[0].accountId, "y");
});

test("scheduler: 有任务的批次开始/结束状态栏与 running 正确收尾", async () => {
  const { CheckinScheduler } = await import("../src/core/scheduler.ts");
  const { saveAccount } = await import("../src/core/vault.ts");
  const { getRecord, setRecord, recordKey, beijingDay } = await import("../src/core/state.ts");

  // 用假 connector 造一个真正有待签账号的批次，确保走到 try/finally/report
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fake = {
    id: "sched-fake", name: "Fake", hosts: [], credentialMode: "mirror",
    capabilities: { checkin: true },
    discover: async () => ({ ok: true, value: [] }),
    catalog: async () => ({ ok: true, value: [] }),
    checkin: async () => { calls += 1; await gate; return { state: "claimed", message: "签到成功" }; },
    wire: { kind: "delegate", api: "openai-completions", baseUrl: () => "", authHeaders: () => ({}) },
  };
  saveAccount(fake.id, { accountId: "s2", label: "B", accessToken: "t", source: "login", extra: {} });

  const statuses = [];
  const notifications = [];
  const scheduler = new CheckinScheduler({
    connectors: [fake], auto: false, quiet: true, recheck: false,
    notify: (m) => notifications.push(m),
    setStatus: (_key, text) => statuses.push(text),
  });
  const run = scheduler.runOnce();
  // 批次已开始：running=true 且状态栏带「进行中」
  assert.equal(scheduler.state.running, true);
  assert.equal(String(statuses.at(-1)).includes("进行中"), true, `批次开始应显示进行中: ${statuses.at(-1)}`);
  release();
  await run;
  assert.equal(calls, 1, "恰好一次签到");
  assert.equal(scheduler.state.running, false);
  assert.equal(scheduler.state.pending, 0);
  assert.equal(String(statuses.at(-1)).includes("进行中"), false, `状态栏残留进行中: ${statuses.at(-1)}`);
  assert.match(String(statuses.at(-1)), /签到 1\/1/u);
  // 今日记录已落盘：再跑一次不会重复签到
  assert.equal(getRecord(recordKey(fake.id, "s2"))?.state, "claimed");
  await scheduler.runOnce();
  assert.equal(calls, 1, "幂等：第二次不请求上游");
  void setRecord; void beijingDay;
});

test("scheduler: 取消与旧世代不残留进行中、不通知", async () => {
  const { CheckinScheduler } = await import("../src/core/scheduler.ts");
  const { saveAccount } = await import("../src/core/vault.ts");
  const { setRecord, recordKey } = await import("../src/core/state.ts");

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fake = {
    id: "sched-cancel", name: "Fake2", hosts: [], credentialMode: "mirror",
    capabilities: { checkin: true },
    discover: async () => ({ ok: true, value: [] }),
    catalog: async () => ({ ok: true, value: [] }),
    checkin: async () => { await gate; return { state: "claimed", message: "ok" }; },
    wire: { kind: "delegate", api: "openai-completions", baseUrl: () => "", authHeaders: () => ({}) },
  };
  saveAccount(fake.id, { accountId: "s3", label: "C", accessToken: "t", source: "login", extra: {} });
  const statuses = [];
  const notifications = [];
  const scheduler = new CheckinScheduler({
    connectors: [fake], auto: false, quiet: true, recheck: false,
    notify: (m) => notifications.push(m),
    setStatus: (_key, text) => statuses.push(text),
  });
  const run = scheduler.runOnce();
  assert.equal(scheduler.state.running, true);
  scheduler.stop();
  release();
  await run;
  assert.equal(notifications.length, 0, "旧世代不应发通知");
  assert.equal(String(statuses.at(-1)).includes("进行中"), false, `取消后残留进行中: ${statuses.at(-1)}`);
  void setRecord; void recordKey;
});

test("format: 批次汇总口径（新签/已签/无活动/失败）", async () => {
  const fmt = await import("../src/ui/format.ts");
  const outcomes = [
    { state: "claimed", gained: 100, message: "ok" },
    { state: "already", message: "ok" },
    { state: "unavailable", reason: "无活动" },
    { state: "failed", reason: "超时", retryable: true },
  ];
  assert.equal(fmt.autoCheckinSummary(outcomes), "本次 1 新签 · 1 已签 · 1 无活动 · 1 失败");
  assert.equal(fmt.statusCountText(2, 3), "签到 2/3", "汇总用计数不带进行中后缀");
  assert.equal(fmt.statusText(2, 3, false), "签到 2/3");
  assert.equal(fmt.statusText(2, 3, true), "签到 2/3（进行中）");
});

test("scheduler: 加号/签到后 refreshStatus 让 footer 跟上账号数", async () => {
  const { CheckinScheduler } = await import("../src/core/scheduler.ts");
  const { saveAccount, removeAccount } = await import("../src/core/vault.ts");
  const { setRecord, recordKey, beijingDay } = await import("../src/core/state.ts");
  const fake = {
    id: "sched-refresh", name: "Fake3", hosts: [], credentialMode: "mirror",
    capabilities: { checkin: true },
    discover: async () => ({ ok: true, value: [] }),
    catalog: async () => ({ ok: true, value: [] }),
    checkin: async () => ({ state: "already", message: "ok" }),
    wire: { kind: "delegate", api: "openai-completions", baseUrl: () => "", authHeaders: () => ({}) },
  };
  const statuses = [];
  const scheduler = new CheckinScheduler({
    connectors: [fake], auto: false, quiet: true, recheck: false,
    notify: () => {}, setStatus: (_k, t) => statuses.push(t),
  });
  saveAccount(fake.id, { accountId: "r1", label: "R1", accessToken: "t", source: "login", extra: {} });
  scheduler.refreshStatus();
  assert.equal(statuses.at(-1), "签到 0/1", "新加账号后 footer 应显示 0/1");
  setRecord(recordKey(fake.id, "r1"), { day: beijingDay(), state: "already", message: "ok", at: Date.now() });
  scheduler.refreshStatus();
  assert.equal(statuses.at(-1), "签到 1/1", "签到记录落盘后 footer 应显示 1/1");
  removeAccount(fake.id, "r1");
  scheduler.refreshStatus();
  assert.equal(statuses.at(-1), "", "删完账号后不占状态栏");
});

test("checkin: 401 类终态失败当天不再自动重试、通知只发一次", async () => {
  const { isTerminalFailure, checkinAccount } = await import("../src/core/checkin.ts");
  const { CheckinScheduler } = await import("../src/core/scheduler.ts");
  const { saveAccount } = await import("../src/core/vault.ts");
  const { setRecord, recordKey, beijingDay, getPref } = await import("../src/core/state.ts");
  const authFailure = { state: "failed", reason: "签到状态查询失败（http 401）：登录态失效", retryable: false };
  assert.equal(isTerminalFailure(authFailure), true);
  assert.equal(isTerminalFailure({ state: "failed", reason: "网络错误", retryable: true }), false);
  assert.equal(isTerminalFailure({ state: "claimed", message: "ok" }), false);

  let calls = 0;
  const connector = {
    id: "terminal", name: "Terminal", hosts: [], credentialMode: "mirror",
    capabilities: { checkin: true },
    checkin: async () => { calls += 1; return authFailure; },
    wire: { api: "openai-completions", baseUrl: () => "", authHeaders: () => ({}) },
  };
  saveAccount(connector.id, { accountId: "t1", label: "A", accessToken: "t", source: "login", extra: {} });
  const first = await checkinAccount(connector, { accountId: "t1", label: "A", accessToken: "t", source: "login", extra: {} });
  assert.equal(first.state, "failed");
  assert.equal(calls, 1);
  // 第二次自动签到不再请求上游
  assert.equal((await checkinAccount(connector, { accountId: "t1", label: "A", accessToken: "t", source: "login", extra: {} })).state, "failed");
  assert.equal(calls, 1, "终态失败当天不再重打接口");
  // 显式命令可强制重试
  assert.equal((await checkinAccount(connector, { accountId: "t1", label: "A", accessToken: "t", source: "login", extra: {} }, undefined, { force: true })).state, "failed");
  assert.equal(calls, 2, "force 显式重试");
  assert.equal(getPref("checkin.notifiedFailures"), undefined);

  const notices = [];
  const scheduler = new CheckinScheduler({
    connectors: [connector], auto: false, quiet: false, recheck: false,
    notify: (text) => notices.push(text), setStatus: () => {},
  });
  // 相同失败连跑两批：第一批发警告，第二批不再发
  // 带 terminal 的当天记录：调度器必须跳过，既不发通知也不重打接口
  setRecord(recordKey(connector.id, "t1"), { day: beijingDay(), state: "failed", message: authFailure.reason, at: Date.now(), terminal: true });
  const callsBefore = calls;
  await scheduler.runOnce();
  await scheduler.runOnce();
  assert.equal(notices.length, 0, "终态失败不该再发通知");
  assert.equal(calls, callsBefore, "调度器路径上终态失败不再重打接口");
});

test("checkin: 同因重复失败通知去重（非终态）", async () => {
  const { CheckinScheduler } = await import("../src/core/scheduler.ts");
  const { saveAccount } = await import("../src/core/vault.ts");
  const { setRecord, recordKey, beijingDay } = await import("../src/core/state.ts");
  let calls = 0;
  const connector = {
    id: "dedup", name: "Dedup", hosts: [], credentialMode: "mirror",
    capabilities: { checkin: true },
    checkin: async () => { calls += 1; return { state: "failed", reason: "网络错误", retryable: true }; },
    wire: { api: "openai-completions", baseUrl: () => "", authHeaders: () => ({}) },
  };
  saveAccount(connector.id, { accountId: "d1", label: "A", accessToken: "t", source: "login", extra: {} });
  const notices = [];
  const scheduler = new CheckinScheduler({
    connectors: [connector], auto: false, quiet: false, recheck: false,
    notify: (text) => notices.push(text), setStatus: () => {},
  });
  setRecord(recordKey(connector.id, "d1"), { day: beijingDay(), state: "failed", message: "网络错误", at: Date.now() });
  await scheduler.runOnce();
  await scheduler.runOnce();
  assert.equal(calls, 2, "非终态失败仍允许重试");
  assert.equal(notices.length, 1, "但同一原因只通知一次");
});

test("scheduler: 企业账号不发起签到、不计入签到数量", async () => {
  const { CheckinScheduler } = await import("../src/core/scheduler.ts");
  const { saveAccount } = await import("../src/core/vault.ts");
  const { setRecord, recordKey, beijingDay } = await import("../src/core/state.ts");
  let calls = 0;
  const connector = {
    id: "ent", name: "Ent", hosts: [], credentialMode: "mirror",
    capabilities: { checkin: true },
    checkinEligible: (cred) => !cred.extra.enterpriseId,
    checkin: async () => { calls += 1; return { state: "claimed", message: "ok" }; },
    wire: { api: "openai-completions", baseUrl: () => "", authHeaders: () => ({}) },
  };
  // 一个企业号、一个个人号
  saveAccount(connector.id, { accountId: "ent1", label: "E", accessToken: "t", source: "login", extra: { enterpriseId: "ent-1" } });
  saveAccount(connector.id, { accountId: "per1", label: "P", accessToken: "t", source: "login", extra: {} });
  const statuses = [];
  const scheduler = new CheckinScheduler({
    connectors: [connector], auto: false, quiet: true, recheck: false,
    notify: () => {}, setStatus: (_k, t) => statuses.push(t),
  });
  await scheduler.runOnce();
  assert.equal(calls, 1, "只签个人号，企业号不发请求");
  assert.equal(scheduler.summary(), "签到 1/1", "总账只数个人号");
  // 给个人号补记录后，企业号仍不影响 done
  setRecord(recordKey(connector.id, "per1"), { day: beijingDay(), state: "claimed", message: "ok", at: Date.now() });
  assert.equal(scheduler.summary(), "签到 1/1");
  assert.equal(calls, 1);
});

test("cli: 企业账号在 status 标注且不参与 checkin", () => {
  const cli = join(process.cwd(), "bin", "tandem.mjs");
  const dir = mkdtempSync(join(tmpdir(), "tandem-cli-ent-"));
  mkdirSync(join(dir, "tandem"), { recursive: true });
  writeFileSync(join(dir, "tandem", "credentials.json"), JSON.stringify({
    version: 1,
    platforms: {
      workbuddy: {
        active: "entacc123",
        accounts: {
          entacc123: { accountId: "entacc123", label: "Ent", accessToken: "t", source: "login", extra: { enterpriseId: "ent-1" } },
        },
      },
    },
  }));
  const run = (...args) => execFileSync(process.execPath, ["--experimental-strip-types", cli, ...args], {
    encoding: "utf8", timeout: 60_000, env: { ...process.env, PI_CODING_AGENT_DIR: dir },
  });
  assert.match(run("status"), /企业账号/u, "CLI status 必须标注企业账号");
  assert.match(run("checkin", "--all"), /没有可签到的账号/u, "企业账号不发签到请求");
});

test("failover: 同模型加成不能把 auth 账号选回来", () => {
  const members = [
    { accountId: "dead", outcome: "auth", outcomeAt: NOW, modelIds: ["m1"] },
    { accountId: "live", outcome: "unknown", modelIds: ["m2"] },
  ];
  // auth 是 -1000 分，同模型 +1000 后恰好 0 分；只看分数会把它选回来（实测反复 401）
  assert.equal(pickAccount(members, [], NOW, "m1")?.accountId, "live");
  assert.equal(rankPool(members, NOW, "m1").find((entry) => entry.accountId === "dead").eligible, false);
  assert.equal(rankPool(members, NOW, "m1").find((entry) => entry.accountId === "live").eligible, true);
});
