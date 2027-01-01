# Code Review 结论（2026-12-26）

> **历史审查产物**：以下发现清单是三轮 review 当时的结论，多数已修（见文末修复记录）。当前状态以 `README.md` 与 `package.json` 为准；发布就绪复核见 `docs/RELEASE-REVIEW.md`。

5 个 reviewer 子 agent 从代码缺陷、架构扩展性、文档一致性、测试与发布、测试用例正确性五个角度并行审查；监督方对 BLOCK 级判断做了可复现性核验。

## 总体结论

- 代码缺陷：**BLOCK**（2 个 P0 安全/数据问题 + 多个 P1 并发/串号/白名单绕过）
- 架构：**OK with notes**（A1/A2/A3/E1/E2/C1/C2 应在下一次扩展前处理）
- 文档：**OK with notes**（对外分享前需修 G0-1/G0-2/P0-1/P0-2）
- 发布：**BLOCK**（`private:true` 与发布意图冲突、第三方归属缺失、Node 版本/shebang）
- 测试完备性：**BLOCK**（63 项中约 27–30 项真钉住行为，至少 4 项明确假通过；scheduler / credentials / provider / custom-wire / 三层幂等几乎无覆盖）

---

## P0（必须立即修）

| # | 位置 | 问题 | 后果 | 最小修法 |
| --- | --- | --- | --- | --- |
| P0-1 | `src/core/jsonfile.ts:27` | `copyFileSync` 备份不设 mode，`credentials.json.bak` 是 0644 且含全部 token | 同机其他用户/进程可读明文凭据，违反 §7.1「0600 + 备份」 | 备份后 `chmodSync(bak, 0o600)`，tmp 文件名加 pid+uuid |
| P0-2 | `src/core/jsonfile.ts:29` | tmp 路径固定 `.credentials.json.tmp` / `.state.json.tmp` | 并发写互相 rename/覆盖/ENOENT，数据丢失；是读改写竞态的根因之一 | `join(dir, '.'+basename+'.'+pid+'-'+randomUUID()+'.tmp')`，finally 清理 |

---

## P1 代码缺陷（按影响排序）

