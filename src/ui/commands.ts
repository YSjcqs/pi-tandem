/**
 * `/tandem` 命令族：单个根命令 + 子命令参数（命令面板里只占一条，冲突面只有一处）。
 *
 * 所有显示文案与格式都在 `format.ts`；这里只做取数与流程。
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { checkinAccount } from "../core/checkin.ts";
import { activeCredential, freshCredential, lastRefreshError, needsRefresh, poolMembers } from "../core/credentials.ts";
import { displayLabel, maskLabel, scrub } from "../core/secrets.ts";
import { hostAllowed } from "../core/http.ts";
import { CONNECTORS, connectorIds, findConnector } from "../core/registry.ts";
import type { CheckinScheduler } from "../core/scheduler.ts";
import { beijingDay, getRecord, recordKey } from "../core/state.ts";
import type { CatalogEntry, Connector, Credential } from "../core/types.ts";
import { activeAccountId, listAccounts, removeAccount, saveAccount, setActive } from "../core/vault.ts";
import { getPref } from "../core/state.ts";
import { rankPool } from "../core/failover.ts";
import { currentModelId } from "../core/credentials.ts";
import { writeAccountCatalog } from "../core/catalog-cache.ts";
import { probeAtRestKey } from "../connectors/workbuddy/desktop-key.ts";
import { growthStatus, runGrowthStreak, runGrowthTasks, runGrowthTravel, supportsGrowth } from "../connectors/workbuddy/growth.ts";
import { atRestKey } from "../connectors/workbuddy/at-rest.ts";
import { dataDir } from "../core/paths.ts";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as fmt from "./format.ts";
import { SUBCOMMANDS, argumentCompletions } from "./completions.ts";

export interface TandemDeps {
  scheduler: CheckinScheduler;
  /** 登录/导入成功后补注册 provider（无凭据时不注册，避免顶掉同 id 的其他扩展）。 */
  ensureProvider(connector: Connector): void;
  /** 拉一次目录并立即生效（登录/导入/切号后调用）。 */
  syncCatalog(connector: Connector, signal?: AbortSignal): Promise<void>;
}

export function registerTandemCommand(pi: ExtensionAPI, deps: TandemDeps): void {
  pi.registerCommand("tandem", {
    description: "桥接其他 agent 的账号：登录 / 导入 / 签到 / 模型 / 体检",
    getArgumentCompletions: (prefix) => argumentCompletions(prefix),
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/u).filter((part) => part !== "");
      const sub = (parts[0] ?? "status").toLowerCase();
      try {
        await dispatch(pi, deps, sub, parts.slice(1), ctx);
      } catch (error) {
        // 命令失败必须看得见：否则用户只会觉得「没反应」
        ctx.ui.notify(fmt.commandFailed(error instanceof Error ? error.message : String(error)), "error");
      }
    },
  });
}

async function dispatch(
  pi: ExtensionAPI,
  deps: TandemDeps,
  sub: string,
  rest: readonly string[],
  ctx: ExtensionCommandContext,
): Promise<void> {
  switch (sub) {
    case "status":
      return overview(deps, ctx);
    case "login":
      return loginCommand(pi, deps, rest[0], ctx);
    case "import":
      return importCommand(deps, rest[0], ctx);
    case "use":
      // 掩码显示名形如「A***e · abc123」含空格，账号参数要按整段还原
      return useCommand(deps, rest[0], rest.length > 1 ? rest.slice(1).join(" ") : undefined, ctx);
    case "checkin":
      return checkinCommand(deps, rest[0], ctx);
    case "models":
      return modelsCommand(rest[0], ctx);
    case "doctor":
      return doctorCommand(deps, ctx);
    case "logout":
      return logoutCommand(deps, rest[0], rest.length > 1 ? rest.slice(1).join(" ") : undefined, ctx);
    case "share":
      return shareCommand(deps, rest[0], rest[1], ctx);
    case "key":
      return keyCommand(rest[0], ctx);
    case "pool":
      return poolCommand(ctx);
    case "growth":
      return growthCommand(rest[0], rest[1], ctx);
    default:
      ctx.ui.notify(fmt.unknownSubcommand(sub, SUBCOMMANDS), "warning");
  }
}

