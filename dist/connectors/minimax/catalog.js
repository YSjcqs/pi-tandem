/**
 * 模型目录：读客户端的 `~/.minimax/config.yaml`（上游 `/v1/models` 回 503）。
 *
 * 手写行级解析器，不引 YAML 依赖：文件是机器写的，且每个匹配器都锚在**键**上而不是
 * 固定缩进深度，客户端把块挪两格也照样解析。解析不出来就回落内置清单。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { configBool } from "../../core/fields.js";
import { readJsonObject } from "../../core/jsonfile.js";
import { agentDir } from "../../core/paths.js";
import { configFile, MAX_CONTEXT_ENV, MAX_CONTEXT_SETTING } from "./facts.js";
const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
function blank(id) {
    return {
        id,
        name: id,
        context: 200_000,
        contextMax: 0,
        maxTokens: 128_000,
        vision: false,
        video: false,
        thinking: "unknown",
        efforts: [],
        defaultEffort: null,
    };
}
/** 本机实测的四个模型（config.yaml 读不到时的兜底）。 */
export const FALLBACK_MODELS = [
    { ...blank("MiniMax-M3.1-Flash"), name: "M3.1 Flash", context: 512_000, contextMax: 1_000_000, maxTokens: 128_000, vision: true, video: true, thinking: "forced_on", efforts: ["default", ...EFFORT_LEVELS], defaultEffort: "default" },
    { ...blank("MiniMax-M3"), name: "M3", context: 512_000, contextMax: 1_000_000, maxTokens: 128_000, vision: true, video: true, thinking: "switchable" },
    { ...blank("MiniMax-M2.7-highspeed"), name: "M2.7 highspeed", context: 200_000, contextMax: 200_000, maxTokens: 128_000 },
    { ...blank("MiniMax-M2.7"), name: "M2.7", context: 200_000, contextMax: 200_000, maxTokens: 128_000 },
];
function indentOf(line) {
    let n = 0;
    while (n < line.length && line.charCodeAt(n) === 32)
        n += 1;
    return n;
}
/** 解析 `models:` 块。 */
export function parseModels(text) {
    const out = [];
    let inModels = false;
    let current = null;
    let inContextOptions = false;
    let inModalitiesInput = false;
    let inEffortOptions = false;
    for (const line of text.split(/\r?\n/u)) {
        if (/^\s{4}models:\s*$/u.test(line)) {
            inModels = true;
            continue;
        }
        if (!inModels)
            continue;
        if (/^\s{4}[a-zA-Z]/u.test(line)) {
            inModels = false;
            continue;
        }
        const keyMatch = /^ {6}([A-Za-z0-9._-]+):\s*$/u.exec(line);
        if (keyMatch !== null) {
            current = blank(keyMatch[1]);
            out.push(current);
            inContextOptions = false;
            inModalitiesInput = false;
            inEffortOptions = false;
            continue;
        }
        if (current === null)
            continue;
        const name = /^\s{8}name:\s*(.+?)\s*$/u.exec(line);
        if (name !== null) {
            current.name = name[1].replace(/^['"]|['"]$/gu, "");
            continue;
        }
        const context = /^\s{8,12}context:\s*(\d+)\s*$/u.exec(line);
        if (context !== null) {
            const value = Number(context[1]);
            if (!Number.isFinite(value))
                continue;
            current.context = value;
            // 没有 contextWindowOptions 时 contextMax 就等于 limit.context，不虚报窗口
            current.contextMax = Math.max(current.contextMax, value);
            continue;
        }
        const output = /^\s{8,12}output:\s*(\d+)\s*$/u.exec(line);
        if (output !== null) {
            current.maxTokens = Number(output[1]);
            continue;
        }
        // modalities.input 是块列表：`- text` / `- image` / `- video`
        if (/^\s{8,12}modalities:\s*$/u.test(line)) {
            inModalitiesInput = false;
            continue;
        }
        if (/^\s{8,12}input:\s*$/u.test(line)) {
            inModalitiesInput = true;
            continue;
        }
        if (inModalitiesInput) {
            const item = /^\s{10,16}-\s*([a-z_]+)\s*$/u.exec(line);
            if (item !== null) {
                if (item[1] === "image")
                    current.vision = true;
                if (item[1] === "video")
                    current.video = true;
                continue;
            }
            if (!/^\s*$/u.test(line))
                inModalitiesInput = false;
        }
        // 老版本只有 `- image` 简写
        if (/^\s{12}- image\s*$/u.test(line)) {
            current.vision = true;
            continue;
        }
        const mode = /^\s{8,12}mode:\s*(switchable|forced_on|forced_off|disabled)\s*$/u.exec(line);
        if (mode !== null) {
            current.thinking = mode[1];
            continue;
        }
        // thinking.effortOptions / defaultEffort：锚在缩进 8，避免把 variants 里更深的同名键认错
        if (/^ {8}thinking:\s*$/u.test(line)) {
            inEffortOptions = false;
            continue;
        }
        if (/^ {10}effortOptions:\s*$/u.test(line)) {
            inEffortOptions = true;
            continue;
        }
        if (inEffortOptions) {
            const option = /^\s{12,16}-\s*([a-z]+)\s*$/u.exec(line);
            if (option !== null) {
                current.efforts.push(option[1]);
                continue;
            }
            if (!/^\s*$/u.test(line))
                inEffortOptions = false;
        }
        const defaultEffort = /^ {10}defaultEffort:\s*([a-z]+)\s*$/u.exec(line);
        if (defaultEffort !== null) {
            current.defaultEffort = defaultEffort[1];
            continue;
        }
        // contextWindowOptions：该套餐提供的最宽窗口
        if (/^\s{8,12}contextWindowOptions:\s*$/u.test(line)) {
            inContextOptions = true;
            continue;
        }
        if (inContextOptions) {
            const option = /^\s{10,16}-\s*(\d+)\s*$/u.exec(line);
            if (option !== null) {
                const value = Number(option[1]);
                // 超大数字会变 Infinity 并经 contextWindow 落到压缩阈值/快照，直接丢弃
                if (Number.isFinite(value))
                    current.contextMax = Math.max(current.contextMax, value);
                continue;
            }
            if (!/^\s*$/u.test(line) && indentOf(line) <= 8)
                inContextOptions = false;
        }
    }
    return out;
}
/**
 * pi 7 档 → 线上值。只有声明了 effort 阶梯的模型才有映射：
 * `off → null`（从可选档位剔除，而不是发一个上游会 400 拒绝的请求），
 * `minimal` 不是 MiniMax 的档位，折进 `low`。
 */
export function thinkingMapOf(model) {
    if (model.efforts.length === 0)
        return undefined;
    const map = { off: null };
    if (model.efforts.includes("low"))
        map.minimal = "low";
    for (const level of EFFORT_LEVELS) {
        if (model.efforts.includes(level))
            map[level] = level;
    }
    return map;
}
/** 是否广告最宽档（默认关闭）：1M 档在上游被标为「用量较高 / Higher usage」，非推荐档。 */
export function preferMaximumContext() {
    const env = process.env[MAX_CONTEXT_ENV];
    if (env !== undefined && env.trim() !== "")
        return configBool(env, false);
    const section = readJsonObject(join(agentDir(), "settings.json"))["tandem"];
    const value = typeof section === "object" && section !== null && !Array.isArray(section)
        ? section[MAX_CONTEXT_SETTING] : undefined;
    return configBool(value, false);
}
export function toEntry(model, options = {}) {
    const thinkingLevelMap = thinkingMapOf(model);
    return {
        id: model.id,
        name: model.name,
        // 默认广告 limit.context（推荐档）；打开开关才用 contextWindowOptions 的最宽档。
        // 请求侧不带档位信号，广告 1M 会让 Pi 在 512K~1M 不压缩，可能把超档 prompt 送出去。
        contextWindow: options.widest === true ? model.contextMax : model.context,
        maxTokens: model.maxTokens,
        // video 永不上报：Anthropic Messages 传输没有 video 内容块，报了只会把「不支持」变成畸形请求
        input: model.vision ? ["text", "image"] : ["text"],
        reasoning: model.thinking !== "disabled" && model.thinking !== "forced_off",
        // 积分制没有公开单价，cost 保持 0 而不是编一个数字
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...(thinkingLevelMap === undefined
            ? {}
            : { thinkingLevelMap, compat: { forceAdaptiveThinking: true } }),
    };
}
/** 读本机 config.yaml；读不到或解析不出来就回落内置清单。 */
export function fetchCatalog() {
    let text;
    try {
        text = readFileSync(configFile(), "utf8");
    }
    catch {
        return { ok: true, value: FALLBACK_MODELS.map((model) => toEntry(model, { widest: preferMaximumContext() })) };
    }
    const models = parseModels(text);
    const widest = preferMaximumContext();
    return { ok: true, value: (models.length > 0 ? models : [...FALLBACK_MODELS]).map((model) => toEntry(model, { widest })) };
}
