# pi-tandem

把本机其他 AI 客户端已登录的账号桥接进 Pi：统一凭据管理、每日自动签到、在 Pi 里直接用这些平台的模型会话。

设计文档：[`docs/DESIGN.md`](docs/DESIGN.md)（架构、契约、平台协议矩阵、分期路线）。

## 现状（P0 + P1 + P3 + P4 已完成；P2 已移除）

| 平台 | 凭据 | 签到 | 模型会话 |
| --- | --- | --- | --- |
| WorkBuddy（国内 / 国际） | ✅ 扫码登录、桌面端导入（含 at-rest 密钥提取）、续期 | ✅ | ✅ OpenAI 兼容委托 |
| MiniMax Code | ✅ 只读导入 + 共享轮换（需同意） | ✅ | ✅ Anthropic 委托 |
| Trae CN | ✅ 客户端解密导入（含 DeviceProof 密钥对） | ✅ | ✅ custom wire（单层命名 SSE） |
| Qoder CN | 已移除（见下） | — | — |

平台协议均按各客户端实测实现；Trae chat 网关可能返回 `4011 access_rejected`（路由级限流/策略拒绝，非实现问题），离线全链路自检已通过。
**82 项测试**通过，类型检查 0 错误。

> **Qoder 已移除**：官方 PAT 需网页手动创建，客户端 `auth.v1.dat` 是加密二进制且缺少会话导出脚本，无法真实适配。P2 的实现（COSY 签名 / 双层 SSE / PAT→jobToken）已删除，内核的 `CustomWire` 契约保留给 P3 Trae 复用。需要时按 `docs/DESIGN.md` §16 的 P2 记录重新开发。

## 安装（推荐：npm）

需要 **Node ≥ 22.18** 与已安装的 Pi。

```bash
pi install npm:@ysjcqs/pi-tandem      # 安装并写入 settings.json 的 packages
pi list                       # 确认已安装
pi --list-models              # 查看新增模型（首次为空是预期行为，见下）
```

升级 / 卸载：

```bash
pi update --extension npm:@ysjcqs/pi-tandem   # 升级单个包
pi update --extensions               # 升级全部已安装包
pi remove  npm:@ysjcqs/pi-tandem
```

安装后在 Pi 会话里执行 `/tandem import workbuddy`（或 `/tandem login workbuddy`），再 `/tandem models workbuddy`。**只为自有 vault 里有账号的平台注册 provider**，所以刚装完 `--list-models` 为空是预期行为；导入/登录成功后 provider 与目录立即生效，可用 `/model` 选择该平台的模型会话。

无头 CLI（签到 / 状态 / 体检）会随 npm 包一起装好：

```bash
tandem status
tandem checkin --all           # 可挂到 Windows 任务计划 / cron
```

> `pi install npm:@ysjcqs/pi-tandem` 由 Pi 管理安装目录；`npm i -g @ysjcqs/pi-tandem` 只会装 CLI，不会把扩展注册到 Pi。两者用途不同，按需选择。

