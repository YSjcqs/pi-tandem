# connect 协议判断对照与复盘

本文回答三个问题：参考实现（`connect/`）下各平台的签到协议判断有什么差异、
我们（`src/`）与它们的判断差异在哪、为什么这些问题没有提早发现。

来源均为一手代码/实测：`connect/pi-workbuddy`（同源协议实现）、
`connect/dsh-connect-workbuddy`、`connect/dsh-workbuddy-trae-qoder-connect`、
`connect/dsh-connect-trae`、`connect/dsh-minimax-connect`。

## 1. 各平台协议的本质差异

| 维度 | WorkBuddy | MiniMax Code | Trae CN |
| --- | --- | --- | --- |
| 签到面 | 计费网关 `/v2/billing/meter/*`（与企业积分同一网关，故 401 文案易混） | 云账号面 `/minimax-cloud/api/v1/signin/*` | 用户增长面 `/trae/api/v2/ug/checkin_credits/*` |
| 状态查询 | POST 空 body，两条路径 `checkin-activity-status` / `checkin-status`，两基址兜底 | GET + `?timezone_id=Asia/Shanghai`（必需，缺了 1406010011） | POST `{req_source:1}`，只读接口不校验 `req_source`/`x-device-id` |
| 领奖 | POST `daily-checkin`，业务码 `1001/1002/1003` 分已领/不合格/活动结束 | POST `signin/claim` 空 body + 同 timezone 参数 | POST `claim`，**必须**同时带 `req_source` 与 `x-device-id`（漏一个 200+9004） |
| 成功判据 | HTTP 200 + `code===0` | HTTP 200 + `base_resp.status_code===0` | HTTP 200 + `code===0` |
| 今日状态 | 状态接口的 `active` / `today_checked_in` | `data.days[]` 里 `is_today` 那条的 `status`（1/2 可领、3 已领） | `checked_in`（账号级）与 `did_checked_in`（设备级）**语义不同** |
| 凭据形态 | 自有 vault 多账号，token + refreshToken 可独立续期 | 客户端单份 `auth.json` 第一条 record + 全局 `auth-state.json` generation + 单次轮换 refresh token | 客户端单登录态，可复制成独立快照（DeviceProof 密钥对），无全局 generation |
| 多账号 | ✅ 账号池（参考实现 `pi-workbuddy/.../accounts.ts`） | ❌ 参考实现也无账号池 | ✅ 参考实现 `dsh-connect-trae` 有自有副本账号池 |

**最容易踩的三类「接口之间差异」**：

1. **成功响应形状不同**：Trae 额度接口成功**没有 `code` 字段**（只有 `usage_summary`），
   而 Trae 签到接口、WorkBuddy 计费接口都有 `code`。我们曾把额度成功误判成 `code -1` 失败。
2. **「未知」与「0」不同**：MiniMax 积分明细可能给字符串金额、Trae 只给 `total-consumed`、
   WorkBuddy 资源包按 Precise 字段汇总。任何一处「有条目但缺字段」都不能折成 0。
3. **同一网关不同用途**：WorkBuddy 签到状态、积分、续期都走 `billingWithFallback`，
   401 的通用文案曾让「签到失败」看起来像「计费接口挂了」。

## 2. 我们与参考实现的判断差异（状态：已修 / 仍缺 / 有意不做）

「版本」列标出落地版本；「仍缺」是评审后确认的开放项，见 §5。

