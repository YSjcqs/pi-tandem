import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "tandem-minimax-"));
const clientDir = mkdtempSync(join(tmpdir(), "minimax-client-"));
process.env.MINIMAX_AUTH_FILE = join(clientDir, "auth.json");
process.env.MINIMAX_CONFIG_FILE = join(clientDir, "config.yaml");

const { credentialOf, discoverClient, readClientRecord, accountIdOf } = await import("../src/connectors/minimax/discover.ts");
const { FALLBACK_MODELS, parseModels, thinkingMapOf, toEntry, fetchCatalog, preferMaximumContext } = await import("../src/connectors/minimax/catalog.ts");
const { nextGeneration, refreshClientCredential } = await import("../src/connectors/minimax/refresh.ts");
const { minimaxWire } = await import("../src/connectors/minimax/wire.ts");
const { createMinimaxConnector, shareState } = await import("../src/connectors/minimax/index.ts");

const RECORD_KEY = "com.minimax.mcode.oauth.prod.cn\u0000EuQLUKHPuvhJB3nwFS5ziGUWkeTQMgq9WnUKl5urmNo";

function writeAuth(record, state) {
  writeFileSync(process.env.MINIMAX_AUTH_FILE, JSON.stringify({ schemaVersion: 1, records: { [RECORD_KEY]: record } }, null, 2));
  if (state !== undefined) writeFileSync(join(clientDir, "auth-state.json"), JSON.stringify(state, null, 2));
}

test("discover: 读客户端凭据（只读）", () => {
  writeAuth({
    schemaVersion: 1,
    accessToken: "mmoat_token",
    refreshToken: "mmoat_refresh",
    tokenType: "Bearer",
    clientId: "mcode-public",
    audience: "agent-backend",
    expiresAtMs: 1_800_000_000_000,
    generation: 3,
  });

  const client = readClientRecord();
  assert.equal(client?.key, RECORD_KEY);
  const credential = credentialOf(client);
  assert.equal(credential?.accessToken, "mmoat_token");
  assert.equal(credential?.refreshToken, "mmoat_refresh");
  assert.equal(credential?.expiresAtMs, 1_800_000_000_000);
  assert.equal(credential?.accountId, accountIdOf(RECORD_KEY));
  assert.equal(credential?.label, "mcode-EuQLUK", "展示名取记录键随机串前 6 位");
  assert.equal(credential?.extra["generation"], 3);

  const discovered = discoverClient();
  assert.equal(discovered.ok, true);
  assert.equal(discovered.ok && discovered.value.length, 1);
});

test("discover: 读不了 / 没有 accessToken 都给明确原因", () => {
  writeAuth({ schemaVersion: 1, refreshToken: "only-refresh" });
  assert.equal(credentialOf(readClientRecord()), undefined);
  const noToken = discoverClient();
  assert.equal(noToken.ok, false);
  assert.match(noToken.reason, /accessToken/u);
});

test("refresh: 锁内采纳更新的凭据，不发网络请求也不改文件", async () => {
  const far = Date.now() + 60 * 60_000;
  writeAuth({ accessToken: "at-new", refreshToken: "rt-new", expiresAtMs: far, generation: 4 }, { generation: 4, status: "authenticated" });
  const before = readFileSync(process.env.MINIMAX_AUTH_FILE, "utf8");

  const result = await refreshClientCredential();
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.value.accessToken, "at-new");
  assert.equal(readFileSync(process.env.MINIMAX_AUTH_FILE, "utf8"), before, "未过期时绝不改客户端文件");
});

test("refresh: generation 取两个文件的最大值 + 1", () => {
  writeAuth({ accessToken: "at", refreshToken: "rt", generation: 3 }, { generation: 5 });
  assert.equal(nextGeneration({ generation: 3 }), 6);
  writeAuth({ accessToken: "at", refreshToken: "rt", generation: 9 }, { generation: 5 });
  assert.equal(nextGeneration({ generation: 9 }), 10);
});

const CONFIG = `
provider:
  minimax:
    models:
      MiniMax-M3.1-Flash:
        name: M3.1 Flash
        limit:
          context: 512000
          output: 128000
        modalities:
          input:
            - text
            - image
            - video
        thinking_config:
          mode: forced_on
        thinking:
          effortOptions:
            - default
            - low
            - medium
            - high
            - xhigh
            - max
          defaultEffort: default
        contextWindowOptions:
          - 512000
          - 1000000
      MiniMax-M3:
        name: M3
        limit:
          context: 512000
          output: 128000
        thinking_config:
          mode: switchable
      MiniMax-M2.7:
        name: M2.7
        limit:
          context: 200000
          output: 128000
        thinking_config:
          mode: disabled
    other:
      ignored: true
`;

