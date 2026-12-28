import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes, generateKeyPairSync, createVerify } from "node:crypto";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "tandem-trae-test-"));
// 用自建 fixture 覆盖客户端数据目录，测试不再依赖本机 Trae CN 登录态
const traeDir = mkdtempSync(join(tmpdir(), "tandem-trae-client-"));
process.env.TRAE_STORAGE_DIR = traeDir;
const FIXTURE_UID = "fixture-user-0001";

const { unseal, readStorage, toCredential } = await import("../src/connectors/trae/decrypt.ts");
const { parseGroup, readModelList, toEntry, fetchCatalog } = await import("../src/connectors/trae/catalog.ts");
const { makeDeviceProof } = await import("../src/connectors/trae/refresh.ts");
const { createSseReader, unwrapTraeEvent, translateTraeSse } = await import("../src/connectors/trae/sse.ts");
const { buildChatBody, toTraeMessages, toTraeTools, customModelOf } = await import("../src/connectors/trae/wire.ts");
const { createTraeConnector } = await import("../src/connectors/trae/index.ts");

// 用同一套 byteCrypto 常量构造信封（独立于被测实现，避免自证）
const WOE = Buffer.from([82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251, 124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203, 84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78, 8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37]);
const VOE = Buffer.from([31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95, 96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239, 160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97, 23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125]);
const sha512 = (b) => createHash("sha512").update(b).digest();
const maskBytes = () => {
  const out = Buffer.alloc(64);
  for (let i = 0; i < 64; i += 1) out[i] = WOE[i] ^ VOE[i];
  return out;
};
function seal(plainText) {
  const plain = Buffer.from(plainText, "utf8");
  const key32 = randomBytes(32);
  const n = Buffer.alloc(128);
  n.set(sha512(key32), 0);
  n.set(maskBytes(), 64);
  n.set(sha512(n), 0);
  const cipher = createCipheriv("aes-128-cbc", n.subarray(0, 16), n.subarray(16, 32));
  const body = Buffer.concat([Buffer.alloc(64), plain]);
  body.set(sha512(plain), 0);
  return Buffer.concat([Buffer.from([116, 99, 5, 16, 0, 0]), key32, cipher.update(body), cipher.final()]).toString("base64");
}

test("decrypt: byteCrypto 信封（自包含加解密往返）", () => {
  const envelope = seal('{"token":"abc"}');
  assert.equal(unseal(envelope), '{"token":"abc"}');
  assert.equal(unseal("not-dGMF"), undefined);
  assert.equal(unseal("dGMFgarbage"), undefined);
  // 完整性校验分支：合法信封里翻转一个密文字节，必须拒绝而不是当成明文 token
  const bytes = Buffer.from(envelope, "base64");
  bytes[bytes.length - 20] ^= 0x01;
  assert.equal(unseal(bytes.toString("base64")), undefined, "SHA-512 完整性校验必须生效");
});

test("decrypt: 自建 storage.json fixture（凭据与密钥对只读解出）", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const auth = {
    token: "eyJhbGciOiJSUzI1NiJ9.fixture.sig", refreshToken: "rt-fixture",
    expiredAt: "2027-01-09T07:50:23.207Z", refreshExpiredAt: "2027-02-09T07:50:23.207Z",
    userId: FIXTURE_UID, host: "https://api.trae.cn",
    userRegion: { region: "CN" }, account: { username: "fixture-user", tenant_id: "t1" },
  };
  const keypair = {
    privateKeyPEM: privateKey.export({ type: "pkcs8", format: "pem" }),
    publicKeyPEM: publicKey.export({ type: "spki", format: "pem" }),
  };
  writeFileSync(join(traeDir, "storage.json"), JSON.stringify({
    "iCubeAuthInfo://icube.cloudide": seal(JSON.stringify(auth)),
    [`iCubeAuthInfo://icube-dc:${FIXTURE_UID}`]: seal(JSON.stringify(keypair)),
  }));
  const result = readStorage();
  assert.equal(result.ok, true, result.ok ? "" : result.reason);
  assert.equal(result.value.userId, FIXTURE_UID);
  assert.equal(result.value.deviceId, FIXTURE_UID);
  assert.equal(result.value.devicePrivateKey !== undefined, true, "Q1/Q9：密钥对可只读导出");
  assert.equal(result.value.region, "CN");
  const credential = toCredential(result.value);
  assert.equal(credential.source, "desktop");
  assert.equal(credential.extra["host"], "https://api.trae.cn");
  assert.match(credential.accountId, /^[0-9a-f]{16}$/u);
});

