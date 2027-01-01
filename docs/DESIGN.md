# pi-tandem 设计文档

已实现（四期完成），实施记录与偏差见 §16；审查结论见 `docs/REVIEW.md`。协议事实来自各客户端的实测记录。

---

## 1. 目标与非目标

### 目标

| 维度 | 具体要求 |
| --- | --- |
| 高扩展性 | 新增一个平台只写一个 `connectors/<id>/` 目录，**不改内核**；平台事实与策略分离 |
| 高性能 | 启动只做一次有上限的目录预取；不起本地回环代理；流式直通不缓冲；凭据单飞续期与目录快照 |
| 高安全 | 外部客户端文件**只读**；出站域名白名单；凭据不落日志/通知；自有 vault 原子写 + 0600 |
| 易用美观 | 一个 `/tandem` 命令族 + 一行 footer 状态；聚合通知、可静默 |

> 实际落地与目标的有意偏差见 §16；设计规格与实现的差异见 `docs/REVIEW.md`。

### 非目标

- 不做 DSH 插件那种「回环 HTTP shim + 宿主适配器」（Pi 支持 native Provider，进程内即可，见 D3）。
- 不做通用 OAuth 代理/网关，不代理任意 OpenAI 兼容端点（那是 `models.json` 的活）。
- 不做系统级定时任务守护进程（只提供无头入口供 OS 调度器调用，见 D7）。
- 不复刻参考实现里的积分商城、增长任务、图片/视频生成等周边功能。

---

## 2. 调研结论：四个平台的协议矩阵

「凭据来源」差异最大，「签到」最同构，「会话协议」分两档。

| | WorkBuddy | MiniMax Code | Trae CN | Qoder CN |
| --- | --- | --- | --- | --- |
| 凭据来源 | 桌面端 `…/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop[-ai].info`（可能 at-rest 加密，密钥在 App 原生绑定里）；或扫码 OAuth | `~/.minimax/auth/prod/cn/mcode-public/auth.json` 明文 + `auth-state.json`（generation）+ 目录锁 | `%APPDATA%\Trae CN\User\globalStorage\storage.json` 里 byteCrypto 信封（纯 JS 可解，key `iCubeAuthInfo://icube.cloudide`） | App 会话 token（`dt-` 前缀，需导出脚本）或官方 PAT（`pt-` 前缀，网页手动建，不过期） |
| 续期 | `POST /v2/plugin/auth/token/refresh` | `POST https://account.minimax.cn/oauth2/token`，refresh_token **单次轮换**，并发 grant 会吊销整个 token family | 新版 `POST /trae/api/v3/oauth/ExchangeToken` + **DeviceProof**（ECDSA P-256，密钥对在同一份 storage.json） | PAT → jobToken `POST /api/v1/jobToken/exchange`（本模块自己刷） |
| 签到 | 状态 `GET /v2/billing/meter/checkin-activity-status`（旧拼写兜底）→ 领取 `POST /v2/billing/meter/daily-checkin`；业务码 1001 已签 / 1002 不可参与 / 1003 已结束 | `GET {cloud}/signin/status?timezone_id=Asia/Shanghai` → `POST {cloud}/signin/claim`（空 body）；`days[].status` 3=已领 1=可领 | `POST /trae/api/v2/ug/checkin_credits/status` → `POST …/claim`，body 必须带 `req_source`（1=CN，漏了回 9004） | `GET /sash/api/v1/me/campaigns`（**客户端类型必须是 10**，用 5 稳定返回空）→ `POST …/campaigns/<id>/claim` |
| 积分 | `GET /v2/billing/meter/get-user-resource`；企业版 `/billing/meter/get-enterprise-user-usage` | `GET {cloud}/credit/details`；订阅 `POST {matrix}/commerce/get_membership_info` | `POST /trae/api/v2/pay/ide_user_ent_usage` | `GET /sash/api/v2/me/usage` |
| 模型目录 | `GET /v3/config`（产品 UA 决定返回哪份文档），兜底 `/v2/enterprises/personal/models` | 本地 `~/.minimax/config.yaml`（上游 `/v1/models` 回 503） | 客户端 `state.vscdb` 的 `{uid}_AI.agent.model.model_list_map`，**按 (模型 × function) 配对**，键名精确等值匹配（`LIKE` 会静默取错行） | `GET /algo/api/v2/model/list?Encode=1`（少 `/algo` 前缀会被 ALB 挡成 503） |
| 会话协议 | **OpenAI 兼容** `POST {chatBase}/v2/chat/completions`，强制 `stream:true`，大量 `X-*` 头 | **Anthropic Messages** `POST {llm}/v1/messages`，`Authorization: Bearer`（`x-api-key` 实测 401） | **自定义** `POST /api/agent/v3/llm_utils_chat`，`Authorization: Cloud-IDE-JWT`，需 `app_id`+`app_version_code`+注册过的 `function`，`content` 必须是对象数组 | **自定义** `POST /algo/api/v2/service/pro/sse/agent_chat_generation?…&Encode=1`，COSY 签名 + 请求体双重编码，**双层 SSE**（外层信封 `statusCodeValue/body`，内层 OpenAI delta） |
| 思考档位 | `reasoning_effort` | adaptive thinking + `output_config.effort`（部分模型拒 `disabled`/`default`） | `light/high/extra_high`，放在 `custom_model` 且 `config_source` 必须是**数字 1**；非法值上游**静默忽略** | 同名透传；`off` 会 400，关思考走 `@nothink` 后缀 |
| 特有坑 | 11128 渠道指纹拦截（system prompt 开头）、14018 积分耗尽、12153 会话失效、6020–6022 排队 | 区域/buildEnv 硬编码；业务 HTTP 无超时（参考实现的缺陷） | Max 档静默 5× 计费（`max_tokens` 越过 dev 窗口即触发）；倍率接口 `functions` 超过 9 个会整条超时 | 403 ≠ 凭据失效（`code:110` 是当日次数超限）；`Cosy-Version` 落后会拿到被裁剪的目录 |

**跨平台共性**（内核要解决的）：多账号与账号池、凭据续期与并发、签到三层幂等、目录归一与缓存、思考档位映射、错误分类、积分口径不一、外部客户端文件只读。

---

## 3. 关键设计决策

| # | 决策 | 理由 | 被否决的备选 |
| --- | --- | --- | --- |
| D1 | **一个平台一个 Pi provider**（区域拆成独立 id：`workbuddy` / `workbuddy-global`），账号不进 provider id | 模型选择器里平台数量固定；账号切换是我们自己的状态，不该污染模型命名空间 | 每账号一个 provider（模型列表爆炸、provider 拓扑随账号变化） |
| D2 | **凭据单一真源 = 自有 vault**；Pi 侧用 `auth.apiKey.resolve()` 读 vault，不写 Pi `auth.json`、不占 `/login` | 多账号必须多槽位，而 Pi 的凭据库是「每 provider 一条」；双写（参考实现里 auth.json + 账号簿）已经制造过串号与撤销教训 | 用 `auth.oauth`：能进 `/login` 菜单，但只有单槽位，且把 token 写进宿主明文库 |
| D3 | **不起本地回环 HTTP shim** | DSH 插件必须起 shim，是因为宿主只吃 OpenAI 形状；Pi 的 native Provider 支持 `streamSimple`，进程内翻译即可 —— 少一个监听端口、少一个 bearer、少一次序列化，攻击面与延迟都降 | 照搬 DSH 的 `127.0.0.1:随机端口 + 随机 bearer` shim |
| D4 | **Wire 三档**：`delegate-openai` / `delegate-anthropic` / `custom` | 前两档复用 pi-ai 内置实现，工具调用、usage、取消、压缩、兼容行为与内置一致；只有 Trae 这种自研协议才自己翻译请求/响应 | 全部自写流（重复实现 Pi 已验证过的消息转换与流式契约） |
| D5 | **平台事实与策略分离**：每个 connector 的 `facts.ts` 只放实测常量（域名/路径/业务码/UA/常量表），重试、换号、缓存、展示全在内核 | 上游会变；事实集中一处便于对照实测记录，策略只有一份不会各平台漂移 | 每个 connector 自带一套重试/缓存（参考实现里已经出现重复与漂移） |
| D6 | **外部客户端文件默认只读**；MiniMax 例外：默认走 `shared-rotation`（首次启用需用户明确同意），`mirror` 作为只读导入/展示与回退，`independent`（自有会话）待实测后可能升级为默认 | MiniMax 的 refresh_token 单次轮换，我们与客户端各自续期会互相吊销整族；而「每天自动签到」要求 Pi 启动时 token 有效，只读镜像在客户端没运行时做不到。共享轮换用目录锁 + generation 同步，参考实现已有端到端验证 | 一律只读镜像（自动签到会随客户端是否运行而失败）；或一律共享写（其他平台没必要冒写坏客户端登录态的风险） |
| D7 | **签到由 `session_start` 驱动 + 跨日补签 timer**，另提供独立 CLI 无头入口给 OS 调度器 | 扩展只在 Pi 进程内运行；`pi -p` 模式不执行扩展斜杠命令，所以无头入口是 `node --experimental-strip-types bin/tandem.mjs checkin --all`，供 Windows 任务计划/cron 补齐「当天没启动 Pi」的缺口 | 内置系统级守护进程 |
| D8 | **出站域名白名单 per connector + 登录 URL 白名单 + 统一 scrub** | 凭据与配置来自外部文件与用户输入，域名白名单把「配置被篡改 → token 外发」变成不可能；参考实现已出现上游 authUrl 不可信需白名单的案例 | 只靠约定不校验 |
| D9 | **目录以声明为准，探查仅在必要且有效时启用** | 上游会 400 拒绝非法值时哨兵探查有效；Trae 静默忽略非法值 → 探查无意义且费额度 | 所有平台统一探查（Trae 上会得出反向错误结论） |
| D10 | **零新增依赖** | 只用宿主提供的 `@earendil-works/pi-coding-agent`、`@earendil-works/pi-ai`、`typebox` 与 Node 内置；SQLite（Trae 目录）与加密算法都能用内置或极小自写实现 | 引入 keytar/native 模块（跨平台编译与安装成本） |

