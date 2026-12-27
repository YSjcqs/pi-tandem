import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "tandem-pure-"));

const { accountIdOf, billingBases, chatBase, regionOf } = await import("../src/connectors/workbuddy/facts.ts");
const { parseDesktopDocument } = await import("../src/connectors/workbuddy/discover.ts");
const { readField } = await import("../src/connectors/workbuddy/at-rest.ts");
const { projectConfig } = await import("../src/connectors/workbuddy/catalog.ts");
const { parseStatus } = await import("../src/connectors/workbuddy/billing.ts");
const { isAllowedLoginUrl } = await import("../src/connectors/workbuddy/oauth.ts");
const { authHeaders, classifyFailure, normalizeSse, preparePayload, requestHeaders } = await import("../src/connectors/workbuddy/wire.ts");

function credential(extra) {
  return { accountId: "acc", label: "A", accessToken: "at", source: "login", extra };
}

test("facts: 区域判定与基址跟随签发域", () => {
  assert.equal(regionOf(""), "cn");
  assert.equal(regionOf("workbuddy.ai"), "global");
  assert.equal(regionOf("codebuddy.ai"), "global");
  assert.equal(regionOf("www.codebuddy.cn"), "cn");
  assert.equal(chatBase(credential({ domain: "" })), "https://copilot.tencent.com");
  assert.equal(chatBase(credential({ domain: "workbuddy.ai" })), "https://www.workbuddy.ai");
  assert.equal(chatBase(credential({ domain: "codebuddy.ai" })), "https://www.codebuddy.ai");
  assert.equal(billingBases(credential({ domain: "" })).length, 2);
  assert.equal(billingBases(credential({ domain: "workbuddy.ai" })).length, 1);
  assert.match(accountIdOf("u1", "n1"), /^[0-9a-f]{16}$/u);
  assert.equal(accountIdOf("u1", "n1"), accountIdOf("u1", "n1"), "同一账号 id 稳定");
  assert.notEqual(accountIdOf("u1", "n1"), accountIdOf("u2", "n1"));
});

test("discover: 嵌套与扁平两种凭据文档", () => {
  const nested = JSON.stringify({
    auth: { accessToken: "at", refreshToken: "rt", expiresAt: 1_700_000_000, domain: "workbuddy.ai" },
    account: { uid: "u1", uin: "n1", nickname: "Alice" },
  });
  const parsed = parseDesktopDocument(nested, undefined);
  assert.equal(parsed.credential?.accessToken, "at");
  assert.equal(parsed.credential?.refreshToken, "rt");
  assert.equal(parsed.credential?.expiresAtMs, 1_700_000_000_000, "秒级时间戳要换算成毫秒");
  assert.equal(parsed.credential?.label, "Alice");
  assert.equal(parsed.credential?.accountId, accountIdOf("u1", "n1"));

  const flat = parseDesktopDocument(JSON.stringify({ accessToken: "at2", uid: "u2" }), undefined);
  assert.equal(flat.credential?.accessToken, "at2");
  assert.equal(flat.credential?.extra["uid"], "u2");

  // 没有稳定身份的裸 token 不导入（否则两个裸 token 会算出同一个 id 互相覆盖）
  assert.equal(parseDesktopDocument(JSON.stringify({ accessToken: "at" }), undefined).credential, undefined);
  // 坏 JSON 不是「已加密」
  assert.deepEqual(parseDesktopDocument("not json", undefined), { encrypted: false });
});

test("discover: 加密字段缺密钥时报「读不了」而不是「未登录」", () => {
  const encrypted = JSON.stringify({
    auth: { accessToken: { $wbEncrypted: 1, envelope: "x" } },
    account: { uid: "u1" },
  });
  const parsed = parseDesktopDocument(encrypted, undefined);
  assert.equal(parsed.credential, undefined);
  assert.equal(parsed.encrypted, true);
});

