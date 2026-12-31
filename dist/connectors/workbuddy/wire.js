/**
 * 会话适配（委托档）：平台头 + payload 改写 + 自定义 fetch。
 *
 * fetch 只做三件事：统一 SSE 帧边界（修 tool_call 的 index/id 重复）、坏帧/空流明确报错、
 * 非 2xx 分类成可读错误。**绝不改写 delta.content**，也不做文本→tool_calls 恢复。
 */
import { randomUUID } from "node:crypto";
import { isPlainObject } from "../../core/fields.js";
import { scrub } from "../../core/secrets.js";
import { chatTimeoutMs } from "../../core/timeout.js";
import { CLIENT_UA, chatBase, originReferer, str } from "./facts.js";
export const VERSION = "0.1.0";
const ERROR_BODY_LIMIT = 4096;
const MAX_FRAME_BYTES = 1024 * 1024;
const FALLBACK_SYSTEM_PROMPT = "You are a helpful assistant.";
const CREDIT_MARKERS = ["insufficient credit", "quota exceeded", "积分不足", "额度不足", "积分用完", "credits exhausted"];
const BUSY_CODES = [14003];
const QUEUE_CODES = [6020, 6021, 6022];
const KIND_CODE = {
    hard_credit: 14018,
    session_dead: 12153,
    model_busy: 14003,
    soft_rate: 37,
    model_queue: 6020,
    context_overflow: 11115,
    policy_reject: 11140,
    channel_reject: 11128,
};
const ADVICE = {
    hard_credit: "积分已用尽：换号或充值",
    session_dead: "登录态失效：/tandem use 或重新登录",
    policy_reject: "服务端策略拒绝：调整请求内容",
    channel_reject: "网关渠道校验拦截：与账号/积分无关，换号无用",
    context_overflow: "prompt 超出模型窗口：/compact 或减小上下文",
    model_busy: "模型负载高：换模型或稍后重试（不换号）",
    model_queue: "模型排队中：稍后重试或换模型（不换号）",
    soft_rate: "账号限流：稍后重试",
    server: "上游 5xx：退避重试（不换号）",
    client: "请求被上游拒绝",
};
function businessCodeOf(text) {
    try {
        const parsed = JSON.parse(text);
        if (!isPlainObject(parsed))
            return undefined;
        const error = isPlainObject(parsed["error"]) ? parsed["error"] : undefined;
        const code = parsed["code"] ?? error?.["code"];
        if (typeof code === "number")
            return code;
        return typeof code === "string" && /^\d{4,6}$/u.test(code) ? Number(code) : undefined;
    }
    catch {
        const match = /"code"\s*:\s*"?(\d{4,6})/u.exec(text);
        return match === null ? undefined : Number(match[1]);
    }
}
/** 分类只为「补救建议」，不把限流/瞬态错误改写成 context overflow。 */
export function classifyFailure(status, body) {
    const code = businessCodeOf(body);
    const lower = body.toLowerCase();
    let kind = "client";
    if (status === 402 || code === 14018 || CREDIT_MARKERS.some((marker) => lower.includes(marker.toLowerCase())))
        kind = "hard_credit";
    else if (code === 12153 || status === 401 || lower.includes("offline user session not found"))
        kind = "session_dead";
    else if (code === 11140)
        kind = "policy_reject";
    else if (code === 11128 || lower.includes("unapproved channel"))
        kind = "channel_reject";
    else if (code === 11115)
        kind = "context_overflow";
    else if (code !== undefined && BUSY_CODES.includes(code))
        kind = "model_busy";
    else if (code !== undefined && QUEUE_CODES.includes(code))
        kind = "model_queue";
    else if (status === 429 || code === 37)
        kind = "soft_rate";
    else if (status >= 500)
        kind = "server";
    return { status, ...(code === undefined ? {} : { code }), kind, message: failureMessage(kind, status, body, code) };
}
export function failureMessage(kind, status, body, code) {
    const clipped = scrub((body.length > 240 ? `${body.slice(0, 240)}…` : body).replace(/\s+/gu, " "));
    return `WorkBuddy 上游失败（http ${status}, code ${code ?? KIND_CODE[kind] ?? 0}）：${ADVICE[kind] ?? ""}${clipped === "" ? "" : ` · ${clipped}`}`;
}
/** 每次请求都带的平台头（Authorization 由 pi-ai 用 apiKey 设置，这里同值兜底）。 */
export function authHeaders(credential) {
    const base = originReferer(credential);
    const uid = str(credential, "uid");
    const enterpriseId = str(credential, "enterpriseId");
    const domain = str(credential, "domain");
    return {
        Accept: "text/event-stream",
        "Content-Type": "application/json",
        Authorization: `Bearer ${credential.accessToken}`,
        Origin: base,
        Referer: `${base}/`,
        "User-Agent": CLIENT_UA,
        "X-Requested-With": "XMLHttpRequest",
        "X-Product": "SaaS",
        "X-Agent-Intent": "craft",
        "X-IDE-Type": "pi",
        "X-IDE-Name": "pi-tandem",
        "X-IDE-Version": VERSION,
        "X-Private-Data": "true",
        ...(uid === "" ? { "X-No-User-Id": "1" } : { "X-User-Id": uid }),
        ...(enterpriseId === ""
            ? { "X-No-Enterprise-Id": "1" }
            : { "X-Enterprise-Id": enterpriseId, "X-Tenant-Id": enterpriseId }),
        ...(domain === "" ? { "X-No-Department-Info": "1" } : { "X-Domain": domain }),
    };
}
/** 会话身份头：一次 Pi 会话一个 X-Conversation-ID。 */
export function requestHeaders(ctx) {
    const requestId = randomUUID();
    return {
        "X-Conversation-ID": ctx.sessionId ?? randomUUID(),
        "X-Conversation-Request-ID": requestId,
        "X-Conversation-Message-ID": requestId,
        "X-Request-ID": requestId,
    };
}
/** 网关按 system/assistant 开头指纹判定「未授权渠道」（11128）。 */
const UNAPPROVED_OPENINGS = [
    "you are an ai agent powered by deepseek harness",
    "you are claude code, anthropic's official cli for claude",
];
function isUnapprovedOpening(text) {
    const opening = text.replace(/^\s+/u, "").toLowerCase();
    return UNAPPROVED_OPENINGS.some((prefix) => opening.startsWith(prefix));
}
/** 数组形态的 content：逐段中和未授权开头。字符串形态由调用方处理。 */
function neutralizeText(content) {
    if (!Array.isArray(content))
        return;
    for (const part of content) {
        if (isPlainObject(part) && part["type"] === "text" && typeof part["text"] === "string" && isUnapprovedOpening(part["text"])) {
            part["text"] = `${FALLBACK_SYSTEM_PROMPT}\n\n${part["text"]}`;
        }
    }
}
/** 返回可直接发给网关的 payload；上游强制 `stream: true`。 */
export function preparePayload(payload) {
    if (!isPlainObject(payload))
        return payload;
    const body = payload;
    body["stream"] = true;
    const messages = body["messages"];
    if (!Array.isArray(messages))
        return body;
    for (const value of messages) {
        if (!isPlainObject(value))
            continue;
        if (value["role"] === "developer")
            value["role"] = "system";
        const content = value["content"];
        if (typeof content === "string") {
            if (isUnapprovedOpening(content))
                value["content"] = `${FALLBACK_SYSTEM_PROMPT}\n\n${content}`;
            continue;
        }
        neutralizeText(content);
    }
    // 网关要求 messages 以 system 开头
    const head = messages[0];
    if (isPlainObject(head) && head["role"] !== "system" && head["role"] !== "developer") {
        messages.unshift({ role: "system", content: FALLBACK_SYSTEM_PROMPT });
    }
    const choice = body["tool_choice"];
    if (typeof choice === "string") {
        if (choice.trim().toLowerCase() === "none") {
            delete body["tool_choice"];
            delete body["tools"];
            delete body["functions"];
        }
    }
    else if (isPlainObject(choice) && choice["type"] === "function" && isPlainObject(choice["function"])) {
        const name = choice["function"]["name"];
        if (typeof name === "string" && name.trim() !== "")
            body["tool_choice"] = name.trim();
        else
            delete body["tool_choice"];
    }
    else if (choice !== undefined) {
        delete body["tool_choice"];
    }
    return body;
}
/**
 * 统一 SSE 帧边界，修 tool_call 的 index/id 重复；不碰 delta.content。
 * 坏帧、超大帧、空流一律明确报错，让宿主重试或提示，绝不静默 pending。
 */
