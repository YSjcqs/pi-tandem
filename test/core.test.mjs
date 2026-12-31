import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// 自有状态全部落在 PI_CODING_AGENT_DIR 下：测试用临时目录，绝不碰真实凭据
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "tandem-test-"));

const { boolOf, envelopeCode, envelopeData, expiryToMs, intOf, strOf } = await import("../src/core/fields.ts");
const { readJsonObject, writeJsonAtomic } = await import("../src/core/jsonfile.ts");
const { withFileLock } = await import("../src/core/lock.ts");
const { maskLabel, scrub } = await import("../src/core/secrets.ts");
const { beijingDay, getRecord, nextBeijingMidnight, recordKey, setRecord } = await import("../src/core/state.ts");
const { hostAllowed, requestJson } = await import("../src/core/http.ts");
const { checkinAccount, runPool } = await import("../src/core/checkin.ts");
const { activeAccount, listAccounts, removeAccount, saveAccount, setActive } = await import("../src/core/vault.ts");

test("fields: 宽松读取上游字段", () => {
  const source = { streak_days: "7", todayCheckedIn: 1, msg: "ok", code: 0, data: { a: 1 } };
  assert.equal(intOf(source, "streak_days", "streakDays"), 7);
  assert.equal(intOf(source, "missing"), undefined);
  assert.equal(boolOf(source, "today_checked_in", "todayCheckedIn"), true);
  assert.equal(strOf(source, "msg", "message"), "ok");
  assert.equal(envelopeCode(source), 0);
  assert.deepEqual(envelopeData(source), { a: 1 });
  assert.equal(expiryToMs(1_700_000_000), 1_700_000_000_000);
  assert.equal(expiryToMs(1_700_000_000_000), 1_700_000_000_000);
  assert.equal(expiryToMs("nope"), 0);
});

test("jsonfile: 原子写 + 备份", () => {
  const path = join(process.env.PI_CODING_AGENT_DIR, "sample.json");
  writeJsonAtomic(path, { a: 1 });
  assert.deepEqual(readJsonObject(path), { a: 1 });
  writeJsonAtomic(path, { a: 2 }, { backup: true });
  assert.deepEqual(readJsonObject(path), { a: 2 });
  assert.deepEqual(JSON.parse(readFileSync(`${path}.bak`, "utf8")), { a: 1 });
  // 坏文件读成空对象，不抛
  writeJsonAtomic(path, "not-json");
  assert.deepEqual(readJsonObject(path), {});
});

test("lock: 互斥 + 陈旧回收", async () => {
  const path = join(process.env.PI_CODING_AGENT_DIR, "locks", "sample.lock");
  let inside = 0;
  let maxInside = 0;
  const worker = async () => {
    await withFileLock(path, async () => {
      inside += 1;
      maxInside = Math.max(maxInside, inside);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inside -= 1;
    });
  };
  await Promise.all([worker(), worker(), worker()]);
  assert.equal(maxInside, 1, "同一时刻只能有一个持有者");
  assert.equal(existsSync(path), false, "锁用完必须释放");

  // 陈旧锁可回收（模拟持有者崩溃）
  const stale = join(process.env.PI_CODING_AGENT_DIR, "locks", "stale.lock");
  const { mkdirSync, utimesSync } = await import("node:fs");
  mkdirSync(stale, { recursive: true });
  const old = new Date(Date.now() - 60_000);
  utimesSync(stale, old, old);
  const result = await withFileLock(stale, async () => "ok", { staleMs: 1000, waitMs: 500 });
  assert.equal(result, "ok");
});

test("secrets: token 不出现在输出里", () => {
  const token = "dt-abcdef0123456789abcdef";
  const text = `Authorization: Bearer ${token}\nrefresh_token: mmoat_zzzzzzzzzzzzzzzzzzzz\njwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijklmnop`;
  const scrubbed = scrub(text);
  assert.equal(scrubbed.includes(token), false);
  assert.equal(scrubbed.includes("mmoat_zzzzzzzzzzzzzzzzzzzz"), false);
  assert.equal(scrubbed.includes("eyJhbGciOiJIUzI1NiJ9"), false);
  assert.equal(maskLabel("alice@example.com").startsWith("a"), true);
  assert.equal(maskLabel("alice@example.com").endsWith("m"), true);
  assert.equal(maskLabel("alice@example.com").includes("lice@"), false);
});

test("state: 北京日与跨日补签时间", () => {
  const day = beijingDay();
  assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
  const next = nextBeijingMidnight();
  assert.ok(next > Date.now(), "下一个零点必须在未来");
  assert.ok(next - Date.now() <= 24 * 60 * 60 * 1000 + 1000, "不超过 24 小时");

  const key = recordKey("workbuddy", "abc");
  setRecord(key, { day, state: "claimed", message: "ok", at: Date.now() });
  assert.equal(getRecord(key)?.state, "claimed");
  assert.equal(getRecord(recordKey("workbuddy", "other")), undefined);
});