| # | 位置 | 问题 | 后果 |
| --- | --- | --- | --- |
| P1-3 | `src/core/state.ts:68-84` | `setRecord`/`setPref` 读改写无锁 | 调度器并发 3 + `message_end` + `setShareRotation` 同时写 `state.json`，丢当日签到记录/池结论/共享开关 |
| P1-4 | `src/core/provider.ts:29,40,114` | `currentCredential` 是 provider 级共享可变状态 | 并发请求 A/B 的 `resolve()`→`prepare()` 交错，custom wire 的 fetch 绑到 B 的凭据而 `authHeaders` 是 A 的 → 401 / 误计费 |
| P1-5 | `index.ts:119` + `credentials.ts:79-86` + `commands.ts:154` | `message_end` 用 `activeAccount()`，实际取号是 `selectCredential()` 打分选号 | 限流/额度结论记到错误账号，换号闭环**反向漂移**；`/tandem pool` 显示也错 |
| P1-6 | `src/core/http.ts:50-73` | 白名单只校验首个 URL，`fetch` 默认 `redirect:"follow"` | 白名单服务端 302 到外域时，自定义头（`X-Refresh-Token`/`x-ide-token`）被带过去 |
| P1-7 | `src/core/checkin.ts:29-40` | 幂等第 1 层是 check-then-act | CLI 与扩展同日运行 / 批次重叠时重复 claim；叠加 P1-3 会把成功记录覆盖成 failed |
| P1-8 | `src/core/secrets.ts:7-11` | scrub 漏 `Cloud-IDE-JWT`、键名规则要求 1–4 分隔符 | 裸 token / JSON 引号包裹的值可能经 `autoCheckinFailureLine`、`commandFailed`、`failureMessage` 进通知与会话记录 |
| P1-9 | `src/core/scheduler.ts:51-61` | abort 监听捕获 `this.controller` 字段而非当次局部 controller | `/reload` 旧 signal abort 会取消**新世代**批次，今日签到被跳过 |
| P1-10 | `src/core/scheduler.ts:38-40,53,120-158` | `run`/`whenIdle` 与 `state.running` 竞态；`stop()` 不 await 在途批 | `whenIdle()` 语义失真，旧批仍可写 `state.json` |
| P1-11 | `src/core/provider.ts:38-60` | custom 档 `currentCredential===undefined` 时保留 `...options.fetch`，且 `CustomWire.rewritePayload` 是生产路径永不调用的死成员 | 请求绕过 `createTraeFetch` 以 OpenAI 形状直连网关；契约与实现不一致 |
| P1-12 | `workbuddy/wire.ts:308-325` | 自定义 fetch 抛异常；`failureMessage` 里嵌上游 body 前 240 字符未脱敏 | 违反「connector 不抛」；错误体回显 token 进会话记录 |
| P1-13 | `trae/wire.ts:155-215` + `sse.ts:163-176` | 空流被伪装成成功的空回复；坏帧收敛不一致 | 与 WorkBuddy「空流明确报错」口径相反；§12 要求的空响应/畸形流测试缺失 |
| P1-14 | `trae/wire.ts:190` | catch 未含 `AbortSignal.timeout` 的 aborted 判断；300s `CHAT_TIMEOUT_MS` 被 `prepare` 的 120s `timeoutMs` 抢先 | 超时误报成网关不可达；Trae 300s 上限实际不生效 |
| P1-15 | `trae/catalog.ts:8` | `node:sqlite` 顶层静态 import，Node <22.13/23.4 或需 flag | `registry.ts` 静态导入链让**整个扩展与 CLI** 在旧 Node 上加载失败；`engines >=22.6` 不够 |
| P1-16 | `bin/tandem.mjs:1` + `package.json bin` | npm 生成的 Windows shim 忽略 `env -S` shebang 参数 | Node 22.6–22.17 上 `tandem` 命令跑不起来；`test:cli` 显式带 flag 掩盖了问题 |
| P1-17 | `index.ts:41-45` | `readConfig.bool()` 只接受 boolean，环境变量恒为 string | `TANDEM_CHECKIN_AUTO=false` 等 3 个环境变量**全部无效**，但文档宣传可用 |
| P1-18 | `workbuddy/oauth.ts:31` + `workbuddy/index.ts:29-31` | `ctx.signal` 未透传到 `pollLogin`/`requestJson`；取消最长滞后 2s | 会话作废后仍有最多 20s 在途 token 请求 |
| P1-19 | `minimax/refresh.ts:93` | `mirrorAuthState` 吞异常，且 `writeJsonAtomic` 把客户端 `auth-state.json` 改成 0600 | 状态文件写失败时 tandem 报「续期成功」而客户端判「未登录」 |
| P1-20 | `provider.ts:131-143` | 恢复 `context.stored` 时未跑 `toModel`/未校验 `baseUrl`；`throw new Error(result.reason)` 未脱敏 | 其他同 id 扩展写的目录可能带上别人的代理地址配上我们的凭据 |

## P2 代码（择要）

- `catalog-cache.ts:20-25` `isEntry` 只验 4 字段，缺 `cost` 会让 `calculateCost` 抛 TypeError
- `commands.ts:214-224` Windows `cmd /c start "" url` 对含 cmd 元字符的 URL 有注入面（白名单只校验 hostname）
- `index.ts:67-73` 启动 `syncCatalog` 的 8s 上限不覆盖 `activeCredential` 续期（最坏 50s+ 阻塞启动）
- `checkin.ts:27-33` `replay()` 的 failed 分支是死代码；`scheduler.whenIdle()` 在 `stop()` 后仍返回旧 `run`
- `workbuddy/at-rest.ts:8-10` 注释仍称「spawn App 留到后续阶段」，与已落地实现矛盾

---

## 架构 / 扩展性要点