test("catalog: 解析 config.yaml 的 models 块", () => {
  const models = parseModels(CONFIG);
  assert.deepEqual(models.map((model) => model.id), ["MiniMax-M3.1-Flash", "MiniMax-M3", "MiniMax-M2.7"]);

  const flash = models[0];
  assert.equal(flash.name, "M3.1 Flash");
  assert.equal(flash.context, 512_000);
  assert.equal(flash.contextMax, 1_000_000);
  assert.equal(flash.maxTokens, 128_000);
  assert.equal(flash.vision, true);
  assert.equal(flash.video, true);
  assert.equal(flash.thinking, "forced_on");
  assert.deepEqual(flash.efforts, ["default", "low", "medium", "high", "xhigh", "max"]);
  assert.equal(flash.defaultEffort, "default");

  assert.equal(models[1].thinking, "switchable");
  assert.equal(models[2].thinking, "disabled");
});

test("catalog: 目录条目（思考档位映射 / 不上报 video / 关闭思考）", () => {
  const raw = parseModels(CONFIG);
  const [flash, m3, m27] = raw.map(toEntry);

  assert.equal(flash.contextWindow, 512_000, "默认广告 limit.context（推荐档），不无条件用最宽档");
  assert.equal(m3.contextWindow, 512_000, "没声明 contextWindowOptions 时用 limit.context");
  assert.equal(toEntry(raw[0], { widest: true }).contextWindow, 1_000_000, "打开开关才按 contextWindowOptions 的最大档广告");
  assert.equal(toEntry(raw[1], { widest: true }).contextWindow, 512_000, "开关不影响没有选项的模型");
  for (const model of FALLBACK_MODELS) {
    assert.ok(toEntry(model, { widest: true }).contextWindow >= toEntry(model).contextWindow, `${model.id} 最宽档不小于默认档`);
    assert.ok(toEntry(model, { widest: true }).contextWindow > 0, "回落清单的最宽档不能是 0");
  }
  assert.deepEqual(flash.input, ["text", "image"], "video 永不上报");
  assert.equal(flash.reasoning, true);
  // 上游没声明 minimal：pi 的 minimal 折进 low
  assert.deepEqual(flash.thinkingLevelMap, {
    off: null,
    minimal: "low",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  });
  assert.equal(flash.compat?.["forceAdaptiveThinking"], true, "声明了 effort 阶梯就必须走 adaptive thinking");
  assert.deepEqual(flash.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

  // 没有声明阶梯：不给映射（上游按 budget 路径接受）
  assert.equal(m3.thinkingLevelMap, undefined);
  assert.equal(m3.compat, undefined);

  // 明确关闭思考的模型不能报成支持思考
  assert.equal(m27.reasoning, false);

  assert.equal(thinkingMapOf({ ...FALLBACK_MODELS[1] }), undefined);
});

test("catalog: 最宽档默认关闭，环境变量/settings 可显式打开", () => {
  const env = process.env["TANDEM_MINIMAX_MAX_CONTEXT"];
  try {
    delete process.env["TANDEM_MINIMAX_MAX_CONTEXT"];
    assert.equal(preferMaximumContext(), false, "1M 是「用量较高」的非推荐档，默认不广告");
    process.env["TANDEM_MINIMAX_MAX_CONTEXT"] = "true";
    assert.equal(preferMaximumContext(), true);
    process.env["TANDEM_MINIMAX_MAX_CONTEXT"] = "0";
    assert.equal(preferMaximumContext(), false);
  } finally {
    if (env === undefined) delete process.env["TANDEM_MINIMAX_MAX_CONTEXT"];
    else process.env["TANDEM_MINIMAX_MAX_CONTEXT"] = env;
  }
});

test("catalog: limit.context 低于旧地板时不虚报窗口；超大数字不进目录", () => {
  const small = parseModels(`    models:
      Small:
        name: Small
        limit:
          context: 100000
          output: 8000
`)[0];
  assert.equal(small.context, 100_000);
  assert.equal(small.contextMax, 100_000, "没有选项时 contextMax 应等于 limit.context");
  assert.equal(toEntry(small, { widest: true }).contextWindow, 100_000, "不能把 100K 虚报成 200K");

  const huge = parseModels(`    models:
      Huge:
        name: Huge
        limit:
          context: 400000
          output: 8000
        contextWindowOptions:
          - 400000
          - ${"9".repeat(400)}
`)[0];
  assert.ok(Number.isFinite(huge.contextMax), "超大数字不能变成 Infinity 进 contextWindow");
});

test("catalog: fetchCatalog 接缝按开关广告窗口", () => {
  const env = process.env["TANDEM_MINIMAX_MAX_CONTEXT"];
  try {
    writeFileSync(process.env.MINIMAX_CONFIG_FILE, CONFIG);
    delete process.env["TANDEM_MINIMAX_MAX_CONTEXT"];
    let result = fetchCatalog();
    assert.equal(result.ok && result.value[0].contextWindow, 512_000);
    process.env["TANDEM_MINIMAX_MAX_CONTEXT"] = "true";
    result = fetchCatalog();
    assert.equal(result.ok && result.value[0].contextWindow, 1_000_000);
  } finally {
    if (env === undefined) delete process.env["TANDEM_MINIMAX_MAX_CONTEXT"];
    else process.env["TANDEM_MINIMAX_MAX_CONTEXT"] = env;
    process.env.MINIMAX_CONFIG_FILE = join(clientDir, "missing.yaml");
  }
});

test("catalog: config.yaml 读不到时回落内置清单", () => {
  process.env.MINIMAX_CONFIG_FILE = join(clientDir, "missing.yaml");
  const result = fetchCatalog();
  assert.equal(result.ok, true);
  assert.deepEqual(result.ok && result.value.map((entry) => entry.id), FALLBACK_MODELS.map((model) => model.id));
});

test("wire: token 只走 Authorization header", () => {
  const credential = { accountId: "a", label: "l", accessToken: "mmoat_x", source: "desktop", extra: {} };
  assert.equal(minimaxWire.api, "anthropic-messages");
  assert.equal(minimaxWire.baseUrl(credential), "https://agent.minimax.cn/mavis/api/v1/llm");
  assert.equal(minimaxWire.apiKey?.(credential), undefined, "走 apiKey 会被 pi-ai 放进 x-api-key，实测 401");
  assert.deepEqual(minimaxWire.authHeaders(credential), { Authorization: "Bearer mmoat_x" });
});

test("connector: 共享轮换默认关闭（mirror），开关后变 shared-rotation", () => {
  const connector = createMinimaxConnector();
  assert.equal(connector.id, "minimax-code");
  assert.equal(connector.capabilities.shareRotation, true);
  assert.equal(connector.capabilities.multiAccount, false);
  assert.equal(connector.capabilities.login, undefined, "没有已知登录流程，只能从客户端导入");

  assert.equal(shareState(), "undecided");
  assert.equal(connector.credentialMode, "mirror", "未决定时按只读镜像处理，绝不自行续期");

  connector.setShareRotation?.(true);
  assert.equal(shareState(), "on");
  assert.equal(connector.credentialMode, "shared-rotation");

  connector.setShareRotation?.(false);
  assert.equal(connector.credentialMode, "mirror");

  // 环境变量优先于偏好
  process.env.TANDEM_MINIMAX_SHARE = "1";
  assert.equal(connector.credentialMode, "shared-rotation");
  delete process.env.TANDEM_MINIMAX_SHARE;
});

test("multiplier: 只在套餐接口返回倍率字段时给目录打 label", async () => {
  const { multiplierOf, fetchMultiplier } = await import("../src/connectors/minimax/multiplier.ts");
  assert.equal(multiplierOf({ current_usage_multiplier: 12 }, 0), 12);
  assert.equal(multiplierOf({ nested: { a: { times: 3 } } }, 0), 3);
  assert.equal(multiplierOf({ nested: { a: { b: { c: { multiplier: 5 } } } } }, 0), undefined, "超过三层不猜");
  assert.equal(multiplierOf({ multiplier: 0 }), undefined, "0 不是倍率");
  assert.equal(multiplierOf({ multiplier: -3 }), undefined);
  assert.equal(multiplierOf({ multiplier: "12" }), undefined, "字符串不猜数值");

  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ base_resp: { status_code: 0 }, usage_multiplier: 3 }), {
    status: 200, headers: { "content-type": "application/json" },
  });
  try {
    const value = await fetchMultiplier({ accountId: "a", label: "A", accessToken: "t", source: "import", extra: {} });
    assert.equal(value, 3);
  } finally {
    globalThis.fetch = original;
  }
});