---

## 4. 架构分层

```
index.ts                     接线层：读配置 → 注册 provider/命令/钩子 → 启动调度（不放后台资源）
├─ core/                     平台无关内核（不含任何平台常量）
│   ├─ types.ts            Connector / Wire / CatalogEntry / Credential 契约（§5）
│   ├─ registry.ts          连接器注册表（静态 import，类型安全）
│   ├─ vault.ts             自有凭据库（原子写、0600、备份、活跃账号指针）
│   ├─ credentials.ts       凭据生命周期：选号 → 续期（单飞 + 跨进程锁）→ 池结论/当前模型
│   ├─ lock.ts              跨进程文件锁（异步 + 同步版，mkdir 抢占）
│   ├─ http.ts              fetch 封装：域名白名单、超时、不跟随重定向、取消
│   ├─ jsonfile.ts          原子 JSON 读写（唯一 tmp + rename，0600）
│   ├─ appdata.ts           各 OS 应用数据目录解析
│   ├─ secrets.ts           脱敏：mask / scrub
│   ├─ catalog-cache.ts     目录快照落盘与校验
│   ├─ provider.ts          Connector → pi-ai Provider 工厂（§6）
│   ├─ checkin.ts           签到编排：三层幂等 + 并发 + 锁
│   ├─ scheduler.ts         session_start 驱动 + 跨日补签 + 取消/清理
│   ├─ failover.ts          账号池打分与换号策略（纯逻辑）
│   └─ state.ts             运行态落盘（签到记录 / 偏好 / 池结论，加锁）
├─ connectors/
│   ├─ workbuddy/           facts · at-rest · desktop-key · discover · oauth · billing · catalog · wire
│   ├─ minimax/             facts · discover · refresh · catalog · billing · wire
│   └─ trae/                facts · decrypt · catalog · refresh · billing · sse · wire
├─ ui/
│   ├─ commands.ts          `/tandem` 命令族
│   └─ format.ts            所有 UI 文案与格式的唯一实现（§10.5）
├─ bin/                     无头 CLI（tandem.mjs + tandem.cmd）
└─ test/                    各平台测试 + 自建 fixtures + 契约自检
```

依赖方向：`connectors/* → core/*`，`ui/* → core/*`，`core/*` 不反向依赖任何平台。`index.ts` 只做装配。

---

## 5. 核心契约

### 5.1 Connector

```ts
export interface Connector {
  readonly id: string;                 // 稳定 id，同时是 Pi provider id
  readonly name: string;
  readonly hosts: readonly string[];   // 出站域名白名单
  readonly capabilities: {
    discover?: boolean;
    login?: boolean;
    refresh?: boolean;
    checkin?: boolean;
    usage?: boolean;
    multiAccount?: boolean;
    shareRotation?: boolean;
  };
  readonly credentialMode: "mirror" | "shared-rotation" | "independent";
  setShareRotation?(enabled: boolean): void;
  shareRotationState?(): "on" | "off" | "undecided";

  discover(signal?: AbortSignal): Promise<Result<Credential[]>>;
  login?(ctx: LoginContext): Promise<Result<Credential>>;
  refresh?(cred: Credential, signal?: AbortSignal): Promise<Result<Credential>>;
  catalog(cred: Credential, signal?: AbortSignal): Promise<Result<CatalogEntry[]>>;
  checkin?(cred: Credential, signal?: AbortSignal): Promise<CheckinOutcome>;
  usage?(cred: Credential, signal?: AbortSignal): Promise<UsageSnapshot>;
  readonly wire: Wire;
}

type Result<T> = { ok: true; value: T } | { ok: false; reason: string; fatal?: boolean; retryable?: boolean };
```

`discover` / `login` / `refresh` / `catalog` / `checkin` / `usage` **全部不抛**：失败返回带 `reason` 的结果（`fatal` 表示需要重新登录），调用方按「可读失败」展示。这是避免「静默假装成功」的关键。

### 5.2 凭据

```ts
export interface Credential {
  /** 稳定身份指纹（平台内 uid/uin 的哈希），用于去重与账号槽位。 */
  readonly accountId: string;
  readonly label: string;              // 展示名（昵称/邮箱），展示前统一 mask
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAtMs?: number;       // 0/undefined = 未知，不猜
  /** 平台特定字段（domain/region/deviceId/enterpriseId…），原样保存。 */
  readonly extra: Readonly<Record<string, unknown>>;
  readonly source: "desktop" | "login" | "pat" | "import";
}
```

### 5.3 Wire（会话适配）

```ts
export type Wire = DelegateWire | CustomWire;

export interface DelegateWire {
  kind: "delegate";
  api: "openai-completions" | "anthropic-messages";
  baseUrl(cred: Credential): string;
  /** 返回 undefined 表示 token 只能走 header（MiniMax 拒 x-api-key）。 */
  apiKey?(cred: Credential): string | undefined;
  authHeaders(cred: Credential): Record<string, string>;
  requestHeaders?(ctx: RequestContext): Record<string, string>;
  rewritePayload?(payload: unknown, ctx: RequestContext): unknown;
  fetch?(ctx: RequestContext): typeof fetch;
}

/**
 * 内核仍用 pi-ai 的 openAICompletionsApi() 做解析，
 * 但请求体与响应体都由 connector 翻译（典型：自研 SSE 协议）。
 */
export interface CustomWire {
  kind: "custom";
  api: "openai-completions";
  baseUrl(cred: Credential): string;
  apiKey?(): string;
  authHeaders(cred: Credential): Record<string, string>;
  requestHeaders?(ctx: RequestContext): Record<string, string>;
  /** pi-ai 组装的 OpenAI 请求体 → 上游专有形状。 */
  rewritePayload(payload: unknown, ctx: RequestContext): unknown;
  /** 上游响应 → OpenAI SSE 响应；内核传入当前活跃凭据供签名。 */
  fetch(ctx: RequestContext, cred: Credential): typeof fetch;
}
```

**实现要点（自研协议踩过的坑）**：

- `custom` 档的请求体转换必须完全在 `fetch` 里完成（`init.body` 仍是 OpenAI 形状）。走 `onPayload` 改写会让 pi-ai 的 SDK 按 OpenAI 形状重新序列化，丢掉专有字段。
- 内核的 `resolve()` 把当前活跃凭据记在 `currentCredential`，`prepare()` 据此生成绑定凭据的 fetch；`applyAuth` 先于 `provider.stream*`，所以拿到时凭据已就绪。
- 签名只覆盖**实际要发出去的字节**（先 encode 后 sign）；首个 SSE 有效事件若是业务错误（HTTP 200 + 信封 `statusCodeValue`），要在产出正文帧之前变成正经 HTTP 错误。
- 这样无需自写 `CustomStreamFn`：streaming 契约（start/text/thinking/toolcall/done/error、usage、取消、`onPayload`/`onResponse`/`onProviderStreamEvent`）仍由 pi-ai 内置实现保证，与 D4 的「复用内置实现」一致。

### 5.4 目录

```ts
export interface CatalogEntry {
  id: string;                          // 上游模型 id（可含 @slot / @nothink 后缀）
  name: string;
  contextWindow: number;
  maxTokens: number;
  input: ("text" | "image")[];
  reasoning: boolean;
  /** pi 7 档 → 线上值；null = 不支持。键必须在 off/minimal/low/medium/high/xhigh/max 之内。 */
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
  cost: ModelCost;                     // 积分制平台一律 0，不编单价
  label?: string;                      // 如 "Max"、"×2.3"
  rank?: number;                       // 降权：重复项、内部流水线模型
  /** 平台特定提示（倍率、可用分组），只用于展示与换号决策。 */
  meta?: Record<string, unknown>;
}
```

