/**
 * 状态栏（footer）回归：本次出现的 bug 强化守护。
 *
 * 覆盖：切换模型即时刷新、非 tandem 模型不显示账号段、账号增删/签到后计数与积分刷新、
 * 账号池自动换号后显示正确账号、积分读不到不填 0、异步积分竞态（旧结果不能覆盖新模型）。
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

let agentDir = mkdtempSync(join(tmpdir(), "tandem-status-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const { CheckinScheduler } = await import("../src/core/scheduler.ts");
const { saveAccount, removeAccount, setActive } = await import("../src/core/vault.ts");
const { setRecord, recordKey, beijingDay } = await import("../src/core/state.ts");
const { statusText } = await import("../src/ui/format.ts");

const makeConnector = (id) => ({
  id,
  name: id,
  hosts: [],
  credentialMode: "mirror",
  capabilities: { checkin: true, usage: true },
  discover: async () => ({ ok: true, value: [] }),
  catalog: async () => ({ ok: true, value: [] }),
  checkin: async () => ({ state: "already", message: "ok" }),
  usage: async () => ({ unit: "积分", balance: 100 }),
  wire: { kind: "delegate", api: "openai-completions", baseUrl: () => "", authHeaders: () => ({}) },
});

function harness(options = {}) {
  agentDir = mkdtempSync(join(tmpdir(), "tandem-status-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const connector = makeConnector("wb");
  const statuses = [];
  const scheduler = new CheckinScheduler({
    connectors: [connector], auto: false, quiet: true, recheck: false,
    notify: () => {},
    setStatus: (_key, text) => statuses.push(text),
    ...(options.statusInfo === undefined ? {} : { statusInfo: options.statusInfo }),
  });
  return { connector, statuses, scheduler, last: () => statuses.at(-1) };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("statusText: 非 tandem 模型不带账号段；读不到积分不填 0", () => {
  assert.equal(statusText(2, 2, false), "签到 2/2");
  assert.equal(statusText(2, 2, false, { account: "w****g · 44cb8e" }), "签到 2/2 · w****g · 44cb8e · 积分 读不到", "没传 usage 也明确写读不到，不静默省略");
  assert.equal(statusText(2, 2, false, { account: "w****g · 44cb8e", usage: { unit: "积分", balance: 63990.14 } }),
    "签到 2/2 · w****g · 44cb8e · 积分 63990.14");
  assert.equal(statusText(2, 2, false, { account: "w****g · 44cb8e", usage: { unit: "积分", reason: "上游限流" } }),
    "签到 2/2 · w****g · 44cb8e · 积分 读不到", "读不到 ≠ 0");
  assert.equal(statusText(0, 0, false, { account: "w****g · 44cb8e", usage: { unit: "积分", balance: 0 } }),
    "w****g · 44cb8e · 积分 0", "真实的 0 可以显示");
  assert.equal(statusText(1, 2, true, { account: "a" }), "签到 1/2（进行中） · a · 积分 读不到");
});

test("footer: 非 tandem 模型立即隐藏账号段，切换回 tandem 模型立即重建", async () => {
  const { statuses, scheduler, last } = harness({
    statusInfo: async (model) => model === undefined ? undefined : { account: "A", usage: { unit: "积分", balance: 10 } },
  });
  scheduler.setModel({ id: "m1", provider: "wb" });
  await tick();
  assert.equal(last(), "A · 积分 10", "切换后先立即显示账号段（积分可能随后回填）");
  scheduler.setModel({ id: "gpt", provider: "openai" });
  assert.equal(last(), "", "非 tandem 模型不显示账号/积分");
  scheduler.setModel({ id: "m2", provider: "wb" });
  await tick();
  assert.equal(last(), "A · 积分 10");
  assert.ok(statuses.length >= 3);
});

test("footer: 加号/签到/删号后计数与积分即时刷新", async () => {
  let balance = 100;
  const { connector, scheduler, last } = harness({
    statusInfo: async () => ({ account: "A", usage: { unit: "积分", balance } }),
  });
  scheduler.setModel({ id: "m", provider: "wb" });
  saveAccount(connector.id, { accountId: "a1", label: "A", accessToken: "t", source: "login", extra: {} });
  scheduler.refreshStatus();
  await tick();
  assert.equal(last(), "签到 0/1 · A · 积分 100", "加号后 2/2 不能再卡住");
  setRecord(recordKey(connector.id, "a1"), { day: beijingDay(), state: "already", message: "ok", at: Date.now() });
  balance = 250;
  scheduler.refreshStatus();
  await tick();
  assert.equal(last(), "签到 1/1 · A · 积分 250", "签到后积分也刷新");
  removeAccount(connector.id, "a1");
  scheduler.refreshStatus();
  await tick();
  assert.equal(last(), "A · 积分 250", "签到计数消失但账号段还在");
});

test("footer: 积分查询慢时旧结果不能覆盖新模型的账号段", async () => {
  let resolveFirst;
  let calls = 0;
  const { scheduler, last } = harness({
    statusInfo: async () => {
      calls += 1;
      if (calls === 1) return new Promise((resolve) => { resolveFirst = resolve; });
      return { account: "NEW", usage: { unit: "积分", balance: 7 } };
    },
  });
  scheduler.setModel({ id: "m1", provider: "wb" });
  scheduler.setModel({ id: "m2", provider: "wb" });
  await tick();
  assert.equal(last(), "NEW · 积分 7");
  resolveFirst?.({ account: "STALE" });
  await tick();
  assert.equal(last(), "NEW · 积分 7", "世代号挡住旧积分结果");
});

test("footer: statusInfo 抛错不弹通知、不炸状态栏", async () => {
  const { scheduler, statuses, last } = harness({
    statusInfo: async () => { throw new Error("boom"); },
  });
  scheduler.setModel({ id: "m", provider: "wb" });
  await tick();
  assert.equal(last(), "");
  assert.equal(statuses.length >= 1, true);
  assert.ok(statuses.length >= 1);
});

test("footer: 账号池切号后账号段跟着 active 指针走", async () => {
  const accounts = { a1: "A", a2: "B" };
  let active = "a1";
  const { connector, scheduler, last } = harness({
    statusInfo: async () => ({ account: accounts[active] ?? "?", usage: { unit: "积分", balance: 5 } }),
  });
  saveAccount(connector.id, { accountId: "a1", label: "A", accessToken: "t", source: "login", extra: {} });
  saveAccount(connector.id, { accountId: "a2", label: "B", accessToken: "t", source: "login", extra: {} });
  scheduler.setModel({ id: "m", provider: "wb" });
  await tick();
  assert.equal(last(), "签到 0/2 · A · 积分 5");
  setActive(connector.id, "a2");
  active = "a2";
  scheduler.refreshStatus();
  await tick();
  assert.equal(last(), "签到 0/2 · B · 积分 5", "use/share/自动换号后 active 变了要刷新");
});

test("footer: session_shutdown 清空账号段并让在途积分查询失效", async () => {
  let resolveSlow;
  let calls = 0;
  const { connector, scheduler, last } = harness({
    statusInfo: async () => {
      calls += 1;
      if (calls === 1) return new Promise((resolve) => { resolveSlow = resolve; });
      return { account: "AFTER", usage: { unit: "积分", balance: 1 } };
    },
  });
  saveAccount(connector.id, { accountId: "s1", label: "A", accessToken: "t", source: "login", extra: {} });
  scheduler.setModel({ id: "m", provider: "wb" });
  scheduler.stop();
  assert.equal(last(), "签到 0/1", "shutdown 后签到段保留、账号与积分段清空");
  resolveSlow?.({ account: "STALE" });
  await tick();
  assert.equal(last(), "签到 0/1", "shutdown 后的旧积分结果不能复活");
});

test("footer: session_start 的 start() 不能清掉刚设的模型", async () => {
  const { connector, scheduler, last } = harness({
    statusInfo: async () => ({ account: "A", usage: { unit: "积分", balance: 9 } }),
  });
  saveAccount(connector.id, { accountId: "s2", label: "A", accessToken: "t", source: "login", extra: {} });
  // 用 auto:true 的 scheduler 才能走 start()
  const statuses = [];
  const { CheckinScheduler } = await import("../src/core/scheduler.ts");
  const s = new CheckinScheduler({
    connectors: [connector], auto: true, quiet: true, recheck: false,
    notify: () => {}, setStatus: (_k, t) => statuses.push(t),
    statusInfo: async () => ({ account: "A", usage: { unit: "积分", balance: 9 } }),
  });
  s.setModel({ id: "m", provider: "wb" });
  s.start();
  await tick();
  assert.match(statuses.at(-1) ?? "", /A · 积分 9/, "start() 的批次回收不能清掉账号段");
  s.stop();
});