test("multiplier: 目录反复刷新时按账号缓存，不重复打套餐接口", async () => {
  const { fetchMultiplier } = await import("../src/connectors/minimax/multiplier.ts");
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ base_resp: { status_code: 0 }, usage_multiplier: 3 }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const cred = { accountId: "cache-account", label: "A", accessToken: "t", source: "import", extra: {} };
    assert.equal(await fetchMultiplier(cred), 3);
    assert.equal(await fetchMultiplier(cred), 3);
    assert.equal(calls, 1, "同一账号 5 分钟内只查一次");
  } finally {
    globalThis.fetch = original;
  }
});

test("multiplier: HTTP 200 但业务码非 0 时绝不用错误信封里的数值字段", async () => {
  const { fetchMultiplier } = await import("../src/connectors/minimax/multiplier.ts");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ base_resp: { status_code: 1001 }, retry_times: 5 }), {
    status: 200, headers: { "content-type": "application/json" },
  });
  try {
    assert.equal(await fetchMultiplier({ accountId: "bad-biz", label: "A", accessToken: "t", source: "import", extra: {} }), undefined);
  } finally {
    globalThis.fetch = original;
  }
});

test("connector.catalog: 套餐倍率打进每个模型的 label，且请求落在白名单内", async () => {
  const { createMinimaxConnector } = await import("../src/connectors/minimax/index.ts");
  const { MEMBERSHIP_PATH } = await import("../src/connectors/minimax/multiplier.ts");
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method, auth: init?.headers?.Authorization });
    return new Response(JSON.stringify({ base_resp: { status_code: 0 }, usage_multiplier: 12 }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
  try {
    const connector = createMinimaxConnector();
    const result = await connector.catalog({ accountId: "catalog-multiplier", label: "A", accessToken: "tk", source: "import", extra: {} });
    assert.equal(result.ok, true);
    assert.ok(result.ok && result.value.length > 0);
    assert.ok(result.ok && result.value.every((e) => e.label === "×12.00"), "所有模型统一倍率格式");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, MEMBERSHIP_PATH);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].auth, "Bearer tk");
    assert.ok(MEMBERSHIP_PATH.startsWith("https://agent.minimax.cn/"), "matrix 面必须在 HOSTS 白名单内");
  } finally {
    globalThis.fetch = original;
  }
});