原则：**声明 ≠ 实测 ≠ 未知**。目录没有的字段不填默认值；`cost` 未知就 0；UI 上「接口未返回」不显示 0。

### 5.5 签到与积分

```ts
export type CheckinOutcome =
  | { state: "claimed"; gained?: number; streakDays?: number; message?: string }
  | { state: "already"; message?: string }
  | { state: "unavailable"; reason: string }      // 无活动 / 不可参与 / 已结束
  | { state: "failed"; reason: string; retryable: boolean; terminal?: boolean };
// terminal = 凭据类当天终态（401 / 4014 / retryable:false / 需重登文案），
// 落进 CheckinRecord.terminal，自动签到不再入队；显式命令用 {force:true} 重试。
// CheckinRecord 与 prefs 的 checkin.notifiedFailures 见 src/core/state.ts / scheduler.ts。

export interface UsageSnapshot {
  balance?: number;                    // undefined = 读不到，不填 0
  unit: string;                        // "credits" / "积分"
  expiresAtMs?: number;
  detail?: Record<string, unknown>;    // 套餐、倍率、待入账等原始字段
}
```

---

## 6. Pi 侧集成

### 6.1 Provider 映射

用 `createProvider()` 组装，每个（平台 × 区域）一个 native `Provider`：

| Provider 成员 | 实现 |
| --- | --- |
| `id` / `name` | `workbuddy`、`workbuddy-global`、`minimax-code`、`trae` |
| `auth.apiKey.check()` | 无副作用判断「是否已配置」（读 vault 活跃账号，**不联网**） |
| `auth.apiKey.resolve()` | 读 vault → 需要时续期（单飞 + 文件锁）→ 返回 `{ apiKey, headers, baseUrl }` 与 `source` 标签 |
| `getModels()` | 同步返回内存目录：**平台所有账号目录的并集**（活跃账号优先；企业号与个人号的上游目录不同，只取活跃账号会让另一个账号专属的模型消失） |
| `refreshModels(ctx)` | 自有快照并集优先于 `stored`（不把缓存盖回旧列表）；`allowNetwork === false` 时只恢复快照/`stored`（校验 `baseUrl` 白名单）；否则**每个账号各自拉自己的目录**写按账号快照，单账号失败只跳过它自己，全部失败保留上一份 |
| `stream` / `streamSimple` | 交给 wire 层；`delegate` 档注入 `baseUrl/headers/fetch/onPayload`，`custom` 档注入 `baseUrl/headers/fetch` 并在 fetch 内完成请求体与响应体翻译，解析仍由内置 api 承担 |

`createConnectorProvider()` 返回 `{ provider, setCatalog, resolvedAccountId }`（对象字面量，非 `createProvider()`）。内核在 `prepare()` 做 `baseUrl` 白名单兜底；custom 档用每次 `resolve()` 登记的唯一 key 反查凭据，避免并发串号。

### 6.2 会话身份与请求头

WorkBuddy 需要一次 Pi 会话一个 `X-Conversation-ID`：由 `requestHeaders(ctx)` 从 `SimpleStreamOptions.sessionId` 取，取不到时生成随机 id。

### 6.3 模型 id 规则

- 默认原样使用上游 id。
- Trae 支持 `<model>@<function>` 覆盖分组，**只允许目录里真正带数据的分组名**（用没有数据的分组会静默失效思考档位与窗口）。
- `label` 标倍率/Max，`rank` 给重复项与内部模型降权。

### 6.4 思考档位

统一映射到 Pi 的 7 档键空间，值是各平台线上拼写：

| 平台 | 线上值 | 备注 |
| --- | --- | --- |
| WorkBuddy | `reasoning_effort` 同名 | 部分模型声明 `supportedEfforts` |
| MiniMax | adaptive thinking + `output_config.effort` | 需 `compat.forceAdaptiveThinking`；`off → null`（部分模型拒 `disabled`） |
| Trae | `light/high/extra_high` → `low/high/xhigh` | 放 `custom_model`，`config_source` 必须是数字 `1`；**不探查** |
| Qoder（暂不支持） | 同名透传 | `off` 走 `@nothink`；缺声明时哨兵探查（乱填→400 才算校验） |

---

## 7. 凭据与安全模型

### 7.1 存储

- 位置：`~/.pi/agent/tandem/`（`PI_CODING_AGENT_DIR` 可覆盖），`credentials.json` + `state.json`。
- 写入：同目录 tmp + `rename` 原子替换；`0600`（Windows 额外收紧 ACL）；带备份。
- 加密：默认明文 + 严格权限（与 Pi 自身 `auth.json` 同级）；用户设置口令后 `scrypt` + AES-256-GCM。**不引入 keytar 等原生依赖**。
- 外部客户端文件：**永不写入**（`shared-rotation` 模式除外，见 7.3）。

### 7.2 读取外部登录态

- 只读、只解析、不改写；读不了就明确报「读不了 + 原因」，绝不当作「未登录」。
- 路径规则每个平台只有**一份**（`discover.ts`），账号层与 provider 共用，避免两处漂移。
- 支持环境变量覆盖单文件路径，便于排障与多开。
- 解密（Trae byteCrypto、WorkBuddy at-rest）算法自包含时用 Node `crypto` 复刻；需要客户端原生密钥时（WorkBuddy at-rest），`/tandem key workbuddy` 显式 spawn 桌面端提取，导入时若发现加密字段且没有密钥会自动尝试一次（不在启动路径上）。

### 7.3 MiniMax 的三种凭据模式

MiniMax 的 refresh_token **单次使用、每次轮换**；两个并发 grant 会被服务端判为 replay 并吊销整个 token family（参考实现实测）。所以只有三种安全组合：

| 模式 | 我们做什么 | 客户端没运行时 | 写外部文件 | 用途 |
| --- | --- | --- | --- | --- |
| `mirror` | 只读客户端凭据；**绝不自行续期**；token 过期就重读客户端文件 | 不可用（提示启动客户端或重新登录） | 否 | 只读导入、面板展示、共享轮换的回退 |
| `shared-rotation` | 与客户端共享轮换：锁 + 锁内重读 + 写回 + generation 同步 | 可用 | 是 | **默认**（需用户同意）：自动签到与会话不依赖客户端 |
| `independent` | 我们自己的登录会话（refresh token 独立一族） | 可用 | 否 | 待实测：需 MiniMax 登录流程，且服务端允许多会话 |

**绝不做**：`mirror` + 自行续期 —— 会轮换掉客户端手里的 refresh_token，客户端拿到 `invalid_grant`，最坏整族被吊销。

`shared-rotation` 的纪律：

1. 用客户端同款目录锁（`mkdir <auth.lock>.lock`，陈旧回收）；
2. 锁内**重读**记录：若客户端已轮换且未进续期窗口，直接采纳，不覆盖；
3. 续期成功后原子写回，并同步 `auth-state.json` 的 generation（客户端要求两者一致才认登录态）；
4. 失败退避**绑定当前 refresh_token 值**：磁盘 token 一变（用户重新登录）立即解除退避；
5. 失败分级：`fatal`（无 refresh_token / `invalid_grant`）→ 提示重新登录；`contended`（锁争用）→ 短退避；其余 5 分钟退避，退避期间继续用盘上旧 token。

启用时在 `/tandem login minimax` 明确征得同意，面板标注「会与 MiniMax 客户端共享 token 轮换」，并提供一键回退（关闭共享 + 从客户端重新导入）。实现顺序：先 `mirror`（无风险，跑通链路），再加 `shared-rotation`。

### 7.4 出站与日志

- `http.ts` 强制 host ∈ `connector.hosts`；否则拒绝并报错。
- 登录链接先过白名单再交给 Pi 打开浏览器。
- 所有通知、footer、日志、错误体统一过 `secrets.scrub()`；错误体截断（不把整段 HTML 灌进日志）。
- 账号展示名支持 `full / mask / hash` 三档，默认非 TTY 与日志用 mask。
- 探查/诊断命令只发最小请求（`max_tokens` 极小），并在输出前标注会消耗额度。

---

## 8. 签到调度

- **触发**：`session_start` 后 fire-and-forget，不阻塞启动、不弹交互。
- **三层幂等**：① 本地北京日记录 → ② 上游只读状态 → ③ 业务码（已签/不可参与/已结束）。全部已签时**零网络请求**。
- **并发与超时**：并发 3，整批 60s 上限，单请求 20s；`session_shutdown` 与 `ctx.signal` 取消，timer 清理。
- **跨日补签**：按北京时间 00:05 挂一个 `unref()` 的 timer，跨零点后自动补签。
- **世代号**：每批带 generation，`/reload` 或连续 `session_start` 后旧批不能改新批状态。
- **汇报**：默认一条聚合通知（`自动签到：3/4 成功，合计 +300 积分`），失败逐行附原因；可静默。
- **无头入口**：`node --experimental-strip-types bin/tandem.mjs checkin --all`（或把 `bin/` 加进 PATH 后用 `tandem checkin --all`），供 Windows 任务计划 / cron 每天跑一次。

