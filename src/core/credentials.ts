/**
 * 凭据生命周期：按账号池策略取活跃账号 → 需要时续期。
 *
 * 续期纪律：进程内 promise 去重 + 跨进程文件锁 + 锁内重读（别人已续期就直接采纳），
 * 失败保留旧凭据（让请求以 401 明确失败），绝不静默换成空凭据。
 * 账号池结论由 `failover.ts` 的纯逻辑打分，落盘在 state.prefs。
 */

import { messageOf } from "./fields.ts";
import { readAccountCatalog, readLegacyCatalog } from "./catalog-cache.ts";
import { cooledOutcome, pickAccount, supportsModel, type PoolMember, type PoolOutcome } from "./failover.ts";
import { withFileLock } from "./lock.ts";
import { lockPath } from "./paths.ts";
import { getPref, setPref } from "./state.ts";
import { activeAccount, activeAccountId, findAccount, listAccounts, saveAccount, setActive } from "./vault.ts";
import type { Connector, Credential } from "./types.ts";

const REFRESH_MARGIN_MS = 60_000;
const POOL_PREF = "pool.outcomes";
const MODEL_PREF = "pool.model";

const inflight = new Map<string, Promise<Credential>>();
const lastErrors = new Map<string, string>();

export function needsRefresh(connector: Connector, credential: Credential, now: number = Date.now()): boolean {
  // mirror 模式绝不自行续期：那会轮换掉客户端手里的 refresh token（单次轮换的平台上会吊销整族）
  if (connector.credentialMode === "mirror" || connector.refresh === undefined) return false;
  if (credential.refreshToken === undefined || credential.refreshToken === "") return false;
  if (credential.expiresAtMs === undefined || credential.expiresAtMs === 0) return true;
  return credential.expiresAtMs <= now + REFRESH_MARGIN_MS;
}

export function lastRefreshError(connectorId: string, accountId: string): string | undefined {
  return lastErrors.get(`${connectorId}:${accountId}`);
}

type OutcomeMap = Record<string, { outcome: PoolOutcome; at: number }>;

function readOutcomes(): OutcomeMap {
  const value = getPref(POOL_PREF);
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as OutcomeMap : {};
}

/** 记录一次请求的结论（供换号打分）；`message_end` 事件调用。 */
export function recordPoolOutcome(connectorId: string, accountId: string, outcome: PoolOutcome): void {
  const map = readOutcomes();
  map[`${connectorId}:${accountId}`] = { outcome, at: Date.now() };
  setPref(POOL_PREF, map);
}

/** 记录当前会话使用的模型（按平台分，供换号时优先同类型模型）。 */
export function recordCurrentModel(modelId: string, connectorId?: string): void {
  if (connectorId === undefined || connectorId === "") return;
  const map = modelMap();
  map[connectorId] = modelId;
  setPref(MODEL_PREF, map);
}

