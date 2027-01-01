import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "tandem-creds-"));

const { saveAccount, setActive } = await import("../src/core/vault.ts");
const { freshCredential, activeCredential, lastRefreshError, recordPoolOutcome, recordCurrentModel, currentModelId } = await import("../src/core/credentials.ts");
const { readCatalogSnapshot, writeCatalogSnapshot } = await import("../src/core/catalog-cache.ts");

const now = Date.now();
function fakeConnector(overrides = {}) {
  return {
    id: "cred-fake", name: "Fake", hosts: [], credentialMode: "shared-rotation",
    capabilities: { refresh: true, checkin: true },
    discover: async () => ({ ok: true, value: [] }),
    catalog: async () => ({ ok: true, value: [] }),
    refresh: async (cred) => ({ ok: true, value: { ...cred, accessToken: "new-token", expiresAtMs: now + 3_600_000 } }),
    wire: { kind: "delegate", api: "openai-completions", baseUrl: () => "", authHeaders: () => ({}) },
    ...overrides,
  };
}

test("credentials: 并发单飞只发一次 refresh", async () => {
  let calls = 0;
  const connector = fakeConnector({
    refresh: async (cred) => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { ok: true, value: { ...cred, accessToken: "new-token", expiresAtMs: now + 3_600_000 } };
    },
  });
  saveAccount(connector.id, { accountId: "c1", label: "A", accessToken: "old", refreshToken: "rt", expiresAtMs: now - 1, source: "login", extra: {} });
  const cred = (await import("../src/core/vault.ts")).findAccount(connector.id, "c1");
  const [a, b] = await Promise.all([freshCredential(connector, cred, undefined), freshCredential(connector, cred, undefined)]);
  assert.equal(calls, 1, "同账号并发共享同一次 grant");
  assert.equal(a.accessToken, "new-token");
  assert.equal(b.accessToken, "new-token");
});

test("credentials: 锁内重读别人已续期的凭据，不发 grant", async () => {
  let calls = 0;
  const connector = fakeConnector({ refresh: async (cred) => { calls += 1; return { ok: true, value: cred }; } });
  saveAccount(connector.id, { accountId: "c2", label: "B", accessToken: "fresh", refreshToken: "rt", expiresAtMs: now + 3_600_000, source: "login", extra: {} });
  const stale = { accountId: "c2", label: "B", accessToken: "stale", refreshToken: "rt", expiresAtMs: now - 1, source: "login", extra: {} };
  const result = await freshCredential(connector, stale, undefined);
  assert.equal(calls, 0, "锁内读到已续期凭据就不该再打上游");
  assert.equal(result.accessToken, "fresh");
});

test("credentials: refresh 失败保留旧凭据并记录原因", async () => {
  const connector = fakeConnector({ refresh: async () => ({ ok: false, reason: "grant refused", fatal: true }) });
  saveAccount(connector.id, { accountId: "c3", label: "C", accessToken: "keep", refreshToken: "rt", expiresAtMs: now - 1, source: "login", extra: {} });
  const cred = (await import("../src/core/vault.ts")).findAccount(connector.id, "c3");
  const result = await freshCredential(connector, cred, undefined);
  assert.equal(result.accessToken, "keep", "失败不能静默换成空凭据");
  assert.match(lastRefreshError(connector.id, "c3") ?? "", /grant refused/u);
});

test("credentials: 失败结论才触发自动换号，正常请求尊重 active 指针", async () => {
  const connector = fakeConnector({ credentialMode: "mirror" });
  const base = { label: "X", accessToken: "t", source: "login", extra: {} };
  saveAccount(connector.id, { ...base, accountId: "a" });
  saveAccount(connector.id, { ...base, accountId: "b" }, { activate: false });
  setActive(connector.id, "b");
  const chosen = await activeCredential(connector, undefined, { refresh: false });
  assert.equal(chosen?.accountId, "b", "无失败结论时不能覆盖用户选择");

  recordPoolOutcome(connector.id, "b", "rate_limited");
  const switched = await activeCredential(connector, undefined, { refresh: false });
  assert.equal(switched?.accountId, "a", "当前账号限流后应换到另一个账号");
});

test("credentials: 当前模型按平台记录，不串台", () => {
  recordCurrentModel("deepseek-4.1", "workbuddy");
  recordCurrentModel("glm-5.3-flash", "trae");
  assert.equal(currentModelId("workbuddy"), "deepseek-4.1");
  assert.equal(currentModelId("trae"), "glm-5.3-flash");
  assert.notEqual(currentModelId("workbuddy"), currentModelId("trae"));
});