| 上游信号 / 能力 | 参考实现 | 我们 | 状态 |
| --- | --- | --- | --- |
| WorkBuddy 401 | `unauthorized` → 先续期一次 → `expired` 当天终态 | 401 文案改为「登录态失效需重登」+ `retryable:false` 落终态，去重通知 | ✅ 0.1.8/0.1.10（**仍缺**：401 前先续期一次，见 §5） |
| WorkBuddy `10001` 三语义 / 企业号短路 | 按文案归一 `already`/`unsupported`，企业号发请求前短路 | 同文案分流 + 企业号短路 | ✅ 0.1.11 |
| WorkBuddy `code!==0` | `retryable:false` → 当天终态 | `isTerminalFailure()` + `CheckinRecord.terminal` | ✅ 0.1.8 |
| Trae 401/4014/1001 | `authentication` 分类 | 鉴权类终态 + 可执行「重新 import trae」提示 | ✅ 0.1.10 |
| Trae `9004` | 参考说「缺 deviceId 请求构造错误」；社区多实现说「已签到」（**冲突**） | 缺 deviceId 本地短路（0.1.11）；9004 不硬编语义 | ⚠ 仍缺：真机复测 |
| Trae `did_checked_in` | 设备级，**禁止**据此跳过 claim | 只认 `checked_in`（账号级） | ✅ 0.1.11 |
| Trae 9095 / 9074 | 机器级停止整批 / 换设备号有限重试 | 9095→already、9074→unavailable（账号级） | ⚠ 仍缺：机器级语义 |
| MiniMax `days[].status` | 参考只认 1 可领、3 已领 | 1/2 可领、3 已领（社区 `dsh-checkin-all` 佐证 status 2 → +400） | ✅ 0.1.7（**领先参考**） |
| Trae 额度成功无 `code` | 社区 `LocalCheckin.kt` 记载同样的 `optInt("code",-1)` bug | 按 `usage_summary` 判成功 | ✅ 0.1.6 |
| 终态失败 | `retryable` 决定是否落盘 | `terminal` + 通知去重（日/平台/账号/原因）+ force 显式重试 | ✅ 0.1.8 |
| 批内退避 | `retries:2` + 递增 sleep、30s→30min 退避尾巴 | 并发 3 + 整批 60s 上限，无逐账号退避 | ⚠ 仍缺 |
| MiniMax 多账号 | 参考亦无账号池 | 明确不做（generation 同步会冲突） | ✅ 有意不做 |
| 启动期目录刷新 | 官方 `refreshModels` 联网阶段（15s 上限、generation 检查） | 收敛到官方 `refreshModels`，删除重复的工厂 `syncCatalog` | ✅ 0.1.11 |

## 3. 为什么没有提早发现

1. **参考实现的事实分散在 5 个仓库**，且 `connect/` 不进 npm 包、不进 CI。
   我们把「协议事实」抄进 `src/connectors/*/facts.ts` 时抄了路径/参数/成功判据，
   但**没有抄失败分类与终态状态机**（`pi-workbuddy/runner.ts` 的 `expired`、
   `dsh-connect-trae/account-pool-run.ts` 的 `9095/9074`、`variants-*.js` 的 `10001` 三语义）。
2. **测试用的是自造 fixture，不是上游真实响应形状**：
   `status 2`、额度成功无 `code`、冒号版 sqlite key、HTML 401、4014 都是真机上才出现的。
   fixture 与实现「一致地错」，所以当时的 123 项测试全绿也拦不住。
3. **失败链路缺少端到端守护**（0.1.8 起已补）：当时只钉住单次 `checkinAccount` 的幂等与
   `runPool` 并发，没有「第二次启动不再重打/不再重复通知」的跨批次断言；
   现在 `test/p4.test.mjs` 分别守护调度器终态不重打、同因失败只通知一次、force 显式重试。
4. **凭据与账号的时空错配没被建模**：Trae 客户端单登录态、tandem vault 多快照；
   客户端切号后旧快照 token 失效是必然，但设计里没有「快照属于某次客户端登录」的概念，
   于是 4014 被当成普通失败而不是「需要重新 import」。

## 4. 本轮落地

- `src/core/checkin.ts`：`isTerminalFailure()`（401/4014/需重登文案 + `retryable:false`），
  终态写进 `CheckinRecord.terminal`；显式命令可 `{force:true}` 重试。
- `src/core/scheduler.ts`：`pendingTasks()` 跳过终态；`report()` 按
  「北京日 + 平台 + 账号 + 原因」去重通知，只发一次；成功或有新失败才通知。
- `src/ui/commands.ts`：`/tandem status` 不再列出未登录平台。
- 失败文案按调用场景区分（签到状态查询 / 签到请求 / 积分查询 / 续期）。
- 0.1.9：`use`/`logout` 共用账号解析（前 6 位/标签/掩码显示名，含空格还原）、账号位补全只给前 6 位。
- 0.1.10：401 正确归因 + Trae 重导入提示 + README「快照会过期」。
- 0.1.11（本轮评审）：WorkBuddy `10001` 三语义与企业号短路、Trae `did_checked_in`/缺 deviceId、
  启动目录刷新收敛到官方 `refreshModels`、掩码显示名参数还原、`configBool` 抽到 core、测试守护补强。
- 新守护测试：终态失败不重打、force 可重试、同因失败只通知一次、总览隐藏未登录平台、
  掩码显示名含空格、10001 分流、did_checked_in 不挡 claim。

## 5. 仍存在的已知差异（未做，按成本排序）