---

## 9. 性能

| 手段 | 说明 |
| --- | --- |
| 启动目录预取 | async 工厂用 `Promise.allSettled` 拉一次目录（有 8s 上限），让 `--list-models` 在启动后立即可用；发现/签到仍延后到 `session_start` 或命令 |
| 无回环代理 | 进程内翻译，省一次 HTTP 往返与序列化 |
| 流式直通 | SSE 逐帧解析，不整段缓冲；`custom` 档只做必要的信封拆解 |
| 凭据缓存 | 每次请求 `resolve()` 读盘 + 按需续期；续期单飞（进程内 promise 去重 + 跨进程文件锁） |
| 目录缓存 | 内存目录 + 按账号落盘快照（`catalog/<平台>/<accountId>.json`，无 TTL）；平台模型列表为各账号目录并集；离线启动、`refreshModels` 离线阶段直接用快照 |
| 零网络签到 | 今日全签时不做任何请求 |
| 懒发现 | 外部客户端文件只在 `discover` 时读取，不在启动路径上 |
| 全链路超时 | 每个请求都带 `AbortSignal.timeout`（参考实现里 MiniMax 业务请求无超时，是明确要避免的缺陷） |
| 无常驻资源 | 只有一个 `unref()` 补签 timer；`session_shutdown` 清理 |

---

## 10. UI 与交互

### 10.1 命令族

命令前缀 `tandem`（命名依据见 §10.4），显示内容与格式见 §10.5。

| 命令 | 作用 |
| --- | --- |
| `/tandem` | 总览面板：平台 × 账号（状态 / 今日签到 / 积分 / 模型数），可切换活跃账号 |
| `/tandem login <platform>` | 平台内登录（扫码 / 设备码 / PAT），或从桌面端导入 |
| `/tandem use <platform> [account]` | 切换该平台的活跃账号 |
| `/tandem checkin [platform] [--all]` | 手动签到（无头入口也用它） |
| `/tandem models <platform>` | 列出模型、倍率、思考档位、可用分组 |
| `/tandem doctor` | 逐平台体检：凭据来源、续期能力、域名连通、目录新鲜度、失败原因 |
| `/tandem logout <platform> [account]` | 移除凭据（外部客户端文件不动） |
| `/tandem status` | 平台总览（同 `/tandem` 无参数） |
| `/tandem import <platform>` | 从本机客户端只读导入登录态 |
| `/tandem share <platform> <on\|off>` | 开关共享 token 轮换（需确认） |
| `/tandem key workbuddy` | 从 WorkBuddy 桌面端提取 at-rest 密钥 |
| `/tandem pool` | 账号池换号状态（打分与结论） |

单个根命令 + 子命令参数（`getArgumentCompletions` 提供补全），而不是每个子命令各占一个名字：命令面板里只有一条，冲突面只有一处。

### 10.2 面板与状态

- 面板用 `ctx.ui.select()` / `ctx.ui.custom()`：一行一账号，列对齐，失败项带原因；`/tandem status` 总览只列有账号的平台（0.1.8 起不再为未配置平台留行）。
- footer：`connect ✓3/4 · 签到 2/4`（dim，仅在有未签或失败时出现）。
- 通知：签到一条聚合消息；续期失败/凭据失效单独提示并给出修复命令。
- 未知字段显示「接口未返回」，不显示 0。

### 10.3 配置

`~/.pi/agent/settings.json` 的 `tandem` 段 + 环境变量覆盖：`checkinAuto`、`checkinQuiet`、`checkinRecheck`（boolean 或 `"1"/"true"/"on"` 等字符串）。状态与偏好实际落在 `<agent-dir>/tandem/state.json`，`PI_CODING_AGENT_DIR` 可覆盖 agent 目录。

### 10.4 命令命名（已定：`tandem`）

**已核实的宿主行为**：

- `registerCommand` 不校验命令名；重名不会报错，Pi 保留全部并加数字后缀（`/x`、`/x:1`、`/x:2`）—— 冲突不致命，但用户体验会变成「命令名对不上」。
- 常见扩展的命名习惯是「品牌前缀 + 连字符子命令」：`subagents` / `subagents-doctor`、`intercom` / `intercom-pool`、`powerline` / `powerline-perf`。
- 已占用或高风险的名字：`login` / `logout` / `model` / `session` / `compact` / `reload`（Pi 内置）；`search` / `run` / `queue` / `cd` / `alias` / `reply` / `handover`（已装扩展）；`bridge`（`pi-subagents-bridge` 已用，语义撞车）；`connect`（过于宽泛，DSH 生态的包名也用它）。

候选（**已选 `tandem`**）：

| 候选 | 优点 | 顾虑 |
| --- | --- | --- |
| **`/tandem`**（推荐） | 语义准确（Pi 与其他 agent 协同）；短、好记 | 需要向用户解释一次含义 |
| `/relay` | 短；「中继」意象 | 容易被理解为请求代理 |
| `/sidecar` | 独特，语义贴切（伴随其他 agent 运行） | 稍长，不够直觉 |
| `/accounts` | 直白 | 涵盖不了模型与签到；宽泛易撞 |

选定 `tandem`（当前未在 `session_start` 做 `getCommands()` 自查，重名后缀由 Pi 自动处理）。

### 10.5 UI 扩展显示内容、格式与位置

**实现位置**：`src/ui/format.ts` 是**所有文案与格式的唯一实现**，`src/ui/commands.ts` 与 `src/core/scheduler.ts` 只负责取数与流程；`test/format.test.mjs` 钉住每条文案。要调整显示只改 `format.ts`。

驱动方式：

| 出口 | Pi API | 触发 |
| --- | --- | --- |
| 命令面板 | `pi.registerCommand("tandem", …)`（单根命令 + 子命令参数，`getArgumentCompletions` 补全） | 用户输入 `/tandem …` |
| 通知 | `ctx.ui.notify(text, type)`（`type`：`info` / `warning` / `error`） | 命令结果、聚合签到、失败提示 |
| 状态栏 | `ctx.ui.setStatus("tandem", text)` | `session_start`、`model_select`、签到批次结束、跨日补签、账号/积分变化 |
| 确认框 | `ctx.ui.confirm(title, message)` | 开启共享轮换 |
| 选择器 | `ctx.ui.select(title, options)` | `/tandem use` 不带参数时 |

> RPC / 无头模式下 `notify` / `setStatus` 变成 `extension_ui_request` 输出；命令仍然执行。`ctx.hasUI` 为 false 时不弹确认框，保持只读镜像并给出提示。

**通用规则**

1. 账号一律 `掩码标签 · accountId 前 6 位`（如 `z****g · 44cb8e`）；token 绝不出现在 UI 与日志里，所有文本过 `scrub()`。
2. 未知 ≠ 0：读不到的字段给原因（积分读不到 → `积分 读不到`，不是 `0`）。
3. 数值格式：token 数按 k 取整（`1M → 1000k`）、积分两位小数、倍率 `×1.38`。
4. 每个出口一段纯文本（通知/状态栏），多行用 `\n`；命令面板里只占一条 `tandem`。

**① `/tandem` 总览（`ctx.ui.notify`，`info`）**

```text
tandem · 平台总览
- <平台名>：未登录（/tandem login <id> 或 /tandem import <id>）        ← 无账号的平台
- <平台名> · <账号名>（当前）：<签到状态>[ · 积分 <余额>]                 ← 有账号，每行一个
签到：<footer 摘要>                                                     ← 摘要非空才追加
```

签到状态文案：`今日已签`（claimed/already）、`未签`（pending）、`无活动`（unavailable）、`签到失败`（failed）、`企业账号（不参与签到）`（enterprise）、`—`（不支持）。积分是显式命令才拉，不在启动路径上。

**② footer 状态（`ctx.ui.setStatus`）**

`签到 <done>/<total>[（进行中）][ · <平台> · <账号名>[ · 积分 <余额>]]`。

- 签到段：`total === 0` 时不显示（若账号段也没有则整串为空，不占状态栏）。
- 账号段**只在当前会话模型是 tandem 已注册 provider 的模型时**出现：`session_start` 与 `model_select` 立即按
  `bundles.has(model.provider)` 判定，切到非 tandem 模型立即隐藏，切回来立即重建。
- 账号名取该平台活跃凭据（掩码标签），积分只读查询（每次模型或账号变化后各查一次）；查不到给 `积分 读不到`，绝不填 0。
  账号增删/切号/签到/共享轮换开关后 `refreshStatus()` 重查积分（世代号挡住旧结果覆盖新模型）。
- **批次开始、结束（含取消/异常/旧世代）、`stop()` 都必须刷新**，`running` 为 false 时不得残留「进行中」。
- 倍率 label：WorkBuddy 来自 `/v3/config` 的 `credits`，Trae 来自客户端 `state.vscdb` 的
  `features.consumption_rate.data.rate`，MiniMax 只在套餐接口返回倍率字段时标注；统一 `formatMultiplier()` 格式。

