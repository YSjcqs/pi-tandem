/**
 * 凭据生命周期：按账号池策略取活跃账号 → 需要时续期。
 *
 * 续期纪律：进程内 promise 去重 + 跨进程文件锁 + 锁内重读（别人已续期就直接采纳），
 * 失败保留旧凭据（让请求以 401 明确失败），绝不静默换成空凭据。
 * 账号池结论由 `failover.ts` 的纯逻辑打分，落盘在 state.prefs。
 */

import { messageOf } from "./fields.ts";
import { readCatalogSnapshot } from "./catalog-cache.ts";
import { pickAccount, type PoolMember, type PoolOutcome } from "./failover.ts";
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

function poolMembers(connector: Connector): PoolMember[] {
  const outcomes = readOutcomes();
  // 目录快照是平台级（同平台各账号共享同一份目录），作为每个账号的可用模型集合
  const modelIds = readCatalogSnapshot(connector.id).map((entry) => entry.id);
  return listAccounts(connector.id).map((account) => {
    const measured = outcomes[`${connector.id}:${account.accountId}`];
    const expiry = account.extra["expiresAtMs"];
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
  const activeMember = members.find((member) => member.accountId === active);
  const needsSwitch = active === undefined
    || (activeMember?.outcome !== undefined && ["auth", "quota", "rate_limited", "model_busy"].includes(activeMember.outcome));
  if (!needsSwitch) return activeAccount(connector.id);
  const chosen = pickAccount(members, active === undefined ? [] : [active], Date.now(), currentModelId(connector.id));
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