1. **WorkBuddy 401 前先续期一次**：`pi-workbuddy/runner.ts` 在判 `expired` 前调 `keeper.renew()`。
   我们 `credentialMode:"mirror"` 在 `needsRefresh()` 里一律禁止续期，会把「可续期的过期 token」
   误判为当天终态。需要按平台区分 mirror 语义，且不能破坏 MiniMax 单账号轮换纪律。
2. **Trae 机器级 9095 / 9074 与 9004 真机语义**：社区实现互相冲突（9095/9074 到底该停整批还是换设备号；
   9004 是「已签到」还是「缺参数」）。当前只做账号级归一，没有真机凭据前不硬编。
3. **逐账号批内退避**：参考有 `retries:2` + 递增 sleep、30s→30min 尾巴；我们只有并发 3 + 整批 60s。
   这是健壮性缺口，不是「抗 WAF 打磨」。
4. **mirror 平台续期为死代码**：`needsRefresh()` 对 mirror 一律 false，Trae 的 DeviceProof 续期
   实现（`refreshTraeToken`）在自动路径上从未触发；参考 `dsh-connect-trae` 把续期放在热路径。
   与第 1 项一并处理。
5. **WorkBuddy Origin/Referer/UA 头补齐**：0.1.10 实测完整头集对账号级 401 无效（§6），属打磨。
- MiniMax 多账号：参考实现亦无；改成多账号会破坏 generation 同步，**明确不做**（见 README）。

## 6. 0.1.10 实测补充：401 类失败的正确归因

用户反馈某 WorkBuddy 账号显示「签到状态查询接口不可用（http 401，可能是网关/WAF 拦截）」，
但该账号今天应该已签到。真机逐项排除：

- 两个基址 × 三条 billing 路径全部 http 401（HTML，APISIX）；
- 参考实现的 `balanced` 完整头集（Origin/Referer/UA/X-Requested-With/X-CodeBuddy-Request/
  Accept-Language）同样 401，排除「头形状/WAF」；
- token JWT 未过期（`exp` 远大于当前），`iss` 与同域成功的另一个账号一致，排除「跨域 token」；
- 两个账号 uid/uin 不同，是不同上游账号，排除「同账号被挤掉会话」。

**结论：这是该账号在计费网关侧的凭据失效，需重新登录该账号**，不是实现缺陷。
文案从「可能是网关/WAF 拦截」改为「该账号的登录态已失效，需重新登录」，`retryable:false`
落为当天终态（与参考实现 `expired` 语义一致）。

Trae 侧同类核查：客户端当前登录态的 token 与 vault 里**两个**账号快照都不一致，
即客户端重新登录过，旧快照全部失效（`code 1001` / `4014`）。这是只读镜像模式的固有边界：
客户端切号或重登后必须重新 `import trae`。失败文案追加可执行的重导入提示并标记 terminal，
README「各平台使用说明」补了「快照会过期」一节。

## 7. 官方文档与 pi-ai 实现依据（网络调研）

一手来源：`https://docs.earendil.com/pi/latest/{extensions,custom-provider,models,providers,cli}.md`
与 npm 官方 tarball `@earendil-works/pi-{coding-agent,ai}@1.11.0/1.12.0`（含 `dist/*.d.ts`/`.js`、
`sourcesContent` source map、`CHANGELOG.md`）。1.11 与 1.12 的 docs 逐字节一致，
1.12.0 changelog 仅 2 Changed + 2 Fixed，provider/footer/events 语义零变更。

- `custom-provider#supply-and-refresh-models`：目录来自 live service 时用 `refreshModels`，
  **把 `context.signal` 传给阻塞 I/O**；`context.publish({update})` 同步替换内存模型；
  「remote catalog can retain a snapshot for offline startup」。
- `extensions#piregisterprovidername-config`：工厂里的注册排队到 runner 初始化后应用；
  运行时注册立即生效。`refreshModels` 由 Pi 在 model refresh 时调用，传 canonical
  credential/stored/network/signal context。
- `extensions#async-factory-functions`：官方**允许** async 工厂 await 目录请求
  （有完整 `await fetch(...)` 范例），但明确「模型会在运行时变化就实现 `refreshModels`」。
  所以 0.1.7 把工厂改成不等网络是我们的启动延迟纪律，**不是官方禁令**。
- pi-ai `dist/models.js` 的刷新算法：offline 阶段先恢复 `context.stored`（`allowNetwork:false`）
  → `apiKey.resolve()` 把门 → network 阶段 → generation-checked `publishProviderModels()`；
  单个 provider 的错误不 reject 整体，失败保留上一份目录。
