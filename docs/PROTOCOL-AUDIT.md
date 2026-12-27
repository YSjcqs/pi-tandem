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

## 2. 我们与参考实现的判断差异（本轮之前）

| 上游信号 | 参考实现 | 我们（本轮之前） | 后果 |
| --- | --- | --- | --- |
| WorkBuddy 401 | `unauthorized` → 先续期一次 → `expired` **当天终态**，提示重登 | `fatal` 被编排层拍平成普通 `failed`，`retryable` 未被消费 | 每次启动重打 + 重复警告 |
| WorkBuddy `10001`（个人号/国际版/企业号三种语义） | 归一为 `already`/`unsupported`，企业号发请求前短路 | 完全未识别，落 `failed` 每天重试 | 注定 400 的 claim 每天重复 |
| WorkBuddy `code!==0` | `retryable:false` → 当天终态 | 同样 `retryable:false` 但仍入队 | 语义在编排层失效 |
| Trae 401/4014/1001 | `authentication` 分类，需刷新/替换凭据 | 普通 `failed` | 旧账号快照每天 4014 |
| Trae 9004 | 本地请求构造错误（缺 deviceId 直接不发 claim） | `failed` 落盘重复 | 同类噪音 |
| Trae 9095/9074 | 机器级/账号级终态，9074 换设备号有限重试 | 9095→already、9074→unavailable | 方向一致，粒度不同 |
| MiniMax `days[].status` | 只认 1 可领、3 已领 | 同样只认 1/3（0.1.7 才加 2） | 客户端「签到得 400」时 tandem 报「无可领取」 |
| MiniMax claim | 只判 `status_code===0`，不看 `claim_result` | 同 | 一致；重复 claim 幂等 |
| 终态失败 | `retryable` 决定**是否落盘**，落盘即当天不再入队 | `setRecord` 无条件覆盖，只看 `state` | 反复请求/反复通知 |
| 批内退避 | `retries:2` + 递增 sleep；另有 30s→30min 退避尾巴 | 无退避、无次数上限 | 启动瞬间的网络尖峰 |

## 3. 为什么没有提早发现

1. **参考实现的事实分散在 5 个仓库**，且 `connect/` 不进 npm 包、不进 CI。
   我们把「协议事实」抄进 `src/connectors/*/facts.ts` 时抄了路径/参数/成功判据，
   但**没有抄失败分类与终态状态机**（`pi-workbuddy/runner.ts` 的 `expired`、
   `dsh-connect-trae/account-pool-run.ts` 的 `9095/9074`、`variants-*.js` 的 `10001` 三语义）。
2. **测试用的是自造 fixture，不是上游真实响应形状**：
   `status 2`、额度成功无 `code`、冒号版 sqlite key、HTML 401、4014 都是真机上才出现的。
   fixture 与实现「一致地错」，所以 123 项测试全绿也拦不住。
3. **失败链路缺少端到端守护**：现有测试钉住单次 `checkinAccount` 的幂等与 `runPool` 并发，
   没有「第二次启动不再重打/不再重复通知」的跨批次断言。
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
- 新守护测试：终态失败不重打、force 可重试、同因失败只通知一次、总览隐藏未登录平台。

## 5. 仍存在的已知差异（未做，按成本排序）

- WorkBuddy `10001` 三语义与企业号短路：需要真实企业号/国际版凭据实测，暂不硬编。
- Trae 9074 换设备号有限重试、9004 本地短路：需要多设备号凭据实测。
- WorkBuddy 批内退避 / Origin-Referer-UA 头补齐：属抗 WAF 打磨，不影响正确性。
- MiniMax 多账号：参考实现亦无；改成多账号会破坏 generation 同步，**明确不做**（见 README）。

## 6. 0.1.10 实测补充：401 类失败的正确归因

用户反馈 `64f00e` 显示「签到状态查询接口不可用（http 401，可能是网关/WAF 拦截）」，
但该账号今天应该已签到。真机逐项排除：

- 两个基址 × 三条 billing 路径全部 http 401（HTML，APISIX）；
- 参考实现的 `balanced` 完整头集（Origin/Referer/UA/X-Requested-With/X-CodeBuddy-Request/
  Accept-Language）同样 401，排除「头形状/WAF」；
- token JWT 未过期（`exp` 远大于当前），`iss` 与同域成功的 `b7b0ed` 一致，排除「跨域 token」；
- 两个账号 uid/uin 不同，是不同上游账号，排除「同账号被挤掉会话」。

**结论：这是该账号在计费网关侧的凭据失效，需重新登录该账号**，不是实现缺陷。
文案从「可能是网关/WAF 拦截」改为「该账号的登录态已失效，需重新登录」，`retryable:false`
落为当天终态（与参考实现 `expired` 语义一致）。

Trae 侧同类核查：客户端当前登录态的 token 与 vault 里**两个**账号快照都不一致，
即客户端重新登录过，旧快照全部失效（`code 1001` / `4014`）。这是只读镜像模式的固有边界：
客户端切号或重登后必须重新 `import trae`。失败文案追加可执行的重导入提示并标记 terminal，
README「各平台使用说明」补了「快照会过期」一节。
