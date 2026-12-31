/**
 * Trae custom wire：pi-ai 组装 OpenAI 请求体 → Trae 专有请求体；
 * 上游单层命名 SSE → OpenAI SSE 交回 pi-ai 解析。
 *
 * 关键约束（实测）：
 *   · `content` 必须是对象数组；`tools[].function.parameters` 必须是 JSON 字符串；
 *   · `assistant.tool_calls` 用 `function_call{name,arguments}`，tool 结果不带 `tool_call_id`；
 *   · `custom_model.config_source` 必须是**数字 1**（字符串会让档位只「部分」生效）；
 *   · 默认不发 Max 标记（prompt_max_tokens 平时 null），否则静默 5× 计费。
 */
import { isPlainObject } from "../../core/fields.js";
import { scrub } from "../../core/secrets.js";
import { hostAllowed } from "../../core/http.js";
import { chatTimeoutMs } from "../../core/timeout.js";
import { APP_ID, APP_VERSION_CODE, CHAT_PATH, DEFAULT_FUNCTION, EFFORT_TO_LEVEL, GATEWAY, HOSTS, } from "./facts.js";
import { translateTraeSse } from "./sse.js";
/** OpenAI content → Trae 的 `[{type:'text',text}]` 对象数组。 */
function toTraeContent(content) {
    if (typeof content === "string")
        return [{ type: "text", text: content }];
    if (!Array.isArray(content))
        return [];
    const out = [];
    for (const part of content) {
        if (!isPlainObject(part))
            continue;
        if (part["type"] === "text" && typeof part["text"] === "string")
            out.push({ type: "text", text: part["text"] });
        else if (part["type"] === "image_url" && isPlainObject(part["image_url"]) && typeof part["image_url"]["url"] === "string") {
            out.push({ type: "image_url", image_url: { url: part["image_url"]["url"] } });
        }
    }
    return out;
}
/** OpenAI messages → Trae messages（system/developer 内联进首条 user）。 */
export function toTraeMessages(messages) {
    if (!Array.isArray(messages))
        return [];
    const system = [];
    const out = [];
    for (const message of messages) {
        if (!isPlainObject(message))
            continue;
        const role = message["role"];
        const content = toTraeContent(message["content"]);
        if (role === "system" || role === "developer") {
            for (const part of content)
                if (typeof part["text"] === "string")
                    system.push(part["text"]);
            continue;
        }
        if (role === "tool") {
            // 工具结果不带 tool_call_id；content 原样按文本塞进 user
            const text = content.map((part) => (isPlainObject(part) && typeof part["text"] === "string" ? part["text"] : "")).join("");
            out.push({ role: "user", content: [{ type: "text", text }] });
            continue;
        }
        if (role === "assistant" && Array.isArray(message["tool_calls"])) {
            const toolCalls = message["tool_calls"].filter(isPlainObject).map((call, index) => {
                const fn = isPlainObject(call["function"]) ? call["function"] : {};
                return {
                    index,
                    ...(typeof call["id"] === "string" ? { id: call["id"] } : {}),
                    type: "function",
                    function_call: {
                        name: typeof fn["name"] === "string" ? fn["name"] : "",
                        arguments: typeof fn["arguments"] === "string" ? fn["arguments"] : JSON.stringify(fn["arguments"] ?? {}),
                    },
                };
            });
            const entry = { role: "assistant", content: content.length > 0 ? content : [] };
            if (toolCalls.length > 0)
                entry["tool_calls"] = toolCalls;
            out.push(entry);
            continue;
        }
        out.push({ role, content });
    }
    // system 内联进首条 user（Trae function 自带系统提示）
    if (system.length > 0) {
        const head = out.find((entry) => entry["role"] === "user");
        const prefix = [{ type: "text", text: system.join("\n\n") }];
        if (head !== undefined && Array.isArray(head["content"]))
            head["content"] = [...prefix, ...head["content"]];
        else
            out.unshift({ role: "user", content: prefix });
    }
    return out;
}
/** OpenAI tools → Trae tools（parameters 必须是 JSON 字符串）。 */
export function toTraeTools(tools) {
    if (!Array.isArray(tools))
        return [];
    return tools.filter(isPlainObject).map((tool) => {
        const fn = isPlainObject(tool["function"]) ? tool["function"] : {};
        return {
            type: "function",
            function: {
                name: fn["name"],
                description: fn["description"],
                parameters: typeof fn["parameters"] === "string" ? fn["parameters"] : JSON.stringify(fn["parameters"] ?? {}),
            },
        };
    });
}
/** `custom_model` 只在带档位时发；config_source 必须是数字 1。 */
export function customModelOf(modelKey, effort) {
    if (effort === undefined || effort === "off")
        return undefined;
    const wire = Object.entries(EFFORT_TO_LEVEL).find(([, level]) => level === effort)?.[0] ?? effort;
    return {
        provider: "",
        is_preset: true,
        config_name: modelKey,
        config_source: 1,
        model_name: modelKey,
        display_model_name: modelKey,
        ak: "",
        reasoning_effort_level: wire,
        persist_meta: {},
        prompt_max_tokens: null,
    };
}
/** pi-ai 的 OpenAI 请求体 → Trae 专有请求体。 */
export function buildChatBody(payload, ctx, _credential) {
    if (!isPlainObject(payload))
        return {};
    const body = payload;
    const modelKey = typeof body["model"] === "string" ? body["model"] : "";
    // `<model>@<function>` 后缀只允许目录真正带数据的分组
    const [id, suffix] = modelKey.split("@");
    const fn = suffix !== undefined && ["solo_agent", "chat_v3", "builder_v3"].includes(suffix) ? suffix : DEFAULT_FUNCTION;
    const effort = typeof body["reasoning_effort"] === "string" ? body["reasoning_effort"] : undefined;
    return {
        app_id: APP_ID,
        app_version_code: APP_VERSION_CODE,
        function: fn,
        model_name: id,
        messages: toTraeMessages(body["messages"]),
        stream: true,
        ...(typeof body["max_tokens"] === "number" ? { max_tokens: body["max_tokens"] } : {}),
        ...(Array.isArray(body["tools"]) && body["tools"].length > 0 ? { tools: toTraeTools(body["tools"]) } : {}),
        ...(body["tool_choice"] === undefined ? {} : { tool_choice: body["tool_choice"] }),
        ...(customModelOf(id, effort) === undefined ? {} : { custom_model: customModelOf(id, effort) }),
    };
}
function errorResponse(message, status) {
    return new Response(JSON.stringify({ error: { message, type: "trae_upstream", code: String(status) } }), {
        status, headers: { "content-type": "application/json" },
    });
}
/** 只服务 Trae 的 fetch：翻译请求体 → 发 → SSE 翻译。 */
export function createTraeFetch(credential, ctx) {
    return async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        // pi-ai 会在 baseUrl 后拼 /chat/completions；我们完全接管，改写成上游真实路径
        const target = `${GATEWAY}${CHAT_PATH}`;
        if (!hostAllowed(target, HOSTS) || !hostAllowed(url, HOSTS))
            return errorResponse(`域名不在白名单内：${url}`, 400);
        let openaiPayload;
        try {
            openaiPayload = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        }
        catch {
            return errorResponse("请求体不是 JSON", 400);
        }
        const chatBody = buildChatBody(openaiPayload, ctx, credential);
        const headers = {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            Authorization: `Cloud-IDE-JWT ${credential.accessToken}`,
            "x-ide-token": credential.accessToken,
        };
        const signals = [AbortSignal.timeout(chatTimeoutMs())];
        if (ctx.signal !== undefined)
            signals.push(ctx.signal);
        if (init?.signal !== undefined && init.signal !== null)
            signals.push(init.signal);
        let response;
        try {
            response = await fetch(target, {
                ...init,
                method: "POST",
                headers,
                body: JSON.stringify(chatBody),
                redirect: "manual",
                signal: AbortSignal.any(signals),
            });
        }
        catch (error) {
            const aborted = ctx.signal?.aborted === true || (init?.signal?.aborted ?? false);
            const timedOut = signals[0]?.aborted === true;
            if (timedOut)
                return errorResponse("Trae 请求超时", 504);
            return errorResponse(aborted ? "客户端已取消" : `连不上 Trae 网关：${error instanceof Error ? error.message : String(error)}`, aborted ? 499 : 502);
        }
        if (response.status >= 300 && response.status < 400) {
            return errorResponse("上游要求重定向，已拒绝跟随", 502);
        }
        if (!response.ok) {
            const text = scrub((await response.text()).replace(/\s+/gu, " ").slice(0, 400));
            // 4011/access_rejected 是路由级限流/策略拒绝（soft_rate），不是凭据失效；
            // 映射成 429 让 Pi 走正常重试，别误报「API 密钥无效」
            const rateLimited = /"code"\s*:\s*4011|access_rejected/iu.test(text);
            return errorResponse(text === "" ? `Trae 上游 HTTP ${response.status}` : text, rateLimited ? 429 : response.status);
        }
        if (response.body === null)
            return errorResponse("Trae 返回了空响应体", 502);
        const translated = translateTraeSse(response.body, typeof openaiPayload === "object" && openaiPayload !== null && "model" in openaiPayload
            ? String(openaiPayload["model"] ?? "")
            : "", ctx.signal);
        const upstreamError = await translated.firstError();
        if (upstreamError !== undefined)
            return errorResponse(upstreamError, 502);
        return new Response(translated.stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
}
export const traeWire = {
    kind: "custom",
    api: "openai-completions",
    baseUrl: () => GATEWAY,
    apiKey: () => "tandem-managed",
    authHeaders: () => ({}),
    // 内核对 custom 档跳过 onPayload，请求体转换完全在 fetch 内完成；
    // 这里只保留形状供测试与文档对照（不会在生产路径被调用）。
    rewritePayload: (payload, ctx) => buildChatBody(payload, ctx),
    fetch: (ctx, cred) => createTraeFetch(cred, ctx),
};
