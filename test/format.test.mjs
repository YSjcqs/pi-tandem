import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "tandem-pure-"));

const fmt = await import("../src/ui/format.ts");

test("format: 数值格式", () => {
  assert.equal(fmt.formatTokens(1_000_000), "1000k");
  assert.equal(fmt.formatTokens(48_000), "48k");
  assert.equal(fmt.formatCredits(63990.1400001), "63990.14");
  assert.equal(fmt.formatMultiplier(1.38), "×1.38");
  assert.equal(fmt.formatMultiplier(0), "×0.00");
});

test("format: 账号名脱敏", () => {
  assert.equal(fmt.accountName("zewanhuang", "44cb8ecd18e5d577"), "z****g · 44cb8e");
  assert.equal(fmt.accountName("ab", "0123456789abcdef"), "a* · 012345");
});

test("format: 签到状态文案", () => {
  assert.equal(fmt.checkinStateText("claimed"), "今日已签");
  assert.equal(fmt.checkinStateText("already"), "今日已签");
  assert.equal(fmt.checkinStateText("unavailable"), "无活动");
  assert.equal(fmt.checkinStateText("failed"), "签到失败");
  assert.equal(fmt.checkinStateText("pending"), "未签");
  assert.equal(fmt.checkinStateText("unsupported"), "—");
  assert.equal(fmt.checkinStateText("enterprise"), "企业账号（不参与签到）");
  assert.equal(fmt.stateFromRecord("claimed"), "claimed");
  assert.equal(fmt.stateFromRecord("weird"), "failed");
});

test("format: 总览与状态栏", () => {
  assert.equal(fmt.overviewHeader(), "tandem · 平台总览");
  assert.equal(
    fmt.notLoggedInLine("WorkBuddy (CN)", "workbuddy"),
    "- WorkBuddy (CN)：未登录（/tandem login workbuddy 或 /tandem import workbuddy）",
  );
  assert.equal(
    fmt.accountLine("WorkBuddy (CN)", "zewanhuang", "44cb8ecd18e5d577", true, "claimed"),
    "- WorkBuddy (CN) · z****g · 44cb8e（当前）：今日已签",
  );
  assert.equal(
    fmt.accountLine("MiniMax Code", "mcode-abc123", "aabbccddeeff0011", false, "pending"),
    "- MiniMax Code · m****3 · aabbcc：未签",
  );
  assert.equal(
    fmt.accountLine("MiniMax Code", "mcode-abc123", "aabbccddeeff0011", true, "claimed", "积分 63990.14"),
    "- MiniMax Code · m****3 · aabbcc（当前）：今日已签 · 积分 63990.14",
  );
  assert.equal(fmt.overviewSummaryLine("签到 1/2"), "签到：签到 1/2");
  assert.equal(fmt.statusText(1, 2, false), "签到 1/2");
  assert.equal(fmt.statusText(1, 2, true), "签到 1/2（进行中）");
  assert.equal(fmt.statusText(0, 0, false), "", "没有账号时不占状态栏");
});

test("format: 自动签到通知", () => {
  assert.equal(fmt.autoCheckinHeadline(2, 3, 300), "自动签到：2 成功 / 3 个账号，合计 +300 积分");
  assert.equal(fmt.autoCheckinHeadline(0, 1, 0), "自动签到：0 成功 / 1 个账号");
  assert.equal(fmt.autoCheckinNothing(), "今日已签，无待签账号");
  assert.match(fmt.autoCheckinNothing(2), /2 个账号凭据失效已跳过/u);
  // 失败行必须脱敏
  const line = fmt.autoCheckinFailureLine("MiniMax Code", "401 Bearer mmoat_abcdef0123456789");
  assert.equal(line, "  ⚠ MiniMax Code：401 Bearer «redacted»");
});

test("format: 积分（读不到 ≠ 0）", () => {
  assert.equal(fmt.creditsText(undefined), undefined, "平台不支持时不显示");
  assert.equal(fmt.creditsText({ unit: "积分", balance: 63990.1400001 }), "积分 63990.14");
  assert.equal(fmt.creditsText({ unit: "积分", reason: "上游限流" }), "积分 读不到");
  assert.equal(fmt.doctorCreditsLine({ unit: "积分", balance: 12 }), "  积分：12 积分");
  assert.equal(fmt.doctorCreditsLine({ unit: "积分", reason: "http 429" }), "  积分：读不到（http 429）");
  assert.equal(fmt.doctorCreditsLine({ unit: "积分" }), "  积分：读不到（上游未说明）");
});