| # | 问题 |
| --- | --- |
| A1 | vault 的 `active` 单槽位指针 vs failover 打分选号是**两套互相覆盖的活跃账号真相**；`/tandem use` 后 UI 标 B、请求用 A、`message_end` 记到 B |
| A2 | 「当前模型优先」在生产路径被架空：`poolMembers()` 给同平台每个账号填**同一份平台级目录快照**，`MODEL_MATCH_BONUS` 要么全员加要么全员不加；`pool.model` 还是全局单值不按平台分 |
| A3 | 出站域名白名单不是唯一出口：delegate 档（WorkBuddy/MiniMax）的 `wire.fetch` 直接注入 pi-ai，未过 `hostAllowed`；`extra.domain` 来自外部客户端文件 |
| A4 | 偏好 / 运行态 / 签到幂等记录三类生命周期不同的数据挤在 `state.prefs`，`pool.outcomes` 无过期清理，三处硬编码 key |
| A5 | §9「启动零网络」与 `index.ts` async 工厂启动期联网拉目录矛盾（§16 已记偏差但 §9 未同步） |
| E1 | 新增第 4 个平台要动 `registry.ts`、接线层业务码正则、UI 对 workbuddy 的直接 import、CLI 另一套 doctor/status；违反「内核零改动」与分层 |
| E2 | `CustomWire` 隐含「OpenAI SSE 可表达」；§4 承诺的 `core/wire/sse.ts` 不存在，SSE 解析分散在 Trae/WorkBuddy |
| E3 | Trae 换 agent-v3 端点需改整个请求管线 + 事件表 + HOSTS（但不会推翻 `CustomWire` 契约本身） |
| E4 | §4 架构树大量文件缺席（`thinking.ts`/`usage.ts`/`platform/`），档位与额度归一分散在三个 connector |
| C1 | `format.ts` **不是唯一文案源**：scheduler 内核拼中文、commands 多处字面量、connector 的登录进度文案、bin 的 help；`scrub` 未覆盖所有出口；`shareCommand` 未判 `ctx.hasUI` |
| C2 | §12 承诺的「契约测试套件 + fixtures + 负向对照」未落地，见下方测试结论 |
| C3 | §5.1 契约文本（`DiscoveredAccount[]`、`capabilities.probe` 等）与 `types.ts` 的 `Result`/新成员漂移；「全部不抛」无内核兜底 |

---

## 文档一致性要点

| # | 问题 |
| --- | --- |
| P0-1 | D7 与 §8 仍写 `pi -p "/tandem checkin --all"`（实测不执行斜杠命令），§16 却称「已据此修正」；§8 还写不存在的 `bin/tandem-checkin.mjs` |
| P0-2 | `DESIGN.md:9`「状态：设计稿，尚未实现」+ 指向已删 §14 的锚点 + 「事实来自 connect/ 下五个仓库」 |
| P1-3 | README 标题漏 P4；§13 P0 行漏「已完成」 |
| P1-4 | §10.1 承诺不存在的 `/tandem config`、§10.3 承诺额外开关键、login 描述含 PAT/设备码；README/§10.1 缺 `/tandem status` |
| P1-6 | §5 契约与 `types.ts` 漂移；§5.3 残留「双层 SSE / statusCodeValue」Qoder 描述 |
| P1-7 | §6.1 写 `createProvider()`、`getDefaultModelId`/`filterModels`、§9 写 TTL 缓存 / mtime 懒发现，实现均无 |
| P1-8 | §1 目标（scrypt 加密、Windows ACL、`ctx.ui.custom()` 面板、`connect ✓3/4`）与实际落地冲突且 §16 未记录 |
| P1-9 | §4 架构树与 §11「在 connectors/index.ts 注册一行」大面积过时（实际 `src/core/registry.ts`） |
| G0-1 | **tsconfig.json 的用户名/Pi 版本绝对路径**在 clean checkout 上 `npm run typecheck` 必失败；README 零说明，`.gitignore` 的 local 配置未接线 |
| G0-2 | 发布包 `files` 不含 `docs/`，但 README 链接 `docs/DESIGN.md`、§10.5 被 README 引用 |
| G1 | 缺 Node 版本要求、`PI_CODING_AGENT_DIR` / 状态目录说明、首次上手 Quick start（`--list-modes` 空列表是预期行为需说明）、两种长期加载方式关系 |

---

## 测试用例正确性（本次重点）

