/**
 * 模型目录：读客户端 `state.vscdb` 的 `ItemTable`。
 *
 * ⚠️ 同一个库里两行并存：`<uid>_AI.agent.model.model_list_map`（IDE 现役，下划线）
 * 与 `<uid>:AI.agent.model.model_list_map`（并入前 SOLO，冒号）。
 * 必须按**精确等值**查；`LIKE '<uid>%…'` 的 `%` 同时匹配 `_` 和 `:`，取到哪行取决于
 * SQLite 扫描顺序，后果不是报错而是模型列表静默换一批（实测）。
 *
 * 档位与窗口按 (模型 × function) 配对下发，不能按模型名去重。
 */

import { existsSync } from "node:fs";
import type { CatalogEntry, Result, ThinkingLevel } from "../../core/types.ts";
import { formatMultiplier } from "../../core/fields.ts";
import { DEFAULT_FUNCTION, EFFORT_TO_LEVEL, FUNCTIONS, vscdbFile } from "./facts.ts";

const LEVELS: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

export interface RawModel {
  id: string;
  name: string;
  function: string;
  multimodal: boolean;
  maxMode: boolean;
  contextWindow: number;
  maxTokens: number;
  promptMaxTokens?: number;
  /** 上游声明的线上档位值。 */
  efforts: string[];
  defaultEffort?: string;
  /** 整个字段缺失 = 不知道（null）；`support_thinking:false` = 明确不支持。 */
  reasoningConfigMissing: boolean;
  /** `features.consumption_rate.data.rate`：客户端选择器展示的（折后）倍率，缺失 = 不知道。 */
  multiplier?: number;
}

/** 客户端自己渲染的倍率：`features.consumption_rate.enable=true` 时 `data.rate`（已含活动折扣）。
 *  现役 IDE 的 sqlite 里 `features` 可能是对象，也可能是内嵌 JSON 字符串（旧版/其他 edition）。 */