// —— at-rest：按文档格式独立构造一个信封，验证 readField 能解开 ——
function lengthPrefixed(value) {
  const bytes = Buffer.from(value, "utf8");
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function buildAad(keyId) {
  const suite = Buffer.allocUnsafe(4);
  suite.writeUInt32BE(1, 0);
  return Buffer.concat([
    Buffer.from("WB-AAD\0", "latin1"),
    Buffer.from([0x01]),
    lengthPrefixed("WBEV1"),
    lengthPrefixed("sym-v1"),
    suite,
    lengthPrefixed(keyId),
    Buffer.from([0x02, 0x00, 0x00]),
  ]);
}

function encryptField(plaintext, secret) {
  const key = createHash("sha256").update(secret, "utf8").digest();
  const keyId = createHash("sha256").update(key).digest("hex").slice(0, 16);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(buildAad(keyId));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const envelope = {
    suite: 1,
    keyId,
    nonce: nonce.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
  return { $wbEncrypted: 1, envelope: Buffer.from(JSON.stringify(envelope), "utf8").toString("base64") };
}

test("at-rest: 字段加解密往返 + 错密钥拒绝", () => {
  const secret = "a-secret-key";
  const key = createHash("sha256").update(secret, "utf8").digest();
  const field = encryptField("token-value", secret);
  assert.equal(readField(field, undefined), undefined, "没有密钥一律读不了");
  assert.equal(readField(field, key), "token-value");
  assert.equal(readField("plain", key), "plain");
  assert.equal(readField(field, createHash("sha256").update("other", "utf8").digest()), undefined);
  assert.equal(readField({ $wbEncrypted: 1, envelope: "garbage" }, key), undefined);
});

test("catalog: 目录投影只保留真能用的模型", () => {
  const entries = projectConfig({
    agents: [{ name: "cli", models: ["glm-5.3", "deepseek-v4-pro", "no-tool", "custom-url", "disabled-one", "hidden", "auto"] }],
    availableModels: ["glm-5.3", "deepseek-v4-pro", "no-tool", "custom-url", "disabled-one", "auto"],
    models: [
      {
        id: "glm-5.3",
        name: "GLM-5.3",
        maxInputTokens: 1_000_000,
        maxOutputTokens: 48_000,
        supportsImages: true,
        credits: "x1.50",
        temperature: 0.6,
        reasoning: { supportedEfforts: ["low", "high"], defaultEffort: "high" },
      },
      { id: "deepseek-v4-pro", name: "Deepseek", maxInputTokens: 1_000_000, maxOutputTokens: 50_000, reasoning: { supportedEfforts: [] } },
      { id: "no-tool", name: "NoTool", maxInputTokens: 1000, maxOutputTokens: 100, supportsToolCall: false },
      { id: "custom-url", name: "Custom", maxInputTokens: 1000, maxOutputTokens: 100, url: "https://x" },
      { id: "disabled-one", name: "Disabled", maxInputTokens: 1000, maxOutputTokens: 100, disabled: true },
      { id: "hidden", name: "Hidden", maxInputTokens: 1000, maxOutputTokens: 100 },
      { id: "auto", name: "Auto", maxInputTokens: 1000, maxOutputTokens: 100 },
    ],
  });

  assert.deepEqual(entries.map((entry) => entry.id), ["glm-5.3", "deepseek-v4-pro"]);

  const glm = entries[0];
  assert.equal(glm.label, "×1.50");
  assert.deepEqual(glm.input, ["text", "image"]);
  assert.equal(glm.reasoning, true);
  assert.deepEqual(glm.thinkingLevelMap, { minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null });
  assert.equal(glm.samplingParams?.temperature, 0.6);
  assert.equal(glm.compat?.["maxTokensField"], "max_tokens");
  assert.deepEqual(glm.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

  const deepseek = entries[1];
  assert.equal(deepseek.reasoning, false);
  assert.equal(deepseek.thinkingLevelMap, undefined, "没有声明档位就不给映射");
  assert.equal(deepseek.label, undefined, "没有倍率就不标倍率");
  assert.deepEqual(deepseek.input, ["text"]);
});

test("wire: payload 改写（强制 stream / system 头 / 中和未授权开头 / tool_choice）", () => {
  const payload = preparePayload({
    messages: [
      { role: "developer", content: "dev note" },
      { role: "user", content: "hi" },
    ],
    tool_choice: "none",
    tools: [{ type: "function" }],
  });
  assert.equal(payload.stream, true);
  assert.equal(payload.messages[0].role, "system", "developer 归一成 system");
  assert.equal("tools" in payload, false, "tool_choice=none 时把 tools 一起摘掉");
  assert.equal("tool_choice" in payload, false);

  const neutralized = preparePayload({
    messages: [
      { role: "system", content: "You are Claude Code, Anthropic's official CLI for Claude." },
      { role: "user", content: [{ type: "text", text: "You are an AI agent powered by DeepSeek Harness." }] },
    ],
  });
  assert.equal(neutralized.messages[0].content.startsWith("You are a helpful assistant."), true);
  assert.equal(neutralized.messages[1].content[0].text.startsWith("You are a helpful assistant."), true);

  const withHead = preparePayload({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(withHead.messages[0].role, "system", "网关要求 messages 以 system 开头");
});

test("wire: 上游失败分类", () => {
  assert.equal(classifyFailure(402, "").kind, "hard_credit");
  assert.equal(classifyFailure(200, JSON.stringify({ code: 14018 })).kind, "hard_credit");
  assert.equal(classifyFailure(401, "").kind, "session_dead");
  assert.equal(classifyFailure(200, JSON.stringify({ code: 12153 })).kind, "session_dead");
  assert.equal(classifyFailure(200, JSON.stringify({ code: 11115 })).kind, "context_overflow");
  assert.equal(classifyFailure(200, JSON.stringify({ code: 11128 })).kind, "channel_reject");
  assert.equal(classifyFailure(200, JSON.stringify({ code: 14003 })).kind, "model_busy");
  assert.equal(classifyFailure(200, JSON.stringify({ code: 6021 })).kind, "model_queue");
  assert.equal(classifyFailure(429, "").kind, "soft_rate");
  assert.equal(classifyFailure(503, "").kind, "server");
  assert.equal(classifyFailure(400, "{}").kind, "client");
  // 限流绝不能被改写成 context overflow（那会让 Pi 误压缩）
  assert.notEqual(classifyFailure(429, "").kind, "context_overflow");
});

test("wire: 平台头与会话身份头", () => {
  const headers = authHeaders(credential({ uid: "u1", enterpriseId: "", domain: "workbuddy.ai" }));
  assert.equal(headers["Authorization"], "Bearer at");
  assert.equal(headers["X-User-Id"], "u1");
  assert.equal(headers["X-No-Enterprise-Id"], "1");
  assert.equal(headers["X-Domain"], "workbuddy.ai");
  assert.equal(headers["Origin"], "https://www.workbuddy.ai");

  const anonymous = authHeaders(credential({ uid: "", enterpriseId: "", domain: "" }));
  assert.equal(anonymous["X-No-User-Id"], "1");
  assert.equal(anonymous["X-No-Department-Info"], "1");

  const first = requestHeaders({ sessionId: "s1" });
  assert.equal(first["X-Conversation-ID"], "s1");
  assert.equal(first["X-Request-ID"], first["X-Conversation-Request-ID"]);
  assert.notEqual(requestHeaders({ sessionId: "s1" })["X-Request-ID"], first["X-Request-ID"], "每次请求一个新请求 id");
});

async function runSse(text) {
  const stream = new ReadableStream({
    start(controller) {
      if (text !== "") controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
  const reader = normalizeSse(stream).getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out;
}

function frames(...lines) {
  return `${lines.map((line) => `data: ${line}`).join("\n\n")}\n\n`;
}

test("wire: SSE 帧规范化", async () => {
  // 普通帧原样通过（只统一帧边界，不改 delta.content）
  const plain = await runSse(frames(JSON.stringify({ choices: [{ delta: { content: "hi" } }] }), "[DONE]"));
  assert.match(plain, /"content":"hi"/u);
  assert.match(plain, /\[DONE\]/u);

  // 无 index 的 arguments 分片归属到活跃调用；重复 id 被摘掉
  const tool = await runSse(frames(
    JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{\"a\"" } }] } }] }),
    JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: "call_1", function: { arguments: ":1}" } }] } }] }),
    JSON.stringify({ choices: [{ delta: { tool_calls: [{ function: { arguments: "}" } }] } }] }),
  ));
  const emitted = tool.split("\n\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));
  assert.equal(emitted[0].choices[0].delta.tool_calls[0].index, 0);
  assert.equal(emitted[1].choices[0].delta.tool_calls[0].index, 0, "分片归属同一个调用");
  assert.equal("id" in emitted[1].choices[0].delta.tool_calls[0], false, "重复 id 被摘掉");
  assert.equal(emitted[2].choices[0].delta.tool_calls[0].index, 0);

  // 坏帧 / 业务错误帧 / 空流都必须明确报错，不能静默 pending
  await assert.rejects(runSse(frames("{not json")), /坏 SSE JSON 帧/u);
  await assert.rejects(runSse(frames(JSON.stringify({ code: 14018, message: "no credit" }))), /SSE 报告错误/u);
  await assert.rejects(runSse(""), /未返回任何帧/u);
});

