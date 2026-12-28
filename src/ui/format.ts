/**
 * UI 显示规格的**唯一实现**：所有文案与格式都在这里。
 *
 * 改显示只改这个文件；`test/format.test.mjs` 钉住每条文案，
 * `docs/DESIGN.md` §10.5 是这份代码的说明（内容 + 格式）。
 *
 * 通用规则：
 *   · 账号一律显示为「掩码标签 · accountId 前 6 位」，绝不带 token；
 *   · 所有给人看的文本过一遍 `scrub()`；
 *   · 未知 ≠ 0：读不到的字段给原因，不填 0。
 */

import { formatMultiplier } from "../core/fields.ts";
import { displayLabel, scrub } from "../core/secrets.ts";
import type { CatalogEntry, CheckinOutcome, StatusInfo, UsageSnapshot } from "../core/types.ts";

// —— 数值 ——

/** token 数按 k 取整：`1000000 → 1000k`。 */
export function formatTokens(tokens: number): string {
  return `${Math.round(tokens / 1000)}k`;
}

/** 积分保留两位小数：`63990.14`。 */
export function formatCredits(value: number): string {
  return (Math.round(value * 100) / 100).toString();
}

/** 倍率格式的唯一实现下沉在 core/fields.ts（connector 与 UI 共用），这里重导出保持单一入口。 */
export { formatMultiplier };

// —— 账号与签到状态 ——

export function accountName(label: string, accountId: string): string {
  return displayLabel(label, accountId);
}

export type CheckinState = "claimed" | "already" | "unavailable" | "failed" | "pending" | "unsupported" | "enterprise" | "external";

export function checkinStateText(state: CheckinState): string {
  switch (state) {
    case "claimed":
    case "already":
      return "今日已签";
    case "unavailable":
      return "无活动";
    case "failed":
      return "签到失败";
    case "pending":
      return "未签";
    case "unsupported":
      return "—";
    case "enterprise":
      return "企业账号（不参与签到）";
    case "external":
      return "官方客户端待领";
  }
}

/** 落盘记录里的 state → 显示状态（未知值按失败处理）。 */
export function stateFromRecord(state: string): CheckinState {
  if (state === "claimed" || state === "already" || state === "unavailable" || state === "failed") return state;
  return "failed";
}

// —— 总览 `/tandem` ——

export function overviewHeader(): string {
  return "tandem · 平台总览";
}

export function notLoggedInLine(name: string, id: string): string {
  return `- ${name}：未登录（/tandem login ${id} 或 /tandem import ${id}）`;
}

export function accountLine(
  name: string,
  label: string,
  accountId: string,
  active: boolean,
  state: CheckinState,
  credits?: string,
): string {
  const tail = credits === undefined ? "" : ` · ${credits}`;
  return `- ${name} · ${accountName(label, accountId)}${active ? "（当前）" : ""}：${checkinStateText(state)}${tail}`;
}

/** 积分展示：读不到就给「读不到」，绝不显示 0。 */
export function creditsText(usage: UsageSnapshot | undefined): string | undefined {
  if (usage === undefined) return undefined;
  if (usage.balance !== undefined) return `积分 ${formatCredits(usage.balance)}`;
  return "积分 读不到";
}

export function overviewSummaryLine(summary: string): string {
  return `签到：${summary}`;
}

// —— 状态栏（footer） ——

/**
 * footer 的一句话。三段可独立存在：签到计数、当前账号、积分。
 * 非 tandem 模型不传 info，账号段整体不显示；读不到积分只显示「积分 读不到」，绝不填 0。
 */
export function statusText(done: number, total: number, running: boolean, info?: StatusInfo): string {
  const checkin = total === 0 ? "" : `签到 ${done}/${total}${running ? "（进行中）" : ""}`;
  if (info === undefined) return checkin;
  const credits = info.usage === undefined
    ? " · 积分 读不到"
    : ` · ${creditsText(info.usage) ?? "积分 读不到"}`;
  const tail = `${scrub(info.account)}${credits}`;
  return checkin === "" ? tail : `${checkin} · ${tail}`;
}

/** 汇总用的今日计数（不带「进行中」后缀）。 */
export function statusCountText(done: number, total: number): string {
  return total === 0 ? "" : `签到 ${done}/${total}`;
}

// —— 自动签到通知 ——

export function autoCheckinHeadline(claimed: number, total: number, gained: number): string {
  return `自动签到：${claimed} 成功 / ${total} 个账号${gained > 0 ? `，合计 +${gained} 积分` : ""}`;
}