test("billing: 积分明细缺剩余字段时给原因，不把空明细折成 0", async () => {
  const { fetchCredits } = await import("../src/connectors/minimax/billing.ts");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    base_resp: { status_code: 0 }, details: [{ foo: "bar" }],
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const usage = await fetchCredits({ accountId: "a", label: "A", accessToken: "t", source: "import", extra: {} });
    assert.equal(usage.balance, undefined);
    assert.match(usage.reason ?? "", /没有剩余额度字段/u);
  } finally {
    globalThis.fetch = original;
  }
});

test("signin status: 今日 status 2 也判为可领（客户端「签到得 400」按钮）", async () => {
  const { fetchSigninStatus } = await import("../src/connectors/minimax/billing.ts");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    base_resp: { status_code: 0, status_msg: "ok" },
    data: { days: [{ day_no: 2, status: 2, is_today: true, points: 400 }] },
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const r = await fetchSigninStatus({ accountId: "s", label: "A", accessToken: "t", source: "import", extra: {} });
    assert.equal(r.ok, true);
    assert.ok(r.ok && r.value.claimableToday === true, "status 2 必须可领");
    assert.ok(r.ok && r.value.claimedToday === false);
    assert.equal(r.ok ? r.value.todayPoints : undefined, 400);
  } finally {
    globalThis.fetch = original;
  }
});

test("billing: MiniMax 签到只读，不代领（避免绕过官方客户端反复领奖）", async () => {
  const { checkin } = await import("../src/connectors/minimax/billing.ts");
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify({
      base_resp: { status_code: 0, status_msg: "ok" },
      data: { days: [{ day_no: 2, status: 2, is_today: true, points: 400 }], scene: 2 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const o = await checkin({ accountId: "s", label: "A", accessToken: "t", source: "import", extra: {} });
    assert.equal(o.state, "unavailable");
    assert.match(o.reason ?? "", /请在 MiniMax Code 里完成签到/u);
    assert.equal(calls.some((u) => u.includes("/signin/claim")), false, "绝不发 claim");
    assert.equal(calls.length, 1, "只查一次状态");
  } finally {
    globalThis.fetch = original;
  }
});

test("billing: 已领分支不出现「今日可领」矛盾措辞", async () => {
  const { checkin } = await import("../src/connectors/minimax/billing.ts");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    base_resp: { status_code: 0, status_msg: "ok" },
    data: { days: [{ day_no: 2, status: 3, is_today: true, points: 400 }] },
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const o = await checkin({ accountId: "s", label: "A", accessToken: "t", source: "import", extra: {} });
    assert.equal(o.state, "already");
    assert.doesNotMatch(o.message, /今日可领/u);
  } finally {
    globalThis.fetch = original;
  }
});
