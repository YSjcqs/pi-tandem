/**
 * Trae 单层命名 SSE → OpenAI SSE。
 *
 * `event: output` → `{response, reasoning_content, tool_calls:[{index,id,type,function_call:{name,arguments}}]}`
 * 一次工具调用分 5 片，`id`/`name`/`type` 只在首片有值；`partial_arguments` 恒 null。
 * `event: token_usage` / `event: error` / `event: done`；业务错误藏在 HTTP 200 + `event:error`。
 *
 * 首事件预读后必须把**同一个 parser 与整批剩余事件**交给 translate ——
 * 新建 parser 会丢残片，产生无名 tool call，deepseek 系此后每轮 400/11133。
 */
import { isPlainObject } from "../../core/fields.js";
/** 按空行切，支持 `event:` / `data:` 多行；end() 冲刷无尾随空行的末事件。 */
export function createSseReader() {
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "";
    const dataLines = [];
    const pending = [];
    const flush = () => {
        if (eventName === "" && dataLines.length === 0)
            return;
        pending.push({ event: eventName === "" ? "message" : eventName, raw: dataLines.join("\n") });
        eventName = "";
        dataLines.length = 0;
    };
    return {
        push(bytes) {
            buffer += decoder.decode(bytes, { stream: true });
            let newline;
            while ((newline = buffer.indexOf("\n")) !== -1) {
                const line = buffer.slice(0, newline).replace(/\r$/u, "");
                buffer = buffer.slice(newline + 1);
                if (line === "") {
                    flush();
                    continue;
                }
                if (line.startsWith("event:")) {
                    eventName = line.slice(6).trim();
                    continue;
                }
                if (line.startsWith("data:")) {
                    dataLines.push(line.slice(5).replace(/^ /u, ""));
                    continue;
                }
            }
            return pending.splice(0, pending.length);
        },
        end() {
            buffer += decoder.decode();
            const tail = buffer.replace(/\r$/u, "");
            buffer = "";
            if (tail !== "") {
                if (tail.startsWith("event:"))
                    eventName = tail.slice(6).trim();
                else if (tail.startsWith("data:"))
                    dataLines.push(tail.slice(5).replace(/^ /u, ""));
            }
            flush();
            return pending.splice(0, pending.length);
        },
    };
}
/** 把一个 SSE 事件翻成语义事件。 */
export function unwrapTraeEvent(event) {
    const raw = event.raw.trim();
    if (raw === "" || raw === "[DONE]")
        return event.raw.trim() === "[DONE]" ? { kind: "done", finishReason: "stop" } : { kind: "ignore" };
    let doc;
    try {
        doc = JSON.parse(raw);
    }
    catch {
        return { kind: "ignore" };
    }
    if (!isPlainObject(doc))
        return { kind: "ignore" };
    if (event.event === "error") {
        const message = typeof doc["message"] === "string" ? doc["message"] : JSON.stringify(doc).slice(0, 200);
        return { kind: "error", message };
    }
    if (event.event === "token_usage") {
        return { kind: "usage", usage: doc };
    }
    if (event.event === "done") {
        return { kind: "done", finishReason: typeof doc["finish_reason"] === "string" ? doc["finish_reason"] : "stop" };
    }
    if (event.event !== "output" && event.event !== "message")
        return { kind: "ignore" };
    const delta = {};
    if (typeof doc["response"] === "string" && doc["response"] !== "")
        delta["content"] = doc["response"];
    if (typeof doc["reasoning_content"] === "string" && doc["reasoning_content"] !== "")
        delta["reasoning_content"] = doc["reasoning_content"];
    const calls = doc["tool_calls"];
    if (Array.isArray(calls) && calls.length > 0) {
        // function_call → OpenAI 的 function；空串不覆盖，arguments 空串必须保留
        delta["tool_calls"] = calls.filter(isPlainObject).map((call) => {
            const fn = isPlainObject(call["function_call"]) ? call["function_call"] : {};
            const out = { index: call["index"] };
            if (typeof call["id"] === "string" && call["id"] !== "")
                out["id"] = call["id"];
            if (typeof call["type"] === "string" && call["type"] !== "")
                out["type"] = call["type"];
            out["function"] = {
                ...(typeof fn["name"] === "string" && fn["name"] !== "" ? { name: fn["name"] } : {}),
                arguments: typeof fn["arguments"] === "string" ? fn["arguments"] : "",
            };
            return out;
        });
    }
    return Object.keys(delta).length > 0 ? { kind: "output", delta } : { kind: "ignore" };
}
/** 把上游字节流翻译成 OpenAI SSE；首事件是 error 时不产出任何正文帧。 */
export function translateTraeSse(body, model, signal) {
    const encoder = new TextEncoder();
    const reader = body.getReader();
    const parser = createSseReader();
    const id = `chatcmpl-trae-${Date.now().toString(16)}`;
    const created = Math.floor(Date.now() / 1000);
    let usage;
    let finished = false;
    let sawToolCall = false;
    let initial = [];
    let resolveFirst;
    const firstErrorPromise = new Promise((resolve) => { resolveFirst = resolve; });
    let firstSettled = false;
    const settleFirst = (value) => {
        if (firstSettled)
            return;
        firstSettled = true;
        resolveFirst(value);
    };
    const chunk = (delta, finishReason) => {
        const payload = {
            id, object: "chat.completion.chunk", created, model,
            choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
        };
        if (finishReason !== undefined) {
            payload["usage"] = {
                prompt_tokens: usage?.["prompt_tokens"] ?? 0,
                completion_tokens: usage?.["completion_tokens"] ?? 0,
                total_tokens: usage?.["total_tokens"] ?? 0,
            };
        }
        return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
    };
    const firstEvent = async () => {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            const parsed = parser.push(value);
            if (parsed.length > 0) {
                initial = parsed;
                break;
            }
        }
        for (const event of initial) {
            const parsed = unwrapTraeEvent(event);
            if (parsed.kind === "ignore")
                continue;
            settleFirst(parsed.kind === "error" ? parsed.message : undefined);
            return;
        }
        // 一个事件都没有（空流）或全是坏帧：不能伪装成成功的空回复
        settleFirst("Trae 返回了空响应体或全是坏帧");
    };
    const stream = new ReadableStream({
        async start(controller) {
            let closed = false;
            const close = () => { if (closed)
                return; closed = true; try {
                controller.close();
            }
            catch { /* 下游已取消 */ } };
            const enqueue = (bytes) => { if (closed)
                return; try {
                controller.enqueue(bytes);
            }
            catch {
                closed = true;
            } };
            const emit = (parsed) => {
                if (finished || closed || parsed.kind === "ignore")
                    return;
                if (parsed.kind === "error") {
                    enqueue(chunk({ content: `\n\n[Trae 错误] ${parsed.message}` }));
                    return;
                }
                if (parsed.kind === "usage") {
                    usage = parsed.usage;
                    return;
                }
                if (parsed.kind === "done") {
                    finished = true;
                    enqueue(chunk({}, sawToolCall ? "tool_calls" : parsed.finishReason));
                    enqueue(encoder.encode("data: [DONE]\n\n"));
                    close();
                    return;
                }
                if (Array.isArray(parsed.delta["tool_calls"]))
                    sawToolCall = true;
                enqueue(chunk(parsed.delta));
            };
            if (signal?.aborted === true) {
                finished = true;
                settleFirst(undefined);
                close();
                return;
            }
            try {
                await firstEvent();
                if (await firstErrorPromise !== undefined) {
                    finished = true;
                    close();
                    return;
                }
                for (const event of initial)
                    emit(unwrapTraeEvent(event));
                while (!finished && !closed) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    for (const event of parser.push(value))
                        emit(unwrapTraeEvent(event));
                }
                if (!finished && !closed)
                    for (const event of parser.end())
                        emit(unwrapTraeEvent(event));
                if (!finished) {
                    finished = true;
                    enqueue(chunk({}, sawToolCall ? "tool_calls" : "stop"));
                    enqueue(encoder.encode("data: [DONE]\n\n"));
                }
                close();
            }
            catch {
                settleFirst(undefined);
                if (!finished) {
                    finished = true;
                    enqueue(chunk({}, "stop"));
                    enqueue(encoder.encode("data: [DONE]\n\n"));
                }
                close();
            }
        },
        cancel() { finished = true; settleFirst(undefined); reader.cancel().catch(() => { }); },
    });
    return { stream, firstError: () => firstErrorPromise };
}