function requireConnector(id: string | undefined, ctx: ExtensionCommandContext): Connector | undefined {
  if (id === undefined) {
    ctx.ui.notify(fmt.specifyPlatform(connectorIds()), "warning");
    return undefined;
  }
  const connector = findConnector(id);
  if (connector === undefined) {
    ctx.ui.notify(fmt.unknownPlatform(id, connectorIds()), "warning");
    return undefined;
  }
  return connector;
}

function checkinStateOf(connector: Connector, account: Credential): fmt.CheckinState {
  if (connector.checkin === undefined) return "unsupported";
  // 企业账号不参与签到，明确标注而非读旧记录
  if (connector.checkinEligible !== undefined && !connector.checkinEligible(account)) return "enterprise";
  const record = getRecord(recordKey(connector.id, account.accountId));
  if (record === undefined || record.day !== beijingDay()) return "pending";
  // MiniMax 只读签到把「官方客户端今日待领」映射为 unavailable，单独显示为待领而非「无活动」
  if (connector.id === "minimax-code" && /官方客户端今日签到待领/u.test(record.message)) return "external";
  return fmt.stateFromRecord(record.state);
}

async function overview(deps: TandemDeps, ctx: ExtensionCommandContext): Promise<void> {
  const lines = [fmt.overviewHeader()];
  for (const connector of CONNECTORS) {
    const accounts = listAccounts(connector.id);
    // 未登录的平台不进总览：列表只展示真实账号
    if (accounts.length === 0) continue;
    const active = activeAccountId(connector.id);
    for (const account of accounts) {
      // 积分是显式命令才拉的（不在启动路径上）；读不到只影响这一行
      const usage = connector.usage === undefined
        ? undefined
        : await connector.usage(await freshCredential(connector, account, ctx.signal), ctx.signal);
      lines.push(fmt.accountLine(
        connector.name,
        account.label,
        account.accountId,
        account.accountId === active,
        checkinStateOf(connector, account),
        fmt.creditsText(usage),
      ));
    }
  }
  const summary = deps.scheduler.summary();
  if (summary !== "") lines.push(fmt.overviewSummaryLine(summary));
  ctx.ui.notify(lines.join("\n"), "info");
}

function poolCommand(ctx: ExtensionCommandContext): void {
  const lines = [fmt.poolHeader()];
  const outcomes = getPref("pool.outcomes");
  const map = typeof outcomes === "object" && outcomes !== null && !Array.isArray(outcomes)
    ? outcomes as Record<string, { outcome: string; at: number }>
    : {};
  for (const connector of CONNECTORS) {
    const accounts = listAccounts(connector.id);
    lines.push(fmt.poolPlatformLine(connector.name, accounts.length));
    if (accounts.length === 0) { lines.push(fmt.poolNoAccountsLine()); continue; }
    // 与换号打分同源：直接复用 poolMembers，避免两处 fallback 逻辑漂移
    const ranked = rankPool(poolMembers(connector), Date.now(), currentModelId(connector.id));
    const active = activeAccountId(connector.id);
    for (const account of accounts) {
      const found = ranked.find((entry) => entry.accountId === account.accountId);
      lines.push(fmt.poolMemberLine(
        account.label, account.accountId, account.accountId === active,
        found?.score ?? 0, found?.reason ?? "未评分", found?.modelMatch ?? false,
      ));
    }
  }
  ctx.ui.notify(lines.join("\n"), "info");
}