test("catalog: 解析一组模型（档位/窗口/图像/预设过滤）", () => {
  const group = [
    {
      name: "glm-5.3-flash", display_name: "GLM-5.3-Flash", is_preset: true, multimodal: true, max_mode: true,
      max_tokens: 64000, prompt_max_tokens: 936000,
      context_window_tokens: { dev: 200000, max: 1000000 },
      reasoning_effort_config: { support_thinking: true, options: ["light", "high", "extra_high"], default_level: "high" },
    },
    { name: "internal", is_preset: false },
    { name: "no-effort", is_preset: true, context_window_tokens: { dev: 116000, max: 1000000 }, reasoning_effort_config: { support_thinking: false } },
  ];
  const models = parseGroup(group, "solo_agent");
  assert.equal(models.length, 2, "只收 is_preset");
  const [flash, noEffort] = models;
  assert.equal(flash.id, "glm-5.3-flash");
  assert.equal(flash.name, "GLM-5.3-Flash");
  assert.equal(flash.contextWindow, 1_000_000);
  assert.equal(flash.maxMode, true);
  assert.equal(flash.promptMaxTokens, 936000);
  assert.deepEqual(flash.efforts, ["light", "high", "extra_high"]);
  assert.equal(flash.defaultEffort, "high");
  assert.equal(flash.reasoningConfigMissing, false);
  assert.equal(noEffort.reasoningConfigMissing, false, "support_thinking:false 是明确不支持，不是缺字段");

  const entry = toEntry(flash, 116000);
  assert.deepEqual(entry.input, ["text", "image"]);
  assert.equal(entry.maxTokens, 64000, "封顶不生效时保留自身值");
  assert.deepEqual(entry.thinkingLevelMap, { minimal: null, low: "light", medium: null, high: "high", xhigh: "extra_high", max: null });
  assert.equal(entry.compat?.["maxTokensField"], "max_tokens");
  assert.equal(entry.label, "high");

  // Max 陷阱：默认不触发（maxTokens 封顶到跨组最小 dev）
  assert.ok(toEntry({ ...flash, maxTokens: 936000 }, 116000).maxTokens <= 116000);
  assert.equal(parseGroup({}, "x").length, 0);
});

test("catalog: 自建 vscdb（两行键名精确等值）", async () => {
  // 同一张表同时插入现役(_)与历史(:)两行且内容不同，断言只取精确等值的现役行
  const dbPath = join(traeDir, "state.vscdb");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
  const insert = db.prepare("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)");
  insert.run(`${FIXTURE_UID}:AI.agent.model.model_list_map`, JSON.stringify({ solo_agent: [], chat: [] }));
  insert.run(`${FIXTURE_UID}_AI.agent.model.model_list_map`, JSON.stringify({
    solo_agent: [{ name: "fixture-model", is_preset: true, context_window_tokens: { dev: 200000, max: 1000000 }, max_tokens: 32768 }],
    chat_v3: [], builder_v3: [],
  }));
  db.close();
  const doc = await readModelList(FIXTURE_UID);
  assert.ok(doc, "必须读到现役行");
  assert.equal("chat_v3" in doc, true, "现役 IDE 分组");
  assert.equal("chat" in doc, false, "不能命中历史 SOLO 行");
  const result = await fetchCatalog(FIXTURE_UID);
  assert.equal(result.ok, true, result.ok ? "" : result.reason);
  assert.equal(result.value.length, 1);
  assert.equal(result.value[0].id, "fixture-model");
});