**③ 自动签到通知（一条聚合消息，`info`；有失败 `warning`）**

```text
自动签到：<成功数> 成功 / <账号数> 个账号[，合计 +<积分> 积分]（本次 <n> 新签 · <n> 已签 · <n> 无活动 · <n> 失败；今日 签到 <done>/<total>）
  ⚠ <平台名>：<脱敏后的失败原因>
```

括号内是完整汇总，与状态栏口径一致（状态栏的 done 把 `claimed`/`already`/`unavailable` 都算有结论，`failed` 不算）；今日计数用 `statusCountText`，不带「进行中」后缀。今日全签时不发通知，只在状态里记 `今日已签，无待签账号`。

**④ `/tandem models <platform>`（`info`）**

```text
<平台名> · <数量> 个模型
- <id>（<标注>） · <name> · <窗口>k 窗口 / <输出>k 输出 · 思考·图像
```

标注只在有值时出现；能力标记按 `思考`、`图像` 顺序用 `·` 连接。

**⑤ `/tandem checkin [platform|--all]`（`info`）**

```text
- <平台名> · <账号名>：<结果一句话>
```

无账号时 `没有可签到的账号`。

**⑥ `/tandem doctor`（`info`）**

```text
tandem · 体检
- <平台名>（<id>）
  能力：<能力名用、分隔>；凭据模式：<mirror|shared-rotation|independent>
  域名白名单：<host, …>
  共享轮换：已开启|已关闭|未决定（按只读镜像处理）     ← 仅支持共享轮换的平台
  账号：未登录                                       ← 或下面两行
  账号 <账号名>：有效|需要续期[；上次续期失败：<原因>]
  积分：<余额> <单位>                                 ← 或 积分：读不到（<原因>）
上次签到：<摘要>                                     ← 有记录才追加
```

**⑦ 单条结果消息**（`info` / `warning` / `error`）

| 场景 | 文案 |
| --- | --- |
| 未指定平台 | `请指定平台：<id 列表>` |
| 未知平台 | `未知平台：<id>（可用：<id 列表>）` |
| 未知子命令 | `未知子命令：<sub>\n可用：status / login / …` |
| 不支持 | `<平台名> 不支持<能力名>` |
| 找不到账号 / 没有账号 | `找不到账号：<target>` / `<平台名> 还没有账号` |
| 登录 | `登录失败：<脱敏原因>` / `已登录 <平台名> · <账号名>`；等待时 `ctx.ui.setStatus("tandem-login", <进度>)` |
| 导入 | `导入失败：<原因>` / `没有发现 <平台名> 的本机登录态` / `已导入 N 个账号：<名、名>` |
| 切号 | `已切换 <平台名> 的活跃账号为 <账号名>`；无参数时 `ctx.ui.select("<平台名>：选择活跃账号", …)` |
| 登出 | `已从 tandem 移除 <平台名> 的账号 <账号名>（其他客户端的登录态未改动）`（0.1.9 起带账号名） |
| 目录失败 | `拉取模型目录失败：<原因>` |
| 命令异常 | `命令执行失败：<脱敏原因>`（兜底，避免「没反应」） |

**⑧ 共享轮换 `/tandem share <platform> <on|off>`**

- `on`：`ctx.ui.confirm("共享 token 轮换", "开启后，tandem 会与 <平台名> 客户端共享 token 续期（写回其凭据文件）。两个进程同时续期会吊销整族 token，因此用锁串行。是否开启？")`；同意后 `已开启 <平台名> 的共享轮换：tandem 可在客户端未运行时自行续期`。
- `off`：`已关闭 <平台名> 的共享轮换：回到只读镜像（不自行续期）`。
- 未决定：`提示：<平台名> 当前为只读镜像（不自行续期）；如需 Pi 独立可用，执行 /tandem share <id> on`。
- 参数错误：`用法：/tandem share <platform> <on|off>`。

**⑨ 命令补全**（`getArgumentCompletions`）：第一段给子命令列表；后续段给平台 id、`--all`、`on`、`off`，按前缀过滤；`use` / `logout` 的账号位给 status 显示的前 6 位（label 用掩码显示名，value 只含 6 位，0.1.9 起）。

**⑩ `/tandem key workbuddy`**（`info` / `warning`）

- 参数错误：`用法：/tandem key workbuddy`；
- 已有密钥：`at-rest 密钥已就绪，无需再向桌面端提取`；
- 提取成功：`已从桌面端提取 at-rest 密钥（<可执行文件路径>），后续导入无需再提取`；
- 失败：`提取 at-rest 密钥失败：<脱敏原因>（没有找到候选可执行文件，可用 WORKBUDDY_APP_EXECUTABLE 指定）` 或 `（候选：<路径、路径>）`。

`/tandem import` 在发现加密字段且无密钥时会自动尝试一次同样的提取（不 spawn 在启动路径上），失败仍报「已加密、缺密钥」。

**⑪ `/tandem pool`**（`info`）：账号池换号状态

```text
tandem · 账号池
- <平台名>（<N> 个账号）
  <账号名>（当前） · 分数 <整数>[ · 同模型] · <打分原因>
  （无账号）                                     ← 无账号时
```

打分纯逻辑在 `src/core/failover.ts`：结论分（ok/unknown/rate_limited/model_busy/quota/auth）+ 余额归一 + 快过期加成（24h/3d/7d）+ **同模型加成 1000**（命中当前模型，压过其余项）；`message_end` 把请求结论落盘，`model_select`/`message_end` 记录当前模型，下次 `resolve()` 自动避开当前号并优先同模型账号。

---

## 11. 扩展一个平台要写什么

新增 `connectors/<id>/`，**内核零改动**：

1. `facts.ts` — 实测常量：域名、路径、业务码、UA、客户端身份常量表（只放事实，注明实测日期）。
2. `discover.ts` — 外部客户端登录态路径与解析（只读）。
3. `login.ts` / `refresh.ts` — 登录与续期（不抛，返回带 reason 的结果）。
4. `catalog.ts` — 上游/客户端目录 → `CatalogEntry[]`（含思考档位映射）。
5. `wire.ts` — 选一档：`delegate-openai` / `delegate-anthropic` / `custom`。
6. `checkin.ts` / `usage.ts` — 签到与积分归一。
7. `index.ts` — 导出 `Connector`，在 `src/core/registry.ts` 注册一行。
8. `test/fixtures/` — 凭据样本、目录样本、SSE 样本（脱敏）。

内核提供的复用件：HTTP（白名单/超时/重试）、锁、原子 JSON、应用数据目录、脱敏、目录缓存、签到编排、账号池、SSE 工具、事件发射骨架、契约测试套件。

---

## 12. 测试策略

- **契约测试套件**（对任意 connector 跑同一组）：凭据解析（含加密/损坏/缺字段）、续期单飞与锁、签到三层幂等、目录归一与档位映射、SSE 翻译（普通/空响应/工具调用/畸形与截断流/Unicode 边界/中止）、错误分类、脱敏（断言日志与通知里不出现 token）、域名白名单。
- **fixtures 驱动**：每个平台提交脱敏样本（凭据文档、目录 JSON、真实 SSE 片段），测试不联网。
- **负向对照**：故意用错误形状跑一遍，断言被拒（避免「测试测空气」）。
- **自检脚本**：`npm test`（`node --test`）+ `npm run typecheck`（`tsc --noEmit`）+ `npm run smoke`（`pi -e . --list-models`）。

---

## 13. 分期路线

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| P0 | 内核骨架 + WorkBuddy（OpenAI 委托档）端到端（**已完成**，见 §16） | `/model` 能选到模型并完成一次带工具调用的会话；`/tandem checkin` 幂等；面板可用 |
| P1 | MiniMax 连接器 + UI 显示规格 + WorkBuddy 密钥提取（**已完成**，见 §16） | Anthropic 委托档 + 两模式凭据（mirror / shared-rotation；independent 待 Q8）；§10.5 文案由测试钉住 |
| P2 | ~~Qoder 连接器~~ **已移除**（见 §16） | 曾完成 custom wire 档并离线自检通过；官方 PAT 需手动创建、客户端凭据加密，无法真实适配，暂不支持 |
| P3 | Trae 连接器（**已完成**，见 §16） | 目录按 (模型 × function) 正确；不静默开 Max；`config_source` 为数字 |
| P4 | 账号池换号、无头签到入口、面板打磨、打包发布（**已完成**，见 §16） | 换号策略有单测；无头入口能被 OS 调度器调用；`pi install` 可用 |

每阶段都保持「已实现的平台可独立工作」，未实现的平台在面板显示为「未接入」而不是报错。

---

## 15. 已定决策与开放问题

### 15.1 已定（用户确认）