test("billing: 签到状态解析", () => {
  assert.deepEqual(
    parseStatus({ active: true, today_checked_in: 1, streak_days: "3", today_credit: 100 }),
    { active: true, todayCheckedIn: true, streakDays: 3, todayCredit: 100 },
  );
  assert.deepEqual(parseStatus({}), { active: false, todayCheckedIn: false });
});

test("oauth: 登录链接白名单", () => {
  assert.equal(isAllowedLoginUrl("https://www.codebuddy.cn/login?state=x"), true);
  assert.equal(isAllowedLoginUrl("https://www.workbuddy.ai/login?state=x"), true);
  assert.equal(isAllowedLoginUrl("https://evil.example/login"), false);
  assert.equal(isAllowedLoginUrl("https://www.codebuddy.cn.evil.example/login"), false);
  assert.equal(isAllowedLoginUrl("not a url"), false);
});

test("wire: createChatFetch 不跟随重定向", async () => {
  const { createChatFetch } = await import("../src/connectors/workbuddy/wire.ts");
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response("", { status: 302, headers: { location: "https://evil.example/steal" } });
  };
  try {
    const fetchImpl = createChatFetch({});
    const res = await fetchImpl("https://copilot.tencent.com/v2/chat/completions", { method: "POST" });
    assert.equal(res.status, 502, "3xx 必须被明确拒绝而不是当业务错误");
    assert.equal(calls, 1, "不能跟随到外域");
  } finally {
    globalThis.fetch = original;
  }
});

