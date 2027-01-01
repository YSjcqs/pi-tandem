#!/usr/bin/env node
/**
 * pi-tandem 无头 CLI：不启动 Pi，直接跑内核逻辑。
 *
 * 用法：
 *   tandem checkin [--all] [platform]   每日签到（供 Windows 任务计划 / cron 调用）
 *   tandem status                      平台与账号总览
 *   tandem models <platform>           列出模型
 *   tandem doctor                      体检（能力、凭据模式、白名单）
 *
 * 依赖：Node ≥ 22.18；不依赖 Pi 进程，也不写其他客户端文件。
 * 使用发布时编译好的 `dist/` JS（npm 安装后位于 node_modules 内，Node 不允许剥离其 .ts 类型）。
 * 环境变量 PI_CODING_AGENT_DIR 决定读哪套 tandem 状态（与扩展一致）。
 */

const root = new URL("../dist/", import.meta.url);
const { CONNECTORS, connectorIds, findConnector } = await import(new URL("core/registry.js", root));
const { checkinAccount, runPool } = await import(new URL("core/checkin.js", root));
const { freshCredential, needsRefresh } = await import(new URL("core/credentials.js", root));
const { listAccounts, activeAccountId } = await import(new URL("core/vault.js", root));
const { writeAccountCatalog } = await import(new URL("core/catalog-cache.js", root));
const { beijingDay, getRecord, recordKey } = await import(new URL("core/state.js", root));
const fmt = await import(new URL("ui/format.js", root));

const args = process.argv.slice(2);
const sub = (args[0] ?? "status").toLowerCase();
const rest = args.slice(1);

function checkinStateOf(connector, account) {
  if (connector.checkin === undefined) return "unsupported";
  // 企业账号不参与签到，明确标注而非读旧记录
  if (connector.checkinEligible !== undefined && !connector.checkinEligible(account)) return "enterprise";
  const record = getRecord(recordKey(connector.id, account.accountId));
  if (record === undefined || record.day !== beijingDay()) return "pending";
  if (connector.id === "minimax-code" && /官方客户端今日签到待领/u.test(record.message)) return "external";
  return fmt.stateFromRecord(record.state);
}

async function commandCheckin() {
  const platform = rest.find((arg) => arg !== "--all");
  const connectors = platform === undefined
    ? CONNECTORS
    : [findConnector(platform)].filter((connector) => connector !== undefined);
  if (connectors.length === 0) {
    console.error(fmt.unknownPlatform(platform ?? "", connectorIds()));
    process.exitCode = 2;
    return;
  }

  const tasks = [];
  for (const connector of connectors) {
    if (connector.checkin === undefined) continue;
    for (const account of listAccounts(connector.id)) {
      // 企业账号不参与签到（也不计入数量）
      if (connector.checkinEligible !== undefined && !connector.checkinEligible(account)) continue;
      tasks.push({ connector, account });
    }
  }
  if (tasks.length === 0) {
    console.log(fmt.noCheckinAccounts());
    return;
  }

  const outcomes = await runPool(tasks, async ({ connector, account }) => {
    try {
      const credential = await freshCredential(connector, account, AbortSignal.timeout(90_000));
      return await checkinAccount(connector, credential, AbortSignal.timeout(90_000));
    } catch (error) {
      return { state: "failed", reason: error instanceof Error ? error.message : String(error), retryable: true };
    }
  }, 3);

  let failures = 0;
  let gained = 0;
  for (let index = 0; index < tasks.length; index += 1) {
    const task = tasks[index];
    const outcome = outcomes[index];
    if (outcome.state === "failed") failures += 1;
    if (outcome.state === "claimed") gained += outcome.gained ?? 0;
    console.log(fmt.checkinLine(task.connector.name, task.account.label, task.account.accountId, outcome));
  }
  console.log(fmt.autoCheckinHeadline(outcomes.filter((o) => o.state === "claimed").length, tasks.length, gained));
  if (failures > 0) process.exitCode = 1;
}

function commandStatus() {
  const lines = [fmt.overviewHeader()];
  for (const connector of CONNECTORS) {
    const accounts = listAccounts(connector.id);
    // 与扩展 /tandem status 口径一致：未登录的平台不出现
    if (accounts.length === 0) continue;
    for (const account of accounts) {
      lines.push(fmt.accountLine(connector.name, account.label, account.accountId, false, checkinStateOf(connector, account)));
    }
  }
  console.log(lines.join("\n"));
}

async function commandModels() {
  const id = rest[0];
  const connector = id === undefined ? undefined : findConnector(id);
  if (connector === undefined) {
    console.error(fmt.specifyPlatform(connectorIds()));
    process.exitCode = 2;
    return;
  }
  const accounts = listAccounts(connector.id);
  if (accounts.length === 0) {
    console.error(fmt.noAccounts(connector.name));
    process.exitCode = 2;
    return;
  }
  // 与扩展一致：平台模型 = 各账号目录并集（企业号与个人号的目录不同），单账号失败只跳过它自己
  const active = activeAccountId(connector.id);
  const ordered = [...accounts].sort((a, b) => Number(b.accountId === active) - Number(a.accountId === active));
  const seen = new Map();
  let lastReason = "";
  for (const account of ordered) {
    let result;
    try {
      const credential = await freshCredential(connector, account, AbortSignal.timeout(30_000));
      result = await connector.catalog(credential, AbortSignal.timeout(30_000));
    } catch {
      continue;
    }
    if (!result.ok || result.value.length === 0) { lastReason = result.ok ? "没有返回模型" : result.reason; continue; }
    writeAccountCatalog(connector.id, account.accountId, result.value);
    for (const entry of result.value) if (!seen.has(entry.id)) seen.set(entry.id, entry);
  }
  if (seen.size === 0) {
    console.error(fmt.catalogFailed(lastReason === "" ? "没有返回模型" : lastReason));
    process.exitCode = 1;
    return;
  }
  const entries = [...seen.values()];
  console.log(`${fmt.modelsHeader(connector.name, entries.length)}\n${entries.map((entry) => fmt.modelLine(entry)).join("\n")}`);
}

function commandDoctor() {
  const lines = [fmt.doctorHeader()];
  for (const connector of CONNECTORS) {
    lines.push(fmt.doctorPlatformLine(connector.name, connector.id));
    const capabilities = Object.entries(connector.capabilities)
      .filter(([, enabled]) => enabled === true).map(([name]) => name).join("、");
    lines.push(fmt.doctorCapabilitiesLine(capabilities, connector.credentialMode));
    lines.push(fmt.doctorHostsLine(connector.hosts));
    const share = connector.shareRotationState?.();
    if (share !== undefined) lines.push(fmt.doctorShareLine(share));
    const accounts = listAccounts(connector.id);
    if (accounts.length === 0) { lines.push(fmt.doctorNoAccountsLine()); continue; }
    for (const account of accounts) {
      lines.push(fmt.doctorAccountLine(account.label, account.accountId, needsRefresh(connector, account)));
    }
  }
  console.log(lines.join("\n"));
}

switch (sub) {
  case "checkin":
    await commandCheckin();
    break;
  case "status":
    commandStatus();
    break;
  case "models":
    await commandModels();
    break;
  case "doctor":
    commandDoctor();
    break;
  case "help":
  case "--help":
  case "-h":
    console.log("用法: tandem <checkin|status|models|doctor> [options]");
    break;
  default:
    console.error(fmt.unknownSubcommand(sub, ["checkin", "status", "models", "doctor"]));
    process.exitCode = 2;
}

