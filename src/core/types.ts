/**
 * 内核契约：平台无关类型。
 *
 * 约定：connector 的所有方法都不抛异常，失败返回带 `reason` 的结果，
 * 「读不了」永远是一种明确结论，不伪装成「未登录」或「0」。
 */

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** 一个账号的可用凭据。`extra` 原样保存平台特定字段（domain/uid/enterpriseId…）。 */
export interface Credential {
  /** 稳定身份指纹（平台内 uid/uin 的哈希），去重与账号槽位都用它。 */
  accountId: string;
  label: string;
  accessToken: string;
  refreshToken?: string;
  /** 毫秒；0 或 undefined = 未知，不猜。 */
  expiresAtMs?: number;
  source: "desktop" | "login" | "pat" | "import";
  extra: Record<string, unknown>;
}

export interface CatalogEntry {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  input: ("text" | "image")[];
  reasoning: boolean;
  /** pi 7 档 → 线上值；null = 该档不支持。 */
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** 模型列表里显示的短标注（如 "×2.3"）。 */
  label?: string;
  /** 降权：重复项、内部流水线模型。 */
  rank?: number;
  samplingParams?: Record<string, number>;
  /** 透传给 pi-ai 的兼容开关（按 api 形状）。 */
  compat?: Record<string, unknown>;
}

export type CheckinOutcome =
  | { state: "claimed"; gained?: number; streakDays?: number; message: string }
  | { state: "already"; message: string }
  | { state: "unavailable"; reason: string }
  | { state: "failed"; reason: string; retryable: boolean; terminal?: boolean };

export interface UsageSnapshot {
  /** undefined = 读不到，绝不填 0。 */
  balance?: number;
  unit: string;
  /** 没读到时的原因（给人看）。 */
  reason?: string;
  detail?: Record<string, unknown>;
}

/** 状态栏右侧「当前账号 + 积分」的一段；只描述一个 tandem 平台。 */
export interface StatusInfo {
  account: string;
  usage?: UsageSnapshot;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string; fatal?: boolean; retryable?: boolean };

export interface RequestContext {
  sessionId?: string;
  signal?: AbortSignal;
}

/**
 * 会话适配：
 *   · `delegate-openai` / `delegate-anthropic`：复用 pi-ai 内置 api；
 *   · `custom`：自研协议，把上游流翻译成 OpenAI SSE 后交给 pi-ai 解析。
 */
export interface DelegateWire {
  kind: "delegate";
  api: "openai-completions" | "anthropic-messages";
  baseUrl(cred: Credential): string;
  /**
   * 写进 `auth.apiKey` 的值；返回 undefined 表示 token 只能走 header
   * （例如 MiniMax 拒 `x-api-key`，只认 `Authorization: Bearer`）。
   */
  apiKey?(cred: Credential): string | undefined;
  /** 每次请求都带的平台头（进 auth.headers）。 */
  authHeaders(cred: Credential): Record<string, string>;
  /** 每次请求都变的头（会话 id、请求 id）。 */
  requestHeaders?(ctx: RequestContext): Record<string, string>;
  /** 改写请求体（强制 stream、system 头规范化……）。 */
  rewritePayload?(payload: unknown, ctx: RequestContext): unknown;
  /** 自定义 fetch（SSE 规范化、错误分类、超时）。 */
  fetch?(ctx: RequestContext): typeof fetch;
}

/**
 * 自研协议的 custom 档：内核用 pi-ai 的 `openAICompletionsApi()` 做解析，
 * 但请求体与响应体都由 connector 翻译（典型：自研 SSE 协议）。
 */
export interface CustomWire {
  kind: "custom";
  api: "openai-completions";
  baseUrl(cred: Credential): string;
  /** 占位 apiKey：pi-ai 需要有值才发请求，真实鉴权走 headers。 */
  apiKey?(): string;
  authHeaders(cred: Credential): Record<string, string>;
  requestHeaders?(ctx: RequestContext): Record<string, string>;
  /** 可选：形状对照用；custom 档的请求体转换在生产路径完全在 fetch 内完成。 */
  rewritePayload?(payload: unknown, ctx: RequestContext): unknown;
  /** 上游响应 → OpenAI SSE 响应；custom 档会传入当前活跃凭据。 */
  fetch(ctx: RequestContext, cred: Credential): typeof fetch;
}

export type Wire = DelegateWire | CustomWire;

export function isCustomWire(wire: Wire): wire is CustomWire {
  return wire.kind === "custom";
}

export interface LoginContext {
  signal: AbortSignal;
  /** 展示登录链接；实现方负责先过域名白名单。 */
  onUrl(url: string, instructions: string): void;
  onProgress(message: string): void;
}

export interface Connector {
  /** 稳定 id，同时是 Pi provider id。 */
  id: string;
  name: string;
  /** 出站域名白名单；http 层拒绝其他 host。 */
  hosts: readonly string[];
  credentialMode: "mirror" | "shared-rotation" | "independent";
  capabilities: {
    discover?: boolean;
    login?: boolean;
    refresh?: boolean;
    checkin?: boolean;
    usage?: boolean;
    multiAccount?: boolean;
    /** 与客户端共享 token 轮换（需用户明确同意）。 */
    shareRotation?: boolean;
  };
  /** 开关共享轮换（仅 shareRotation 平台实现）。 */
  setShareRotation?(enabled: boolean): void;
  /** 当前共享轮换状态；未决定时按 mirror 处理。 */
  shareRotationState?(): "on" | "off" | "undecided";
  discover(signal?: AbortSignal): Promise<Result<Credential[]>>;
  login?(ctx: LoginContext): Promise<Result<Credential>>;
  refresh?(cred: Credential, signal?: AbortSignal): Promise<Result<Credential>>;
  catalog(cred: Credential, signal?: AbortSignal): Promise<Result<CatalogEntry[]>>;
  checkin?(cred: Credential, signal?: AbortSignal): Promise<CheckinOutcome>;
  /** 该账号是否参与每日签到（企业账号不参与、也不计入签到数量）；缺省 = 都参与。 */
  checkinEligible?(cred: Credential): boolean;
  usage?(cred: Credential, signal?: AbortSignal): Promise<UsageSnapshot>;
  wire: Wire;
}