async function growthCommand(id: string | undefined, action: string | undefined, ctx: ExtensionCommandContext): Promise<void> {
  const connector = requireConnector(id, ctx);
  if (connector === undefined) return;
  // 成长中心仅国内个人账号；国际版/其他平台无此体系
  if (connector.id !== "workbuddy") {
    ctx.ui.notify(fmt.growthNotSupported(connector.name), "warning");
    return;
  }
  const accounts = listAccounts(connector.id);
  if (accounts.length === 0) {
    ctx.ui.notify(fmt.noAccounts(connector.name), "warning");
    return;
  }
  const act = action === undefined ? "status" : action;
  if (!["status", "tasks", "streak", "travel"].includes(act)) {
    ctx.ui.notify(fmt.growthUsage(), "warning");
    return;
  }
  const lines = [fmt.growthHeader()];
  for (const account of accounts) {
    const name = fmt.accountName(account.label, account.accountId);
    // 企业账号（或国际版）无个人成长体系，直接跳过
    if (!supportsGrowth(account)) {
      lines.push(`- ${name}：企业账号（或国际版），无个人成长体系，已跳过`);
      continue;
    }
    try {
      if (act === "status") {
        const s = await growthStatus(account);
        const streak = s.streak === null ? "" : ` / 连登 ${s.streak.days} 天`;
        const travel = s.travel !== null && "state" in s.travel ? ` / 旅行 ${s.travel.state}` : "";
        lines.push(`- ${name}：任务 ${s.tasks.length} 项 / 能量 ${s.energy ?? "—"}${streak}${travel}`);
        if (s.tasksError !== undefined) lines.push(`  ⚠ ${scrub(s.tasksError)}`);
      } else if (act === "tasks") {
        const reports = await runGrowthTasks(account);
        for (const r of reports) {
          const tail = r.credit > 0 ? `（+${r.credit} 积分）` : "";
          lines.push(`- ${name} ${r.code}：${scrub(r.message)}${tail}`);
        }
      } else if (act === "streak") {
        const s = await runGrowthStreak(account);
        lines.push(...s.lines.map((l) => `- ${name} ${scrub(l)}`));
      } else {
        const t = await runGrowthTravel(account);
        lines.push(`- ${name} 猫猫旅行：${scrub(t.message)}`);
      }
    } catch (e) {
      lines.push(`- ${name} 执行失败：${scrub(e instanceof Error ? e.message : String(e))}`);
    }
  }
  ctx.ui.notify(lines.join("\n"), "info");
}

async function keyCommand(id: string | undefined, ctx: ExtensionCommandContext): Promise<void> {
  if (id !== "workbuddy" && id !== "workbuddy-global") {
    ctx.ui.notify(fmt.keyUsage(), "warning");
    return;
  }
  if (atRestKey() !== undefined) {
    ctx.ui.notify(fmt.keyAlreadyReady(), "info");
    return;
  }
  const probe = await probeAtRestKey();
  if (!probe.ok || probe.secret === undefined) {
    ctx.ui.notify(fmt.keyNotFound(probe.reason ?? "未知原因", probe.candidates ?? []), "warning");
    return;
  }
  const dir = dataDir();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "workbuddy-at-rest-key");
  writeFileSync(path, probe.secret, { mode: 0o600 });
  chmodSync(path, 0o600);
  ctx.ui.notify(fmt.keyExtracted(probe.selected ?? "桌面端"), "info");
}

/** 用系统默认浏览器打开链接；打不开就让用户手动复制。 */
async function openUrl(pi: ExtensionAPI, url: string, hosts: readonly string[]): Promise<void> {
  if (!hostAllowed(url, hosts)) return;
  const [command, args] = process.platform === "win32"
    ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : process.platform === "darwin"
      ? ["open", [url]]
      : ["xdg-open", [url]];
  try {
    await pi.exec(command, args);
  } catch {
    // 忽略：通知里已经给了链接
  }
}