**总体**：63 项中约 **27–30 项真钉住行为不变量**；13 项是纯文案 goldens（合法规格）、约 8 项常量/实现细节回显、**至少 4 项明确假通过**。

### 4 个明确假通过

| 位置 | 问题 |
| --- | --- |
| `p4.test.mjs:118-141` | 造了「今日已有结论的账号」走 `tasks.length===0` 早退，`try/finally`/`report()`/generation 全没执行。**删掉整个 finally 块测试照样过** —— 刚修的状态栏回归没有保护 |
| `trae.test.mjs:98-107` | 标题「DeviceProof 签名（换行分隔符 + P-256）」，只断 Signature 是字符串。**把 `"\n"` 改成 `" "` 测试仍全绿** |
| `trae.test.mjs:39-50` | `if (!result.ok) return` 无客户端时 0 断言通过；且断言 `appVersionCode===20261124` 是实现常量回显 |
| `trae.test.mjs:88-96` | `if (doc===undefined) return`，写死本机 uid 与模型数 `>10`；无客户端时空跑，形状不同则硬 fail |

### 弱断言 / 被掩盖的规则

- `core.test.mjs:70-80` scrub 用例里 `Bearer`/`mmoat_`/JWT 三种规则互相掩盖，**删掉整条 `(?:dt|pt|mmoat|sk|pk)-` 规则仍全绿**
- `core.test.mjs:82-93` 北京时区没被钉住（UTC 实现也能过）
- `core.test.mjs:145-160` `maxRunning<=3` 无法区分并发 3 与串行 1
- `minimax.test.mjs:60-69` 标题「不发网络请求」但无 `fetch` 打桩/计数
- `trae.test.mjs:17-37` byteCrypto 完整性校验分支未执行（把摘要比较改成 `true` 仍绿）
- `workbuddy.test.mjs:193-196` 冗余断言；`:204-205` 把「三头同值」实现细节当不变量；`:239-243` 断言序列化字符串格式
- `p4.test.mjs:65-75` CLI 只断 4 个 regex，无退出码/幂等/失败路径

### 环境依赖 / 隔离

- **跨文件污染未发现**：每文件独立 `mkdtempSync` 前缀 + `node --test` 进程隔离 + `paths.ts` 惰性读 env；MiniMax fixtures 已重定向到临时目录
- 但 `format.test.mjs` / `workbuddy.test.mjs` 未设 `PI_CODING_AGENT_DIR`（当前只调纯函数，新增用例有风险）
- `p4.test.mjs:65-75` CLI 子进程继承全部环境变量，CI 上可能分叉

### 高风险未覆盖（按风险排序）

1. **scheduler** 取消 / 旧世代 / `finally` 状态栏 / `start`/`stop` timer / `whenIdle`
2. **credentials.refresh** 锁内重读 + 单飞 + 失败保留旧凭据（防 refresh token 整族吊销的防线）
3. **checkin 三层幂等** failed 重试 + 第 2/3 层（不发 claim、业务码映射）
4. **provider.refreshModels** 的 `publish`/`update`/`allowNetwork`/无账号早退/失败保留上一份（**全文零测试**）
5. **custom wire** 4011→429 分类、首事件错误→502、白名单拒绝（`createTraeFetch` 零覆盖）
6. **secrets.scrub** 每条规则各自独立用例；**http 白名单** URL 混淆与重定向对照
7. **CLI** 退出码 1/2、幂等、失败路径
8. `normalizeSse` 多活跃调用分片/单帧 >1MB/UTF-8 跨 chunk；`createSseReader` 边界；`cooledOutcome` 冷却边界

### 发布配置

| # | 问题 |
| --- | --- |
| P1 | `package.json:3` `"private": true` 与 README/DESIGN 的「发布为 npm 包」冲突（`npm publish` 必 EPRIVATE）；缺 `"license": "MIT"` |
| P1 | 根目录 `LICENSE` 只有 pi-tandem 署名，但 `trae/facts.ts` 的常量表、`workbuddy/at-rest.ts` 的 AAD/framing 派生自第三方 MIT 代码；发布包含移植代码却无归属声明（缺 `NOTICE`） |
| P1 | `engines >=22.6` 与 `bin` shebang / npm shim / `node --test test/` 加载 `.ts` 不兼容（22.6–22.17 需显式 flag） |
| P1 | `npm test` 未带 `--experimental-strip-types`（`test:cli` 带了） |
| P2 | `.gitignore` 未忽略 `.pi/`、`*.bak`/`*.tmp`/`*.log`/`*.tgz`、`connect/**/.git/` |
| P2 | `files` 不含 `docs/`，发布后 README 链接与「test/ 63 项」目录说明指向不存在文件 |

