# pi-tandem

把本机其他 AI 客户端已登录的账号桥接进 Pi：统一凭据管理、每日自动签到、在 Pi 里直接用这些平台的模型会话。

## 安装

需要 **Node ≥ 22.18** 与已安装的 Pi。

```bash
pi install npm:@ysjcqs/pi-tandem
```

安装后在 Pi 会话里执行 `/tandem import workbuddy`（或 `/tandem login workbuddy`）。**只为自有 vault 里有账号的平台注册 provider**，导入/登录成功后 provider 与目录立即生效，可用 `/model` 选择该平台的模型会话。

升级 / 卸载：

```bash
pi update --extension npm:@ysjcqs/pi-tandem
pi remove npm:@ysjcqs/pi-tandem
```

依次为：升级单个包、卸载。

无头 CLI（签到 / 状态 / 体检）会随 npm 包一起装好：

```bash
tandem status
tandem checkin --all
```

`checkin --all` 可挂到 Windows 任务计划 / cron。

> `pi install npm:@ysjcqs/pi-tandem` 由 Pi 管理安装目录；`npm i -g @ysjcqs/pi-tandem` 只会装 CLI，不会把扩展注册到 Pi。两者用途不同，按需选择。

## 各平台使用说明

平台 id：`workbuddy`（国内）、`workbuddy-global`（国际）、`minimax-code`（可简写 `minimax`）、`trae`。
**只有 WorkBuddy 支持平台内扫码登录**；MiniMax Code 与 Trae CN 只能从本机客户端只读导入登录态。

| 平台 | 加账号的方式 | 多账号 | 共享轮换 | 模型倍率 label |
| --- | --- | --- | --- | --- |
| WorkBuddy（国内 / 国际） | `/tandem login <id>` 扫码、`/tandem import <id>` 桌面端导入、`/tandem key workbuddy` 提取 at-rest 密钥 | ✅ | — | `×1.38`，来自 `/v3/config` 的 `credits` |
| MiniMax Code | 仅 `/tandem import minimax` | ❌（单账号，重导入替换旧槽位） | ✅ `/tandem share minimax on`（需同意） | 套餐接口返回倍率字段才标，否则不标 |
| Trae CN | 仅 `/tandem import trae` | ✅（客户端只保留一个登录态，但 tandem vault 可存多个） | — | `×0.11` 等，来自客户端 `state.vscdb` 的 `features.consumption_rate` |

### WorkBuddy（国内 / 国际）

三种入口，按本机情况选：

```bash
/tandem login workbuddy
/tandem login workbuddy-global
/tandem import workbuddy
/tandem key workbuddy
```

- `login`：浏览器/扫码 OAuth。登录链接先过域名白名单再打开；成功后自动拉目录、注册 provider。
  资料优先读 `GET /v2/plugin/account`，旧 `/v2/plugin/login/account` 作回退，两端点都空时从 token 的 JWT 声明取身份。
- `import`：只读桌面端凭据文件导入已有账号；多账号并存，用 `/tandem use workbuddy [account]` 切换。
  凭据文件被加密时，导入会自动尝试一次 at-rest 密钥提取；仍失败就明确报「已加密、缺密钥」。
- `key`：只从桌面端主程序提取 at-rest 密钥并写入自有目录（0600），也可设 `WORKBUDDY_AT_REST_KEY`
  或 `WORKBUDDY_APP_EXECUTABLE` 指定可执行文件。密钥本身不产生账号，提取完再 `import` 或 `login`。
- **企业账号**（凭据带 `enterpriseId`）：不发起每日签到，也不计入签到数量（状态栏、`/tandem status`
  里的签到进度都不包含它），总览里标注「企业账号（不参与签到）」；积分查询走企业版接口。
  这是按上游凭据里的企业标识做的保守过滤：若某个个人账号的凭据带了陈旧/上游分配的
  `enterpriseId`，需要先重新 `import` / `login` 刷新该字段才会恢复签到。

国内与国际是两个独立平台 id、独立账号槽位；扫码登录会校验账号所属区域，登错入口会明确拒绝。

#### 成长中心（仅国内个人账号）

```bash
/tandem growth workbuddy status    # 只读盘点：任务树、能量、连登、猫猫旅行
/tandem growth workbuddy tasks     # 领取已满足条件的任务奖励
/tandem growth workbuddy streak    # 连登：补签 / 档位兑换 / 抽奖
/tandem growth workbuddy travel    # 猫猫旅行：领养 / 派出 / 到达领奖
```

- 成长中心是**个人账号专属**体系：企业账号（凭据带 `enterpriseId`）与国际版账号不参与，
  命令里会直接跳过并提示。