test("refresh: DeviceProof 签名（换行分隔符 + P-256）", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const refreshToken = "rt-123";
  const path = "/trae/api/v3/oauth/ExchangeToken";
  const proof = makeDeviceProof(pem, refreshToken, path);
  assert.ok(proof);
  assert.equal(typeof proof.Signature, "string");
  assert.ok(proof.Timestamp > 0);
  assert.match(proof.Nonce, /^[0-9a-f]{32}$/u);
  const newlineMessage = ["POST", path, "ono9krqynydwx5", refreshToken, String(proof.Timestamp), proof.Nonce].join("\n");
  assert.equal(
    createVerify("SHA256").update(newlineMessage, "utf8").verify(publicKey, proof.Signature, "base64"),
    true,
    "签名必须覆盖换行分隔的消息",
  );
  // 负向：换成空格分隔必须验不过（服务端会判 20403）
  const spaceMessage = newlineMessage.replaceAll("\n", " ");
  assert.equal(
    createVerify("SHA256").update(spaceMessage, "utf8").verify(publicKey, proof.Signature, "base64"),
    false,
    "空格分隔必须被拒绝",
  );
  assert.equal(makeDeviceProof("", "rt", "/p"), undefined, "没有密钥对时走旧契约");
});

test("sse: 命名事件解包（output / usage / done / error / 忽略）", () => {
  assert.deepEqual(unwrapTraeEvent({ event: "output", raw: '{"response":"hi"}' }), { kind: "output", delta: { content: "hi" } });
  const withCall = unwrapTraeEvent({ event: "output", raw: JSON.stringify({
    reasoning_content: "think",
    tool_calls: [{ index: 0, id: "c1", type: "function", function_call: { name: "read", arguments: "{\"a\"" } }],
  }) });
  assert.equal(withCall.kind, "output");
  assert.equal(withCall.delta["reasoning_content"], "think");
  assert.deepEqual(withCall.delta["tool_calls"], [{ index: 0, id: "c1", type: "function", function: { name: "read", arguments: "{\"a\"" } }]);
  assert.equal(unwrapTraeEvent({ event: "token_usage", raw: '{"total_tokens":5}' }).kind, "usage");
  assert.deepEqual(unwrapTraeEvent({ event: "done", raw: '{"finish_reason":"stop"}' }), { kind: "done", finishReason: "stop" });
  assert.equal(unwrapTraeEvent({ event: "error", raw: '{"code":4011,"message":"access_rejected"}' }).kind, "error");
  assert.equal(unwrapTraeEvent({ event: "metadata", raw: "{}" }).kind, "ignore");
  assert.equal(unwrapTraeEvent({ event: "output", raw: "not json" }).kind, "ignore");
});

test("sse: reader 多行 data + end() 冲刷残留", () => {
  const enc = new TextEncoder();
  const parser = createSseReader();
  assert.deepEqual(parser.push(enc.encode("event: output\ndata: a\n")), []);
  assert.deepEqual(parser.push(enc.encode("data: b\n\n")), [{ event: "output", raw: "a\nb" }]);
  parser.push(enc.encode("event: done\ndata: {}"));
  assert.deepEqual(parser.end(), [{ event: "done", raw: "{}" }]);
});

async function readAll(stream) {
  const reader = stream.getReader(); const dec = new TextDecoder(); let out = "";
  for (;;) { const { done, value } = await reader.read(); if (done) break; out += dec.decode(value, { stream: true }); }
  return out;
}

function sseBody(...events) {
  const enc = new TextEncoder();
  return new ReadableStream({ start(c) { for (const [event, data] of events) c.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); c.close(); } });
}

