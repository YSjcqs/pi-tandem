/**
 * pi-tandem —— 把本机其他 AI 客户端已登录的账号桥接进 Pi：
 * 统一凭据管理、每日自动签到、在 Pi 里直接用这些平台的模型会话。
 *
 * 这里是接线层。工厂是 async 的：Pi 会等它跑完再继续启动，所以「有凭据的平台」
 * 可以在启动时拉一次目录，让模型在启动选型与 `pi --list-models` 里就可用
 * （Pi 自己的启动刷新是离线阶段，不会替我们联网）。不启动任何后台资源。
 */

import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { writeCatalogSnapshot } from "./src/core/catalog-cache.ts";
import { activeCredential, recordCurrentModel, recordPoolOutcome } from "./src/core/credentials.ts";
import { readJsonObject } from "./src/core/jsonfile.ts";
import { agentDir } from "./src/core/paths.ts";
import { createConnectorProvider, type ConnectorProvider } from "./src/core/provider.ts";
import { dropStaleOAuthCredentials } from "./src/core/pi-auth.ts";
import { displayLabel } from "./src/core/secrets.ts";
import type { PoolOutcome } from "./src/core/failover.ts";
import { CONNECTORS } from "./src/core/registry.ts";
import { CheckinScheduler } from "./src/core/scheduler.ts";
import type { Connector, StatusInfo } from "./src/core/types.ts";
import { listAccounts, activeAccount, activeAccountId } from "./src/core/vault.ts";
import { registerTandemCommand } from "./src/ui/commands.ts";

interface Config {
  checkinAuto: boolean;
  checkinQuiet: boolean;
  checkinRecheck: boolean;
}

/** 启动期拉目录的上限：宁可少几个模型，也不要把 Pi 的启动卡住。 */
const STARTUP_CATALOG_TIMEOUT_MS = 8000;

/** 配置：环境变量 > `~/.pi/agent/settings.json` 的 `tandem` 段 > 默认值。 */
function readConfig(): Config {
  const section = readJsonObject(join(agentDir(), "settings.json"))["tandem"];
  const custom = typeof section === "object" && section !== null && !Array.isArray(section)
    ? (section as Record<string, unknown>)
    : {};
  const env = process.env;
  const bool = (value: unknown, fallback: boolean): boolean => {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
      const lowered = value.trim().toLowerCase();
      if (["1", "true", "on", "yes"].includes(lowered)) return true;
      if (["0", "false", "off", "no"].includes(lowered)) return false;
    }
    return fallback;
  };
  return {
    checkinAuto: bool(env["TANDEM_CHECKIN_AUTO"] ?? custom["checkinAuto"], true),
    checkinQuiet: bool(env["TANDEM_CHECKIN_QUIET"] ?? custom["checkinQuiet"], false),
    checkinRecheck: bool(env["TANDEM_CHECKIN_RECHECK"] ?? custom["checkinRecheck"], true),
  };
}