---

## 建议修复顺序

1. **P0 + P1 安全/并发**（jsonfile 备份权限与 tmp 碰撞 → state 加锁 → provider 串号 → message_end 记错账号 → 重定向白名单 → 环境变量 bool）
2. **测试补 4 个假通过 + 5 个高风险未覆盖**（尤其 scheduler / credentials / provider / custom-wire）
3. **文档 P0 矛盾**（D7/§8 无头入口、DESIGN 头部状态与悬空 §14 引用）+ §5/§6/§9/§4 契约同步
4. **发布阻塞**（private / NOTICE / Node 版本 / tsconfig 可移植性 / files 加 docs）
5. **架构结构性项**（A1 统一活跃账号真源、A2 按账号目录与按平台模型、A3 内核级白名单、E1 分层、C1 文案归拢）

> 本报告为 review 产物，**未修改任何文件**。BLOCK 级判断已由监督方对 P0-1（备份 0644）、P1-4（共享 `currentCredential`）、P1-5（`activeAccount` vs `selectCredential`）、P1-17（bool 只接受 boolean）做静态复现确认；串号类结论仍需并发请求实测最终定级。

---

## 修复记录（首轮）

已修（按报告编号）：

| 编号 | 修法 |
| --- | --- |
| P0-1 / P0-2 | `jsonfile.ts`：备份改 `writeFileSync(...,{mode:0o600})` + `chmodSync`；tmp 名加 `pid-uuid`，`finally` 清理 |
| P1-3 | `state.ts`：`setRecord`/`setPref` 走 `withFileLockSync(lockPath("state"))` 锁内重读；`lock.ts` 新增同步版 |
| P1-4 / P1-5 / A1 | `provider.ts`：改用 `credentialsByKey`（每次 resolve 登记唯一 key，`prepare` 从 `options.apiKey` 反查），删除共享 `currentCredential`；新增 `resolvedAccountId()` 供 `message_end`；`selectCredential` 改为**仅在活跃账号有失败结论时换号**并回写 `setActive`，正常请求尊重 `/tandem use`；`currentModelId` 按平台存 |
| P1-6 | `http.ts`：`redirect:"manual"` + 3xx 明确拒绝 |
| P1-7 | `checkin.ts`：读判定→claim→写记录全程 `withFileLock`，锁内重读 |
| P1-8 | `secrets.ts`：补 `Cloud-IDE-JWT`、`mmoat_`、键名规则放宽到 1–8 分隔符并保留分隔符、base64url 兜底 |
| P1-9 | `scheduler.ts`：abort 监听绑当次局部 controller |
| P1-13 / P2-17 | `trae/sse.ts` 空流/全坏帧返回明确错误；`catalog-cache.ts` `isEntry` 补齐 `input`/`reasoning`/`cost` 校验 |
| P1-17 | `index.ts` `bool()` 接受 `"1"/"true"/"on"` 等字符串 |
| P1-16 / 发布阻塞 | `package.json`：删 `private`、加 `license`/`NOTICE`/`docs`、`engines>=22.18`、`test` 带 flag；`bin` shebang 改 `#!/usr/bin/env node`，`tandem.cmd` 同步 |
| 文档 P0-1 / P0-2 | D7 与 §8 改成独立 CLI；DESIGN 头部改为「已实现」并删 §14 悬空引用 |
| 4 个假通过 | `p4.test.mjs` scheduler 改为真有 pending 任务的批次 + 取消/旧世代；`trae.test.mjs` 用自建 `storage.json`/`vscdb` fixture（新增 `TRAE_STORAGE_DIR` 覆盖）、DeviceProof 用 `createVerify` 验签且负向断言空格分隔失败、byteCrypto 补完整性校验翻转字节 |
| 高风险覆盖 | 新增 `credentials.test.mjs`（6 项：单飞/锁内重读/失败保留/失败才换号/按平台模型/快照校验）、`wire.test.mjs`（4 项：4011→429/白名单/空流/坏 body）、`provider.check.mjs`（7 项契约自检，经 `npm run test:provider`）；`core.test.mjs` 补北京时区/并发上限/scrub 各规则独立/URL 混淆 |