| # | 决策 |
| --- | --- |
| Q1 Trae 续期 | 同意并**已验证**：`iCubeAuthInfo://icube-dc:<id>` 用同一 byteCrypto 可只读解出 P-256 密钥对，DeviceProof 可在 Pi 内完成签名；导不出时回落旧契约 |
| Q2 Qoder 凭据 | 曾同意先用官方 PAT；**现已暂不支持该平台**（无 PAT、客户端凭据加密、导出脚本缺失），见 §16 |
| Q3 WorkBuddy at-rest | 接受 spawn 桌面客户端提取密钥，**同时**支持扫码登录，两条路都做 |
| Q4 MiniMax 凭据模式 | 采纳建议：默认 `shared-rotation`（首次启用需同意），`mirror` 作为只读导入与回退，`independent` 待实测；绝不做「只读 + 自行续期」。详见 §7.3 |
| D2 | 采纳：凭据单一真源为自有 vault，不占 `/login` |
| 命名 | 采纳 `/tandem`（单根命令 + 子命令参数），见 §10.4 |

### 15.2 待实测

| # | 问题 | 影响 |
| --- | --- | --- |
| Q5 | 各平台签到是否需要设备指纹/客户端类型（Trae `req_source`）—— 是否稳定？ | 影响签到成功率与常量维护成本 |
| Q6 | Pi 的 `auth.apiKey.resolve()` 中做续期（联网）是否可接受？设计上用 `check()` 承担无副作用判断 | 影响 provider 可用性判断的实现位置 |
| Q7 | Trae 目录读取用 Node 内置的 `node:sqlite`（动态 import，不可用时明确降级）；`engines >=22.18` 已定下限 | 已结论 |
| Q8 | MiniMax 是否允许独立会话（`independent` 模式）？需要登录流程与多会话实测 | 若可行，MiniMax 可完全不改外部文件 |
| Q9 | Trae DeviceProof 的密钥对能否只读导出（Q1 的前提） | **已确认可导出**，见 §16 P3 实施记录 |

---

## 16. 实施记录

### P0（已完成）：内核骨架 + WorkBuddy 端到端

范围：`src/core/*`（凭据库、续期、锁、HTTP 白名单、目录缓存、签到编排、调度、Provider 工厂）、`src/connectors/workbuddy/*`、`src/ui/commands.ts`、`test/*`（20 项）。

平台协议端到端验证通过：模型目录、对话、工具调用、签到状态与积分查询、签到幂等记录。

### 与设计的偏差

| # | 偏差 | 原因 |
| --- | --- | --- |
| 1 | provider **只在自有 vault 有账号时注册**（登录/导入后补注册） | Pi 的 provider 注册按 id 覆盖；若同时装了另一个同 id 的扩展，无条件注册会静默顶掉它 |
| 2 | 自有目录快照（`<agent-dir>/tandem/catalog/<id>.json`）+ **async 工厂**在启动时拉一次目录 | Pi 的启动刷新是离线阶段（`allowNetwork: false`），且不保证何时联网；只靠 `refreshModels` 的话首次 `--list-models` 是空的。async 工厂是 Pi 文档明确支持的启动期联网方式 |
| 3 | 桌面端 at-rest 密钥 P0 只从环境变量/密钥文件读；spawn 桌面端提取已于 **P1 补齐**（`/tandem key` + 导入时自动兜底） | 提取逻辑要探测可执行文件并 spawn，属于 P1 范围；缺密钥时报「已加密、缺密钥」，可改用扫码登录 |
| 4 | 未做 gzip 请求体压缩 | 纯优化，上游接受明文 JSON |
| 5 | 账号池换号、模型探查未做 | 账号池换号已于 **P4 完成**；模型探查按 D9 明确不做（现役平台不满足探查前提） |
| 6 | 未做 scrypt 口令加密与 Windows ACL | 凭据落盘采用 0600（唯一 tmp + rename + 备份），口令加密留待后续 |
| 7 | 未做 `ctx.ui.custom()` 总览面板 | 总览用 `ctx.ui.notify` 纯文本行，格式由 `format.ts` 统一；§10.5 已按此实现 |

### P1（已完成）：MiniMax Code 连接器 + UI 显示规格

范围：`src/connectors/minimax/*`（facts / discover / refresh / catalog / billing / wire）、`src/ui/format.ts`（UI 文案与格式唯一实现）、`test/format.test.mjs`、`test/minimax.test.mjs`，当时当时共 **40 项测试**通过、类型检查 0 错误。

平台协议端到端验证通过：只读导入（不写客户端凭据文件）、`config.yaml` 目录解析、`Authorization: Bearer` + Anthropic 委托档对话、签到幂等记录、积分余额显示。

**凭据模式落地**：默认 `mirror`（未决定时按 mirror 处理，内核 `needsRefresh` 直接返回 false，绝不自行续期）；`/tandem share minimax-code on` 经 `ctx.ui.confirm` 同意后切到 `shared-rotation`，此时用客户端同款目录锁 + 锁内重读采纳 + generation 同步写回。`TANDEM_MINIMAX_SHARE` 环境变量优先于偏好。Q8（independent 模式）仍未实测。

**UI 显示规格**：见 §10.5 —— 9 类出口（总览 / footer / 自动签到通知 / models / checkin / doctor / 单条结果 / share / 补全）的内容、格式、Pi API、触发条件全部写明，便于后续调整。实现集中在 `src/ui/format.ts`。

### P1 与设计的偏差

| # | 偏差 | 原因 |
| --- | --- | --- |
| 1 | 未做 60s 巡检 timer（参考实现有） | 续期按需在 `auth.apiKey.resolve()` 里完成，Pi 每次请求都会调用；常驻 timer 会违反「无常驻资源」 |
| 2 | 未做订阅/会员信息面板 | 设计 §10.5 的 UI 规格只承诺积分余额；会员字段各家不同，放到 P4 统一打磨 |
| 3 | `mirror` 模式下 token 过期不可用 | 这是 mirror 的固有限制，明确写在同意提示里；用户可随时开 shared-rotation |
| 4 | 未做 `independent` 模式 | 待 Q8 实测 MiniMax 是否允许多会话 |

### P1 补齐项（同属 P1，已一并完成）

| 项 | 落地 |
| --- | --- |
| Q3「spawn 桌面端提取密钥」 | `src/connectors/workbuddy/desktop-key.ts`：候选路径探测（Windows 版本化布局 / Electron 特征校验 / macOS bundle / Linux 常规位置）、`ELECTRON_RUN_AS_NODE` 提取 payload、显式命令 `/tandem key workbuddy`；导入时若发现加密字段且无密钥自动尝试一次，secret 落到 `<agent-dir>/tandem/workbuddy-at-rest-key`（0600） |
| 密钥来源补全 | `atRestKey()` 兼容客户端生态已有的 `~/.workbuddy-account-hub/at-rest-key`、`~/.workbuddy/at-rest-key` |
| UI 规格第十类出口 | §10.5 补 `/tandem key` 的四种文案 |

**P1 收尾状态**：Q8（MiniMax independent 模式）仍待实测，属于开放问题而非 P1 验收项。

### P2（已实现后移除）：Qoder CN 连接器

**当前状态：暂不支持 Qoder。** 曾完成 custom wire 档并离线自检通过，但缺少可用的真实凭据，按用户决定**删除实现**：

- 删除 `src/connectors/qoder/*`、`test/qoder.test.mjs`、`src/core/registry.ts` 中的注册行；
- 内核 `CustomWire` 契约与 `isCustomWire()` 分支**保留**，P3 Trae 复用；§5.3 已按实际实现修正；
- 原因：官方 PAT 需网页手动创建；客户端 `auth.v1.dat` 是加密二进制，会话导出脚本不在参考仓库内，无法从客户端登录态得到可用 token。

**以下记录保留，供后续重新开发/调整时参考**（曾验证有效）：

**离线端到端自检**（不联网）：用假 fetch 跑通「pi-ai 组装 → 专有请求体 → 编码 → COSY 签名 → 双层 SSE → OpenAI SSE → pi-ai 解析」全链路，正文、usage、签名头与请求体长度均符合预期。

| 协议点 | 落地 |
| --- | --- |
| 凭据 | 官方 PAT（`pt-` 前缀，网页手动建）→ `POST /api/v1/jobToken/exchange` 换 jobToken；`userinfo` 补 uid；单飞 + 缓存 + 提前 2 分钟重换 |
| COSY 签名 | RSA 公钥加密临时 aesKey、AES-128-CBC 加密 userInfo、MD5 签名覆盖 payloadB64/cosyKey/ts/**实际字节**/sigPath；sigPath 去掉 `/algo` 且不含 query |
| 请求体 | 自定义 base64 字母表 + 三段块旋转（`$` 代 `=`）；专有形状含 `session_type`、`model_config`、`parameters.reasoning_effort`、`chat_context` |
| 目录 | `GET /algo/api/v2/model/list?Encode=1`（COSY 签名），归一 `thinking_config.enabled.efforts` 为档位映射；`is_reasoning` 不当作「支持档位」判据 |
| 双层 SSE | `createSseReader`（按空行切 + end() 冲刷残留）、`unwrapQoderEvent`（信封 `statusCodeValue`/`body`）、`translateQoderSse` → OpenAI SSE（含 usage 并到收尾帧） |
| 错误分类 | 403 ≠ 凭据失效（`code:110 "Billing daily count exceeded"` 是当日次数超限）；凭据级失败丢缓存重换 jobToken 后**只重试一次** |
| 签到 / 额度 | `GET /sash/api/v1/me/campaigns`（`Cosy-ClientType` 必须 10）→ `POST …/<campaignId>/claim`；额度 `GET /sash/api/v2/me/usage`（含加油包），失败回落 COSY 平面 |

