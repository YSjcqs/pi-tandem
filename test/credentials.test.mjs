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