**当前状态**：类型检查 0 错误；`node --test` **78 项**全过；provider 契约自检 7 项通过；`pi -e .` 冒烟正常；`npm pack --dry-run` 52 文件（含 docs/NOTICE）。

**第二轮已处理**：P1-10（`runs` 集合 + `whenIdle` 等全部在途批）、P1-11（`CustomWire.rewritePayload` 改可选、custom 档显式 `fetch`）、P1-12（workbuddy fetch 不抛 + `failureMessage` 脱敏）、P1-14（超时分类 504 + custom 档 300s）、P1-15（`node:sqlite` 改动态 import）、P1-18（oauth signal 全链路透传 + 可取消等待）、P1-19（`mirrorAuthState` 返回 boolean 并让续期失败）、P1-20（stored 恢复校验 `baseUrl` 白名单 + 抛错脱敏）、P2-19（`rundll32` 替代 `cmd /c start`）、P2-16（at-rest 注释）、P2-17（死代码）、A3（内核级 baseUrl 白名单兜底）、C1（通知组装归拢 format + `shareCommand` 判 `hasUI`）、§5/§6/§9/§4/§10.1/§10.3 契约文本同步、G1-5/6 上手流程与加载方式、P2-10/11/13/14 措辞。

**剩余（结构性，建议下次扩展前处理）**：A4 state 分区与 key 重复；E1 分层（UI 对 workbuddy 直接 import、业务码正则在接线层、CLI 另一套 doctor）；E2 `core/wire/` SSE 工具未抽出；C1 剩余散落文案（connector 登录进度、打分原因、bin help）；`provider.check.mjs` 需宿主 alias 故不作为 `node --test` 的一部分；G0-1 `tsconfig.json` 绝对路径按发布约定提交时再处理。

**当前状态**：类型检查 0 错误；`node --test` **80 项**全过；provider 契约自检 7 项通过；`pi -e .` 冒烟正常；`npm pack --dry-run` 含 docs/NOTICE。

## 0.1.5 多视角评审（状态栏 + 倍率 + 命令边界）

四个独立 reviewer 并行评审：bugs-status（状态栏正确性与六个既有 bug 回归）、
tests-commands（测试有效性、命令组合矩阵）、release-docs（文档/发布一致性）、
perf-arch（架构/性能/安全）。**不重复已修项**，本轮按发现落地的最小修复：

| 角度 | 主要发现 | 落地 |
| --- | --- | --- |
| release-docs | `dist/` 未随源码编译（CLI 拿旧内核）、CHANGELOG/版本号未补、DESIGN 旧测试数 | `npm run build` 提交编译产物、0.1.5 + CHANGELOG、文档数字统一 |
| tests-commands | 命令测试依赖本机客户端状态、`import trae`/`import minimax` 断言可空转通过、假断言死变量、能力矩阵自己算一份 | 用 `withDiscover()` 注入确定凭据后精确断言账号集合与 active 指针；`capabilities.login` 与 `login()` 同源；补 `use` 前缀/标签、`logout` 精确 id、`checkin nope` 语义 |
| perf-arch | Trae `features` 可能是 JSON 字符串、MiniMax 每次 catalog 放大请求且不校验业务码、format 反向依赖 ui | 兼容两种 `features` 形态；`businessOk` 判据 + 5 分钟缓存 + inflight 去重；`formatMultiplier` 下沉 `core/fields.ts` |
| bugs-status | 账号池自动换号后状态栏不刷新（发布前必修 P1）、shutdown 不复位信息态、空串 setStatus 留空行 | `message_end` 检测 active 指针变化后 `refreshStatus()`；`stop()` 复位 model/info 并让在途积分失效；`""` 映射为 `undefined` |