async function loginCommand(
  pi: ExtensionAPI,
  deps: TandemDeps,
  id: string | undefined,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const connector = requireConnector(id, ctx);
  if (connector === undefined) return;
  if (connector.login === undefined || connector.capabilities.login !== true) {
    ctx.ui.notify(fmt.notSupported("平台内登录", connector.name), "warning");
    return;
  }
  const result = await connector.login({
    signal: ctx.signal ?? AbortSignal.timeout(35 * 60_000),
    onUrl: (url, instructions) => {
      ctx.ui.notify(fmt.loginUrlMessage(instructions, url), "info");
      void openUrl(pi, url, connector.hosts);
    },
    onProgress: (message) => ctx.ui.setStatus("tandem-login", message),
  });
  ctx.ui.setStatus("tandem-login", undefined);
  if (!result.ok) {
    ctx.ui.notify(fmt.loginFailed(result.reason), "error");
    return;
  }
  saveAccount(connector.id, result.value);
  deps.ensureProvider(connector);
  deps.scheduler.refreshStatus();
  await deps.syncCatalog(connector, ctx.signal);
  ctx.ui.notify(fmt.loginSuccess(connector.name, result.value.label, result.value.accountId), "info");
}

async function importCommand(deps: TandemDeps, id: string | undefined, ctx: ExtensionCommandContext): Promise<void> {
  const connector = requireConnector(id, ctx);
  if (connector === undefined) return;
  if (connector.capabilities.discover !== true) {
    ctx.ui.notify(fmt.notSupported("从本机客户端导入", connector.name), "warning");
    return;
  }
  const result = await connector.discover(ctx.signal ?? AbortSignal.timeout(30_000));
  if (!result.ok) {
    ctx.ui.notify(fmt.importFailed(result.reason), "warning");
    return;
  }
  if (result.value.length === 0) {
    ctx.ui.notify(fmt.importNothing(connector.name), "info");
    return;
  }

  // 单账号平台：先清掉旧账号（重新登录会换记录键，否则会留下一个永远用不上的旧槽位）
  if (connector.capabilities.multiAccount !== true) {
    for (const account of listAccounts(connector.id)) removeAccount(connector.id, account.accountId);
  }
  for (const credential of result.value) saveAccount(connector.id, credential, { activate: false });
  const first = result.value[0];
  if (first !== undefined) setActive(connector.id, first.accountId);
  deps.ensureProvider(connector);
  deps.scheduler.refreshStatus();
  await deps.syncCatalog(connector, ctx.signal);

  const labels = result.value.map((credential) => fmt.accountName(credential.label, credential.accountId));
  ctx.ui.notify(fmt.importSuccess(labels), "info");

  // 需要同意的平台：第一次导入时问一次；没有 UI（无头）时不问，保持只读镜像
  if (connector.capabilities.shareRotation === true
    && connector.setShareRotation !== undefined
    && connector.shareRotationState?.() === "undecided") {
    if (ctx.hasUI) {
      const accepted = await ctx.ui.confirm(fmt.shareConsentTitle(), fmt.shareConsentMessage(connector.name));
      if (accepted === true) {
        connector.setShareRotation(true);
        ctx.ui.notify(fmt.shareEnabled(connector.name), "info");
      } else {
        connector.setShareRotation(false);
        ctx.ui.notify(fmt.shareUndecidedHint(connector.name, connector.id), "info");
      }
    } else {
      ctx.ui.notify(fmt.shareUndecidedHint(connector.name, connector.id), "info");
    }
  }
}

/** use / logout 共用的账号解析：精确 id > 唯一前缀 > 原始标签 / status 里的掩码显示名。歧义时不猜。 */
function resolveAccount(
  accounts: readonly { accountId: string; label: string }[],
  wanted: string | undefined,
): { accountId: string; label: string } | undefined {
  if (wanted === undefined || wanted === "") return undefined;
  const exact = accounts.find((account) => account.accountId === wanted);
  if (exact !== undefined) return exact;
  // 标签/显示名按大小写与首尾空白归一（accountId 前缀保持精确语义）
  const needle = wanted.trim().toLowerCase();
  const matches = accounts.filter((account) =>
    account.accountId.startsWith(wanted)
    || account.label.trim().toLowerCase() === needle
    || fmt.accountName(account.label, account.accountId).toLowerCase() === needle
    || displayLabel(account.label, account.accountId).toLowerCase() === needle
    || maskLabel(account.label).toLowerCase() === needle);
  return matches.length === 1 ? matches[0] : undefined;
}