test("sse: 完整翻译（output → usage → done，工具调用改写 finish_reason）", async () => {
  const result = translateTraeSse(sseBody(
    ["output", { response: "Hel" }],
    ["output", { response: "lo" }],
    ["token_usage", { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }],
    ["done", { finish_reason: "stop" }],
  ), "glm-5.3-flash");
  assert.equal(await result.firstError(), undefined);
  const text = await readAll(result.stream);
  const frames = text.split("\n\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
  assert.equal(frames.length, 3);
  assert.equal(frames[0].choices[0].delta.content, "Hel");
  assert.equal(frames[1].choices[0].delta.content, "lo");
  assert.equal(frames[2].choices[0].finish_reason, "stop");
  assert.deepEqual(frames[2].usage, { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
  assert.match(text, /data: \[DONE\]/u);
});

test("sse: 本轮见过工具调用时 finish_reason 改写成 tool_calls", async () => {
  const result = translateTraeSse(sseBody(
    ["output", { tool_calls: [{ index: 0, id: "c1", function_call: { name: "read", arguments: "{}" } }] }],
    ["done", { finish_reason: "stop" }],
  ), "m");
  const text = await readAll(result.stream);
  const frames = text.split("\n\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
  assert.equal(frames[1].choices[0].finish_reason, "tool_calls");
});

test("sse: 首事件是 error 时不产出正文帧", async () => {
  const result = translateTraeSse(sseBody(["error", { code: 4011, message: "access_rejected" }]), "m");
  assert.match(await result.firstError(), /access_rejected/u);
  assert.equal(await readAll(result.stream), "");
});

test("wire: OpenAI 形状 → Trae 专有形状", () => {
  const tools = toTraeTools([{ type: "function", function: { name: "read", description: "d", parameters: { type: "object" } } }]);
  assert.equal(typeof tools[0].function.parameters, "string", "parameters 必须是 JSON 字符串");

  const messages = toTraeMessages([
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
    { role: "assistant", tool_calls: [{ id: "c1", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", content: "result" },
  ]);
  assert.equal(messages[0].content[0].text, "sys", "system 内联进首条 user");
  assert.equal(messages[0].content[1].text, "hi");
  assert.equal(messages[1].tool_calls[0].function_call.name, "read");
  assert.equal("tool_call_id" in messages[2], false, "工具结果不带 tool_call_id");

  const body = buildChatBody({
    model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "read", parameters: {} } }],
    reasoning_effort: "xhigh", max_tokens: 4096,
  }, {});
  assert.equal(body["app_version_code"], 20261124, "必须是纯数字版本码，不是 buildId");
  assert.equal(body["function"], "solo_agent");
  assert.equal(body["model_name"], "glm-5.3-flash");
  assert.equal(body["stream"], true);
  assert.equal(body["max_tokens"], 4096);
  assert.equal(typeof body["tools"][0].function.parameters, "string");
  assert.equal(body["custom_model"].config_source, 1, "config_source 必须是数字 1");
  assert.equal(body["custom_model"].reasoning_effort_level, "extra_high", "xhigh → extra_high");
  assert.equal(body["custom_model"].prompt_max_tokens, null, "默认不发 Max 标记");

  // `@function` 后缀只允许目录真正带数据的分组
  assert.equal(buildChatBody({ model: "m@chat_v3", messages: [] }, {})["function"], "chat_v3");
  assert.equal(buildChatBody({ model: "m@bogus", messages: [] }, {})["function"], "solo_agent");
  assert.equal(buildChatBody({ model: "m", messages: [], reasoning_effort: "off" }, {})["custom_model"], undefined);
  assert.equal(customModelOf("m", undefined), undefined);
});

test("connector: 能力声明与 custom wire", () => {
  const c = createTraeConnector();
  assert.equal(c.id, "trae");
  assert.equal(c.hosts.includes("trae-api-cn.mchost.guru"), true);
  assert.equal(c.hosts.includes("api.trae.cn"), true);
  assert.equal(c.wire.kind, "custom");
  assert.equal(c.capabilities.refresh, true);
  assert.equal(c.capabilities.login, undefined, "只能从本机客户端只读导入");
  assert.equal(c.capabilities.multiAccount, true, "Trae 客户端只有一个登录态，但 vault 可存多个账号");
});

test("catalog: 客户端 features 里的倍率进 label，缺失不编、Max 档让位给倍率", async () => {
  const { multiplierOf, parseGroup, toEntry } = await import("../src/connectors/trae/catalog.ts");
  assert.equal(multiplierOf({ consumption_rate: { enable: true, data: { rate: 0.11 } } }), 0.11);
  assert.equal(multiplierOf({ consumption_rate: { enable: false, data: { rate: 0.11 } } }), undefined, "disable 的不算");
  assert.equal(multiplierOf({ consumption_rate: { enable: true, data: { rate: "0.22" } } }), 0.22, "字符串数值也认");
  assert.equal(multiplierOf({ consumption_rate: { enable: true, data: { rate: 0 } } }), undefined);
  assert.equal(multiplierOf(undefined), undefined);

  const raw = [{
    name: "m1", display_name: "M1", is_preset: true,
    features: { consumption_rate: { enable: true, data: { rate: 0.11 } } },
    reasoning_effort_config: { default_level: "high", options: ["light", "high"] },
    context_window_tokens: { max: 200000 }, max_tokens: 32768,
  }, {
    name: "m2", display_name: "M2", is_preset: true,
    reasoning_effort_config: { default_level: "light" },
  }];
  const parsed = parseGroup(raw, "solo_agent");
  assert.equal(parsed[0].multiplier, 0.11);
  assert.equal(parsed[1].multiplier, undefined);
  assert.equal(toEntry(parsed[0], 200000).label, "×0.11", "倍率优先于默认档位当 label");
  assert.equal(toEntry(parsed[1], 200000).label, "light", "没倍率时保留原默认档位 label");
});

test("catalog: 现役 IDE 的冒号版 key 与下划线版 key 都按当前 uid 精确回退", async () => {
  const { readModelList } = await import("../src/connectors/trae/catalog.ts");
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "tandem-trae-key-"));
  const file = join(dir, "state.vscdb");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
  const insert = db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)");
  // 别的 uid 的行绝不能被命中
  insert.run("999999_AI.agent.model.model_list_map", JSON.stringify({ solo_agent: [{ name: "WRONG", is_preset: true }] }));
  // 当前 uid 只有冒号版（现役 IDE 部分版本）
  insert.run("727225757607818:AI.agent.model.model_list_map", JSON.stringify({ solo_agent: [{ name: "RIGHT", is_preset: true }] }));
  db.close();
  const previous = process.env.TRAE_STORAGE_DIR;
  process.env.TRAE_STORAGE_DIR = dir;
  try {
    const doc = await readModelList("727225757607818");
    assert.ok(doc !== undefined, "冒号版 key 必须可读");
    assert.equal(doc.solo_agent[0].name, "RIGHT", "不能串到别的 uid 的行");
    assert.equal(await readModelList(""), undefined, "空 uid 不查");
    assert.equal(await readModelList("4087331851865226"), undefined, "不存在的 uid 明确 undefined");
  } finally {
    if (previous === undefined) delete process.env.TRAE_STORAGE_DIR;
    else process.env.TRAE_STORAGE_DIR = previous;
  }
});

test("billing: 额度接口成功响应没有 code 字段，按 usage_summary 判定", async () => {
  const { fetchQuota } = await import("../src/connectors/trae/billing.ts");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    usage_summary: { consumed_amount: 12.5, total_amount: 500, consumption_ratio: 0.025 },
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const u = await fetchQuota({ accountId: "q1", label: "A", accessToken: "t", source: "import", extra: { deviceId: "d" } });
    assert.equal(u.balance, 487.5, "剩余 = total - consumed，不能因为没有 code 判失败");
  } finally {
    globalThis.fetch = original;
  }
});