另修：积分明细缺字段时不再折算成 0（未知≠0），`checkin` 未知平台明确报错，
`refreshStatus()` 移到 `syncCatalog()` 之后，Trae 倍率与默认档位 label 语义写入 README。
最终 **115 项测试**通过、typecheck 0 错误、`npm pack --dry-run` 105 个文件（含新 `dist/connectors/minimax/multiplier.js`）。

## 0.1.6 实机反馈复盘

用户截图反馈：Trae 模型从 `/model` 消失并报 `Could not refresh trae; showing cached models.`，
以及状态栏多个账号显示「积分 读不到」。逐一按真实数据核查：

1. `state.vscdb` 里同时有 `<旧 uid>_...`（下划线，旧 uid）、
   `<旧 uid>:...` 与 `<当前 uid>:...`（冒号，当前 uid）。
   之前 active 账号是旧 uid 所以能读到下划线版；切到新账号后只剩冒号版 → catalog 失败 →
   `refreshModels` 抛错。修：当前 uid 的两种精确 key 都试，不退化成 LIKE。
2. 额度接口成功响应**没有 code 字段**（只有 `usage_summary`），旧 `businessCode() !== 0` 判据
   把它误判成失败（code -1）。修：按 `usage_summary` 判成功，http 401 才给原因。
3. 另外两个「读不到」是真实上游 401（WorkBuddy 个人账号计费接口、Trae 旧账号凭证），
   参考实现同样降级为 `creditsUnavailable`；按「未知≠0」显示「积分 读不到」符合设计，不是缺陷。

同时把 `refreshModels` 的 catalog 失败改为「保留上一份目录、不抛」，避免单账号接口异常
让整个 provider 被 Pi 标成刷新失败。118 项测试通过。

## 0.1.7 启动性能与签到实测复盘

用户反馈启动变慢、希望签到异步，以及 MiniMax 客户端还有「签到得 400」但 tandem 报
「当前没有可领取的签到」。实测结论：

- 签到本来就不阻塞：`session_start` 的 `start()` 不 await，2 个待签账号并发共 872ms。
  真正阻塞的是工厂里的 `await Promise.allSettled(syncCatalog)`，实测 627ms
  （trae 39ms / minimax 488ms / workbuddy 626ms，并发取最慢）。Pi 会 await async 工厂，
  所以改为 `void` 后台刷新；provider 已由自有快照即时填充模型，不损失启动可用性。
- MiniMax `/signin/status` 今日返回 `{day_no:2,status:2,is_today:true}`，客户端按钮正是
  对应 status 2；参考实现只认 1/3 同样漏判。实测 `POST /signin/claim` 领到 +400 后变 3，
  重复 claim 是幂等成功（同一天不再给）。status 2 归入 claimable。
- 本地记录把误判的 `unavailable` 当终态 replay，导致手动 `/tandem checkin` 也不重试。
  修为仅 claimed/already 是终态；自动签到的 pendingTasks 仍跳过 unavailable。
- 警告里的「计费接口不可用（http 401）」其实是签到状态查询走了同一计费网关的通用文案，
  按调用场景区分后不再误导。

121 项测试通过、typecheck 0 错误。

## 0.1.11 多视角评审（含 connect 实现差异 + 官方/社区网络调研）

五个并行子代理：protocol-diff（对照 connect/ 下 5 个参考实现）、correctness、tests-release、
web-official（Pi 官方文档 + 1.11/1.12 npm tarball）、web-community（12 个公开签到仓库 clone）。

按发现落地：
- 官方：`refreshModels` 联网阶段由交互式启动后台触发（15s、generation 检查），
  工厂里再 syncCatalog 是重复劳动且争同一个 publish generation → 删除，收敛到单一入口。
- 参考实现已解决、我们缺的：WorkBuddy 10001 三语义与企业号短路；Trae
  `did_checked_in` 是设备级不能挡账号 claim、缺 deviceId 本地短路；
  收敛为 §5 开放项：401 前先续期一次、机器级 9095/9074、逐账号批内退避、mirror 续期死代码。