function makeJwt(payload) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(payload)}.sig`;
}

test("oauth: jwtIdentityOf 从 token payload 取身份，畸形 token 返回空", async () => {
  const { jwtIdentityOf } = await import("../src/connectors/workbuddy/oauth.ts");
  const id = jwtIdentityOf(makeJwt({ sub: "u-1", nickname: "昵称", enterprise_id: "ent-9" }));
  assert.equal(id.sub, "u-1");
  assert.equal(id.nickname, "昵称");
  assert.equal(id.enterpriseId, "ent-9");
  assert.equal(jwtIdentityOf("not-a-jwt").sub, "");
  assert.equal(jwtIdentityOf("a.!!!notbase64").sub, "");
});

test("oauth 登录: 优先用 /v2/plugin/account 的资料，旧 /login/account 回 12151 不影响", async () => {
  const { startLogin, pollLogin } = await import("../src/connectors/workbuddy/oauth.ts");
  const original = globalThis.fetch;
  const seen = [];
  const jwt = makeJwt({ sub: "jwt-uid", nickname: "jwt-nick" });
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    seen.push(u);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (u.includes("/v2/plugin/auth/state")) return json({ code: 0, data: { state: "st", authUrl: "https://www.codebuddy.cn/login?state=st" } });
    if (u.includes("/v2/plugin/auth/token")) return json({ code: 0, data: { accessToken: jwt, refreshToken: "rt", expiresIn: 3600, domain: "" } });
    if (u.endsWith("/v2/plugin/account")) {
      return json({ code: 0, data: { uid: "profile-uid", nickname: "profile-nick", uin: "9988", enterpriseId: "ent-1" } });
    }
    if (u.includes("/v2/plugin/login/account")) return json({ code: 12151, data: {} });
    return json({ code: 404 }, 404);
  };
  try {
    const started = await startLogin("cn");
    assert.ok(started.ok, started.ok ? "" : started.reason);
    const polled = await pollLogin(started.loginId);
    assert.equal(polled.done, true);
    assert.ok(polled.done && "credential" in polled, JSON.stringify(polled));
    assert.equal(polled.credential.extra.uid, "profile-uid");
    assert.equal(polled.credential.extra.uin, "9988");
    assert.equal(polled.credential.extra.enterpriseId, "ent-1");
    assert.equal(polled.credential.label, "profile-nick");
    assert.equal(seen.some((u) => u.endsWith("/v2/plugin/login/account")), false, "新端点成功则不需要旧端点");
  } finally {
    globalThis.fetch = original;
  }
});

test("oauth 登录: 两个资料端点都返回 12151 空资料时用 JWT 身份兜底", async () => {
  const { startLogin, pollLogin } = await import("../src/connectors/workbuddy/oauth.ts");
  const original = globalThis.fetch;
  const jwt = makeJwt({ sub: "jwt-uid-2", nickname: "jwt-nick-2", preferred_username: "pref" });
  globalThis.fetch = async (url) => {
    const u = String(url);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (u.includes("/v2/plugin/auth/state")) return json({ code: 0, data: { state: "st2", authUrl: "https://www.codebuddy.cn/login?state=st2" } });
    if (u.includes("/v2/plugin/auth/token")) return json({ code: 0, data: { accessToken: jwt, refreshToken: "rt", expiresIn: 3600 } });
    if (u.includes("/v2/plugin/")) return json({ code: 12151, msg: "12151:not choose login account", data: {} });
    return json({ code: 404 }, 404);
  };
  try {
    const started = await startLogin("cn");
    assert.ok(started.ok, started.ok ? "" : started.reason);
    const polled = await pollLogin(started.loginId);
    assert.ok(polled.done && "credential" in polled, JSON.stringify(polled));
    assert.equal(polled.credential.extra.uid, "jwt-uid-2");
    assert.equal(polled.credential.label, "jwt-nick-2");
    assert.match(polled.credential.accountId, /^[0-9a-f]{16}$/u);
  } finally {
    globalThis.fetch = original;
  }
});

test("oauth 登录: 令牌不是 JWT 且资料全空时明确报错，不用空身份建槽位", async () => {
  const { startLogin, pollLogin } = await import("../src/connectors/workbuddy/oauth.ts");
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (u.includes("/v2/plugin/auth/state")) return json({ code: 0, data: { state: "st3", authUrl: "https://www.codebuddy.cn/login?state=st3" } });
    if (u.includes("/v2/plugin/auth/token")) return json({ code: 0, data: { accessToken: "opaque-token", refreshToken: "rt", expiresIn: 3600 } });
    if (u.includes("/v2/plugin/")) return json({ code: 12151, data: {} });
    return json({ code: 404 }, 404);
  };
  try {
    const started = await startLogin("cn");
    assert.ok(started.ok, started.ok ? "" : started.reason);
    const polled = await pollLogin(started.loginId);
    assert.ok(polled.done && "reason" in polled);
    assert.match(polled.reason, /拿不到账号身份/u);
  } finally {
    globalThis.fetch = original;
  }
});

test("billing: 资源包条目缺剩余字段时给原因，不把空明细折成 0", async () => {
  const { fetchCredits } = await import("../src/connectors/workbuddy/billing.ts");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    code: 0, data: { Accounts: [{ PackageType: "x" }] },
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const usage = await fetchCredits({ accountId: "a", label: "A", accessToken: "t", source: "login", extra: {} });
    assert.equal(usage.balance, undefined);
    assert.match(usage.reason ?? "", /没有资源包明细/u);
  } finally {
    globalThis.fetch = original;
  }
});

test("billing: 签到状态与积分失败文案按调用场景区分，不再都叫「计费接口」", async () => {
  const { checkinAccount, fetchCredits } = await import("../src/connectors/workbuddy/billing.ts");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response("<html>401 Authorization Required</html>", { status: 401 });
  const cred = { accountId: "label-test", label: "A", accessToken: "t", source: "login", extra: {} };
  try {
    const outcome = await checkinAccount(cred, AbortSignal.timeout(5000));
    assert.match(outcome.reason ?? "", /签到状态查询接口不可用/u, "签到失败不能报成计费接口");
    const usage = await fetchCredits(cred, AbortSignal.timeout(5000));
    assert.match(usage.reason ?? "", /积分查询接口不可用/u);
  } finally {
    globalThis.fetch = original;
  }
});

test("billing: HTML 401 明确说登录态失效而不是 WAF 猜测", async () => {
  const { checkinAccount } = await import("../src/connectors/workbuddy/billing.ts");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response("<html>401 Authorization Required</html>", { status: 401 });
  try {
    const o = await checkinAccount({ accountId: "x", label: "A", accessToken: "t", source: "login", extra: { domain: "www.codebuddy.cn" } }, AbortSignal.timeout(5000));
    assert.equal(o.state, "failed");
    assert.match(o.reason ?? "", /该账号的登录态已失效，需重新登录/u);
    assert.equal(o.retryable, false);
  } finally {
    globalThis.fetch = original;
  }
});

test("billing: 10001 按文案分流为已领 / 无活动，企业号发请求前短路", async () => {
  const { checkinAccount } = await import("../src/connectors/workbuddy/billing.ts");
  const original = globalThis.fetch;
  const cred = (extra = {}) => ({ accountId: "x", label: "A", accessToken: "t", source: "login", extra });
  const status = () => new Response(JSON.stringify({ code: 0, data: { active: true, today_checked_in: false } }), {
    status: 200, headers: { "content-type": "application/json" },
  });
  try {
    // 企业号：一次请求都不该发
    globalThis.fetch = async () => { throw new Error("不该发请求"); };
    const ent = await checkinAccount(cred({ enterpriseId: "ent1" }));
    assert.equal(ent.state, "unavailable");
    assert.match(ent.reason ?? "", /企业账号不支持/u);

    for (const [text, expected] of [
      ["今天已签到，请明天再来", "already"],
      ["签到活动未开启或已过期", "unavailable"],
      ["企业账号不支持该操作", "unavailable"],
    ]) {
      globalThis.fetch = async (url) => String(url).includes("daily-checkin")
        ? new Response(JSON.stringify({ code: 10001, msg: text }), { status: 400, headers: { "content-type": "application/json" } })
        : status();
      const o = await checkinAccount(cred());
      assert.equal(o.state, expected, text);
    }
  } finally {
    globalThis.fetch = original;
  }
});