export default async function tandem(pi: ExtensionAPI): Promise<void> {
  const config = readConfig();

  // auth.json 里如果有旧同 id 实现留下的 oauth 凭据，会屏蔽我们的 apiKey 认证（模型从 /model 消失）
  const stale = dropStaleOAuthCredentials(CONNECTORS.map((connector) => connector.id));
  if (stale.removed.length > 0) {
    console.warn(`[tandem] 清理了 auth.json 里的旧 oauth 凭据（${stale.removed.join(", ")}，已备份 auth.json.tandem.bak），凭据以 tandem vault 为准`);
  }

  /**
   * 只为「我们自己有凭据」的平台注册 provider。
   *
   * Pi 的 provider 注册按 id 覆盖：若本机还装着另一个同 id 的扩展（例如参考实现
   * pi-workbuddy 也叫 `workbuddy`），无条件注册会静默顶掉它。没有凭据时先不注册，
   * 登录/导入成功后再补上（运行时注册立即生效，不需要 /reload）。
   */
  const bundles = new Map<string, ConnectorProvider>();
  const ensureProvider = (connector: Connector): void => {
    if (bundles.has(connector.id)) return;
    const bundle = createConnectorProvider(connector);
    pi.registerProvider(bundle.provider);
    bundles.set(connector.id, bundle);
  };

  /** 拉一次目录：写自有快照 + 立即替换 provider 的内存模型。失败保留上一份。 */
  const syncCatalog = async (connector: Connector, signal?: AbortSignal): Promise<void> => {
    const credential = await activeCredential(connector, signal, { refresh: true });
    if (credential === undefined) return;
    const result = await connector.catalog(credential, signal ?? AbortSignal.timeout(STARTUP_CATALOG_TIMEOUT_MS));
    if (!result.ok || result.value.length === 0) return;
    writeCatalogSnapshot(connector.id, result.value);
    bundles.get(connector.id)?.setCatalog(result.value, credential);
  };

  const configured = CONNECTORS.filter((connector) => listAccounts(connector.id).length > 0);
  for (const connector of configured) ensureProvider(connector);
  // 启动不等网络：provider 已用自有快照填充模型，目录刷新放后台（各平台独立超时，失败保留快照）。
  // Pi 会 await 这个 async 工厂，所以这里绝不能 await 任何联网动作。
  void Promise.allSettled(configured.map((connector) => syncCatalog(connector, AbortSignal.timeout(STARTUP_CATALOG_TIMEOUT_MS))));

  let current: ExtensionContext | undefined;
  /** 状态栏右侧：当前使用账号（掩码） + 积分（只在会话用 tandem 模型时显示）。 */
  const statusInfo = async (model?: { id: string; provider: string }): Promise<StatusInfo | undefined> => {
    const selected = model ?? current?.model;
    if (selected === undefined || !bundles.has(selected.provider)) return undefined;
    const connector = CONNECTORS.find((entry) => entry.id === selected.provider);
    if (connector === undefined) return undefined;
    let credential;
    try {
      // 状态栏是只读展示：不续期、不触发账号池换号（selectCredential 有副作用）
      credential = activeAccount(connector.id);
    } catch {
      return undefined;
    }
    if (credential === undefined) return undefined;
    const account = `${connector.name} · ${displayLabel(credential.label, credential.accountId)}`;
    if (connector.usage === undefined) return { account };
    try {
      return { account, usage: await connector.usage(credential) };
    } catch {
      // 积分查询失败不该让账号段消失，只是积分读不到
      return { account };
    }
  };

  const scheduler = new CheckinScheduler({
    connectors: CONNECTORS,
    auto: config.checkinAuto,
    quiet: config.checkinQuiet,
    recheck: config.checkinRecheck,
    notify: (message, type) => {
      if (current === undefined) console.log(`[tandem] ${message}`);
      else current.ui.notify(message, type);
    },
    setStatus: (key, text) => current?.ui.setStatus(key, text === "" ? undefined : text),
    statusInfo,
  });

  pi.on("session_start", async (_event, ctx) => {
    current = ctx;
    // 会话模型是换号时「同类型模型优先」的依据
    if (ctx.model !== undefined) recordCurrentModel(ctx.model.id, ctx.model.provider);
    scheduler.setModel(ctx.model !== undefined && bundles.has(ctx.model.provider) ? ctx.model : undefined);
    scheduler.start(ctx.signal);
  });

  pi.on("session_shutdown", async () => {
    scheduler.stop();
    scheduler.setModel(undefined);
    current?.ui.setStatus("tandem", undefined);
    current = undefined;
  });

  pi.on("model_select", async (event, ctx) => {
    const model = event.model as { id: string; provider: string };
    recordCurrentModel(model.id, model.provider);
    scheduler.setModel(model.provider !== undefined && bundles.has(model.provider) ? model : undefined);
    if (ctx !== undefined) current = ctx;
  });

  /**
   * 把一次请求的结论记进账号池：凭据/额度/限流分别对应不同冷却，
   * 下一次 `resolve()` 打分时会自动避开当前号（P4 换号闭环）。
   */
  pi.on("message_end", async (event) => {
    const message = event.message as { role?: string; provider?: string; model?: string; errorMessage?: string; stopReason?: string };
    if (message.role !== "assistant") return;
    if (typeof message.model === "string" && message.model !== "" && typeof message.provider === "string") {
      recordCurrentModel(message.model, message.provider);
    }
    const connectorId = message.provider;
    if (connectorId === undefined || !bundles.has(connectorId)) return;
    const accountId = bundles.get(connectorId)?.resolvedAccountId();
    if (accountId === undefined) return;
    const text = message.errorMessage ?? "";
    let outcome: PoolOutcome = "ok";
    if (/\b401\b|invalid.?token|unauthori|凭据|密钥/u.test(text)) outcome = "auth";
    else if (/\b402\b|quota|credit|额度|积分已用尽/u.test(text)) outcome = "quota";
    else if (/\b429\b|rate.?limit|限流|4011|access_rejected|3004/u.test(text)) outcome = "rate_limited";
    else if (/14003|model.?busy|负载高/u.test(text)) outcome = "model_busy";
    else if (message.stopReason === "error") outcome = "unknown";
    recordPoolOutcome(connectorId, accountId, outcome);
    // 账号池自动换号会改 vault 的 active 指针；只在真的换了时重查状态栏，避免每回合多一次积分请求
    if (["auth", "quota", "rate_limited", "model_busy"].includes(outcome)
      && activeAccountId(connectorId) !== accountId) scheduler.refreshStatus();
  });

  registerTandemCommand(pi, { scheduler, ensureProvider, syncCatalog });
}