- 测试守护补强（删掉实现分支测试仍绿的 5 处）、掩码显示名含空格还原、`configBool` 抽 core、
  DESIGN 文案漂移、发布 docs 里的本机路径与账号指纹泛化。
- 社区一手佐证：`status 2=可领`、额度成功无 code 的同一个 `optInt("code",-1)` bug、
  1406010011、generation 同步/单次轮换 token；并记录 9004/9074/9095/额度口径的社区冲突与
  HTML 401 归因反例，不硬编。

详见 `docs/PROTOCOL-AUDIT.md` §2（已修/仍缺/有意不做）、§7（官方依据）、§8（社区佐证）。
131 项测试通过、typecheck 0 错误。

## 0.1.13/0.1.14 发布前评审（企业账号 + 成长中心）

三个 reviewer（企业账号覆盖/无封号风险、测试与发布一致性、文档）并行评审，结论均
**OK with notes**，代跑 `npm test` 144/144、`typecheck` 0、`build` 前后 `git status` 为空、
`pack --dry-run` 107 文件。

发布前按发现补齐：CLI status 企业账号守护用例（原先删掉分支仍全绿）、
补签卡分支与 unlocked/扁平档位兑换的真断言、非 JSON 200 与请求头断言、
`growthCall` 的 `answer.json` 判定与 UA/身份头、扁平 `tier_X_status` 兼容、
`checkinStateText("enterprise")` 文案改为「企业账号（不参与签到）」并在 README 记录
「enterpriseId 为保守过滤、个人号带陈旧值需重新导入」的取舍与 dsh-connect-workbuddy 反证。
详见 `docs/PROTOCOL-AUDIT.md` §9。

## 0.1.18 发布前评审（120s 聊天超时）

会话 `2026-12-30T23-11-40-299Z` 实测：4 次 `The operation was aborted due to timeout`
的 `durationMs` = 120031/120032/120028，全部 `workbuddy/minimax-m4`；3 次失败 write 的
toolCall 参数只有半截 `content`（无 `path`）、无 toolResult，35 次成功 write 全部
`isError=false`。判定为**模型请求级 120s 超时**，超大内容是诱因（该 provider 成功请求
可达 119s/18K output tokens），不是 write 工具或签到/状态栏扩展的问题。

修复：`core/timeout.ts` 统一 `chatTimeoutMs()`（默认 600s 对齐官方 SDK 10 分钟），
pi-ai `timeoutMs` 与 WorkBuddy/Trae 自定义 wire 的 `AbortSignal.timeout` 共用；
`prepare()` 取宿主值与我们的较大者，避免宿主默认 300s 压回。

两路评审（超时正确性、发布一致性）结论 OK with notes / 发布项 BLOCK，按发现补齐：
README 补配置项与 `httpIdleTimeoutMs` 说明、DESIGN 超时常量/测试数同步、
未跟踪的 `src/core/timeout.ts` 与 `test/core.test.mjs` 改动纳入提交、
版本/CHANGELOG 统一。153 项测试通过、typecheck 0 错误、build/pack 109 文件、CLI 正常。

## 0.1.20 发布前评审

两路独立评审：发布一致性 OK with notes；正确性评审 **BLOCK**，指出无条件广告 1M
与参考实现 `useMaximumContextWindow`（默认 false）、客户端「用量较高」徽标相反，
且 tandem 请求侧无档位信号，可能把超档 prompt 送出并默认进入更贵档。
按 P1 修正为默认关闭的开关（`tandem.minimaxMaximumContext` /
`TANDEM_MINIMAX_MAX_CONTEXT`），并修掉 P2：`contextMax` 200K 地板、超大数字 Infinity、
`map(toEntry)` 位置参数陷阱、文档因果断言与计费代价、测试覆盖（默认档/开关/
fetchCatalog 接缝/小窗口/超大数字/FALLBACK 最宽档）。CHANGELOG 与 DESIGN §18 改写为
「可选开关」口径，README 补配置项。162 项测试、typecheck 0、build/pack 109 文件、
provider 契约 10 项、CLI 正常。