test("format: 模型列表", () => {
  assert.equal(fmt.modelsHeader("WorkBuddy (CN)", 42), "WorkBuddy (CN) · 42 个模型");
  const base = {
    id: "glm-5.3",
    name: "GLM-5.3",
    contextWindow: 1_000_000,
    maxTokens: 48_000,
    input: ["text"],
    reasoning: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  assert.equal(fmt.modelLine(base), "- glm-5.3 · GLM-5.3 · 1000k 窗口 / 48k 输出 · 思考");
  assert.equal(
    fmt.modelLine({ ...base, label: "×1.38", input: ["text", "image"] }),
    "- glm-5.3（×1.38） · GLM-5.3 · 1000k 窗口 / 48k 输出 · 思考·图像",
  );
  assert.equal(
    fmt.modelLine({ ...base, reasoning: false, name: "Plain" }),
    "- glm-5.3 · Plain · 1000k 窗口 / 48k 输出",
  );
});

test("format: 签到结果行", () => {
  assert.equal(
    fmt.checkinLine("WorkBuddy (CN)", "zewanhuang", "44cb8ecd18e5d577", { state: "claimed", gained: 100, message: "签到成功，今日 +100 积分" }),
    "- WorkBuddy (CN) · z****g · 44cb8e：签到成功，今日 +100 积分",
  );
  assert.equal(
    fmt.checkinLine("MiniMax Code", "mcode-abc123", "aabbccddeeff0011", { state: "failed", reason: "登录态失效", retryable: false }),
    "- MiniMax Code · m****3 · aabbcc：登录态失效",
  );
  assert.equal(fmt.noCheckinAccounts(), "没有可签到的账号");
});

test("format: 体检", () => {
  assert.equal(fmt.doctorHeader(), "tandem · 体检");
  assert.equal(fmt.doctorPlatformLine("MiniMax Code", "minimax-code"), "- MiniMax Code（minimax-code）");
  assert.equal(fmt.doctorCapabilitiesLine("discover、checkin", "mirror"), "  能力：discover、checkin；凭据模式：mirror");
  assert.equal(fmt.doctorCapabilitiesLine("", "mirror"), "  能力：无；凭据模式：mirror");
  assert.equal(fmt.doctorHostsLine(["a.example", "b.example"]), "  域名白名单：a.example, b.example");
  assert.equal(fmt.doctorShareLine("on"), "  共享轮换：已开启");
  assert.equal(fmt.doctorShareLine("off"), "  共享轮换：已关闭");
  assert.equal(fmt.doctorShareLine("undecided"), "  共享轮换：未决定（按只读镜像处理）");
  assert.equal(fmt.doctorNoAccountsLine(), "  账号：未登录");
  assert.equal(fmt.doctorAccountLine("zewanhuang", "44cb8ecd18e5d577", false), "  账号 z****g · 44cb8e：有效");
  assert.equal(
    fmt.doctorAccountLine("zewanhuang", "44cb8ecd18e5d577", true, "grant refused"),
    "  账号 z****g · 44cb8e：需要续期；上次续期失败：grant refused",
  );
  assert.equal(fmt.doctorLastCheckinLine("自动签到：1 成功 / 1 个账号"), "上次签到：自动签到：1 成功 / 1 个账号");
});

test("format: 单条消息", () => {
  assert.equal(fmt.specifyPlatform(["workbuddy", "minimax-code"]), "请指定平台：workbuddy / minimax-code");
  assert.equal(fmt.unknownPlatform("nope", ["workbuddy"]), "未知平台：nope（可用：workbuddy）");
  assert.equal(fmt.unknownSubcommand("foo", ["status", "login"]), "未知子命令：foo\n可用：status / login");
  assert.equal(fmt.notSupported("平台内登录", "Trae"), "Trae 不支持平台内登录");
  assert.equal(fmt.accountNotFound("xyz"), "找不到账号：xyz");
  assert.equal(fmt.noAccounts("Trae"), "Trae 还没有账号");
  assert.equal(fmt.selectAccountTitle("Trae"), "Trae：选择活跃账号");
  assert.equal(fmt.loginUrlMessage("打开链接", "https://x/y"), "打开链接\nhttps://x/y");
  assert.equal(fmt.loginFailed("超时"), "登录失败：超时");
  assert.equal(fmt.loginSuccess("Trae", "zewanhuang", "44cb8ecd18e5d577"), "已登录 Trae · z****g · 44cb8e");
  assert.equal(fmt.importFailed("读不了"), "导入失败：读不了");
  assert.equal(fmt.importNothing("Trae"), "没有发现 Trae 的本机登录态");
  assert.equal(fmt.importSuccess(["a****b · 111111", "c****d · 222222"]), "已导入 2 个账号：a****b · 111111、c****d · 222222");
  assert.equal(fmt.switchSuccess("Trae", "zewanhuang", "44cb8ecd18e5d577"), "已切换 Trae 的活跃账号为 z****g · 44cb8e");
  assert.equal(fmt.logoutSuccess("Trae", "Alice", "abc123"), "已从 tandem 移除 Trae 的账号 A***e · abc123（其他客户端的登录态未改动）");
  assert.equal(fmt.logoutNotFound("(无)"), "找不到要移除的账号：(无)");
  assert.equal(fmt.catalogFailed("503"), "拉取模型目录失败：503");
});

test("format: 共享轮换", () => {
  assert.equal(fmt.shareUsage(), "用法：/tandem share <platform> <on|off>");
  assert.equal(fmt.shareConsentTitle(), "共享 token 轮换");
  assert.match(fmt.shareConsentMessage("MiniMax Code"), /MiniMax Code 客户端共享 token 续期/u);
  assert.equal(fmt.shareEnabled("MiniMax Code"), "已开启 MiniMax Code 的共享轮换：tandem 可在客户端未运行时自行续期");
  assert.equal(fmt.shareDisabled("MiniMax Code"), "已关闭 MiniMax Code 的共享轮换：回到只读镜像（不自行续期）");
  assert.equal(
    fmt.shareUndecidedHint("MiniMax Code", "minimax-code"),
    "提示：MiniMax Code 当前为只读镜像（不自行续期）；如需 Pi 独立可用，执行 /tandem share minimax-code on",
  );
});

test("format: 密钥提取", () => {
  assert.equal(fmt.keyUsage(), "用法：/tandem key workbuddy");
  assert.equal(fmt.keyAlreadyReady(), "at-rest 密钥已就绪，无需再向桌面端提取");
  assert.equal(fmt.keyExtracted("C:\\WorkBuddy\\app.exe"), "已从桌面端提取 at-rest 密钥（C:\\WorkBuddy\\app.exe），后续导入无需再提取");
  assert.equal(
    fmt.keyNotFound("执行失败", []),
    "提取 at-rest 密钥失败：执行失败（没有找到候选可执行文件，可用 WORKBUDDY_APP_EXECUTABLE 指定）",
  );
  assert.equal(fmt.keyNotFound("执行失败", ["/opt/a", "/opt/b"]), "提取 at-rest 密钥失败：执行失败（候选：/opt/a、/opt/b）");
});

test("format: 账号池", () => {
  assert.equal(fmt.poolHeader(), "tandem · 账号池");
  assert.equal(fmt.poolPlatformLine("WorkBuddy (CN)", 2), "- WorkBuddy (CN)（2 个账号）");
  assert.equal(fmt.poolNoAccountsLine(), "  （无账号）");
  assert.equal(
    fmt.poolMemberLine("zewanhuang", "44cb8ecd18e5d577", false, 1070, "结论 ok；同模型可用", true),
    "  z****g · 44cb8e · 分数 1070 · 同模型 · 结论 ok；同模型可用",
  );
  assert.equal(
    fmt.poolMemberLine("zewanhuang", "44cb8ecd18e5d577", true, 70, "结论 ok；余额 1000", false),
    "  z****g · 44cb8e（当前） · 分数 70 · 结论 ok；余额 1000",
  );
});

test("format: 自动签到通知首行由 format 统一组装", async () => {
  const fmt2 = await import("../src/ui/format.ts");
  const outcomes = [
    { state: "claimed", gained: 100, message: "ok" },
    { state: "already", message: "ok" },
    { state: "unavailable", reason: "无活动" },
    { state: "failed", reason: "超时", retryable: true },
  ];
  const line = fmt2.autoCheckinReport(outcomes, 100, "签到 3/4");
  assert.equal(line, "自动签到：1 成功 / 4 个账号，合计 +100 积分（本次 1 新签 · 1 已签 · 1 无活动 · 1 失败；今日 签到 3/4）");
});

test("completions: 第二段参数补全必须保留已输入的子命令（Pi 会替换整段参数文本）", async () => {
  const { argumentCompletions } = await import("../src/ui/completions.ts");

  // 第一段：子命令
  const first = argumentCompletions("imp");
  assert.deepEqual(first, [{ value: "import ", label: "import" }]);
  // 尾随空格后进入第二段：平台 id，value 必须带上 "import "
  const second = argumentCompletions("import ");
  assert.ok(second && second.length > 0);
  assert.ok(second.some((item) => item.value === "import workbuddy" && item.label === "workbuddy"));
  // 已输入完整平台名（无尾随空格）回车接受补全时，带子命令的前缀保留
  const full = argumentCompletions("import workbuddy");
  assert.ok(full && full.length > 0);
  assert.ok(full.every((item) => item.value.startsWith("import workbuddy")));
  assert.ok(full.some((item) => item.value === "import workbuddy" && item.label === "workbuddy"));
  // 前缀补全同样保留子命令
  const prefix = argumentCompletions("import workb");
  assert.ok(prefix && prefix.some((item) => item.value === "import workbuddy"));
  assert.ok(prefix.every((item) => item.value.startsWith("import workb")));
  // share 的第三段
  const share = argumentCompletions("share minimax-code o");
  assert.ok(share && share.some((item) => item.value === "share minimax-code on"));
  assert.ok(share.every((item) => item.value.startsWith("share minimax-code o")));
  // key 只补 workbuddy 系列
  const key = argumentCompletions("key workb");
  assert.ok(key && key.length === 2 && key.every((item) => item.value.startsWith("key workbuddy")));
  // checkin 含 --all
  assert.ok(argumentCompletions("checkin --")?.some((item) => item.value === "checkin --all"));
  // 未知子命令不给建议
  assert.equal(argumentCompletions("bogus "), null);
});

test("format: 官方客户端待领状态文案", () => {
  assert.equal(fmt.checkinStateText("external"), "官方客户端待领");
});
