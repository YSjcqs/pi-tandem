/**
 * `/tandem` 参数补全（纯逻辑，便于单测）。
 *
 * Pi 的 `getArgumentCompletions(prefix)` 传入的是**整段参数文本**（命令名之后），
 * 且回调返回的 `value` 会替换整段参数文本。所以 `value` 必须是
 * 「已输入的前置参数 + 补全词」，只返回当前词会把前面的子命令吞掉。
 */

import { connectorIds } from "../core/registry.ts";

export const SUBCOMMANDS = ["status", "login", "import", "use", "checkin", "models", "doctor", "logout", "share", "key", "pool"] as const;

export interface CompletionItem {
  value: string;
  label: string;
}

const PLATFORM_SUBCOMMANDS: ReadonlySet<string> = new Set(["login", "import", "use", "checkin", "models", "logout", "share"]);

/** 某个子命令在第 depth 个参数位上可选的值。 */
function poolFor(sub: string, depth: number): string[] {
  if (depth === 1) {
    if (sub === "key") return connectorIds().filter((id) => id.startsWith("workbuddy"));
    if (sub === "checkin") return [...connectorIds(), "--all"];
    if (PLATFORM_SUBCOMMANDS.has(sub)) return connectorIds();
    return [];
  }
  if (depth === 2 && sub === "share") return ["on", "off"];
  return [];
}

/**
 * `prefix` 是命令名之后的整段参数文本。返回的 `value` 是补全后的**完整参数文本**。
 */
export function argumentCompletions(prefix: string): CompletionItem[] | null {
  const raw = prefix.replace(/^\s+/u, "");
  const trailingSpace = raw === "" || /\s$/u.test(raw);
  const tokens = raw.split(/\s+/u).filter((token) => token !== "");
  // 正在补全的词的位置：有尾随空格说明在开新词，否则在最后一个词上
  const depth = trailingSpace ? tokens.length : Math.max(0, tokens.length - 1);
  const current = trailingSpace ? "" : tokens[tokens.length - 1] ?? "";
  const before = tokens.slice(0, depth);
  const pool = depth === 0 ? [...SUBCOMMANDS] : poolFor(before[0] ?? "", depth);
  const items = pool
    .filter((value) => value.startsWith(current))
    .map((value) => ({ value: [...before, value].join(" ") + (depth === 0 ? " " : ""), label: value }));
  return items.length > 0 ? items : null;
}