- `tasks` 只领取**已完成**的任务奖励，**不会伪造行为数据去点亮未完成的任务**（那类作弊有封号风险，
  刻意不做）；未完成/未解锁的任务会如实标记跳过。

### MiniMax Code

```bash
/tandem import minimax
/tandem share minimax on
/tandem share minimax off
```

- **只能 import**：客户端的明文凭据文件 + `~/.minimax/config.yaml` 模型目录，都只读；没有平台内登录入口，
  `/tandem login minimax` 会明确提示不支持。
- **单账号平台**：客户端 `auth.json` 的 `records` 只认第一条、只有一份全局 `auth-state.json`
  generation 和单次轮换的 refresh token；多账号并存会让共享轮换互相顶掉客户端 token（最坏吊销整族凭据）。
  所以 `import` 会替换旧槽位，避免留下永远用不上的旧账号。想在多个 MiniMax 账号间切换，需要客户端重新登录后再次 `import`。
- 默认是 `mirror`（只读镜像，绝不自行续期）。第一次导入会询问是否开启 `shared-rotation`；
  同意后与客户端共享轮换，Pi 可独立续期与自动签到。`share on` 需 UI 确认，`share off` 随时可关。
- 目录里的倍率 label 只在 `commerce/get_membership_info` 返回倍率字段时标注；接口不返回就不标，绝不硬编营销页的倍数。
- **签到由官方客户端完成**：tandem 只读取 `/signin/status` 如实显示「今日可领 / 已领」，不代发
  `/signin/claim`（实测代领会发另一路积分却不推进官方 7 天签到面板，反复主动签到会重复领奖）。
  要领取每日签到，请在 MiniMax Code 里点击签到；在官方完成之前，
  `/tandem status` 会显示「官方客户端待领」，状态栏的签到计数也不会把它算作已完成。
  `/tandem checkin` 与自动签到对 MiniMax 只做这一次只读状态查询。

### Trae CN

```bash
/tandem import trae
/tandem use trae
```

- **只能 import**：从客户端 `storage.json` / `state.vscdb` 只读解密登录态（含 DeviceProof 密钥对续期）；
  `/tandem login trae` 会明确提示不支持平台内登录。
- 客户端自己只有一个登录态，但 tandem 的 vault 可以保存多个账号：每次 `import` 读取当前客户端登录的账号，
  **不会清掉已有账号**；要加第二个账号，先在 Trae 客户端切换账号，再执行一次 `import trae`。
  用 `/tandem use trae [account]` 在已导入的账号间切换。
- 模型倍率 label 读客户端现役模型表的 `features.consumption_rate.data.rate`（折后倍率，`features` 为对象或内嵌 JSON 字符串都兼容），缺失则不标、保留默认思考档位 label。
- `TRAE_STORAGE_DIR` 可覆盖客户端数据目录。续期结果只写 tandem 自有 vault，不改客户端文件。
- 签到积分只按上游的基础 `credits` 记账与显示；`extra_credits` 是上游运营配置的可选额外奖励，
  条件由上游决定，tandem 不推断、不计入也不显示（避免把不满足条件的奖励算进来）。
- **快照会过期**：vault 里存的是某次客户端登录时的 token 快照。客户端切换账号**或重新登录**后，
  旧快照就会失效（`code 1001` / `4014` / http 401，签到与额度接口都拒）。此时需在客户端登录对应账号，
  再执行一次 `import trae` 刷新该槽位；这类失败会被记为当天终态，不会每次启动重复报警。

### 命令组合边界

- `login <platform>` 只接受 WorkBuddy 系；`import <platform>` 要求平台声明 `discover`（目前四个平台都支持）。
- `key` 只接受 `workbuddy` / `workbuddy-global`；`share <platform> on|off` 只接受 `minimax-code`。
- `use <platform>` 没给账号参数且有 UI 时弹选择器；`use` / `logout` 的账号参数都用 status 里显示的前 6 位（也支持完整 id 与标签），补全会直接列出候选；多个账号匹配同一前缀时不猜、明确报错。
- `checkin --all` 与无参等价；`models <platform>` 需要该平台已有账号。

## 命令