async function useCommand(
  deps: TandemDeps,
  id: string | undefined,
  wanted: string | undefined,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const connector = requireConnector(id, ctx);
  if (connector === undefined) return;
  const accounts = listAccounts(connector.id);
  if (accounts.length === 0) {
    ctx.ui.notify(fmt.noAccounts(connector.name), "warning");
    return;
  }
  const active = activeAccountId(connector.id);
  let target = wanted;
  if (target === undefined) {
    const labels = accounts.map((account) =>
      `${fmt.accountName(account.label, account.accountId)}${account.accountId === active ? "（当前）" : ""}`);
    const chosen = await ctx.ui.select(fmt.selectAccountTitle(connector.name), labels);
    if (typeof chosen !== "string" || chosen === "") return;
    const index = labels.indexOf(chosen);
    if (index < 0) return;
    target = accounts[index]?.accountId;
  }
  const found = resolveAccount(accounts, target);
  if (found === undefined) {
    ctx.ui.notify(fmt.accountNotFound(target ?? ""), "warning");
    return;
  }
  setActive(connector.id, found.accountId);
  await deps.syncCatalog(connector, ctx.signal);
  deps.scheduler.refreshStatus();
  ctx.ui.notify(fmt.switchSuccess(connector.name, found.label, found.accountId), "info");
}

async function checkinCommand(deps: TandemDeps, id: string | undefined, ctx: ExtensionCommandContext): Promise<void> {
  const connectors = id === undefined || id === "--all"
    ? CONNECTORS
    : [findConnector(id)].filter((connector): connector is Connector => connector !== undefined);
  if (connectors.length === 0) {
    ctx.ui.notify(fmt.unknownPlatform(id ?? "", connectorIds()), "warning");
    return;
  }
  if (id !== undefined && id !== "--all") {
    const connector = findConnector(id);
    if (connector === undefined) {
      ctx.ui.notify(fmt.unknownPlatform(id, connectorIds()), "warning");
      return;
    }
  }
  const lines: string[] = [];
  for (const connector of connectors) {
    if (connector.checkin === undefined) continue;
    for (const account of listAccounts(connector.id)) {
      // 企业账号不参与签到（也不计入数量），显式命令同样跳过
      if (connector.checkinEligible !== undefined && !connector.checkinEligible(account)) continue;
      const credential = await freshCredential(connector, account, ctx.signal);
      // 显式命令允许重试当天的终态失败（重登后立刻生效）
      const outcome = await checkinAccount(connector, credential, ctx.signal, { force: true });
      lines.push(fmt.checkinLine(connector.name, account.label, account.accountId, outcome));
    }
  }
  deps.scheduler.refreshStatus();
  ctx.ui.notify(lines.length === 0 ? fmt.noCheckinAccounts() : lines.join("\n"), "info");
}

async function modelsCommand(id: string | undefined, ctx: ExtensionCommandContext): Promise<void> {
  const connector = requireConnector(id, ctx);
  if (connector === undefined) return;
  const accounts = listAccounts(connector.id);
  if (accounts.length === 0) {
    ctx.ui.notify(fmt.noAccounts(connector.name), "warning");
    return;
  }
  // 与 Pi 的 /model 一致：平台模型 = 所有账号目录的并集（企业号/个人号目录不同）。
  // 单个账号拉取失败只丢它自己那份，全部失败才报错。
  const active = activeAccountId(connector.id);
  const ordered = [...accounts].sort((a, b) => Number(b.accountId === active) - Number(a.accountId === active));
  const seen = new Map<string, CatalogEntry>();
  let lastReason = "";
  for (const account of ordered) {
    let result;
    try {
      const credential = await freshCredential(connector, account, ctx.signal);
      result = await connector.catalog(credential, ctx.signal ?? AbortSignal.timeout(30_000));
    } catch {
      continue;
    }
    // 空目录不写：不能把该账号已有快照抹成空（那会让它的模型从并集里消失）
    if (!result.ok || result.value.length === 0) { lastReason = result.ok ? "没有返回模型" : result.reason; continue; }
    writeAccountCatalog(connector.id, account.accountId, result.value);
    for (const entry of result.value) {
      if (seen.has(entry.id)) continue;
      seen.set(entry.id, entry);
    }
  }
  if (seen.size === 0) {
    ctx.ui.notify(fmt.catalogFailed(lastReason === "" ? "没有返回模型" : lastReason), "error");
    return;
  }
  const entries = [...seen.values()];
  const lines = entries.map((entry) => fmt.modelLine(entry));
  ctx.ui.notify(`${fmt.modelsHeader(connector.name, entries.length)}\n${lines.join("\n")}`, "info");
}