### P2 历史偏差（重开发时参考）

| # | 偏差 | 原因 |
| --- | --- | --- |
| 1 | `custom` 档不实现 `CustomStreamFn`，而是「翻译请求体 + 翻译响应为 OpenAI SSE」，解析仍交给 pi-ai 内置 api | 实测走 `onPayload` 改写会被 SDK 按 OpenAI 形状重新序列化丢字段；不改流式事件契约显著更省代码且天然满足 Pi 的 streaming 要求。§5.3 已按实现修正 |
| 2 | 未做 App 会话凭据（`qoder-session.json`） | Q2 决策：先用官方 PAT；参考实现的导出脚本不在仓库内 |
| 3 | 未做档位探查与 `@nothink` 后缀 | 目录声明已是权威；探查与后缀属 P4 打磨 |
| 4 | 未做 `onProviderStreamEvent` 等请求观测钩子透传 | 由 pi-ai 内置 api 承担，custom 档只提供 fetch 与 OpenAI SSE |

（P2 阶段结束，进入 P3。）

### P3（已完成）：Trae CN 连接器

范围：`src/connectors/trae/*`（facts / decrypt / catalog / refresh / billing / sse / wire），`test/trae.test.mjs`（12 项），当时当时共 **53 项测试**通过、类型检查 0 错误。内核 `CustomWire` 契约（P2 保留）无需改动即可复用。

平台协议验证：客户端登录态解密、目录读取、签到与额度接口、离线全链路自检均通过；chat 网关可能对部分账号返回 `4011 access_rejected`（路由级限流，已映射成 429）。Q1/Q9 确认密钥对可只读导出。

| 协议点 | 落地 |
| --- | --- |
| 凭据 | 纯 JS 自包含解密（SHA-512 KDF + WOE⊕VOE 掩码 + AES-128-CBC + 完整性校验），只读；密钥对从 `icube-dc` 键解出 |
| 续期 | `POST /trae/api/v3/oauth/ExchangeToken` + DeviceProof（P-256/SHA256、换行分隔的签名消息）；无密钥对或现契约失败回落 `/cloudide/api/v3/trae/oauth/ExchangeToken` |
| 目录 | `node:sqlite` 精确等值（避免 `LIKE` 命中历史 SOLO 行）；只收 `is_preset`；按 `(模型 × function)` 保留 `reasoning_effort_config` / `context_window_tokens`；`maxTokens` 封顶到跨组最小 dev 防静默 5× 计费 |
| 请求体 | `app_version_code` 用**纯数字版本码 `20261124`**（不是 buildId，实测用 buildId 会 `4001 parameter type does not match`）；`content` 对象数组、`tools[].function.parameters` JSON 字符串、system 内联首条 user、`function_call` 形状、`custom_model.config_source` 数字 1 |
| SSE | 单层命名事件 → OpenAI SSE：`response`→`content`、`reasoning_content` 原样、`function_call`→`function`、`token_usage` 并到收尾帧、`done` 改写 `finish_reason`；首事件预读 + 同 parser 交接 + `end()` 冲刷 |
| 错误分类 | `4011/access_rejected` 是 `soft_rate`（映射成 429），不是凭据失效 |

### P3 与设计的偏差

| # | 偏差 | 原因 |
| --- | --- | --- |
| 1 | 只做 `cn` 现役 IDE，未做 `solo`/`sg`/`solo-sg` edition 分叉 | 独立客户端已并入 IDE；其余 edition 缺少可实测凭据 |
| 2 | 未做倍率注册表（`batch_get_detail_param`） | P3 验收不含倍率；响应 1.4MB 且需分批/缓存/降级，放 P4 做 `label` 装饰 |
| 3 | chat 头集用参考实现的最小三件套 | 实测多发 `X-Ide-Version-Code` 等头会触发 `4001 app_version_code` 绑定错误 |
| 4 | 未做独立流空闲看门狗 | 聊天请求总超时统一由 `core/timeout.ts` 的 `chatTimeoutMs()`（默认 600s，可配置）承担：pi-ai `timeoutMs` 与自定义 wire fetch 的 `AbortSignal.timeout` 取同一个值 |

（P3 阶段结束，进入 P4。）

### P4（已完成）：账号池换号、无头入口、面板打磨、发布

范围：`src/core/failover.ts`（账号池纯逻辑）、`src/core/credentials.ts`（按策略选号 + 结论落盘）、`index.ts`（`message_end` 闭环）、`src/ui/format.ts` + `commands.ts`（`/tandem pool`）、`bin/tandem.mjs` + `bin/tandem.cmd`（无头 CLI）、`test/p4.test.mjs` + `test/format.test.mjs`（7 项）、`package.json`（bin/files/engines）、`LICENSE`。当时当时共 **60 项测试**通过、类型检查 0 错误。

| 项 | 落地 |
| --- | --- |
| 账号池 | 打分纯逻辑在 `src/core/failover.ts`：结论分（ok/unknown/rate_limited/model_busy/quota/auth）+ 余额归一 + 快过期加成（24h/3d/7d）；**同类型模型优先**（`modelIds` 命中当前模型加 1000 分，压过其余所有项），都不命中才退回原打分；`model_select` / `message_end` 记录当前模型，`message_end` 记录请求结论，下次 `resolve()` 自动避开当前号并优先同模型账号 |
| 换号闭环 | `message_end` 把 `401/402/429/4011/14003` 归类成 auth/quota/rate_limited/model_busy 落盘，下次 `resolve()` 由 `pickAccount` 自动避开当前号 |
| 无头入口 | `bin/tandem.mjs`（`checkin --all` / status / doctor / models）从 `dist/` 编译产物导入内核，**不启动 Pi**、不需要类型剥离；`npm i -g pi-tandem` 后 `tandem status` 可直接运行 |
| 面板打磨 | `/tandem pool` 显示每平台账号打分与结论；§10.5 补第 ⑪ 类出口格式 |
| 发布 | `pi install ./path/to/pi-tandem` 可装、加载、移除；`pi.extensions` 清单 + npm `bin` + `files` 裁剪发布内容 |

**关键实测发现**：纯 `pi -p "/tandem ..."` 模式**不执行**扩展斜杠命令，所以无头入口必须是独立 CLI（走内核 `checkin.ts`/`registry.ts`），不能依赖 Pi 的命令系统；D7 与 §8 已据此修正。

### P4 与设计的偏差

| # | 偏差 | 原因 |
| --- | --- | --- |
| 1 | 未做「模型探查」 | D9 已定：目录以声明为准；现役三个平台（WorkBuddy/MiniMax/Trae）都不满足「上游会 400 拒绝非法值」的探查前提，做了会得到反向结论 |
| 2 | 未做 Trae 倍率注册表 | 只是 `label` 装饰；响应 1.4MB 且需分批/缓存/降级，成本远大于收益 |
| 3 | 未做 MiniMax 会员面板 / `independent` 模式 | 前者字段各家不同；后者待 Q8 实测，属开放问题 |

（当时状态：63 项测试通过；当前 162 项，见 §17 末尾。）四期全部结束，剩余为 §15.2 的开放问题与可选打磨项。

### P4 追加：账号切换优先同类型模型

用户要求：当前用 `deepseek-4.1`，切换后下一个账号也应优先提供同一模型；实在匹配不上再按原打分。

落地：

| 位置 | 改动 |
| --- | --- |
| `src/core/failover.ts` | `PoolMember.modelIds`（该账号可用模型 id 集合）；`supportsModel()`；`rankPool(members, now, currentModelId)` 给命中者加 `MODEL_MATCH_BONUS = 1000`（大于余额/快过期/结论分的最大差距），`PoolScore.modelMatch` 标记；`pickAccount` 增加 `currentModelId` 参数 |
| `src/core/credentials.ts` | `recordCurrentModel()` / `currentModelId()` 落盘到 `pool.model`；`poolMembers()` 从 `readCatalogSnapshot()` 取平台级目录作为各账号可用模型；`selectCredential()` 排除活跃指针并传入当前模型 |
| `index.ts` | `session_start`（`ctx.model.id`）、`model_select`、`message_end` 三处记录当前模型；`message_end` 用 `activeAccount()` 而非 `[0]` 记录结论 |
| `src/ui/commands.ts` + `format.ts` | `/tandem pool` 显示 `· 同模型` 标记 |