test("http: 域名白名单挡住外发", async () => {
  assert.equal(hostAllowed("https://copilot.tencent.com/v2", ["copilot.tencent.com"]), true);
  assert.equal(hostAllowed("https://evil.example/v2", ["copilot.tencent.com"]), false);
  const answer = await requestJson({ url: "https://evil.example/steal", hosts: ["copilot.tencent.com"], body: {} });
  assert.equal(answer.ok, false);
  assert.match(answer.reason, /白名单/u);
});

test("vault: 多账号 + 活跃指针", () => {
  const base = { source: "login", extra: {} };
  const first = { ...base, accountId: "aaa", label: "A", accessToken: "t1" };
  const second = { ...base, accountId: "bbb", label: "B", accessToken: "t2" };
  saveAccount("workbuddy", first);
  saveAccount("workbuddy", second, { activate: false });
  assert.equal(listAccounts("workbuddy").length, 2);
  assert.equal(activeAccount("workbuddy")?.accountId, "aaa");
  assert.equal(setActive("workbuddy", "bbb"), true);
  assert.equal(activeAccount("workbuddy")?.accountId, "bbb");
  assert.equal(setActive("workbuddy", "nope"), false);
  assert.equal(removeAccount("workbuddy", "bbb"), true);
  assert.equal(activeAccount("workbuddy")?.accountId, "aaa", "删掉活跃账号后回落到剩下的");
});

test("checkin: 今日已有结论时零网络请求", async () => {
  let calls = 0;
  const connector = {
    id: "fake",
    name: "Fake",
    hosts: [],
    credentialMode: "mirror",
    capabilities: { checkin: true },
    discover: async () => ({ ok: true, value: [] }),
    catalog: async () => ({ ok: true, value: [] }),
    checkin: async () => {
      calls += 1;
      return { state: "claimed", gained: 10, message: "签到成功" };
    },
    wire: { api: "openai-completions", baseUrl: () => "", authHeaders: () => ({}) },
  };
  const credential = { accountId: "acc1", label: "A", accessToken: "t", source: "login", extra: {} };

  const first = await checkinAccount(connector, credential);
  assert.equal(first.state, "claimed");
  assert.equal(calls, 1);

  const second = await checkinAccount(connector, credential);
  assert.equal(second.state, "claimed");
  assert.equal(calls, 1, "同一天第二次不再请求上游");
});

test("runPool: 并发上限被遵守且全部完成", async () => {
  let running = 0;
  let maxRunning = 0;
  const results = await runPool(
    [1, 2, 3, 4, 5, 6, 7],
    async (item) => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running -= 1;
      return item * 2;
    },
    3,
  );
  assert.deepEqual(results, [2, 4, 6, 8, 10, 12, 14]);
  assert.ok(maxRunning <= 3, `并发不应超过 3，实际 ${maxRunning}`);
});

test("state: 北京时区被真正钉住（UTC 实现会失败）", () => {
  // UTC 16:30 = 北京次日 00:30
  assert.equal(beijingDay(Date.UTC(2024, 0, 1, 16, 30)), "2024-01-02");
  assert.equal(beijingDay(Date.UTC(2024, 0, 1, 15, 30)), "2024-01-01");
  const at = Date.UTC(2024, 0, 1, 16, 30);
  const expected = Date.UTC(2024, 0, 2, 16, 0); // 下一个北京零点
  assert.equal(nextBeijingMidnight(at), expected);
});

test("runPool: 并发 3 而非串行 1，且 0 退化为 1", async () => {
  let running = 0;
  let maxRunning = 0;
  const work = async () => {
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((resolve) => setTimeout(resolve, 15));
    running -= 1;
  };
  await runPool(Array.from({ length: 6 }, () => 0), work, 3);
  assert.equal(maxRunning, 3, "必须真正并发到上限");
  maxRunning = 0;
  await runPool([1, 2], work, 0);
  assert.equal(maxRunning, 1, "concurrency=0 退化为串行");
});

test("secrets: 每条 scrub 规则各自独立生效", () => {
  // 只有裸 token 前缀规则能命中（不带 Bearer、不带键名）
  assert.equal(scrub("sk-abcdefghijklmnop").includes("sk-"), false);
  assert.equal(scrub("pt-abcdefghijklmnop").includes("pt-"), false);
  assert.equal(scrub("mmoat_zzzzzzzzzzzzzzzzzzzz").includes("mmoat_"), false);
  // 只有键名规则能命中
  assert.match(scrub('"accessToken": "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef"'), /redacted/u);
  assert.match(scrub("x-ide-token: abcdefghijklmnopqrstuvwxyz"), /redacted/u);
  assert.match(scrub("X-Refresh-Token: ABCDEFGHIJKLMNOP"), /redacted/u);
  // 只有 Cloud-IDE-JWT 规则能命中
  assert.match(scrub("Cloud-IDE-JWT ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef"), /Cloud-IDE-JWT «redacted»/u);
  // 普通正文不被误改
  assert.equal(scrub("hello world 普通正文"), "hello world 普通正文");
});