async function doctorCommand(deps: TandemDeps, ctx: ExtensionCommandContext): Promise<void> {  const lines = [fmt.doctorHeader()];
  for (const connector of CONNECTORS) {
    lines.push(fmt.doctorPlatformLine(connector.name, connector.id));
    const capabilities = Object.entries(connector.capabilities)
      .filter(([, enabled]) => enabled === true)
      .map(([name]) => name)
      .join("、");
    lines.push(fmt.doctorCapabilitiesLine(capabilities, connector.credentialMode));
    lines.push(fmt.doctorHostsLine(connector.hosts));
    const share = connector.shareRotationState?.();
    if (share !== undefined) lines.push(fmt.doctorShareLine(share));

    const accounts = listAccounts(connector.id);
    if (accounts.length === 0) {
      lines.push(fmt.doctorNoAccountsLine());
      continue;
    }
    for (const account of accounts) {
      lines.push(fmt.doctorAccountLine(
        account.label,
        account.accountId,
        needsRefresh(connector, account),
        lastRefreshError(connector.id, account.accountId),
      ));
      if (connector.usage !== undefined) {
        const usage = await connector.usage(await freshCredential(connector, account, ctx.signal), ctx.signal);
        lines.push(fmt.doctorCreditsLine(usage));
      }
    }
  }
  const last = deps.scheduler.state.lastSummary;
  if (last !== "") lines.push(fmt.doctorLastCheckinLine(last));
  ctx.ui.notify(lines.join("\n"), "info");
}

function logoutCommand(deps: TandemDeps, id: string | undefined, wanted: string | undefined, ctx: ExtensionCommandContext): void {
  const connector = requireConnector(id, ctx);
  if (connector === undefined) return;
  const accounts = listAccounts(connector.id);
  // 与 status 显示口径一致：既能用完整 id，也能用显示的前 6 位或标签
  const found = wanted === undefined
    ? accounts.find((account) => account.accountId === activeAccountId(connector.id))
    : resolveAccount(accounts, wanted);
  if (found === undefined || !removeAccount(connector.id, found.accountId)) {
    ctx.ui.notify(fmt.logoutNotFound(wanted ?? "(无)"), "warning");
    return;
  }
  deps.scheduler.refreshStatus();
  ctx.ui.notify(fmt.logoutSuccess(connector.name, found.label, found.accountId), "info");
}

async function shareCommand(
  deps: TandemDeps,
  id: string | undefined,
  mode: string | undefined,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const connector = requireConnector(id, ctx);
  if (connector === undefined) return;
  if (connector.capabilities.shareRotation !== true || connector.setShareRotation === undefined) {
    ctx.ui.notify(fmt.notSupported("共享 token 轮换", connector.name), "warning");
    return;
  }
  if (mode !== "on" && mode !== "off") {
    ctx.ui.notify(fmt.shareUsage(), "warning");
    return;
  }
  const want = mode === "on";
  if (want) {
    if (!ctx.hasUI) {
      ctx.ui.notify(fmt.shareUndecidedHint(connector.name, connector.id), "warning");
      return;
    }
    const accepted = await ctx.ui.confirm(fmt.shareConsentTitle(), fmt.shareConsentMessage(connector.name));
    if (accepted !== true) return;
  }
  connector.setShareRotation(want);
  ctx.ui.notify(want ? fmt.shareEnabled(connector.name) : fmt.shareDisabled(connector.name), "info");
  await deps.syncCatalog(connector, ctx.signal);
  deps.scheduler.refreshStatus();
}