行为保证（单测钉住）：命中同模型的账号**整体排在不命中者之前**，命中者内部仍按原打分排序；没有任何账号命中、或没记录当前模型、或 `modelIds` 未知时，完全退回原打分（不猜）。目录快照是平台级的，同平台各账号共享同一份 `modelIds`；若将来某账号目录不同，只需在 `poolMembers()` 换成按账号读快照（0.1.19 已实现，见 §17）。

### 状态栏与通知口径修复

用户反馈：启动时通知「0 成功 / 1 个账号」与状态栏「签到 2/2（进行中）」不一致，且「进行中」一直不消失。

根因：
1. `runOnce` 的 `finally` 只把 `state.running` 置回 false，**没有再次 `setStatus`**；`report()` 在 `generation !== this.generation`（`/reload`、连续 `session_start`）时提前 return，状态栏就永远停在批次开始时的「进行中」。`stop()` 同样没清。
2. `session_start` 在 `scheduler.start()` 后又用 `ctx.ui.setStatus` 覆写一次，与调度器打架。
3. 通知是「批次结果」（本次 1 个待签账号），状态栏是「今日已有结论的账号数」（2 个），两者口径不同且没说明；`unavailable`（无活动）被算进 done 也让人误以为签到成功。

修复：批次开始、`finally`（无条件，含旧世代）、`report()`、`stop()` 都刷新状态栏；删掉 `session_start` 的多余覆写；通知追加完整汇总 `（本次 n 新签 · n 已签 · n 无活动 · n 失败；今日 签到 done/total）`，其中今日计数用 `statusCountText` 不带「进行中」；`summary()` 拆出 `todayDone()`/`todayTotal()` 明确 done 口径（claimed/already/unavailable 算有结论，failed 不算）。

验证：状态栏稳定不再残留「进行中」，通知与状态栏口径一致；新增 2 项单测。

### 收尾（P4 已完成）

全部四期结束。剩余为可选打磨项与开放问题（见 §15.2），不再有分期任务。

### 0.1.5：状态栏账号/积分、倍率 label、平台使用说明与回归强化

用户要求：签到旁显示当前使用账号与积分剩余；切换模型后及时更新；非 tandem 账号模型不显示；
针对本次出现的各种 bug 强化评审测试；命令各种组合的边界（如 `import trae` 不再清号后 `login trae`
等）都要考虑；README 按各 agent 写使用说明；MiniMax / Trae 的倍率 label 一起做。

落地：

| 位置 | 改动 |
| --- | --- |
| `src/core/scheduler.ts` | `SchedulerOptions.statusInfo()` 注入只读账号/积分查询；`setModel()`、`refreshStatus()`、`reloadInfo()` 用 `infoGeneration` 世代号防止慢积分结果覆盖新模型；`summary()` 把 `StatusInfo` 传给 `statusText` |
| `index.ts` | `session_start` / `model_select` 按 `bundles.has(model.provider)` 判定是否为 tandem 模型；`statusInfo()` 从活跃凭据取掩码账号名并查积分，失败只让积分读不到、账号段不消失 |
| `src/ui/format.ts` | `statusText(done,total,running,info?)` 追加账号段；`formatMultiplier()` 成为三个平台倍率 label 的唯一格式 |
| `src/core/types.ts` | `StatusInfo`（account + 可选 usage） |
| `src/ui/commands.ts` | `use` / `share` 补 `refreshStatus()`（切号、共享轮换开关后立即刷新） |
| `src/connectors/workbuddy/catalog.ts` | 倍率 label 改用 `formatMultiplier()` |
| `src/connectors/trae/catalog.ts` | 从客户端 `state.vscdb` 的 `features.consumption_rate.data.rate` 读折后倍率，进 `label`；缺失则不标、保留原默认档位 label |
| `src/connectors/minimax/multiplier.ts` | 从 `commerce/get_membership_info` 递归（≤3 层）找数值型 `*multiplier*|*multiple*|*times*` 字段；接口不返回就不标，绝不硬编营销页倍数 |
| `src/connectors/minimax/index.ts` | `catalog()` 在目录成功后合并套餐倍率 label，失败不影响目录 |

**倍率事实来源**：WorkBuddy `/v3/config` 的 `credits`（`x1.38` 形态）；Trae 客户端现役模型表
`features.consumption_rate.data.rate`（实测 `0.11`，已含活动折扣，优先于线上注册表）；
MiniMax 套餐接口（实测当前账号应答里没有任何倍率字段，所以不标）。三者统一 `×1.38` / `×0.11` 格式。

**回归强化**：`test/status.test.mjs`（6 项：非 tandem 模型隐藏、切换即时、加号/签到/删号/切号后计数与积分刷新、
慢积分竞态、读不到积分不填 0、查询抛错不炸状态栏）、`test/commands.test.mjs`（9 项：能力矩阵、
`login trae`/`login minimax` 拒绝、导入/使用/签到/共享/密钥/登出/目录/补全的组合边界），
加上倍率与既有回归，**153 项测试**通过、类型检查 0 错误。

## 17. 按账号目录（0.1.19）

实测 WorkBuddy 企业号（`enterpriseId` 非空）与个人号的 `/v3/config` 返回的是**两份不同的模型表**（企业号 42 个含 Claude/GPT/Gemini 等，个人号 23 个）。目录快照原来是平台级一份：谁活跃就覆写谁。企业号额度用尽 → 账号池切到个人号 → 目录被个人号那份覆盖 → 企业专属模型从 `/model` 里消失，且 `refreshModels` 又用 Pi 持久化的旧列表盖回自有快照（「今天也没刷新」）。

修复：
- `catalog-cache.ts` 按账号存快照 `catalog/<平台>/<accountId>.json`；`readCatalogUnion()` 取并集（活跃账号优先），`readCatalogSnapshot()` 兼容旧版平台级快照作兜底。
- `provider.ts`：`getModels()` = 并集；`refreshModels` 每账号各拉自己的目录（单账号失败只跳过自己），自有快照优先于 `context.stored`。
- `credentials.ts` / `commands.ts` / `bin/tandem.mjs`：账号池成员用各自目录的模型集合做「同模型优先」；`/tandem models` 与 CLI 输出并集。
- `failover.ts`：`PoolScore.eligible` 与分数分开——此前 `auth`（-1000 分）+ 同模型加成（+1000）恰好 0 分，会把已失效的账号选回来，造成反复 401。
- `selectCredential`：冷却过期的结论按 `unknown` 处理，不再因为旧结论把用户显式切回的账号换走。
- 评审补强（发布前两路评审的 P1）：
  - **模型路由**：并集里的企业专属模型若仍用活跃个人号的 token 发出会直接失败；`selectCredential()` 现在在当前模型只有别的账号目录里有时换到那个账号（复用 `supportsModel` 的同模型加成）。
  - **空目录不抹快照**：`/tandem models`、CLI 与 provider 一致，`ok:true` 但空数组/抛异常都不写快照，避免把该账号既有目录清成空。
  - **legacy 归属**：旧平台级快照只归属活跃账号，不再让每个账号都「同模型可用」；`poolCommand` 改为复用 `poolMembers()`。
  - **内存优先**：`refreshModels` 只在内存目录为空时恢复快照/`stored`，不覆盖刚 `setCatalog` 的新目录。
- 新增回归：并集/活跃优先、auth 不被同模型加成选回、冷却后尊重 active 指针、企业专属模型路由、legacy 只归属活跃账号、空目录/异常不抹快照；provider 契约自检扩到 10 项（多账号并集、快照优先于 stored、单账号失败不清空）。**159 项测试**通过。

## 18. MiniMax 最宽上下文窗口开关（0.1.20）

`~/.minimax/config.yaml` 对每个模型同时给 `limit.context`（推荐档 400K/512K）与
`contextWindowOptions`（可选档，含 1M），并有 `defaultModelContextWindow: 1000000`
这一客户端本地默认项。**但 1M 被客户端标为 `Higher usage` /「用量较高」徽标，400K 才是
`Recommended` /「日常使用更省额度」**；参考实现 `connect/dsh-minimax-connect` 的
`useMaximumContextWindow` 也是默认 false 的开关。tandem 的请求侧（`minimax/wire.ts`）
不带任何档位信号，因此把 1M 无条件广告给 Pi 只会抬高本地压缩阈值，不向上游切档。

据此 `toEntry()` 默认沿用 `limit.context`，仅在
`tandem.minimaxMaximumContext` / `TANDEM_MINIMAX_MAX_CONTEXT` 打开时才取
`parseModels()` 算出的 `contextMax`。同时修掉 `contextMax` 的 200K 地板（会虚报小窗口）
与畸形超大数字导致的 `Infinity`。162 项测试通过（含默认档、开关、fetchCatalog 接缝、小窗口、超大数字）。