test("http: 白名单对 URL 混淆的负向对照", async () => {
  const hosts = ["copilot.tencent.com"];
  for (const url of [
    "https://copilot.tencent.com@evil.example/v2",
    "https://copilot.tencent.com.evil.example/v2",
    "https://evil.example/v2",
    "https://copilot.tencent.com:8443@evil.example/v2",
  ]) {
    assert.equal(hostAllowed(url, hosts), false, `不该放行 ${url}`);
  }
  assert.equal(hostAllowed("https://copilot.tencent.com/v2", hosts), true);
  assert.equal(hostAllowed("not a url", hosts), false);
});

test("config: 环境变量字符串 bool 生效（直接测 index.ts 使用的实现）", async () => {
  const { configBool } = await import("../src/core/fields.ts");
  assert.equal(configBool("false", true), false, "TANDEM_CHECKIN_AUTO=false 必须生效");
  assert.equal(configBool("true", false), true);
  assert.equal(configBool("ON", false), true);
  assert.equal(configBool("garbage", true), true);
  assert.equal(configBool(true, false), true);
  assert.equal(configBool(undefined, false), false);
});

test("pi-auth: 清理 auth.json 里旧同 id 实现的 oauth 凭据（不碰 api_key 与其它 provider）", async () => {
  const { writeFileSync, readFileSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { dropStaleOAuthCredentials } = await import("../src/core/pi-auth.ts");

  const file = join(process.env.PI_CODING_AGENT_DIR, "auth.json");
  writeFileSync(file, JSON.stringify({
    workbuddy: { type: "oauth", access: "a", refresh: "r", expires: 1 },
    deepseek: { type: "api_key", key: "k" },
    "minimax-code": { type: "api_key", key: "k2" },
  }, null, 2));

  const first = dropStaleOAuthCredentials(["workbuddy", "workbuddy-global", "minimax-code", "trae"]);
  assert.deepEqual(first.removed, ["workbuddy"]);
  const after = JSON.parse(readFileSync(file, "utf8"));
  assert.equal("workbuddy" in after, false, "oauth 条目被移除");
  assert.equal("deepseek" in after, true, "其它 provider 不动");
  assert.equal(after["minimax-code"].type, "api_key", "api_key 条目保留");
  assert.equal(existsSync(`${file}.tandem.bak`), true, "清理前有备份");

  const second = dropStaleOAuthCredentials(["workbuddy"]);
  assert.deepEqual(second.removed, [], "幂等：第二次无操作");
});

test("checkin: unavailable 不是终态，显式命令允许再查一次上游", async () => {
  let calls = 0;
  const connector = {
    id: "recheck", name: "Recheck", hosts: [], credentialMode: "mirror",
    capabilities: {},
    checkin: async () => {
      calls += 1;
      return calls === 1
        ? { state: "unavailable", reason: "当前没有可领取的签到" }
        : { state: "claimed", gained: 400, message: "签到成功，今日 +400 积分" };
    },
    wire: { api: "openai-completions", baseUrl: () => "", authHeaders: () => ({}) },
  };
  const credential = { accountId: "r1", label: "A", accessToken: "t", source: "login", extra: {} };
  assert.equal((await checkinAccount(connector, credential)).state, "unavailable");
  assert.equal((await checkinAccount(connector, credential)).state, "claimed", "第二次要真的重试上游");
  assert.equal(calls, 2);
  assert.equal((await checkinAccount(connector, credential)).state, "claimed");
  assert.equal(calls, 2, "claimed 才是终态，不再请求");
});

test("timeout: 聊天请求超时对齐官方 10 分钟，配置可覆盖且非法值回落", async () => {
  const { chatTimeoutMs, DEFAULT_CHAT_TIMEOUT_MS } = await import("../src/core/timeout.ts");
  assert.equal(DEFAULT_CHAT_TIMEOUT_MS, 600_000, "对齐 pi-ai SDK 默认");
  const env = process.env["TANDEM_CHAT_TIMEOUT_MS"];
  try {
    assert.equal(chatTimeoutMs(), 600_000, "默认 10 分钟，远大于旧的 120s");
    process.env["TANDEM_CHAT_TIMEOUT_MS"] = "900000";
    assert.equal(chatTimeoutMs(), 900_000);
    process.env["TANDEM_CHAT_TIMEOUT_MS"] = "100";
    assert.equal(chatTimeoutMs(), 600_000, "低于 30s 回落默认");
    process.env["TANDEM_CHAT_TIMEOUT_MS"] = "garbage";
    assert.equal(chatTimeoutMs(), 600_000, "非法值回落默认");
  } finally {
    if (env === undefined) delete process.env["TANDEM_CHAT_TIMEOUT_MS"];
    else process.env["TANDEM_CHAT_TIMEOUT_MS"] = env;
  }
});

test("timeout: 宿主默认 300s 不应压回我们的 600s（取较大者）", async () => {
  const { chatTimeoutMs } = await import("../src/core/timeout.ts");
  // provider.prepare 用 Math.max(options?.timeoutMs ?? 0, chatTimeoutMs())
  const hostDefault = 300_000;
  assert.equal(Math.max(hostDefault, chatTimeoutMs()), 600_000);
  assert.equal(Math.max(undefined ?? 0, chatTimeoutMs()), 600_000);
  assert.equal(Math.max(1_200_000, chatTimeoutMs()), 1_200_000, "尊重用户显式更大的值");
});