| 命令 | 作用 |
| --- | --- |
| `/tandem` | 平台总览：账号、今日签到状态 |
| `/tandem login <platform>` | 平台内登录（扫码），成功后自动拉目录 |
| `/tandem import <platform>` | 从本机客户端导入登录态（只读） |
| `/tandem use <platform> [account]` | 切换活跃账号 |
| `/tandem checkin [platform]` | 手动签到（`--all` 全部平台） |
| `/tandem models <platform>` | 模型、倍率、思考档位、窗口 |
| `/tandem doctor` | 逐平台体检：能力、凭据模式、续期状态、白名单 |
| `/tandem share <platform> <on\|off>` | 开关共享 token 轮换（需确认） |
| `/tandem key workbuddy` | 从 WorkBuddy 桌面端提取 at-rest 密钥 |
| `/tandem status` | 平台总览（同 `/tandem` 无参数） |
| `/tandem pool` | 账号池换号状态（打分与结论） |
| `/tandem logout <platform> [account]` | 从 tandem 移除账号（不动其他客户端） |
| `/tandem growth <platform> [action]` | 成长中心：任务领取 / 连登 / 猫猫旅行（仅国内个人账号） |

无头签到（给 Windows 任务计划 / cron 用）。纯 `pi -p` 模式**不执行**斜杠命令，所以用独立 CLI：

```bash
tandem checkin --all
```

其他 CLI 子命令：`tandem status` / `tandem doctor` / `tandem models <platform>`。
CLI 与扩展共用 `PI_CODING_AGENT_DIR` 指向的同一套状态；`checkin` 有三层幂等，重复跑不会重复领取。

## 配置

`~/.pi/agent/settings.json` 的 `tandem` 段，或环境变量：

| 键 | 环境变量 | 默认 | 含义 |
| --- | --- | --- | --- |
| `checkinAuto` | `TANDEM_CHECKIN_AUTO` | `true` | 启动时自动签到 |
| `checkinQuiet` | `TANDEM_CHECKIN_QUIET` | `false` | 静默（只写状态栏） |
| `checkinRecheck` | `TANDEM_CHECKIN_RECHECK` | `true` | 跨北京零点补签 |
| `chatTimeoutMs` | `TANDEM_CHAT_TIMEOUT_MS` | `600000` | 聊天请求总超时（毫秒，允许 30s–1h）；生成超大文档需要较长时间，默认对齐 Pi 官方 SDK 的 10 分钟。若仍需更久，另设 Pi 的 `httpIdleTimeoutMs`（默认 300000，无 SSE 帧的静默期上限） |
| `minimaxMaximumContext` | `TANDEM_MINIMAX_MAX_CONTEXT` | `false` | MiniMax Code 广告最宽上下文窗口（如 1M）。客户端把 1M 标为「用量较高 / Higher usage」而非推荐档，请求侧也不带档位信号，故默认沿用 `limit.context`（400K/512K）。确需 1M 才打开 |

其他：`WORKBUDDY_AUTH_FILE`、`WORKBUDDY_AT_REST_KEY`、`WORKBUDDY_APP_EXECUTABLE`；`MINIMAX_AUTH_FILE` / `MINIMAX_CONFIG_FILE` / `TANDEM_MINIMAX_SHARE`（`TANDEM_MINIMAX_MAX_CONTEXT` 见上表）；`TRAE_STORAGE_DIR`（自定义 Trae 客户端数据目录）。Trae 凭据默认从本机客户端只读解密。

状态与凭据落在 `<PI_CODING_AGENT_DIR 或 ~/.pi/agent>/tandem/`：`credentials.json`、`state.json`、`catalog/`、`locks/`。扩展与 CLI 读同一套；`PI_CODING_AGENT_DIR` 覆盖 agent 目录时，`~/.pi/agent/settings.json` 也随之不适用。

## 已知限制

- **与其他扩展同 id 冲突**：若同时装了另一个注册 provider id `workbuddy` 的扩展，Pi 按 id 覆盖。tandem 只在**自己 vault 里有账号**时才注册该 provider，所以两者可共存；正式切换时可移除另一个扩展。
- **桌面端加密登录态**：支持 `/tandem key workbuddy` 从桌面端主程序提取 at-rest 密钥；也可设 `WORKBUDDY_AT_REST_KEY` 或写入 `<agent-dir>/tandem/workbuddy-at-rest-key`。导入时若发现加密字段且没有密钥，会自动尝试提取一次，仍失败才明确报「已加密、缺密钥」，可改用扫码登录。
- **自动签到的边界**：扩展只在 Pi 进程内运行，靠 `session_start` 触发 + 跨北京零点补签；要覆盖「当天没启动 Pi」，用无头入口挂系统调度器。
- **Trae chat 网关风控**：部分账号对 `/api/agent/v3/llm_utils_chat` 会收到 HTTP 403 + `4011 access_rejected`（路由级限流/策略拒绝）；签到与额度接口不受影响。
- **凭据快照失效**：Trae / WorkBuddy 客户端切换账号或重新登录后，旧快照会失效（`code 1001` / `4014` / http 401），需重新 `import`；这类失败记为当天终态，不会每次启动重复报警。
