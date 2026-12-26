# 发布就绪复核（第三轮 review）

目标：判断 `pi-tandem` 是否已达到**可发布/可分发**状态。4 个 reviewer 从打包分发、可移植性与文档、正确性与安全、测试与 CI 四个角度并行审查；监督方对关键判断做了实机复现。

## 结论

**首轮评审时：BLOCK**。发现 1 个经实机确认的功能性阻塞（npm 安装后 CLI 完全不可用）+ 数个合规/文档条件。这些已在本轮修复，**当前达到「有条件可发布」**：完成末尾 checklist 后即可发布。

## 实机复现的关键证据

| 项 | 命令 / 结果 |
| --- | --- |
| **bin 阻塞（确认）** | `npm pack` → `npm i -g --prefix <tmp> <tgz>` → `tandem.cmd status`：报 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`，Node 拒绝剥离 `node_modules` 内的 `.ts`；任何 flag（`--experimental-strip-types` / `--experimental-transform-types`）都无效 |
| **node:sqlite 顶层 import（确认）** | `src/connectors/trae/catalog.ts` 顶层 `import { DatabaseSync } from "node:sqlite"` 仍在（第二轮声称已改动态但实际漏删），旧 Node 会让整个扩展加载失败 |
| **Pi 侧加载 npm 包（通过）** | `pi -e <tmp>/global/node_modules/pi-tandem -p ...` 返回 `OK` —— jiti 能处理 `node_modules` 内的 TS 扩展 |
| **修复后 bin（通过）** | 生成 `dist/` 编译产物、CLI 改从 `dist/` 导入后，同样的 `npm pack`→`npm i -g`→`tandem.cmd status` 正常输出 4 行平台总览 |
| **发布包内容** | `npm pack --dry-run` 96 文件（含 43 个 dist JS、docs、NOTICE）；`tsconfig.json`、`test/`、`connect/` 不进包 |

## 各角度结论

| 角度 | 结论 | 核心发现 |
| --- | --- | --- |
| 打包与分发 | 有条件可发布 | bin shim 坏（已修）；LICENSE/NOTICE 不配套（已修）；缺 peerDependencies（已加，optional）；README `files` 自述矛盾（已修） |
| 可移植性与文档 | BLOCK → 已修 | README `files`/tsconfig 说明、测试数 78/80/63 冲突、§5.3/§6.1 契约漂移、`node:sqlite` 顶层 import、Node 版本三套口径 |
| 测试与 CI | BLOCK → 有条件 | tsconfig 绝对路径让 clean CI 的 typecheck 失败（README 已明确不适用并给出替代）；`test:provider` 不在 npm test（已写进 README）；无 CI 配置（建议项）；NOTICE 版权链（已补全） |
| 正确性与安全 | OK with notes | 本轮修复未引入 P0 回归；发现 2 个 P1 凭据面问题（错误体未 scrub、workbuddy fetch 未拒 3xx），已修并补 2 项测试 |

## 本轮已修

1. **bin 发布阻塞**：新增 `tsconfig.build.json` + `scripts/fix-dist-imports.cjs` + `npm run build`，把 `src/` 编译到 `dist/`（NodeNext，`noCheck`，import 后缀 `.ts`→`.js`）；`bin/tandem.mjs` 改从 `dist/` 导入；`files` 加 `dist/`、`scripts/`；`test:cli` 去掉 flag。实测 npm 全局安装后 shim 可用。
2. **`node:sqlite`**：删掉顶层静态 import，只保留 `readModelList()` 内的动态 `await import("node:sqlite")`（不可用时明确降级）。
3. **合规**：`NOTICE` 补全 8 个上游项目的版权行与派生链（含 `pi-workbuddy` 二次派生的三个 MIT 项目），删掉「connect/ 随包分发」的错误表述；`package.json` 加 `license: MIT`（已有）、`peerDependencies` + `peerDependenciesMeta`（全部 optional，实测普通 npm 安装只拉 1 个包）。
4. **文档**：README 统一到 82 项、改正 `files` 说明、补 `npm install npm:pi-tandem`、状态目录 `<agent-dir>/tandem/`、`TRAE_STORAGE_DIR`、`npm run build` / `test:cli` / `test:provider` 说明、clean CI 的 typecheck 免责；DESIGN 的 §5.3/§6.1/§9/§10.1/§10.3/§16 数字与契约同步，分期数字加「当时」限定；REVIEW 加「历史审查产物」声明。
6. **正确性 P1**：`createTraeFetch` 错误体过 `scrub`、`createChatFetch` 加 `redirect:"manual"` 与 3xx 拒绝；补 2 项断言（82 项）。
7. **`.gitignore`**：补 `.pi/`、`*.bak`/`*.tmp`/`*.log`/`*.tgz`、`connect/**/.git/`（见下）。

## 发布前 checklist

- [ ] `npm test`（82 项）、`npm run test:cli`、`npm run build`、`npm pack --dry-run` 全过
- [ ] 提交 `dist/`（编译产物，发布必需）；若选择不提交则需 `prepack` 且 CI 可联网拉 typescript
- [ ] `npm run test:provider` 与 `npm run smoke` 在装有 Pi 的开发机上跑一次
- [ ] `tsconfig.json` 按约定在提交时替换为可移植版本（或保持现状并依赖 README 的 CI 免责）

## 非阻塞建议（可延后）

- CI workflow（`npm test` + `npm run test:cli` + `npm pack --dry-run`）
- `CHANGELOG.md`、`repository`/`homepage`/`bugs`、`author`、发布脚本
- `docs/REVIEW.md` 是否随包发布（已加历史声明，保留无妨）
- 结构性优化：A4 state 分区、E1 分层、E2 抽出 `core/wire/` SSE 工具、C1 剩余散落文案

**最终状态**：类型检查 0 错误、`npm test` 82 项全过、`npm run build` 成功、`npm pack` 96 文件、npm 全局安装后 shim 实测可用、provider 契约自检 7 项通过。四份 review 的阻塞项均已处理，**达到有条件可发布**（完成 checklist 即可发布）。

## 独立 Pi 环境实机验证（F:\Agent\pi-dev，Pi 1.12.0）

用 `pi-dev.cmd`（`PI_CODING_AGENT_DIR=F:\Agent\pi-dev\agent` 的独立环境）验证安装：

| 项 | 结果 |
| --- | --- |
| 已有本地路径安装（`..\..\pi-provider`） | `--list-models` 正常（workbuddy 42 + minimax-code 4 个模型），`get_commands` 含 `tandem` |
| npm 包布局（tgz 解包目录，`-ne` 只加载它） | `pi-dev.cmd -ne -e <unpacked/package> --list-models` 与 `-p` 会话均正常，说明 `index.ts` + `dist/` 在 npm 布局下可用 |
| 无头 CLI 读同一套 dev 状态 | `status` / `doctor` 正确显示 dev 环境的 WorkBuddy/MiniMax 账号、签到状态、共享轮换模式、积分 |
| CLI 幂等 | `checkin --all` 连跑两次输出一致（0 成功 / 2 个账号），无重复领取 |
| `/tandem` 命令 | RPC 输出总览通知（账号/签到/积分）与 `签到 2/2` footer，无「进行中」残留 |
| 真实会话 | `--model workbuddy/hy4std` 返回 `OK` |
| npm 全局 shim | 另在临时 prefix 上 `npm i -g <tgz>` 后 `tandem.cmd status` 正常 |

结论：本地路径安装、npm 包布局加载、无头 CLI、命令与真实会话均在该独立环境通过。

## 实际发布（npm）

- 包：`@ysjcqs/pi-tandem@0.1.0`，public，`latest` tag，99 文件。
- 名字选择：`pi-tandem` 已被他人占用（tandem-skills），改用 scoped 名 `@ysjcqs/pi-tandem`，与仓库名一致且 Pi 官方支持 `pi install npm:@scope/name`。
- 授权：npm 新账号强制要求「2FA 或带 bypass-2FA 的 granular token」；账号 2FA 未开启，故在 npmjs.com 生成了勾选 Bypass 2FA、Read and write 的 granular token 用于发布（未写入仓库）。
- 发布后 registry 匿名查询短暂 404 属 Cloudflare 缓存（`max-age=300`），缓存过期后 `npm view` / `npm pack @ysjcqs/pi-tandem` 正常。
- pi.dev gallery：按 `keywords:pi-package` 自动发现，无需提交；npm 搜索索引与 gallery 有刷新延迟。

### npm 安装实测（F:\Agent\pi-dev，Pi 1.12.0）

`pi install npm:@ysjcqs/pi-tandem` 成功，settings.json 的 packages 写入 `npm:@ysjcqs/pi-tandem`；移除本地路径安装后单独验证：

| 项 | 结果 |
| --- | --- |
| `--list-models` | workbuddy 42 + minimax-code 4 个模型 |
| `tandem` 命令注册 | `get_commands` 含 `tandem` |
| 真实会话 | `--model workbuddy/hy4std` 返回 `OK` |
| `/tandem` 命令 | 总览通知（账号/签到/积分）+ `签到 2/2` footer，无「进行中」 |
| CLI shim | `agent/npm/node_modules/.bin/tandem.cmd status` 正常 |

README 已改为 npm 优先的安装/升级/卸载流程。
