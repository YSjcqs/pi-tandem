/**
 * 自有目录快照：让 provider 在任何刷新发生之前就有模型可用。
 *
 * Pi 的 `refreshModels` 只在它自己决定刷新时才被调用（冷启动可能是离线阶段），
 * 只靠它的话第一次 `--list-models` 会是空的。快照放我们自己的目录，构造 provider 时同步读。
 *
 * 快照按账号分文件：同一平台不同账号的目录并不相同（实测 WorkBuddy 企业账号
 * 与个人账号返回的模型表完全不同）。平台级只存一份时，谁活跃就被谁覆写，
 * 企业账号额度用尽切到个人账号后，企业专属模型会从 Pi 的模型列表里消失。
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isPlainObject } from "./fields.ts";
import { readJsonObject, writeJsonAtomic } from "./jsonfile.ts";
import { dataDir } from "./paths.ts";
import type { CatalogEntry } from "./types.ts";

/** 旧版平台级快照（按账号快照存在之前的形态，兼作首次刷新前的兜底）。 */
function legacyPathOf(connectorId: string): string {
  return join(dataDir(), "catalog", `${connectorId}.json`);
}

function accountDirOf(connectorId: string): string {
  return join(dataDir(), "catalog", connectorId);
}

function accountPathOf(connectorId: string, accountId: string): string {
  return join(accountDirOf(connectorId), `${accountId}.json`);
}

function isEntry(value: unknown): value is CatalogEntry {
  if (!isPlainObject(value)) return false;
  const cost = value["cost"];
  const input = value["input"];
  return typeof value["id"] === "string"
    && typeof value["name"] === "string"
    && typeof value["contextWindow"] === "number"
    && typeof value["maxTokens"] === "number"
    && typeof value["reasoning"] === "boolean"
    && Array.isArray(input)
    && isPlainObject(cost)
    && ["input", "output", "cacheRead", "cacheWrite"].every((key) => typeof cost[key] === "number");
}

function readEntries(path: string): CatalogEntry[] {
  const entries = readJsonObject(path)["entries"];
  return Array.isArray(entries) ? entries.filter(isEntry) : [];
}

/** 旧版平台级快照（保留给迁移与测试；新代码写按账号快照）。 */
export function readLegacyCatalog(connectorId: string): CatalogEntry[] {
  return readEntries(legacyPathOf(connectorId));
}

export function writeCatalogSnapshot(connectorId: string, entries: readonly CatalogEntry[]): void {
  writeJsonAtomic(legacyPathOf(connectorId), { version: 1, checkedAt: Date.now(), entries });
}

/** 单个账号的目录快照（只读自己的文件，没有就是空；不猜其它账号的目录）。 */
export function readAccountCatalog(connectorId: string, accountId: string): CatalogEntry[] {
  return readEntries(accountPathOf(connectorId, accountId));
}

export function writeAccountCatalog(connectorId: string, accountId: string, entries: readonly CatalogEntry[]): void {
  writeJsonAtomic(accountPathOf(connectorId, accountId), { version: 1, checkedAt: Date.now(), entries });
}

function accountIdsOnDisk(connectorId: string): string[] {
  try {
    return readdirSync(accountDirOf(connectorId)).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).sort();
  } catch {
    return [];
  }
}

/**
 * 平台视图：所有账号目录的并集（按 id 去重，靠前的账号优先）。
 * `orderedAccountIds` 传 [活跃账号, ...其它] 时，同名模型取活跃账号那份。
 * 一个按账号快照都还没有时回落到旧版平台级快照。
 */
export function readCatalogUnion(connectorId: string, orderedAccountIds: readonly string[] = []): CatalogEntry[] {
  const seen = new Set<string>();
  const out: CatalogEntry[] = [];
  const ids = orderedAccountIds.length > 0 ? orderedAccountIds : accountIdsOnDisk(connectorId);
  for (const accountId of ids) {
    const entries = readEntries(accountPathOf(connectorId, accountId));
    for (const entry of entries) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      out.push(entry);
    }
  }
  if (out.length === 0) return readLegacyCatalog(connectorId);
  return out;
}

/** 平台级视图（不带账号顺序：用磁盘上的账号顺序）。 */
export function readCatalogSnapshot(connectorId: string): CatalogEntry[] {
  return readCatalogUnion(connectorId);
}
