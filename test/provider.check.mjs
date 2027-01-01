/**
 * Provider 契约自检（需 Pi 宿主提供 @earendil-works/pi-* alias）。
 * 运行：npm run test:provider
 */
import assert from "node:assert/strict";
import { saveAccount, setActive } from "../src/core/vault.ts";
import { createConnectorProvider } from "../src/core/provider.ts";

const entry = (id) => ({
  id, name: id, contextWindow: 1000, maxTokens: 100, input: ["text"],
  reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

function fakeConnector(id, overrides = {}) {
  return {
    id, name: "Fake", hosts: ["fake.example"], credentialMode: "mirror", capabilities: {},
    discover: async () => ({ ok: true, value: [] }),
    catalog: async () => ({ ok: true, value: [entry("m1"), entry("m2")] }),
    wire: { kind: "delegate", api: "openai-completions", baseUrl: () => "https://fake.example/v1", authHeaders: () => ({}) },
    ...overrides,
  };
}

function context(overrides = {}) {
  const published = [];
  return {
    stored: undefined, allowNetwork: true, signal: AbortSignal.timeout(5000),
    publish: async (p) => { published.push(p); p?.update?.(); return true; },
    published,
    ...overrides,
  };
}

export default async function check(_pi) {
  // 无账号时不接管目录
  let calls = 0;
  const empty = context();
  await createConnectorProvider(fakeConnector("pc-empty", {
    catalog: async () => { calls += 1; return { ok: true, value: [entry("x")] }; },
  })).provider.refreshModels(empty);
  assert.equal(calls, 0, "第1项 catalog 不该被调用");
  assert.equal(empty.published.length, 0, "第1项 publish 不该被调用");

  // allowNetwork=false 只恢复 stored
  const offline = fakeConnector("pc-offline");
  saveAccount(offline.id, { accountId: "p1", label: "A", accessToken: "t", source: "login", extra: {} });
  calls = 0;
  offline.catalog = async () => { calls += 1; return { ok: true, value: [] }; };
  const stored = { models: [{ ...entry("restored"), api: "openai-completions", provider: offline.id, baseUrl: "https://fake.example/v1" }] };
  const offlineCtx = context({ stored, allowNetwork: false });
  const offlineBundle = createConnectorProvider(offline);
  await offlineBundle.provider.refreshModels(offlineCtx);
  assert.equal(calls, 0, "第2项 离线阶段不能联网");
  assert.equal(offlineBundle.provider.getModels()[0].id, "restored");

  // publish 返回 false 提前 return
  const denied = fakeConnector("pc-denied");
  saveAccount(denied.id, { accountId: "p2", label: "B", accessToken: "t", source: "login", extra: {} });
  calls = 0;
  denied.catalog = async () => { calls += 1; return { ok: true, value: [] }; };
  await createConnectorProvider(denied).provider.refreshModels(context({
    publish: async () => false, stored: { models: [{ ...entry("s1"), api: "openai-completions", provider: denied.id, baseUrl: "https://fake.example/v1" }] },
  }));
  assert.equal(calls, 0, "第3项 publish=false 应提前 return");

  // catalog 失败：保留上一份目录且不抛（单个账号接口异常不该让 /model 报 refresh 失败）
  const failing = fakeConnector("pc-fail", { catalog: async () => ({ ok: false, reason: "上游不可用" }) });
  saveAccount(failing.id, { accountId: "p3", label: "C", accessToken: "t", source: "login", extra: {} });
  const failCtx = context({ stored: { models: [{ ...entry("old"), api: "openai-completions", provider: failing.id, baseUrl: "https://fake.example/v1" }] } });
  const failBundle = createConnectorProvider(failing);
  await failBundle.provider.refreshModels(failCtx);
  assert.equal(failBundle.provider.getModels()[0].id, "old", "失败不能清空目录");
  assert.equal(failCtx.published.length, 1, "失败不发新目录");

  // 成功：publish persist + update 生效
  const ok = fakeConnector("pc-ok");
  saveAccount(ok.id, { accountId: "p4", label: "D", accessToken: "t", source: "login", extra: {} });
  const okCtx = context();
  const okBundle = createConnectorProvider(ok);
  await okBundle.provider.refreshModels(okCtx);
  assert.equal(okCtx.published.at(-1)?.persist?.models?.length, 2);
  assert.deepEqual(okBundle.provider.getModels().map((m) => m.id), ["m1", "m2"]);

  // 空目录不 publish
  const emptyCatalog = fakeConnector("pc-empty-catalog", { catalog: async () => ({ ok: true, value: [] }) });
  saveAccount(emptyCatalog.id, { accountId: "p5", label: "E", accessToken: "t", source: "login", extra: {} });
  const emptyCatalogCtx = context();
  await createConnectorProvider(emptyCatalog).provider.refreshModels(emptyCatalogCtx);
  assert.equal(emptyCatalogCtx.published.length, 0);

  // 多账号目录不同：模型列表是各账号目录的并集（活跃账号优先）
  const multi = fakeConnector("pc-multi", {
    catalog: async (cred) => ({ ok: true, value: cred.accountId === "ent" ? [entry("ent-only"), entry("shared")] : [entry("personal-only"), entry("shared")] }),
  });
  saveAccount(multi.id, { accountId: "ent", label: "企业", accessToken: "t", source: "login", extra: {} });
  saveAccount(multi.id, { accountId: "personal", label: "个人", accessToken: "t", source: "login", extra: {} }, { activate: false });
  setActive(multi.id, "personal");
  const multiBundle = createConnectorProvider(multi);
  await multiBundle.provider.refreshModels(context());
  assert.deepEqual(multiBundle.provider.getModels().map((m) => m.id), ["personal-only", "shared", "ent-only"], "第8项 多账号目录并集且活跃账号优先");

  // 离线刷新优先恢复自有快照并集，不能被 Pi 持久化的旧列表盖回去
  const offlineStored = context({
    stored: { models: [{ ...entry("stale"), api: "openai-completions", provider: multi.id, baseUrl: "https://fake.example/v1" }] },
    allowNetwork: false,
  });
  await multiBundle.provider.refreshModels(offlineStored);
  assert.deepEqual(multiBundle.provider.getModels().map((m) => m.id), ["personal-only", "shared", "ent-only"], "第9项 自有快照优先于 stored");

  // 单账号失败只丢它自己那份，其它账号的模型仍在
  const partial = fakeConnector("pc-partial", {
    catalog: async (cred) => cred.accountId === "bad"
      ? { ok: false, reason: "http 401" }
      : { ok: true, value: [entry("live-model")] },
  });
  saveAccount(partial.id, { accountId: "good", label: "G", accessToken: "t", source: "login", extra: {} });
  saveAccount(partial.id, { accountId: "bad", label: "B", accessToken: "t", source: "login", extra: {} }, { activate: false });
  const partialBundle = createConnectorProvider(partial);
  await partialBundle.provider.refreshModels(context());
  assert.deepEqual(partialBundle.provider.getModels().map((m) => m.id), ["live-model"], "第10项 单账号失败不清空其它账号的模型");

  // custom 档：唯一 key 绑定凭据，不共享可变状态
  saveAccount("pc-custom", { accountId: "p6", label: "F", accessToken: "tok", source: "login", extra: {} });
  const custom = fakeConnector("pc-custom", {
    wire: {
      kind: "custom", api: "openai-completions", baseUrl: () => "https://fake.example",
      apiKey: () => "tandem-managed", authHeaders: () => ({}),
      rewritePayload: (p) => p,
      fetch: (_ctx, cred) => async () => new Response(JSON.stringify({ cred: cred.accountId }), { status: 200 }),
    },
  });
  const bundle = createConnectorProvider(custom);
  const resolved = await (bundle.provider.auth).apiKey.resolve({ signal: AbortSignal.timeout(5000) });
  assert.ok(resolved);
  assert.match(resolved.auth.apiKey, /^tandem-/u, "custom 档 apiKey 是唯一 key 而非 token");
  assert.equal(bundle.resolvedAccountId(), "p6", "message_end 能拿到本次选中的账号");

  console.log("provider contract check OK (10 invariants)");
}