export function multiplierOf(raw: unknown): number | undefined {
  let features: unknown = raw;
  if (typeof features === "string") {
    try { features = JSON.parse(features) as unknown; } catch { return undefined; }
  }
  if (typeof features !== "object" || features === null || Array.isArray(features)) return undefined;
  const consumption = (features as Record<string, unknown>)["consumption_rate"];
  if (typeof consumption !== "object" || consumption === null || Array.isArray(consumption)) return undefined;
  const entry = consumption as Record<string, unknown>;
  if (entry["enable"] !== true) return undefined;
  const data = entry["data"];
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const rate = (data as Record<string, unknown>)["rate"];
  const value = typeof rate === "string" && rate.trim() !== "" ? Number(rate) : rate;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

/** 解析一组的模型列表。 */
export function parseGroup(raw: unknown, fn: string): RawModel[] {
  if (!Array.isArray(raw)) return [];
  const out: RawModel[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    // 只收预设模型；内部流水线小模型不进选择器
    if (entry["is_preset"] !== true) continue;
    const id = typeof entry["name"] === "string" ? entry["name"] : typeof entry["config_name"] === "string" ? entry["config_name"] : "";
    if (id === "") continue;

    const window = typeof entry["context_window_tokens"] === "object" && entry["context_window_tokens"] !== null
      ? entry["context_window_tokens"] as Record<string, unknown>
      : {};
    const reasoning = typeof entry["reasoning_effort_config"] === "object" && entry["reasoning_effort_config"] !== null
      ? entry["reasoning_effort_config"] as Record<string, unknown>
      : undefined;
    const options = reasoning !== undefined && Array.isArray(reasoning["options"]) ? reasoning["options"] : [];
    const efforts = options.filter((option): option is string => typeof option === "string" && option in EFFORT_TO_LEVEL);
    const defaultEffort = reasoning !== undefined && typeof reasoning["default_level"] === "string"
      ? reasoning["default_level"]
      : undefined;

    out.push({
      id,
      name: typeof entry["display_name"] === "string" && entry["display_name"] !== "" ? entry["display_name"] : id,
      function: fn,
      multimodal: entry["multimodal"] === true,
      maxMode: entry["max_mode"] === true,
      contextWindow: num(window["max"]) ?? num(window["dev"]) ?? 200_000,
      maxTokens: num(entry["max_tokens"]) ?? 32_768,
      ...(num(entry["prompt_max_tokens"]) === undefined ? {} : { promptMaxTokens: num(entry["prompt_max_tokens"]) }),
      efforts,
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
      ...(multiplierOf(entry["features"]) === undefined ? {} : { multiplier: multiplierOf(entry["features"]) }),
      reasoningConfigMissing: reasoning === undefined,
    });
  }
  return out;
}

/**
 * 从 SQLite 精确读取现役模型表；node:sqlite 不可用时明确返回 undefined，不让模块加载崩掉。
 *
 * 客户端两代 key 并存：`<uid>_AI.agent.model.model_list_map`（并入前 SOLO）与
 * `<uid>:AI.agent.model.model_list_map`（现役 IDE 部分版本）。只允许**当前 uid** 的两种拼写，
 * 且按精确等值查 —— `LIKE '<uid>%…'` 会把别的 uid/历史行一起命中，静默换一批模型。
 */
export async function readModelList(userId: string): Promise<Record<string, unknown> | undefined> {
  const path = vscdbFile();
  if (!existsSync(path) || userId === "") return undefined;
  let DatabaseSync: typeof import("node:sqlite").DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    return undefined;
  }
  let db: InstanceType<typeof DatabaseSync> | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const statement = db.prepare("SELECT value FROM ItemTable WHERE key = ?");
    for (const key of [`${userId}_AI.agent.model.model_list_map`, `${userId}:AI.agent.model.model_list_map`]) {
      const row = statement.get(key) as { value?: unknown } | undefined;
      if (typeof row?.value !== "string") continue;
      try {
        const parsed: unknown = JSON.parse(row.value);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // 这一行坏了：试下一个精确 key，绝不退化成模糊匹配
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

/** 归一成 CatalogEntry：按当前 function 取档位/窗口；`maxTokens` 跨组最小 dev 封顶。 */
export function toEntry(model: RawModel, minDevWindow: number): CatalogEntry {
  const declared = model.efforts
    .map((effort) => EFFORT_TO_LEVEL[effort])
    .filter((level): level is ThinkingLevel => level !== undefined && (LEVELS as readonly string[]).includes(level));
  // 未声明的档位置 null（pi-ai 对缺失键当「支持并用默认值」），不能省略；
  // 值是**线上拼写**（light/high/extra_high），不是 pi 档位自身
  const levelToEffort = new Map(Object.entries(EFFORT_TO_LEVEL).map(([wire, level]) => [level, wire]));
  const thinkingLevelMap = declared.length > 0
    ? Object.fromEntries(LEVELS.map((level) => [level, declared.includes(level) ? levelToEffort.get(level) ?? null : null])) as CatalogEntry["thinkingLevelMap"]
    : undefined;

  return {
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    // 关键：封顶到跨组最小 dev，默认任何 function 都不触发 Max（否则静默 5× 计费）
    maxTokens: Math.min(model.maxTokens, minDevWindow),
    input: model.multimodal ? ["text", "image"] : ["text"],
    reasoning: declared.length > 0 || (model.reasoningConfigMissing && model.efforts.length > 0),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
    ...(model.multiplier === undefined ? {} : { label: formatMultiplier(model.multiplier) }),
    ...(model.defaultEffort !== undefined && model.multiplier === undefined ? { label: model.defaultEffort } : {}),
    compat: { maxTokensField: "max_tokens" },
  };
}

/** 读目录并返回默认 function 的条目。 */
export async function fetchCatalog(userId: string): Promise<Result<CatalogEntry[]>> {
  const doc = await readModelList(userId);
  if (doc === undefined) {
    return { ok: false, reason: `读不到 ${vscdbFile()} 的现役模型表（需要 Node 22.5+ 的 node:sqlite，且 IDE 已登录）` };
  }
  const groups: RawModel[] = [];
  for (const fn of FUNCTIONS) groups.push(...parseGroup(doc[fn], fn));
  const preferred = groups.filter((model) => model.function === DEFAULT_FUNCTION);
  const chosen = preferred.length > 0 ? preferred : groups;
  if (chosen.length === 0) return { ok: false, reason: "现役模型表里没有可用的预设模型" };

  // 跨组最小 dev 窗口（这里用各条目的 contextWindow 下界近似）
  const minDevWindow = Math.min(...groups.map((model) => model.contextWindow));
  const byId = new Map<string, CatalogEntry>();
  for (const model of chosen) byId.set(model.id, toEntry(model, minDevWindow));
  return { ok: true, value: [...byId.values()] };
}
