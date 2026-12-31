/**
 * Connector → pi-ai 原生 Provider。
 *
 * 凭据走 `auth.apiKey.resolve()`（读自有 vault，不占 Pi 的 auth.json）；
 * streaming 委托 pi-ai 内置 api，只注入平台头 / payload 改写 / 自定义 fetch，
 * 这样工具调用、usage、取消、压缩行为与内置 provider 完全一致。
 */
import { anthropicMessagesApi, openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { readCatalogSnapshot, writeCatalogSnapshot } from "./catalog-cache.js";
import { activeCredential } from "./credentials.js";
import { displayLabel, scrub } from "./secrets.js";
import { hostAllowed } from "./http.js";
import { chatTimeoutMs } from "./timeout.js";
import { isCustomWire } from "./types.js";
import { activeAccount, listAccounts } from "./vault.js";
export function createConnectorProvider(connector) {
    const wire = connector.wire;
    const custom = isCustomWire(wire);
    const api = wire.api === "anthropic-messages" ? anthropicMessagesApi() : openAICompletionsApi();
    // 每次 resolve() 登记一份凭据并给一个唯一 key；prepare() 用 options.apiKey 反查，
    // 避免跨请求共享可变状态导致并发串号。
    const credentialsByKey = new Map();
    let lastResolvedAccountId;
    /** 本次 resolve() 实际选中的账号 id（供 message_end 记录池结论）。 */
    const resolvedAccountId = () => lastResolvedAccountId;
    let lastResolvedCredential;
    const prepare = (options, ctx) => {
        // 内核级兜底：baseUrl 必须落在 connector 白名单内，delegate 档的 wire.fetch 才能注入
        const forCheck = (typeof options?.apiKey === "string" ? credentialsByKey.get(options.apiKey) : undefined) ?? lastResolvedCredential;
        if (forCheck !== undefined) {
            const base = wire.baseUrl(forCheck);
            if (!hostAllowed(base, connector.hosts)) {
                throw new Error(scrub(`tandem: 出站域名不在白名单内：${base}`));
            }
        }
        const callerOnPayload = options?.onPayload;
        const rewrite = (payload) => wire.rewritePayload?.(payload, ctx) ?? payload;
        const credential = typeof options?.apiKey === "string" ? credentialsByKey.get(options.apiKey) : undefined;
        const requestFetch = custom && credential !== undefined
            ? wire.fetch(ctx, credential)
            : !custom ? wire.fetch?.(ctx) : undefined;
        return {
            ...options,
            // 上游错误已经分类过，别让 pi 再重试一遍同一个答案
            maxRetries: options?.maxRetries ?? 0,
            // 宿主 buildRequestOptions 会传 300s（httpIdleTimeoutMs 默认）或用户配置；
            // 取较大者，既不让宿主默认值压回 300s（大文本生成仍可能不够），也不覆盖用户显式更大的值。
            timeoutMs: Math.max(options?.timeoutMs ?? 0, chatTimeoutMs()),
            headers: { ...(options?.headers ?? {}), ...(wire.requestHeaders?.(ctx) ?? {}) },
            ...(custom ? { fetch: requestFetch ?? (() => Promise.resolve(new Response(JSON.stringify({ error: { message: "tandem: 凭据未就绪" } }), { status: 401, headers: { "content-type": "application/json" } }))) } : {}),
            ...(!custom && requestFetch !== undefined ? { fetch: requestFetch } : {}),
            // custom 档的请求体转换完全在 fetch 里（init.body 仍是 OpenAI 形状）；
            // 走 onPayload 改写会让 pi-ai 的 SDK 按 OpenAI 形状重新序列化，丢掉专有字段。
            ...(custom ? {} : { onPayload: async (payload, model) => {
                    const prepared = rewrite(payload);
                    const replacement = await callerOnPayload?.(prepared, model);
                    return replacement === undefined ? prepared : rewrite(replacement);
                } }),
        };
    };
    const streams = {
        stream: (model, context, options) => api.stream(model, context, prepare(options, {
            sessionId: options?.sessionId, signal: options?.signal,
        })),
        streamSimple: (model, context, options) => api.streamSimple(model, context, prepare(options, {
            sessionId: options?.sessionId, signal: options?.signal,
        })),
    };
    const toModel = (entry, credential) => ({
        id: entry.id,
        name: entry.name,
        api: wire.api,
        provider: connector.id,
        baseUrl: wire.baseUrl(credential),
        input: entry.input,
        cost: entry.cost,
        reasoning: entry.reasoning,
        contextWindow: entry.contextWindow,
        maxTokens: entry.maxTokens,
        ...(entry.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: entry.thinkingLevelMap }),
        ...(entry.label === undefined ? {} : { label: entry.label }),
        ...(entry.rank === undefined ? {} : { rank: entry.rank }),
        ...(entry.samplingParams === undefined ? {} : { samplingParams: entry.samplingParams }),
        ...(entry.compat === undefined ? {} : { compat: entry.compat }),
    });
    const sourceOf = (credential) => `${connector.name} · ${displayLabel(credential.label, credential.accountId)}`;
    // 先用自有快照填充，刷新发生之前也有模型可用（Pi 的启动刷新是离线阶段）
    const initial = activeAccount(connector.id);
    let models = initial === undefined
        ? []
        : readCatalogSnapshot(connector.id).map((entry) => toModel(entry, initial));
    const setCatalog = (entries, credential) => {
        models = entries.map((entry) => toModel(entry, credential));
    };
    const provider = {
        id: connector.id,
        name: connector.name,
        auth: {
            apiKey: {
                name: `${connector.name} 账号`,
                // 无副作用的「是否已配置」判断：不联网、不续期
                async check({ signal }) {
                    const credential = await activeCredential(connector, signal, { refresh: false });
                    return credential === undefined ? undefined : { type: "api_key", source: sourceOf(credential) };
                },
                async resolve({ signal }) {
                    const credential = await activeCredential(connector, signal, { refresh: true });
                    if (credential === undefined)
                        return undefined;
                    lastResolvedAccountId = credential.accountId;
                    lastResolvedCredential = credential;
                    // custom 档用唯一 key 反查凭据（占位 apiKey 不承载 token）
                    const key = custom ? `tandem-${globalThis.crypto.randomUUID()}` : undefined;
                    if (key !== undefined) {
                        credentialsByKey.set(key, credential);
                        // 只保留最近的请求，避免长会话内存增长；进行中的请求不会被挤掉
                        if (credentialsByKey.size > 64) {
                            const oldest = credentialsByKey.keys().next().value;
                            if (oldest !== undefined)
                                credentialsByKey.delete(oldest);
                        }
                    }
                    const apiKey = custom ? (key ?? wire.apiKey?.() ?? "tandem-managed") : (wire.apiKey?.(credential));
                    return {
                        auth: {
                            ...(apiKey === undefined ? {} : { apiKey }),
                            baseUrl: wire.baseUrl(credential),
                            headers: wire.authHeaders(credential),
                        },
                        source: sourceOf(credential),
                    };
                },
            },
        },
        getModels: () => models,
        async refreshModels(context) {
            // 没有我们自己的凭据就不接管目录：Pi 持久化的目录可能属于另一个同 id 的扩展，
            // 拿别人的目录配我们的（不存在的）凭据只会让请求以 401 失败。
            if (listAccounts(connector.id).length === 0)
                return;
            if (context.stored !== undefined) {
                const restored = context.stored.models.filter((model) => model.provider === connector.id
                    && model.api !== undefined
                    && hostAllowed(String(model.baseUrl ?? ""), connector.hosts));
                if (restored.length > 0 && !(await context.publish({ update: () => (models = restored) })))
                    return;
            }
            if (!context.allowNetwork || context.signal.aborted)
                return;
            const credential = await activeCredential(connector, context.signal, { refresh: true });
            if (credential === undefined)
                return;
            const result = await connector.catalog(credential, context.signal);
            // 失败：保留上一份目录，不让单个账号的接口异常把整个 provider 的刷新标成失败
            // （/model 会弹「Could not refresh」并只显示缓存模型）。原因由 /tandem models / doctor 显式给出。
            if (!result.ok)
                return;
            const next = result.value.map((entry) => toModel(entry, credential));
            if (next.length === 0)
                return;
            writeCatalogSnapshot(connector.id, result.value);
            await context.publish({
                persist: { models: next, checkedAt: Date.now() },
                update: () => (models = next),
            });
        },
        stream: (model, context, options) => streams.stream(model, context, options),
        streamSimple: (model, context, options) => streams.streamSimple(model, context, options),
    };
    return { provider, setCatalog, resolvedAccountId };
}
