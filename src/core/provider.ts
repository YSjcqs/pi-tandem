/**
 * Connector → pi-ai 原生 Provider。
 *
 * 凭据走 `auth.apiKey.resolve()`（读自有 vault，不占 Pi 的 auth.json）；
 * streaming 委托 pi-ai 内置 api，只注入平台头 / payload 改写 / 自定义 fetch，
 * 这样工具调用、usage、取消、压缩行为与内置 provider 完全一致。
 */

import type { Api, Model, Provider, ProviderStreams } from "@earendil-works/pi-ai";
import { anthropicMessagesApi, openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { readCatalogUnion, writeAccountCatalog } from "./catalog-cache.ts";
import { activeCredential, freshCredential } from "./credentials.ts";
import { displayLabel, scrub } from "./secrets.ts";
import { hostAllowed } from "./http.ts";
import { chatTimeoutMs } from "./timeout.ts";
import { isCustomWire } from "./types.ts";
import { activeAccount, activeAccountId, listAccounts } from "./vault.ts";
import type { CatalogEntry, Connector, Credential, RequestContext } from "./types.ts";

/**
 * 请求总超时：对齐 pi-ai 官方 OpenAI/Anthropic SDK 的 10 分钟默认。
 * 生成超大文本（如一次 write 30K+ 字符文档）需要远多于 120s；
 * 之前 120s 会在模型还在生成时 abort（实测「The operation was aborted due to timeout」）。
 * 可用 settings.json 的 tandem.chatTimeoutMs 或 TANDEM_CHAT_TIMEOUT_MS 覆盖。
 */
export interface ConnectorProvider {
  provider: Provider;
  /** 用一份新目录替换内存模型（登录/导入后立即生效，不必等 Pi 的刷新周期）。 */
  setCatalog(entries: readonly CatalogEntry[], credential: Credential): void;
  /** 最近一次 resolve() 实际选中的账号 id（供 message_end 记录池结论）。 */
  resolvedAccountId(): string | undefined;
}

export function createConnectorProvider(connector: Connector): ConnectorProvider {
  const wire = connector.wire;
  const custom = isCustomWire(wire);
  const api = wire.api === "anthropic-messages" ? anthropicMessagesApi() : openAICompletionsApi();

  // 每次 resolve() 登记一份凭据并给一个唯一 key；prepare() 用 options.apiKey 反查，
  // 避免跨请求共享可变状态导致并发串号。
  const credentialsByKey = new Map<string, Credential>();
  let lastResolvedAccountId: string | undefined;

  /** 本次 resolve() 实际选中的账号 id（供 message_end 记录池结论）。 */
  const resolvedAccountId = (): string | undefined => lastResolvedAccountId;

  let lastResolvedCredential: Credential | undefined;

  const prepare = (options: any, ctx: RequestContext): any => {
    // 内核级兜底：baseUrl 必须落在 connector 白名单内，delegate 档的 wire.fetch 才能注入
    const forCheck = (typeof options?.apiKey === "string" ? credentialsByKey.get(options.apiKey) : undefined) ?? lastResolvedCredential;
    if (forCheck !== undefined) {
      const base = wire.baseUrl(forCheck);
      if (!hostAllowed(base, connector.hosts)) {
        throw new Error(scrub(`tandem: 出站域名不在白名单内：${base}`));
      }
    }
    const callerOnPayload = options?.onPayload;
    const rewrite = (payload: unknown): unknown => wire.rewritePayload?.(payload, ctx) ?? payload;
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
      ...(custom ? {} : { onPayload: async (payload: unknown, model: unknown): Promise<unknown> => {
        const prepared = rewrite(payload);
        const replacement = await callerOnPayload?.(prepared, model);
        return replacement === undefined ? prepared : rewrite(replacement);
      } }),
    };
  };

  const streams: ProviderStreams = {
    stream: (model, context, options) => api.stream(model, context, prepare(options, {
      sessionId: options?.sessionId, signal: options?.signal,
    })),
    streamSimple: (model, context, options) => api.streamSimple(model, context, prepare(options, {
      sessionId: options?.sessionId, signal: options?.signal,
    })),
  };

  const toModel = (entry: CatalogEntry, credential: Credential): Model<Api> =>
    ({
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
    }) as Model<Api>;

  const sourceOf = (credential: Credential): string => `${connector.name} · ${displayLabel(credential.label, credential.accountId)}`;

  /** 活跃账号排最前：同名模型取活跃账号那份（窗口/倍率/标签跟着当前账号走）。 */
  const orderedAccountIds = (): string[] => {
    const active = activeAccountId(connector.id);
    const ids = listAccounts(connector.id).map((account) => account.accountId);
    return active === undefined ? ids : [active, ...ids.filter((id) => id !== active)];
  };

  // 模型列表是平台上所有账号目录的并集：企业号与个人号的目录不同，
  // 只取活跃账号会把另一个账号专属的模型（企业号的 Claude/GPT 等）从 /model 里弄没。
  const currentCatalog = (): CatalogEntry[] => readCatalogUnion(connector.id, orderedAccountIds());

  // 先用自有快照填充，刷新发生之前也有模型可用（Pi 的启动刷新是离线阶段）
  const initial = activeAccount(connector.id);
  let models: Model<Api>[] = initial === undefined
    ? []
    : currentCatalog().map((entry) => toModel(entry, initial));

  const rebuildModels = (seed: Credential | undefined): Model<Api>[] => {
    const credential = seed ?? activeAccount(connector.id);
    return credential === undefined ? [] : currentCatalog().map((entry) => toModel(entry, credential));
  };

  const setCatalog = (entries: readonly CatalogEntry[], credential: Credential): void => {
    writeAccountCatalog(connector.id, credential.accountId, entries);
    models = rebuildModels(credential);
  };

  const provider: Provider = {
    id: connector.id,
    name: connector.name,
    auth: {
      apiKey: {
        name: `${connector.name} 账号`,
        // 无副作用的「是否已配置」判断：不联网、不续期
        async check({ signal }: { signal: AbortSignal }) {
          const credential = await activeCredential(connector, signal, { refresh: false });
          return credential === undefined ? undefined : { type: "api_key", source: sourceOf(credential) };
        },
        async resolve({ signal }: { signal: AbortSignal }) {
          const credential = await activeCredential(connector, signal, { refresh: true });
          if (credential === undefined) return undefined;
          lastResolvedAccountId = credential.accountId;
          lastResolvedCredential = credential;
          // custom 档用唯一 key 反查凭据（占位 apiKey 不承载 token）
          const key = custom ? `tandem-${globalThis.crypto.randomUUID()}` : undefined;
          if (key !== undefined) {
            credentialsByKey.set(key, credential);
            // 只保留最近的请求，避免长会话内存增长；进行中的请求不会被挤掉
            if (credentialsByKey.size > 64) {
              const oldest = credentialsByKey.keys().next().value;
              if (oldest !== undefined) credentialsByKey.delete(oldest);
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
      const accounts = listAccounts(connector.id);
      if (accounts.length === 0) return;
      // 只有内存里还没有模型（刚升级/新账号）才需要恢复：自有快照并集优先于 Pi 持久化的 stored。
      // 内存里已有更新结果时绝不 publish 旧快照——那会盖掉刚 setCatalog 进来的新目录。
      if (models.length === 0) {
        const snapshot = rebuildModels(undefined);
        if (snapshot.length > 0) {
          if (!(await context.publish({ update: () => (models = snapshot) }))) return;
        } else if (context.stored !== undefined) {
          const restored = context.stored.models.filter(
            (model): model is Model<Api> => model.provider === connector.id
              && (model as Model<Api>).api !== undefined
              && hostAllowed(String(model.baseUrl ?? ""), connector.hosts),
          );
          if (restored.length > 0 && !(await context.publish({ update: () => (models = restored) }))) return;
        }
      }
      if (!context.allowNetwork || context.signal.aborted) return;
      // 每个账号各自拉自己的目录：企业号/个人号返回的模型表不同。
      // 单账号失败只丢它自己那份（保留旧快照），不影响其它账号。
      let refreshed = false;
      await Promise.allSettled(orderedAccountIds().map(async (accountId) => {
        const account = accounts.find((entry) => entry.accountId === accountId);
        if (account === undefined) return;
        const credential = await freshCredential(connector, account, context.signal);
        const result = await connector.catalog(credential, context.signal);
        if (!result.ok || result.value.length === 0) return;
        writeAccountCatalog(connector.id, credential.accountId, result.value);
        refreshed = true;
      }));
      if (!refreshed) return;
      const next = rebuildModels(undefined);
      if (next.length === 0) return;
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