- `auth/types.d.ts`：`check()` 必须 side-effect-free（1.11.0 修复 #11692），`resolve()` 才有副作用。
  我们 `check` 用 `activeCredential(refresh:false)`、`resolve` 用 `refresh:true`，与官方分工一致。
- 交互式启动的联网刷新由 `interactive-mode.js` 的 `refreshModelCatalogs` 后台触发
  （15s 超时、`void` 不阻塞 UI）；`/model`、`/login`、`pi update --models` 也会触发。
  `pi --list-models` / `pi -p` 只走离线快照 + checkAuth 可用性过滤。
- `extensions#widgets-status-and-footer`：`setStatus(key, undefined)` 清除；
  `model_select` 官方建议「update UI elements (status bars, footers)」；
  `session_start` 里重建内存状态。没有官方命名的「状态栏异步刷新模式」，但官方示例
  `examples/extensions/status-line.ts` 就是 session_start 初始化 + 事件驱动更新；
  `footer-data-provider.js` 自己用 `refreshInFlight` + 500ms 防抖做异步刷新。

**落地**：0.1.11 删除工厂里重复的 `syncCatalog`（会与官方后台刷新并发争同一个
`publish` generation），收敛到官方 `refreshModels`；命令路径的 `syncCatalog` 保留用于
登录/导入/切号后立即生效。

## 8. 社区/开源实现佐证（网络调研）

方法：`web_search`/`fetch_content` 在子代理里不可用，改用 GitHub REST API +
`git clone --depth 1` 12 个活跃公开签到仓库，本地 grep 出带行号的一手代码。
完整 URL 索引与 pinned SHA 见评审报告 `web-community.md`。

| 结论 | 外部佐证 |
| --- | --- |
| MiniMax `status 2` = 今日可领、claim 得 +400 | `AIcivilization/dsh-checkin-all/lib/signin.js:9,32` + 真机复盘 `docs/minimax-signin-400-2026-11-26.md:92-94` |
| Trae 额度成功响应无 `code`，`optInt("code",-1)` 会误判 | `SigninHub/.../LocalCheckin.kt:626-633` 描述同一个 bug 与同一个修法（缺 code = 成功） |
| `1406010011 invalid timezone_id` | `Minatoxiaohu/.../minimax_signin.py:33` |
| MiniMax generation 同步 / 单次轮换 refresh token / 锁内重读 | `AIcivilization/.../credentials.js`（完整实现 + 0600/0700 锁），并记载一次凭据清空事故 |
| `1001`/`4014` = 鉴权失败需重走 OAuth | `LocalCheckin.kt:72-82`、`TraeWorkAssistant/.../trae_checkin.rs:203-220` |
| 凭据快照失效需重新绑定/重走 OAuth | 三个仓库的 `bind --force` / 重新同步 auth.json |
| **冲突：9004** | 本协议审计说「本地请求构造错误」，≥3 个社区实现说「今天已签到」→ 不硬编，留真机复测 |
| **冲突：9074 / 9095** | 官方枚举名 vs「限流换设备号」vs「风控禁 12-24h 不要换号」；设备维度归属不一致 |
| **冲突：额度余额口径** | 按 pack 求和 `max(credits_limit-credits_amount,0)` vs `usage_summary.total_amount-consumed_amount` |
| **反例：HTML 401** | `buddy.js:22` 归因于缺特殊请求头，与 §6 的「账号级网关凭据失效」结论相反（我们实测完整头集仍 401，但保留此分歧） |
| 只有本机实测、无外部佐证 | §6 的逐账号排除过程、两个快照 token 不一致、`retryable/terminal/force` 状态机 |

社区源码是第三方逆向，有版本/日期局限；上述佐证用于印证协议事实，不替代官方文档。

## 9. 0.1.13/0.1.14：企业账号与成长中心（与参考实现的取舍）

- 参考 `connect/magpie-workbuddy-growth` 的 `supportsGrowth()` 明确「成长体系仅国内个人账号」，
  `diskAccounts()` / `daily.mjs` 都在读账号时用 `if (a.enterpriseId) continue` 过滤企业号。
  我们据此把 `checkinEligible` 设为「`enterpriseId` 为空」，并在 scheduler 的
  pendingTasks/todayDone/todayTotal/countTerminalFailures、扩展与 CLI 的 checkin/status、
  `supportsGrowth()` 全部统一跳过：`44cb8e`（企业 SSO 域 + JWT enterprise_id）不再发起签到、
  不计入 `签到 N/N`、不进入成长中心，总览标注「企业账号（不参与签到）」。