**Pi 包目录**：本包 `keywords` 含 `pi-package`，npm 发布后会被 [pi.dev/packages](https://pi.dev/packages) 自动收录（该目录按 npm registry 的 `keywords:pi-package` 发现，无需额外提交）。`pi.image` / `pi.video` 可选用于目录预览。

### 本地开发 / 未发布版本

```bash
pi install ./path/to/pi-tandem   # 本地路径安装
pi -e .                         # 临时加载（不写配置）
```

长期加载并支持 `/reload` 热重载：在 `~/.pi/agent/settings.json` 的 `extensions` 里加本目录绝对路径。与 `pi install` 择一，不要同时配置；`/reload` 适用于 `extensions` 方式。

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

无头签到（给 Windows 任务计划 / cron 用）。纯 `pi -p` 模式**不执行**斜杠命令，所以用独立 CLI：

```bash
# 直接用 node
node --experimental-strip-types bin/tandem.mjs checkin --all
# 或把 bin/ 加进 PATH 后（Windows 用 bin/tandem.cmd）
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

其他：`WORKBUDDY_AUTH_FILE`、`WORKBUDDY_AT_REST_KEY`、`WORKBUDDY_APP_EXECUTABLE`；`MINIMAX_AUTH_FILE` / `MINIMAX_CONFIG_FILE` / `TANDEM_MINIMAX_SHARE`；`TRAE_STORAGE_DIR`（自定义 Trae 客户端数据目录）。Trae 凭据默认从本机客户端只读解密。

状态与凭据落在 `<PI_CODING_AGENT_DIR 或 ~/.pi/agent>/tandem/`：`credentials.json`、`state.json`、`catalog/`、`locks/`。扩展与 CLI 读同一套；`PI_CODING_AGENT_DIR` 覆盖 agent 目录时，`~/.pi/agent/settings.json` 也随之不适用。

## 目录

```
index.ts                     接线层（async 工厂：有凭据的平台启动时拉一次目录）
src/core/                    平台无关内核：凭据库、续期、锁、HTTP 白名单、目录缓存、签到编排、调度、Provider 工厂
src/connectors/workbuddy/    平台事实（facts）+ 登录/续期/目录/签到/会话适配 + 密钥提取
src/connectors/minimax/      同上 + 共享轮换锁与 generation
src/connectors/trae/         byteCrypto 解密、node:sqlite 目录、DeviceProof 续期、命名 SSE 翻译
src/ui/commands.ts           /tandem 命令族
src/ui/format.ts             所有 UI 文案与格式的唯一实现（见 docs/DESIGN.md §10.5）
bin/                         无头 CLI（tandem.mjs + tandem.cmd）
test/                        node --test：82 项（仅源码仓库，不进 npm 包）
```

新增平台 = 新增 `src/connectors/<id>/` + 在 `src/core/registry.ts` 注册一行，内核不动。

## 安装 / 发布

```bash
pi install ./path/to/pi-tandem      # 本地路径安装（写入 settings.json 的 packages）
pi remove  ./path/to/pi-tandem      # 移除
```

也可用 `pi -e .` 临时加载，或 `pi install npm:@ysjcqs/pi-tandem` 从 npm 安装。发布包含 `index.ts`、`bin/`、`src/`、`types/`、`dist/`（无头 CLI 的编译产物）、`docs/`、`README.md`、`LICENSE`、`NOTICE`、`package.json`；`test/`、`connect/`、`tsconfig.json`、`tsconfig.build.json` 只在源码仓库。

## 验证

```bash
npm test                # node --test test/（80 项，不需要 Pi 宿主）
npm run typecheck       # 通过 npx 自动拉取 typescript@5
npm run build           # 编译 dist/（发布前更新无头 CLI 的编译产物）
npm run test:cli        # node bin/tandem.mjs status（不需要真实凭据）
npm run test:provider   # provider 契约自检，需 pi 命令与宿主 alias
npm run smoke           # pi -e . --list-models（需 Pi 宿主，不需真实凭据）
```

`npm run test:provider`、`npm run smoke` 依赖 Pi 宿主，不适合 clean CI；`npm test` 与 `npm run test:cli` 可独立运行。

> `tsconfig.json` 不含任何机器特定路径：宿主模块类型由 `types/pi-host.d.ts` 的最小声明提供，`@types/node` 是 devDependency。clean checkout 上 `npm run typecheck` 可直接运行。

## 已知限制

- **与其他扩展同 id 冲突**：若同时装了另一个注册 provider id `workbuddy` 的扩展，Pi 按 id 覆盖。tandem 只在**自己 vault 里有账号**时才注册该 provider，所以两者可共存；正式切换时可移除另一个扩展。
- **桌面端加密登录态**：支持 `/tandem key workbuddy` 从桌面端主程序提取 at-rest 密钥；也可设 `WORKBUDDY_AT_REST_KEY` 或写入 `<agent-dir>/tandem/workbuddy-at-rest-key`。导入时若发现加密字段且没有密钥，会自动尝试提取一次（不在启动路径上），仍失败才明确报「已加密、缺密钥」，可改用扫码登录。
- **自动签到的边界**：扩展只在 Pi 进程内运行，靠 `session_start` 触发 + 跨北京零点补签；要覆盖「当天没启动 Pi」，用上面的无头入口挂系统调度器。
- **Trae chat 网关风控**：部分账号对 `/api/agent/v3/llm_utils_chat` 会收到 HTTP 403 + `4011 access_rejected`（路由级限流/策略拒绝，成熟实现也标为 `soft_rate`）；签到与额度接口不受影响。代码已把它映射成 429 走正常重试。
- 暂未做：模型探查、gzip 请求体压缩、MiniMax `independent` 模式（待实测 Q8）、MiniMax 订阅/会员面板、Trae 倍率注册表（`label` 装饰）。