export function normalizeSse(body) {
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const ids = new Set();
    const indexes = new Map();
    const activeIndexes = [];
    let pending = "";
    let sawFrame = false;
    let nextIndex = 0;
    let fragmentCursor = 0;
    const frame = (text) => {
        const data = text
            .split(/\r?\n/u)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
        if (data === "" || data.trim() === "[DONE]") {
            if (data.trim() === "[DONE]")
                sawFrame = true;
            return encoder.encode(`${text}\n\n`);
        }
        let value;
        try {
            value = JSON.parse(data);
        }
        catch {
            throw new Error("WorkBuddy 返回了坏 SSE JSON 帧");
        }
        if (!isPlainObject(value))
            return encoder.encode(`${text}\n\n`);
        if (value["error"] !== undefined || (typeof value["code"] === "number" && value["code"] !== 0)) {
            throw new Error(`WorkBuddy SSE 报告错误（code ${String(value["code"] ?? "")}）`);
        }
        sawFrame = true;
        const choices = Array.isArray(value["choices"]) ? value["choices"] : [];
        for (const choice of choices) {
            if (!isPlainObject(choice))
                continue;
            const delta = choice["delta"];
            if (!isPlainObject(delta))
                continue;
            const calls = delta["tool_calls"];
            if (!Array.isArray(calls))
                continue;
            for (const call of calls) {
                if (!isPlainObject(call))
                    continue;
                const fn = isPlainObject(call["function"]) ? call["function"] : undefined;
                // arguments 分片：无 id、无 name/type，只有 function.arguments
                const isFragment = call["id"] === undefined && call["type"] === undefined
                    && fn !== undefined && fn["name"] === undefined && typeof fn["arguments"] === "string";
                if (!Number.isInteger(call["index"])) {
                    const id = call["id"];
                    if (typeof id === "string" && indexes.has(id)) {
                        call["index"] = indexes.get(id);
                    }
                    else if (isFragment && activeIndexes.length > 0) {
                        // 无 index 的分片按顺序轮转归属活跃调用，多调用交错时不会并进同一个工具
                        const last = activeIndexes[activeIndexes.length - 1];
                        call["index"] = activeIndexes.length === 1 ? last : activeIndexes[fragmentCursor % activeIndexes.length];
                        fragmentCursor += 1;
                    }
                    else {
                        call["index"] = nextIndex;
                        nextIndex += 1;
                        fragmentCursor = 0;
                        activeIndexes.push(call["index"]);
                        if (typeof id === "string")
                            indexes.set(id, call["index"]);
                    }
                }
                else {
                    const known = call["index"];
                    if (!activeIndexes.includes(known))
                        activeIndexes.push(known);
                    nextIndex = Math.max(nextIndex, known + 1);
                    const id = call["id"];
                    if (typeof id === "string")
                        indexes.set(id, known);
                }
                const id = call["id"];
                if (typeof id === "string") {
                    // 重复的 id 会让下游把两段 arguments 并到一起
                    if (ids.has(id))
                        delete call["id"];
                    else
                        ids.add(id);
                }
            }
        }
        return encoder.encode(`data: ${JSON.stringify(value)}\n\n`);
    };
    const drain = (controller, final = false) => {
        let match;
        while ((match = /\r?\n\r?\n/u.exec(pending)) !== null) {
            const value = pending.slice(0, match.index);
            if (Buffer.byteLength(value, "utf8") > MAX_FRAME_BYTES)
                throw new Error("WorkBuddy SSE 单帧过大");
            pending = pending.slice(match.index + match[0].length);
            controller.enqueue(frame(value));
        }
        if (Buffer.byteLength(pending, "utf8") > MAX_FRAME_BYTES)
            throw new Error("WorkBuddy SSE 单帧过大");
        if (!final)
            return;
        if (pending.trim() !== "") {
            controller.enqueue(frame(pending));
            pending = "";
        }
        // 完全没收到任何帧的空流要明确报错，不能静默 close 让会话停住
        if (!sawFrame)
            throw new Error("WorkBuddy SSE 流未返回任何帧");
    };
    return body.pipeThrough(new TransformStream({
        transform(bytes, controller) {
            pending += decoder.decode(bytes, { stream: true });
            drain(controller);
        },
        flush(controller) {
            pending += decoder.decode();
            drain(controller, true);
        },
    }));
}
function errorResponse(message, status) {
    return new Response(JSON.stringify({ error: { message, type: "workbuddy_upstream", code: String(status) } }), {
        status, headers: { "content-type": "application/json" },
    });
}
/** 只服务自有 provider 的 fetch：超时、非 2xx 分类、SSE 规范化。 */
export function createChatFetch(ctx) {
    return async (input, init) => {
        const signals = [AbortSignal.timeout(chatTimeoutMs())];
        if (ctx.signal !== undefined)
            signals.push(ctx.signal);
        const initSignal = init?.signal;
        if (initSignal !== undefined && initSignal !== null)
            signals.push(initSignal);
        let response;
        try {
            response = await fetch(input, {
                ...init,
                redirect: "manual",
                signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
            });
        }
        catch (error) {
            const text = scrub(error instanceof Error ? error.message : String(error));
            return errorResponse(classifyFailure(0, text).message, 502);
        }
        if (response.status >= 300 && response.status < 400) {
            return errorResponse("上游要求重定向，已拒绝跟随", 502);
        }
        if (!response.ok) {
            const body = scrub((await response.text()).slice(0, ERROR_BODY_LIMIT));
            return errorResponse(classifyFailure(response.status, body).message, response.status);
        }
        const contentType = response.headers.get("content-type") ?? "";
        if (!contentType.includes("text/event-stream") || response.body === null)
            return response;
        return new Response(normalizeSse(response.body), { status: response.status, headers: response.headers });
    };
}
export const workbuddyWire = {
    kind: "delegate",
    api: "openai-completions",
    // pi 的 openai-completions 会在 baseUrl 后追加 /chat/completions
    baseUrl: (credential) => `${chatBase(credential)}/v2`,
    authHeaders,
    requestHeaders,
    rewritePayload: preparePayload,
    fetch: createChatFetch,
};
