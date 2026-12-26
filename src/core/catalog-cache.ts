/**
 * 自有目录快照：让 provider 在任何刷新发生之前就有模型可用。
 *
 * Pi 的 `refreshModels` 只在它自己决定刷新时才被调用（冷启动可能是离线阶段），
 * 只靠它的话第一次 `--list-models` 会是空的。快照放我们自己的目录，构造 provider 时同步读。
 */

import { join } from "node:path";
import { isPlainObject } from "./fields.ts";
import { readJsonObject, writeJsonAtomic } from "./jsonfile.ts";
import { dataDir } from "./paths.ts";
import type { CatalogEntry } from "./types.ts";

function pathOf(connectorId: string): string {
  return join(dataDir(), "catalog", `${connectorId}.json`);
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

export function readCatalogSnapshot(connectorId: string): CatalogEntry[] {
  const entries = readJsonObject(pathOf(connectorId))["entries"];
  return Array.isArray(entries) ? entries.filter(isEntry) : [];
}

export function writeCatalogSnapshot(connectorId: string, entries: readonly CatalogEntry[]): void {
  writeJsonAtomic(pathOf(connectorId), { version: 1, checkedAt: Date.now(), entries });
}