test("billing: 额度接口 http 401 给明确原因，不填 0", async () => {
  const { fetchQuota } = await import("../src/connectors/trae/billing.ts");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ code: 4014, message: "not able to authenticate you" }), {
    status: 401, headers: { "content-type": "application/json" },
  });
  try {
    const u = await fetchQuota({ accountId: "q2", label: "A", accessToken: "t", source: "import", extra: {} });
    assert.equal(u.balance, undefined);
    assert.match(u.reason ?? "", /401/u);
  } finally {
    globalThis.fetch = original;
  }
});

test("billing: 鉴权类失败给可执行的重导入提示并标记终态", async () => {
  const { checkin } = await import("../src/connectors/trae/billing.ts");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    code: 1001, message: "We're sorry, but we are not able to authenticate you.",
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const o = await checkin({ accountId: "x", label: "A", accessToken: "t", source: "import", extra: { deviceId: "d" } });
    assert.equal(o.state, "failed");
    assert.match(o.reason ?? "", /重新 \/tandem import trae/u);
    assert.equal(o.terminal, true);
    assert.equal(o.retryable, false);
  } finally {
    globalThis.fetch = original;
  }
});

test("billing: did_checked_in 是设备级，不能据此跳过账号的 claim", async () => {
  const { checkin } = await import("../src/connectors/trae/billing.ts");
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    if (String(url).includes("checkin_credits/status")) {
      return new Response(JSON.stringify({ code: 0, checked_in: false, did_checked_in: true, enable: true, credits: 150 }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ code: 0, credits: 150 }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const o = await checkin({ accountId: "x", label: "A", accessToken: "t", source: "import", extra: { deviceId: "d" } });
    assert.equal(o.state, "claimed", "设备级已签不能挡住账号级 claim");
    assert.equal(calls.some((u) => u.includes("checkin_credits/claim")), true);
  } finally {
    globalThis.fetch = original;
  }
});

test("billing: 缺 x-device-id 本地短路并提示重导入", async () => {
  const { checkin } = await import("../src/connectors/trae/billing.ts");
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ code: 0, checked_in: false, enable: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const o = await checkin({ accountId: "x", label: "A", accessToken: "t", source: "import", extra: {} });
    assert.equal(o.state, "failed");
    assert.match(o.reason ?? "", /重新 \/tandem import trae/u);
    assert.equal(o.terminal, true);
    assert.equal(calls, 1, "不发注定 9004 的 claim");
  } finally {
    globalThis.fetch = original;
  }
});