test("catalog-cache: 快照条目校验过严时拒绝残缺条目", () => {
  writeCatalogSnapshot("cred-fake", [
    { id: "good", name: "Good", contextWindow: 1000, maxTokens: 100, input: ["text"], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    { id: "bad", name: "Bad", contextWindow: 1000, maxTokens: 100 },
  ]);
  const entries = readCatalogSnapshot("cred-fake");
  assert.equal(entries.length, 1, "缺 input/reasoning/cost 的条目应被丢弃");
  assert.equal(entries[0].id, "good");
});

test("catalog-cache: 按账号快照取并集，活跃账号的同名模型优先", async () => {
  const { readAccountCatalog, readCatalogUnion, writeAccountCatalog } = await import("../src/core/catalog-cache.ts");
  const entry = (id, name = id) => ({
    id, name, contextWindow: 1000, maxTokens: 100, input: ["text"], reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  writeAccountCatalog("cred-union", "ent", [entry("shared", "企业版"), entry("ent-only")]);
  writeAccountCatalog("cred-union", "personal", [entry("shared", "个人版"), entry("personal-only")]);
  assert.deepEqual(readAccountCatalog("cred-union", "ent").map((e) => e.id), ["shared", "ent-only"]);
  assert.deepEqual(readAccountCatalog("cred-union", "personal").map((e) => e.id), ["shared", "personal-only"]);

  // 活跃账号排前：同名模型取活跃账号那份
  const withActivePersonal = readCatalogUnion("cred-union", ["personal", "ent"]);
  assert.deepEqual(withActivePersonal.map((e) => e.id), ["shared", "personal-only", "ent-only"]);
  assert.equal(withActivePersonal[0].name, "个人版");
  const withActiveEnt = readCatalogUnion("cred-union", ["ent", "personal"]);
  assert.equal(withActiveEnt[0].name, "企业版");
});

test("credentials: 冷却过期的结论不再强制换号，尊重 active 指针", async () => {
  const connector = fakeConnector({ credentialMode: "mirror" });
  const base = { label: "X", accessToken: "t", source: "login", extra: {} };
  saveAccount(connector.id, { ...base, accountId: "q1" });
  saveAccount(connector.id, { ...base, accountId: "q2" }, { activate: false });
  setActive(connector.id, "q1");
  recordPoolOutcome(connector.id, "q1", "quota");
  // 把结论时间挪到 30 分钟冷却之外
  const { setPref, getPref } = await import("../src/core/state.ts");
  const map = getPref("pool.outcomes");
  map[`${connector.id}:q1`].at = Date.now() - 31 * 60_000;
  setPref("pool.outcomes", map);
  const chosen = await activeCredential(connector, undefined, { refresh: false });
  assert.equal(chosen?.accountId, "q1", "额度冷却结束后不应再把用户选的号换走");
});

test("credentials: 当前模型不在活跃账号目录里时，切到有它的账号（企业专属模型路由）", async () => {
  const { writeAccountCatalog } = await import("../src/core/catalog-cache.ts");
  const entry = (id) => ({
    id, name: id, contextWindow: 1000, maxTokens: 100, input: ["text"], reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  const connector = fakeConnector({ credentialMode: "mirror" });
  const base = { label: "X", accessToken: "t", source: "login", extra: {} };
  saveAccount(connector.id, { ...base, accountId: "ent" });
  saveAccount(connector.id, { ...base, accountId: "personal" }, { activate: false });
  setActive(connector.id, "personal");
  writeAccountCatalog(connector.id, "ent", [entry("ent-only"), entry("shared")]);
  writeAccountCatalog(connector.id, "personal", [entry("personal-only"), entry("shared")]);

  recordCurrentModel("personal-only", connector.id);
  assert.equal((await activeCredential(connector, undefined, { refresh: false }))?.accountId, "personal", "活跃账号有该模型就不换");

  // 选了企业专属模型：个人号没有它，应自动路由到有它的企业号
  recordCurrentModel("ent-only", connector.id);
  assert.equal((await activeCredential(connector, undefined, { refresh: false }))?.accountId, "ent", "应切到有该模型的账号");
});

test("credentials: 旧版平台级快照只归属活跃账号（不能当成人人有份）", async () => {
  const { poolMembers } = await import("../src/core/credentials.ts");
  const { writeCatalogSnapshot } = await import("../src/core/catalog-cache.ts");
  const entry = (id) => ({
    id, name: id, contextWindow: 1000, maxTokens: 100, input: ["text"], reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  const connector = fakeConnector({ id: "cred-legacy", credentialMode: "mirror" });
  const base = { label: "X", accessToken: "t", source: "login", extra: {} };
  saveAccount(connector.id, { ...base, accountId: "legacy-active" });
  saveAccount(connector.id, { ...base, accountId: "legacy-other" }, { activate: false });
  setActive(connector.id, "legacy-active");
  writeCatalogSnapshot(connector.id, [entry("legacy-model")]);
  const members = poolMembers(connector);
  assert.deepEqual(members.find((m) => m.accountId === "legacy-active")?.modelIds, ["legacy-model"]);
  assert.equal(members.find((m) => m.accountId === "legacy-other")?.modelIds, undefined, "非活跃账号不能继承旧版平台快照");
});