- **已知取舍与反证**：`connect/dsh-connect-workbuddy` 5.43.x（#501/#504、PR #508）主张
  `enterpriseId` 只是提示字段，个人号可能带陈旧/上游分配值，应以 `fetchCheckinStatus().active`
  为权威、不再提前按 enterprise 过滤。我们按用户「企业账号不要发起签到」的明确要求选择保守硬过滤，
  代价是这类个人号需重新 `import`/`login` 刷新字段才恢复签到；README 已写明该边界。
- 成长中心（`src/connectors/workbuddy/growth.ts`）刻意**不做事件伪造**：
  参考实现的 `lightUp()` / `buildEvent()` / `/v2/report` 用伪造的对话、专家使用、桌面 6 连等
  事件去点亮未完成任务，属作弊刷积分、有封号风险。我们只领取**已完成**任务的奖励，
  以及操作真实拥有的连登（补签/兑换/抽奖）与猫猫旅行权益；未完成/未解锁任务如实跳过。
- 传输层按核心契约收紧：非 JSON 200 不算业务成功、补 `Client UA`/`X-User-Id`/`X-Domain` 头、
  兼容 `redemption_status` 的数组与扁平 `tier_X_status` 两种形状。

## 10. 0.1.16–0.1.17 实测补充：MiniMax 签到面板与积分是两套记录 / Trae 积分口径

用户反馈「tandem 主动签到报 +400 但官方 agent 的积分与签到状态都没变」。真机核查：

- `credit/details` 当时为 799.48（两笔 400 credit，一笔消耗 0.52），说明 tandem 的
  `POST /signin/claim` **确实发放了积分**；
- 但 `GET /signin/status` 的今日 `status` 仍是 2（可领 +400），且再次 claim 又返回
  `claim_result:1`、`day_no` 递增并再发 400，**面板 status 始终不变**；
- 结论：`/signin/status` 的 7 天签到面板由官方客户端自己的签到动作推进，
  `/signin/claim` 是另一路积分发放端点。参考实现 `dsh-minimax-connect` 的
  `claimCheckin`（`lib/index.js:1183`）也用同一个 claim 端点；按端点相同推断它同样无法
  推进官方面板，但**未对该实现做真机验证**（其 `lib/index.js:1152-1155` 只按 status 3/1
  判 claimed/claimable）。

**处置**：tandem 的 MiniMax `checkin()` 改为**只读**，只把官方状态映射为
「已领 / 官方客户端今日待领 / 无活动」，不再代发 claim；`claimSignin` 保留但不在
自动/主动签到链路使用。这样不会再出现「报签到成功但官方没变」和重复领奖。

Trae 侧用户反馈「官方手动签到是 50 积分，tandem 提示 +150」，并指出额外 100 有
条件、自己并不满足：`checkin_credits/status` 实测 `credits:50, extra_credits:100`。
调研两个参考实现后确认 `extra_credits` 的准入条件**完全由上游下发决定**
（`dsh-connect-trae/src/usage.ts:381,387` 的 `asNumber` + `<=0` 丢弃；`usage.spec.ts:95-100`
「never renders +0」；`TraeUsageCard.tsx:1911` 卡片主数字只用基础 `credits`），
没有连续签到/活动 id/任务等本地条件记录，客户端**无法也不该推断其来源**。
参考实现从不把 `extraCredits` 参与求和或账目。

**处置（0.1.17）**：tandem 的 `gained` 与成功文案都**只用基础 `credits`**（50），
不再把不满足条件的额外 100 计入或显示；加 `Number.isFinite && >0` 数值卫生；
移除「claim 响应数字优先」的无参考依据扩展（参考实现明确 claim 只回 `{code,message}`）。
绝对值是运营配置（实测过 200 单值 / 150+50 / 50+100），任何硬编码都不可靠。

MiniMax「能否代领」的补充调研（官方 `app.asar` 3.1.30 字节级搜索 + 12 个社区仓库）：
官方客户端的签到动作带完整身份链（`x-timestamp`/`x-signature`/`yy`/`client=desktop`/
`device_id`/桌面 UA、原生层合并 `timezone_id`），claim 后用 `data.panel` 替换本地
zustand store 并 `refreshUsageQuota({source:"signin:claimed"})`。
裸 `/signin/claim` 落在网关另一条发放路径（发 `credit_type=2` 入账但不写 7 天面板的
status 状态机）；官方 asar 只有 status/claim/config 三个 signin 端点，没有可推进面板的
其它端点。因此**缺的是官方客户端身份 + 动作链，不是某个 viewed 上报或 scene 参数**；
复刻签名属伪造客户端（随版本失效、有风险），明确不做。