test("billing: 只按基础积分记账/显示，额外奖励条件由上游决定不参与", async () => {
  const { checkin } = await import("../src/connectors/trae/billing.ts");
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = String(url).includes("checkin_credits/claim")
      ? { code: 0 }
      : { code: 0, checked_in: false, enable: true, credits: 50, extra_credits: 100 };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const o = await checkin({ accountId: "x", label: "A", accessToken: "t", source: "import", extra: { deviceId: "d" } });
    assert.equal(o.state, "claimed");
    assert.equal(o.gained, 50, "只记基础积分，不把不满足条件的额外 100 算进来");
    assert.match(o.message, /\+50 积分/u);
    assert.doesNotMatch(o.message, /100|额外/u, "不显示额外奖励");
  } finally {
    globalThis.fetch = original;
  }
});

test("billing: claim 响应的数字字段不被解析（参考实现只认 code/message）", async () => {
  const { checkin } = await import("../src/connectors/trae/billing.ts");
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => new Response(JSON.stringify(String(url).includes("checkin_credits/claim")
    ? { code: 0, credits: 999 }
    : { code: 0, checked_in: false, enable: true, credits: 50 }), {
    status: 200, headers: { "content-type": "application/json" },
  });
  try {
    const o = await checkin({ accountId: "x", label: "A", accessToken: "t", source: "import", extra: { deviceId: "d" } });
    assert.equal(o.gained, 50, "以 status 的基础积分为准");
    assert.match(o.message, /\+50 积分/u);
  } finally {
    globalThis.fetch = original;
  }
});

test("billing: 负数/无效的 credits 与 extra_credits 不污染 gained 和文案", async () => {
  const { checkin } = await import("../src/connectors/trae/billing.ts");
  const original = globalThis.fetch;
  const cred = { accountId: "x", label: "A", accessToken: "t", source: "import", extra: { deviceId: "d" } };
  const runWith = async (statusDoc) => {
    globalThis.fetch = async (url) => new Response(JSON.stringify(String(url).includes("checkin_credits/claim")
      ? { code: 0 } : statusDoc), { status: 200, headers: { "content-type": "application/json" } });
    return checkin(cred);
  };
  try {
    // 删掉 finitePositive 守卫后，负 credits 会进 gained/文案，这些断言会失败
    const a = await runWith({ code: 0, checked_in: false, enable: true, credits: -50, extra_credits: 100 });
    assert.equal(a.gained, undefined, "负的基础积分必须当缺席");
    assert.doesNotMatch(a.message, /-50|额外/u);
    const b = await runWith({ code: 0, checked_in: false, enable: true, credits: 50, extra_credits: -1 });
    assert.equal(b.gained, 50, "负的额外奖励不影响基础值");
    assert.doesNotMatch(b.message, /-1|额外/u);
  } finally {
    globalThis.fetch = original;
  }
});
