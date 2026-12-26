/**
 * 模型目录：`/v3/config`（国内版失败回落旧端点）→ 归一 CatalogEntry。
 *
 * 目录是唯一权威：UI 缺档位/缺窗口先查目录。未知字段不填默认值 ——
 * 没有倍率就不标倍率，没有图像能力就只报 text。
 */
import { envelopeData, intOf, isPlainObject, strOf } from "../../core/fields.js";
import { requestJson } from "../../core/http.js";
import { formatMultiplier } from "../../core/fields.js";
import { CONFIG_PATH, HOSTS, MODELS_CATALOG_PATH, PRODUCT_UA, chatBase, originReferer, regionOf, str } from "./facts.js";
/** 上游声明的思考档位（pi 键空间的子集，`off` 不作为线上值）。 */
const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
function multiplierOf(value) {
    if (typeof value !== "string")
        return undefined;
    const match = /x\s*([0-9]*\.?[0-9]+)/iu.exec(value);
    if (match === null)
        return undefined;
    const parsed = Number(match[1]);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}
/** 把上游文档投影成目录条目。绝不把未知字段当 0/true。 */
export function projectConfig(config) {
    const available = Array.isArray(config["availableModels"]) && config["availableModels"].length > 0
        ? new Set(config["availableModels"])
        : undefined;
    const byId = new Map();
    for (const item of Array.isArray(config["models"]) ? config["models"] : []) {
        if (isPlainObject(item) && typeof item["id"] === "string")
            byId.set(item["id"], item);
    }
    // CLI agent 自己那份模型名单优先（上游按 agent 下发）
    const cliIds = [];
    for (const agent of Array.isArray(config["agents"]) ? config["agents"] : []) {
        if (!isPlainObject(agent) || agent["name"] !== "cli" || !Array.isArray(agent["models"]))
            continue;
        cliIds.push(...agent["models"].filter((id) => typeof id === "string"));
        break;
    }
    const ids = cliIds.length > 0 ? cliIds : [...byId.keys()];
    const entries = [];
    for (const id of ids) {
        if (id === "auto" || id === "default-model")
            continue;
        const item = byId.get(id);
        if (item === undefined || item["disabled"] === true || item["supportsToolCall"] === false)
            continue;
        // 自定义端点/自带 key 的条目不是我们的聊天通道
        if (item["url"] !== undefined || item["apiKey"] !== undefined || item["useCustomProtocol"] === true)
            continue;
        if (available !== undefined && !available.has(id))
            continue;
        const contextWindow = typeof item["maxInputTokens"] === "number" ? item["maxInputTokens"] : 0;
        const maxTokens = typeof item["maxOutputTokens"] === "number" ? item["maxOutputTokens"] : 0;
        if (contextWindow <= 0 || maxTokens <= 0)
            continue;
        const reasoning = isPlainObject(item["reasoning"]) ? item["reasoning"] : undefined;
        const efforts = reasoning !== undefined && Array.isArray(reasoning["supportedEfforts"])
            ? reasoning["supportedEfforts"].filter((effort) => typeof effort === "string" && LEVELS.includes(effort))
            : [];
        const defaultEffort = reasoning === undefined ? undefined : strOf(reasoning, "defaultEffort", "effort");
        const canDisable = reasoning !== undefined && typeof reasoning["canDisableThinking"] === "boolean"
            ? reasoning["canDisableThinking"]
            : undefined;
        const supportsImages = item["disabledMultimodal"] === true
            ? false
            : typeof item["supportsImages"] === "boolean"
                ? item["supportsImages"]
                : undefined;
        const multiplier = multiplierOf(item["credits"]);
        const name = typeof item["name"] === "string" && item["name"] !== "" ? item["name"] : id;
        const thinkingLevelMap = efforts.length > 0 || canDisable !== undefined
            ? Object.fromEntries(LEVELS.map((level) => [level, efforts.includes(level) ? level : null]))
            : undefined;
        const samplingParams = {};
        for (const key of ["temperature", "top_p"]) {
            const value = item[key];
            if (typeof value === "number")
                samplingParams[key] = value;
        }
        entries.push({
            id,
            name,
            contextWindow,
            maxTokens,
            input: supportsImages === true ? ["text", "image"] : ["text"],
            reasoning: efforts.length > 0 || defaultEffort !== undefined,
            cost: { ...ZERO_COST },
            ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
            ...(multiplier === undefined ? {} : { label: formatMultiplier(multiplier) }),
            ...(Object.keys(samplingParams).length > 0 ? { samplingParams } : {}),
            compat: {
                supportsDeveloperRole: false,
                supportsReasoningEffort: efforts.length > 0,
                maxTokensField: "max_tokens",
                supportsStore: false,
            },
        });
    }
    return entries;
}
export async function fetchCatalog(credential, signal) {
    const base = chatBase(credential);
    const origin = originReferer(credential);
    const headers = {
        Authorization: `Bearer ${credential.accessToken}`,
        Accept: "application/json",
        Origin: origin,
        Referer: `${origin}/`,
        "User-Agent": PRODUCT_UA,
    };
    const read = async (path) => {
        const answer = await requestJson({
            url: `${base}${path}`,
            hosts: HOSTS,
            method: "GET",
            headers,
            timeoutMs: 20_000,
            ...(signal === undefined ? {} : { signal }),
        });
        if (!answer.ok)
            return { ok: false, reason: `拉取模型目录失败：${answer.reason}`, retryable: true };
        if (!answer.json)
            return { ok: false, reason: `模型目录返回了非 JSON（http ${answer.status}）`, retryable: true };
        const code = intOf(answer.body, "code");
        if (answer.status >= 400 || (code !== undefined && code !== 0)) {
            return {
                ok: false,
                reason: `模型目录失败（http ${answer.status}, code ${code ?? "-"}）`,
                retryable: answer.status >= 500,
            };
        }
        const data = envelopeData(answer.body);
        const config = data["models"] !== undefined || data["agents"] !== undefined ? data : { ...data, models: data["models"] ?? [] };
        return { ok: true, value: projectConfig(config) };
    };
    const primary = await read(CONFIG_PATH);
    if (primary.ok || regionOf(str(credential, "domain")) === "global")
        return primary;
    // 国内版回落旧端点（与参考实现的降级口径一致）
    return read(MODELS_CATALOG_PATH);
}
