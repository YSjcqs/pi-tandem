/**
 * 聊天请求总超时：对齐 pi-ai 官方 OpenAI/Anthropic SDK 的 10 分钟默认。
 *
 * 生成超大文本（一次 write 30K+ 字符文档、45K 字符 thinking）需要远多于 120s；
 * 之前 120s 会在模型仍在生成时 abort（会话里实测「The operation was aborted
 * due to timeout」，间隔精确 120.06s）。自定义 wire 的 fetch 与 pi-ai 的
 * timeoutMs 必须取同一个值，否则较小者先生效。
 *
 * 覆盖：settings.json 的 tandem.chatTimeoutMs 或环境变量 TANDEM_CHAT_TIMEOUT_MS，
 * 单位毫秒，允许 30s–1h；非法/缺失回落 10 分钟。
 */
import { join } from "node:path";
import { agentDir } from "./paths.js";
import { readJsonObject } from "./jsonfile.js";
export const DEFAULT_CHAT_TIMEOUT_MS = 600_000;
const MIN_MS = 30_000;
const MAX_MS = 3_600_000;
/** 每次调用重新读配置（轻量、无网络），让 /reload 或运行中改配置也能生效。 */
export function chatTimeoutMs() {
    let raw;
    try {
        const env = process.env["TANDEM_CHAT_TIMEOUT_MS"];
        if (env !== undefined && env.trim() !== "") {
            raw = env;
        }
        else {
            const section = readJsonObject(join(agentDir(), "settings.json"))["tandem"];
            raw = typeof section === "object" && section !== null && !Array.isArray(section)
                ? section["chatTimeoutMs"] : undefined;
        }
    }
    catch {
        raw = undefined;
    }
    const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
    return Number.isFinite(n) && n >= MIN_MS && n <= MAX_MS ? n : DEFAULT_CHAT_TIMEOUT_MS;
}