/** 批次结果的完整汇总（含已签/无活动/失败），与状态栏口径一致。 */
export function autoCheckinSummary(outcomes: readonly CheckinOutcome[]): string {
  const count = (state: CheckinOutcome["state"]): number => outcomes.filter((outcome) => outcome.state === state).length;
  const parts = [`本次 ${count("claimed")} 新签`, `${count("already")} 已签`, `${count("unavailable")} 无活动`, `${count("failed")} 失败`];
  return parts.join(" · ");
}

/** 自动签到通知首行：批次结果 + 完整汇总 + 今日计数。 */
export function autoCheckinReport(outcomes: readonly CheckinOutcome[], gained: number, todayCount: string): string {
  const claimed = outcomes.filter((outcome) => outcome.state === "claimed").length;
  return `${autoCheckinHeadline(claimed, outcomes.length, gained)}（${autoCheckinSummary(outcomes)}；今日 ${todayCount}）`;
}

/** 今日没有待签账号时的记录（写进状态，doctor 会显示）。 */
export function autoCheckinNothing(terminalFailures: number = 0): string {
  return terminalFailures === 0
    ? "今日已签，无待签账号"
    : `今日已签，无待签账号；${terminalFailures} 个账号凭据失效已跳过（重新登录后可用 /tandem checkin 重试）`;
}

export function autoCheckinFailureLine(connectorName: string, reason: string): string {
  return `  ⚠ ${connectorName}：${scrub(reason)}`;
}

// —— `/tandem models` ——

export function modelsHeader(name: string, count: number): string {
  return `${name} · ${count} 个模型`;
}

export function modelLine(entry: CatalogEntry): string {
  const label = entry.label === undefined ? "" : `（${entry.label}）`;
  const flags = [entry.reasoning ? "思考" : "", entry.input.includes("image") ? "图像" : ""]
    .filter((flag) => flag !== "")
    .join("·");
  return `- ${entry.id}${label} · ${entry.name} · ${formatTokens(entry.contextWindow)} 窗口 / ${formatTokens(entry.maxTokens)} 输出${flags === "" ? "" : ` · ${flags}`}`;
}

// —— `/tandem checkin` ——

export function checkinLine(name: string, label: string, accountId: string, outcome: CheckinOutcome): string {
  const text = outcome.state === "failed" || outcome.state === "unavailable" ? outcome.reason : outcome.message;
  return `- ${name} · ${accountName(label, accountId)}：${scrub(text)}`;
}

export function noCheckinAccounts(): string {
  return "没有可签到的账号";
}

// —— `/tandem doctor` ——

export function doctorHeader(): string {
  return "tandem · 体检";
}

export function doctorPlatformLine(name: string, id: string): string {
  return `- ${name}（${id}）`;
}

export function doctorCapabilitiesLine(capabilities: string, mode: string): string {
  return `  能力：${capabilities === "" ? "无" : capabilities}；凭据模式：${mode}`;
}

export function doctorHostsLine(hosts: readonly string[]): string {
  return `  域名白名单：${hosts.join(", ")}`;
}

export function doctorShareLine(state: "on" | "off" | "undecided"): string {
  const text = state === "on" ? "已开启" : state === "off" ? "已关闭" : "未决定（按只读镜像处理）";
  return `  共享轮换：${text}`;
}

export function doctorNoAccountsLine(): string {
  return "  账号：未登录";
}

export function doctorAccountLine(label: string, accountId: string, needsRefresh: boolean, error?: string): string {
  const state = needsRefresh ? "需要续期" : "有效";
  return `  账号 ${accountName(label, accountId)}：${state}${error === undefined ? "" : `；上次续期失败：${scrub(error)}`}`;
}

/** 体检里的积分行：读不到时给出原因（比总览的「读不到」更详细）。 */
export function doctorCreditsLine(usage: UsageSnapshot): string {
  if (usage.balance !== undefined) return `  积分：${formatCredits(usage.balance)} ${usage.unit}`;
  return `  积分：读不到（${scrub(usage.reason ?? "上游未说明")}）`;
}

export function doctorLastCheckinLine(summary: string): string {
  return `上次签到：${scrub(summary)}`;
}

// —— 单条消息 ——

export function specifyPlatform(ids: readonly string[]): string {
  return `请指定平台：${ids.join(" / ")}`;
}

export function unknownPlatform(id: string, ids: readonly string[]): string {
  return `未知平台：${id}（可用：${ids.join(" / ")}）`;
}

