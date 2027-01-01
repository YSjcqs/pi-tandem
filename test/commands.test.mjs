/**
 * `/tandem` 命令组合与边界回归。
 *
 * 本次出现的 bug 强化：import trae 不再清掉已有账号（0.1.4 回归）、
 * login trae / login minimax 明确拒绝平台内登录、import 无账号/无平台、
 * use 无账号、checkin 组合、share 边界、能力矩阵（谁支持 login/import/多账号）。
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "tandem-cmd-"));

const { CONNECTORS, connectorIds, findConnector } = await import("../src/core/registry.ts");
const { registerTandemCommand } = await import("../src/ui/commands.ts");
const { CheckinScheduler } = await import("../src/core/scheduler.ts");
const { listAccounts, saveAccount, activeAccountId } = await import("../src/core/vault.ts");
const { argumentCompletions, SUBCOMMANDS } = await import("../src/ui/completions.ts");
const { readAccountCatalog, readCatalogUnion } = await import("../src/core/catalog-cache.ts");

// 命令测试绝不发真实业务请求：签到/目录/积分一律拦成失败，只验命令路径与文案
globalThis.fetch = async () => new Response(JSON.stringify({ code: 500, msg: "stubbed" }), {
  status: 500, headers: { "content-type": "application/json" },
});

function fakePi() {
  const registered = {};
  return {
    pi: {
      registerCommand(name, options) { registered[name] = options; },
      registerProvider() {},
      on() {},
      exec: async () => ({}),
    },
    registered,
  };
}

function fakeCtx() {
  const notices = [];
  const statuses = [];
  return {
    ctx: {
      hasUI: true,
      signal: undefined,
      ui: {
        notify: (text, type) => notices.push({ text, type }),
        setStatus: (key, text) => statuses.push({ key, text }),
        select: async () => undefined,
        confirm: async () => false,
      },
    },
    notices,
    statuses,
    lastNotice: () => notices.at(-1),
  };
}

function deps() {
  const statuses = [];
  const scheduler = new CheckinScheduler({
    connectors: [], auto: false, quiet: true, recheck: false,
    notify: () => {}, setStatus: (_key, text) => statuses.push(text),
  });
  return { scheduler, ensureProvider: () => {}, syncCatalog: async () => {}, statuses };
}

async function run(args) {
  const { pi, registered } = fakePi();
  const d = deps();
  registerTandemCommand(pi, d);
  const c = fakeCtx();
  await registered.tandem.handler(args, c.ctx);
  return { ...c, ...d };
}

test("能力矩阵：每个平台的登录/导入/多账号/共享轮换组合唯一", () => {
  assert.deepEqual(connectorIds(), ["workbuddy", "workbuddy-global", "minimax-code", "trae"]);
  const matrix = Object.fromEntries(CONNECTORS.map((c) => [c.id, {
    login: c.capabilities.login === true,
    loginMethod: c.login !== undefined,
    discover: c.capabilities.discover === true,
    multi: c.capabilities.multiAccount === true,
    share: c.capabilities.shareRotation === true,
  }]));
  assert.deepEqual(matrix["workbuddy"], { login: true, loginMethod: true, discover: true, multi: true, share: false });
  assert.deepEqual(matrix["workbuddy-global"], { login: true, loginMethod: true, discover: true, multi: true, share: false });
  assert.deepEqual(matrix["trae"], { login: false, loginMethod: false, discover: true, multi: true, share: false }, "Trae 只能 import，且是多账号");
  assert.deepEqual(matrix["minimax-code"], { login: false, loginMethod: false, discover: true, multi: false, share: true }, "MiniMax 只能 import，单账号 + 共享轮换");
  for (const [id, cap] of Object.entries(matrix)) {
    assert.equal(cap.login, cap.loginMethod, `${id} 的 login 能力声明必须与 login() 实现同源`);
  }
});

test("login trae / login minimax：明确拒绝平台内登录，不写 vault、不注册 provider", async () => {
  for (const id of ["trae", "minimax", "minimax-code"]) {
    const r = await run(`login ${id}`);
    assert.match(r.lastNotice().text, /不支持平台内登录/u, `${id} 应拒绝平台内登录`);
    assert.equal(r.lastNotice().type, "warning");
    assert.equal(listAccounts(findConnector(id).id).length, 0);
  }
});

test("login 无平台 / 未知平台 / 大小写与前缀解析", async () => {
  let r = await run("login");
  assert.match(r.lastNotice().text, /请指定平台/u);
  r = await run("login nope");
  assert.match(r.lastNotice().text, /未知平台/u);
  assert.equal(findConnector("WORKBUDDY").id, "workbuddy", "平台 id 大小写不敏感");
  assert.equal(findConnector("minimax").id, "minimax-code", "唯一前缀可解析");
});

function withDiscover(connector, value, fn) {
  const original = connector.discover;
  connector.discover = async () => ({ ok: true, value });
  return fn().finally(() => { connector.discover = original; });
}
const cred = (accountId, label) => ({ accountId, label, accessToken: "t", source: "import", extra: {} });

test("import trae：多账号不清空已有账号，新账号追加并激活", async () => {
  const trae = findConnector("trae");
  saveAccount(trae.id, cred("old1", "Old"));
  await withDiscover(trae, [cred("new1", "New")], async () => {
    const r = await run("import trae");
    assert.match(r.lastNotice().text, /已导入/u);
    assert.deepEqual(listAccounts(trae.id).map((a) => a.accountId).sort(), ["new1", "old1"],
      "多账号平台：已有账号保留、新账号追加（0.1.4 回归）");
    assert.equal(activeAccountId(trae.id), "new1", "第一个导入的账号被激活");
  });
});

test("import minimax：单账号平台，重新导入时替换旧槽位（组合边界）", async () => {
  const mm = findConnector("minimax");
  saveAccount(mm.id, cred("oldmm", "Old"));
  await withDiscover(mm, [cred("newmm", "New")], async () => {
    const r = await run("import minimax");
    assert.ok(r.notices.some((n) => /已导入/u.test(n.text)), "导入成功必须可见");
    assert.deepEqual(listAccounts(mm.id).map((a) => a.accountId), ["newmm"], "单账号平台旧槽位被替换");
    assert.equal(activeAccountId(mm.id), "newmm");
  });
});

test("use 边界：无平台 / 无账号 / 未知账号", async () => {
  let r = await run("use");
  assert.match(r.lastNotice().text, /请指定平台/u);
  const trae = findConnector("trae");
  saveAccount(trae.id, { accountId: "abc123", label: "A", accessToken: "t", source: "import", extra: {} });
  r = await run("use trae unknown");
  assert.match(r.lastNotice().text, /找不到账号/u);
  r = await run("use workbuddy-global");
  assert.match(r.lastNotice().text, /还没有账号/u, "没建号的平台给还没有账号");
});

test("checkin 组合：--all / 无参 / 未知平台，且不崩", async () => {
  for (const args of ["checkin --all", "checkin", "checkin nope"]) {
    const r = await run(args);
    assert.ok(r.lastNotice() !== undefined, `${args} 必须有可见反馈`);
  }
});

test("share / key / logout / models 边界：不支持的操作有明确文案", async () => {
  let r = await run("share trae on");
  assert.match(r.lastNotice().text, /不支持共享 token 轮换/u);
  r = await run("share minimax wrong");
  assert.match(r.lastNotice().text, /用法/u);
  r = await run("key trae");
  assert.match(r.lastNotice().text, /用法/u);
  r = await run("logout workbuddy-global");
  assert.match(r.lastNotice().text, /找不到要移除的账号/u);
  r = await run("models trae");
  assert.match(r.lastNotice().text, /还没有账号|目录|失败/u);
});

test("models: 各账号目录取并集，空目录/异常不抹掉该账号已有快照", async () => {
  const trae = findConnector("trae");
  const entry = (id) => ({
    id, name: id, contextWindow: 1000, maxTokens: 100, input: ["text"], reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  saveAccount(trae.id, { ...cred("mm1", "A"), accountId: "mm1" });
  saveAccount(trae.id, { ...cred("mm2", "B"), accountId: "mm2" }, { activate: false });
  const original = trae.catalog;
  try {
    trae.catalog = async (c) => ({ ok: true, value: c.accountId === "mm1" ? [entry("model-a")] : [] });
    let r = await run("models trae");
    assert.match(r.lastNotice().text, /1 个模型/u, "并集里只算成功返回的账号");
    assert.match(r.lastNotice().text, /model-a/u);
    assert.equal(readAccountCatalog(trae.id, "mm1").length, 1);
    assert.equal(readAccountCatalog(trae.id, "mm2").length, 0, "空目录不写快照");

    // 该账号后续返回空/抛异常：不能把它已有的快照抹掉
    trae.catalog = async () => ({ ok: true, value: [] });
    r = await run("models trae");
    assert.equal(r.lastNotice().type, "error");
    assert.equal(readAccountCatalog(trae.id, "mm1").length, 1, "空目录不能清空已有快照");

    trae.catalog = async (c) => {
      if (c.accountId === "mm1") throw new Error("boom");
      return { ok: true, value: [entry("model-b")] };
    };
    r = await run("models trae");
    assert.match(r.lastNotice().text, /model-b/u, "单个账号抛异常不影响其它账号");
    assert.equal(readAccountCatalog(trae.id, "mm1").length, 1, "异常不能清空已有快照");
    assert.deepEqual(readCatalogUnion(trae.id, ["mm1", "mm2"]).map((e) => e.id), ["model-a", "model-b"]);
  } finally {
    trae.catalog = original;
    const { removeAccount } = await import("../src/core/vault.ts");
    removeAccount(trae.id, "mm1");
    removeAccount(trae.id, "mm2");
    const { writeAccountCatalog } = await import("../src/core/catalog-cache.ts");
    writeAccountCatalog(trae.id, "mm1", []);
    writeAccountCatalog(trae.id, "mm2", []);
  }
});

test("补全：所有子命令与关键组合都给完整参数文本", async () => {
  assert.deepEqual(argumentCompletions("").map((i) => i.label), [...SUBCOMMANDS]);
  assert.ok(argumentCompletions("import ").some((i) => i.value === "import trae"));
  assert.ok(argumentCompletions("login ").some((i) => i.value === "login workbuddy"));
  assert.ok(argumentCompletions("checkin ").some((i) => i.value === "checkin --all"));
  assert.ok(argumentCompletions("share minimax-code ").some((i) => i.value === "share minimax-code on"));
  assert.equal(argumentCompletions("key ").some((i) => i.value === "key trae"), false, "key 只给 workbuddy 系");
});

test("use / logout 共用解析：支持 accountId 前缀与标签，歧义前缀拒绝", async () => {
  const trae = findConnector("trae");
  saveAccount(trae.id, cred("abc123", "A"));
  let r = await run("use trae abc");
  assert.match(r.lastNotice().text, /已切换/u, "前缀可解析");
  r = await run("use trae A");
  assert.match(r.lastNotice().text, /已切换/u, "标签可解析");
  // 与 status 显示口径一致：前 6 位就能 logout
  r = await run("logout trae abc");
  assert.match(r.lastNotice().text, /已从 tandem 移除/u, "logout 支持唯一前缀");
  assert.match(r.lastNotice().text, /abc123/u, "成功文案要带账号 id，便于确认删了哪个");
  assert.equal(listAccounts(trae.id).some((a) => a.accountId === "abc123"), false);
  // 歧义前缀不能乱删
  saveAccount(trae.id, cred("abc999", "B"));
  saveAccount(trae.id, cred("abc888", "C"));
  const before = listAccounts(trae.id).length;
  r = await run("logout trae abc");
  assert.match(r.lastNotice().text, /找不到要移除的账号/u, "多个匹配时不猜");
  assert.equal(listAccounts(trae.id).length, before, "歧义时一个都不能删");
  r = await run("logout trae B");
  assert.match(r.lastNotice().text, /已从 tandem 移除/u, "标签也能删");
  assert.equal(listAccounts(trae.id).length, before - 1);
});

test("checkin 未知平台：不能当成「没有可签到的账号」蒙混过关", async () => {
  const r = await run("checkin nope");
  assert.match(r.lastNotice().text, /未知平台/u, "未知平台要明确报错，不是静默当成零账号");
});

test("status 总览：只列有账号的平台", async () => {
  const wb = findConnector("workbuddy");
  const global = findConnector("workbuddy-global");
  saveAccount(wb.id, cred("statusonly01", "Solo"));
  const r = await run("status");
  const text = r.notices.map((n) => n.text).join("\n");
  assert.match(text, /tandem · 平台总览/u);
  assert.match(text, /WorkBuddy \(CN\)/u, "已登录平台必须出现");
  assert.match(text, /S\*\*o/u, "账号行必须出现");
  assert.doesNotMatch(text, new RegExp(global.name.replace(/[()]/g, "\\$&"), "u"), "未登录平台不显示");
  assert.doesNotMatch(text, /未登录（/u);
  assert.ok(text.split("\n").length >= 2, "不能只剩一个 header");
});

test("补全：use / logout 的账号位只给前 6 位，不需要完整 accountId", async () => {
  const trae = findConnector("trae");
  saveAccount(trae.id, cred("abcdef1234567890", "Alice"));
  const items = argumentCompletions("logout trae ");
  assert.ok(items !== null);
  assert.ok(items.some((i) => i.value === "logout trae abcdef"));
  assert.equal(items.some((i) => i.value === "logout trae abcdef1234567890"), false, "不暴露完整 id");
  assert.ok(items.some((i) => /A\*\*\*e/u.test(i.label)), "label 用掩码显示名");
  const useItems = argumentCompletions("use trae ");
  assert.ok(useItems !== null && useItems.some((i) => i.value === "use trae abcdef"));
});

test("use / logout 也接受 status 显示的掩码标签名", async () => {
  const trae = findConnector("trae");
  saveAccount(trae.id, cred("mask1234567890", "ZebraUnique"));
  const { maskLabel } = await import("../src/core/secrets.ts");
  const masked = maskLabel("ZebraUnique");
  let r = await run(`use trae ${masked}`);
  assert.match(r.lastNotice().text, /已切换/u, `应能解析掩码标签 ${masked}`);
  const { displayLabel } = await import("../src/core/secrets.ts");
  const shown = displayLabel("ZebraUnique", "mask1234567890");
  r = await run(`logout trae ${shown}`);
  assert.match(r.lastNotice().text, /已从 tandem 移除/u, `应能解析含空格的完整显示名 ${shown}`);
  assert.equal(listAccounts(trae.id).some((a) => a.accountId === "mask1234567890"), false);
});

test("growth: 非 workbuddy 平台无成长体系；企业账号跳过", async () => {
  // 非 workbuddy 平台
  let r = await run("growth minimax");
  assert.match(r.lastNotice().text, /没有个人成长体系/u);
  // workbuddy 企业账号：跳过且不发请求
  const wb = findConnector("workbuddy");
  saveAccount(wb.id, { ...cred("entgrowth1", "Ent"), extra: { enterpriseId: "ent-1", uid: "u1" } });
  r = await run("growth workbuddy status");
  assert.match(r.lastNotice().text, /企业账号/u);
  assert.match(r.lastNotice().text, /已跳过/u);
  // 未知 action
  r = await run("growth workbuddy foo");
  assert.match(r.lastNotice().text, /用法/u);
});

test("status: 企业账号明确标注，不计入签到", async () => {
  const wb = findConnector("workbuddy");
  saveAccount(wb.id, { ...cred("entstatus1", "Ent"), extra: { enterpriseId: "ent-9", uid: "u9" } });
  const r = await run("status");
  assert.match(r.lastNotice().text, /企业账号/u, "企业账号在 status 里明确标注");
});

test("status / 调度: MiniMax 官方待领显示待领且不计入完成数", async () => {
  const { setRecord, recordKey, beijingDay } = await import("../src/core/state.ts");
  const { CheckinScheduler } = await import("../src/core/scheduler.ts");
  const mm = findConnector("minimax");
  saveAccount(mm.id, cred("mmext123", "MM"));
  setRecord(recordKey(mm.id, "mmext123"), {
    day: beijingDay(), state: "unavailable",
    message: "官方客户端今日签到待领 +400 积分；tandem 只读取状态、不代领，请在 MiniMax Code 里完成签到", at: Date.now(),
  });
  const r = await run("status");
  assert.match(r.lastNotice().text, /官方客户端待领/u);
  const scheduler = new CheckinScheduler({
    connectors: [mm], auto: false, quiet: true, recheck: false,
    notify: () => {}, setStatus: () => {},
  });
  assert.match(scheduler.summary(), /签到 0\/[1-9]/u, "待领不算已完成，total 仍含该账号");
});