function modelMap(): Record<string, string> {
  const value = getPref(MODEL_PREF);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

/** 当前会话使用的模型 id（供 UI 与换号打分共用）。 */
export function currentModelId(connectorId?: string): string | undefined {
  const map = modelMap();
  if (connectorId !== undefined) return map[connectorId];
  // 兼容旧的全局单值形状
  const legacy = getPref(MODEL_PREF);
  return typeof legacy === "string" && legacy !== "" ? legacy : Object.values(map)[0];
}

/**
 * 账号池成员：每个账号各自目录里的模型集合（企业号与个人号的目录不同）。
 * 还没有按账号快照时回落旧版平台级快照，保持升级前的行为。
 */
export function poolMembers(connector: Connector): PoolMember[] {
  const outcomes = readOutcomes();
  const accounts = listAccounts(connector.id);
  const active = activeAccountId(connector.id) ?? activeAccount(connector.id)?.accountId;
  const perAccount = accounts.map((account) => readAccountCatalog(connector.id, account.accountId));
  // 旧版平台级快照没有账号归属：只在还没有任何按账号快照时，归属给活跃账号
  // （那份目录本来就是活跃账号拉的，不能当成人人有份）
  const legacy = perAccount.some((entries) => entries.length > 0) ? [] : readLegacyCatalog(connector.id);
  return accounts.map((account, index) => {
    const measured = outcomes[`${connector.id}:${account.accountId}`];
    const expiry = account.extra["expiresAtMs"];
    const own = perAccount[index]!;
    const entries = own.length > 0 ? own : account.accountId === active ? legacy : [];
    const modelIds = entries.map((entry) => entry.id);
    return {
      accountId: account.accountId,
      ...(modelIds.length > 0 ? { modelIds } : {}),
      ...(typeof expiry === "number" ? { expiresAtMs: expiry } : {}),
      ...(measured === undefined ? {} : { outcome: measured.outcome, outcomeAt: measured.at }),
    };
  });
}

/** 按账号池策略选账号：有失败结论时才自动换号，否则尊重用户设的 active 指针。 */
function selectCredential(connector: Connector): Credential | undefined {
  const accounts = listAccounts(connector.id);
  if (accounts.length <= 1) return activeAccount(connector.id);
  const active = activeAccountId(connector.id);
  const members = poolMembers(connector);
  // 只有当前账号（或无 active 时）出现失败结论才触发换号；正常请求不覆盖用户选择
  const now = Date.now();
  const activeMember = members.find((member) => member.accountId === active);
  // 冷却过期的结论按 unknown 处理：额度耗尽的号 30 分钟后恢复候选，
  // 否则用户显式 /tandem use 切回去也会被立刻换走
  const activeOutcome = activeMember === undefined ? undefined : cooledOutcome(activeMember, now);
  const modelId = currentModelId(connector.id);
  // 当前模型不在活跃账号的目录里、但有别的可用账号有（企业号专属模型 vs 个人号）→ 换到有它的号。
  // 模型列表是各账号并集，不这样路由的话第一次选企业专属模型会用个人号 token 发出去直接失败。
  const modelMismatch = activeMember?.modelIds !== undefined
    && !supportsModel(activeMember, modelId)
    && members.some((member) => member.accountId !== active && cooledOutcome(member, now) !== "auth" && supportsModel(member, modelId));
  const needsSwitch = active === undefined
    || (activeOutcome !== undefined && ["auth", "quota", "rate_limited", "model_busy"].includes(activeOutcome))
    || modelMismatch;
  if (!needsSwitch) return activeAccount(connector.id);
  const chosen = pickAccount(members, active === undefined ? [] : [active], now, modelId);
  const chosenId = chosen === undefined ? active : chosen.accountId;
  if (chosenId !== undefined && chosenId !== active) setActive(connector.id, chosenId);
  return accounts.find((account) => account.accountId === chosenId) ?? activeAccount(connector.id);
}

/** 取该平台的活跃账号；`refresh` 为 true 时按需续期。 */
export async function activeCredential(
  connector: Connector,
  signal: AbortSignal | undefined,
  options: { refresh: boolean },
): Promise<Credential | undefined> {
  const credential = selectCredential(connector);
  if (credential === undefined) return undefined;
  if (!options.refresh) return credential;
  return freshCredential(connector, credential, signal);
}

/** 按需续期指定账号（签到/模型列表对非活跃账号也用它）。 */
export async function freshCredential(
  connector: Connector,
  credential: Credential,
  signal: AbortSignal | undefined,
): Promise<Credential> {
  return needsRefresh(connector, credential) ? refresh(connector, credential, signal) : credential;
}

async function refresh(connector: Connector, credential: Credential, signal: AbortSignal | undefined): Promise<Credential> {
  const key = `${connector.id}:${credential.accountId}`;
  const running = inflight.get(key);
  if (running !== undefined) return running;

  const task = (async (): Promise<Credential> => {
    try {
      return await withFileLock(lockPath(`${connector.id}-${credential.accountId}`), async () => {
        // 锁内重读：另一个进程/客户端可能已经续期
        const current = findAccount(connector.id, credential.accountId) ?? credential;
        if (!needsRefresh(connector, current)) return current;
        const result = await connector.refresh!(current, signal ?? AbortSignal.timeout(30_000));
        if (!result.ok) {
          lastErrors.set(key, result.reason);
          return current;
        }
        saveAccount(connector.id, result.value, { activate: false });
        lastErrors.delete(key);
        return result.value;
      });
    } catch (error) {
      lastErrors.set(key, messageOf(error));
      return credential;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, task);
  return task;
}