export function unknownSubcommand(sub: string, subs: readonly string[]): string {
  return `未知子命令：${sub}\n可用：${subs.join(" / ")}`;
}

export function commandFailed(reason: string): string {
  return `命令执行失败：${scrub(reason)}`;
}

export function notSupported(what: string, name: string): string {
  return `${name} 不支持${what}`;
}

export function accountNotFound(target: string): string {
  return `找不到账号：${target}`;
}

export function noAccounts(name: string): string {
  return `${name} 还没有账号`;
}

export function selectAccountTitle(name: string): string {
  return `${name}：选择活跃账号`;
}

export function loginUrlMessage(instructions: string, url: string): string {
  return `${instructions}\n${url}`;
}

export function loginFailed(reason: string): string {
  return `登录失败：${scrub(reason)}`;
}

export function loginSuccess(name: string, label: string, accountId: string): string {
  return `已登录 ${name} · ${accountName(label, accountId)}`;
}

export function importFailed(reason: string): string {
  return `导入失败：${scrub(reason)}`;
}

export function importNothing(name: string): string {
  return `没有发现 ${name} 的本机登录态`;
}

export function importSuccess(labels: readonly string[]): string {
  return `已导入 ${labels.length} 个账号：${labels.join("、")}`;
}

export function switchSuccess(name: string, label: string, accountId: string): string {
  return `已切换 ${name} 的活跃账号为 ${accountName(label, accountId)}`;
}

export function logoutSuccess(name: string, label: string, accountId: string): string {
  return `已从 tandem 移除 ${name} 的账号 ${accountName(label, accountId)}（其他客户端的登录态未改动）`;
}

export function logoutNotFound(target: string): string {
  return `找不到要移除的账号：${target}`;
}

export function catalogFailed(reason: string): string {
  return `拉取模型目录失败：${scrub(reason)}`;
}

// —— `/tandem share` ——

export function shareUsage(): string {
  return "用法：/tandem share <platform> <on|off>";
}

export function shareConsentTitle(): string {
  return "共享 token 轮换";
}

export function shareConsentMessage(name: string): string {
  return `开启后，tandem 会与 ${name} 客户端共享 token 续期（写回其凭据文件）。两个进程同时续期会吊销整族 token，因此用锁串行。是否开启？`;
}

export function shareEnabled(name: string): string {
  return `已开启 ${name} 的共享轮换：tandem 可在客户端未运行时自行续期`;
}

export function shareDisabled(name: string): string {
  return `已关闭 ${name} 的共享轮换：回到只读镜像（不自行续期）`;
}

export function shareUndecidedHint(name: string, id: string): string {
  return `提示：${name} 当前为只读镜像（不自行续期）；如需 Pi 独立可用，执行 /tandem share ${id} on`;
}

// —— `/tandem pool` ——

export function poolHeader(): string {
  return "tandem · 账号池";
}

export function poolPlatformLine(name: string, count: number): string {
  return `- ${name}（${count} 个账号）`;
}

export function poolMemberLine(label: string, accountId: string, active: boolean, score: number, reason: string, modelMatch: boolean): string {
  return `  ${accountName(label, accountId)}${active ? "（当前）" : ""} · 分数 ${score}${modelMatch ? " · 同模型" : ""} · ${reason}`;
}

export function poolNoAccountsLine(): string {
  return "  （无账号）";
}

// —— `/tandem key` ——

export function keyUsage(): string {
  return "用法：/tandem key workbuddy";
}

export function keyAlreadyReady(): string {
  return "at-rest 密钥已就绪，无需再向桌面端提取";
}

export function keyExtracted(selected: string): string {
  return `已从桌面端提取 at-rest 密钥（${scrub(selected)}），后续导入无需再提取`;
}

export function keyNotFound(reason: string, candidates: readonly string[]): string {
  const paths = candidates.length === 0
    ? "（没有找到候选可执行文件，可用 WORKBUDDY_APP_EXECUTABLE 指定）"
    : `（候选：${candidates.map((candidate) => scrub(candidate)).join("、")}）`;
  return `提取 at-rest 密钥失败：${scrub(reason)}${paths}`;
}

// —— `/tandem growth` ——

export function growthHeader(): string {
  return "tandem · 成长中心";
}

export function growthNotSupported(name: string): string {
  return `${name} 没有个人成长体系（成长中心仅国内个人账号）`;
}

export function growthUsage(): string {
  return "用法：/tandem growth workbuddy [status|tasks|streak|travel]";
}
