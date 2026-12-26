# Changelog

## 0.1.6

- Fix: Trae models disappeared with "Could not refresh trae; showing cached models."
  The current IDE writes its model roster under `<uid>:AI.agent.model.model_list_map`
  (colon form), while only the `<uid>_...` (underscore) form was queried. Both
  exact-key spellings are now tried for the current uid, never a fuzzy LIKE.
- Fix: Trae credit query reported "积分 读不到" for the active account because its
  success response has no `code` field. Judge success by `usage_summary` instead;
  HTTP 401 still reports a clear reason (unknown never becomes 0).
- Fix: a failing connector catalog no longer throws from `refreshModels`, so one
  account's API error cannot make /model show "Could not refresh" and drop cached
  models for the whole provider; the previous catalog is kept.
- 118 tests.

# Changelog

## 0.1.5

- Footer: show the active tandem account and remaining credits next to the check-in
  counter, but only while the session model belongs to a registered tandem provider.
  Model switches refresh immediately; account/credit queries are generation-guarded
  so a slow result cannot overwrite a newer model.
- Refresh the footer after add/remove/switch account, manual check-in and share toggle;
  credits that cannot be read show "积分 读不到" instead of 0.
- Model multiplier labels for all three platforms, unified via formatMultiplier:
  WorkBuddy /v3/config credits, Trae client sqlite features.consumption_rate,
  MiniMax membership API (only when the API actually publishes a multiplier field).
  MiniMax multiplier queries are cached per account for 5 minutes.
- README: per-platform usage guide (WorkBuddy login/import/key, MiniMax and Trae
  import-only, multi-account and share-rotation boundaries, command combination limits).
- 115 tests, including new status/footer regressions, command-boundary matrix and
  multiplier tests; review findings (dist build, docs counts, unused import) fixed.

## 0.1.4

- Fix: Trae CN 改为多账号：`/tandem import trae` 不再清掉已有账号（Trae 客户端自身只有一个
  登录态，但 tandem vault 可保存多个账号，用 `/tandem use trae <account>` 切换）。
- 89 tests.

## 0.1.3

- Fix: footer 签到状态在新增/删除账号、手动签到后不刷新（一直停在启动时的 2/2）的问题。
  现在登录/导入/删号/手动签到后立即刷新状态栏计数。
- 89 tests.

## 0.1.2

- Fix: WorkBuddy scan login failed with "登录成功但拿不到账号身份" because upstream
  /v2/plugin/login/account now answers code 12151 with an empty profile for every
  credential. Read the profile from /v2/plugin/account first (legacy endpoint kept as
  fallback), reject empty profiles, and fall back to the access token's JWT claims
  (sub / nickname / uin / enterprise_id) for identity.
- 88 tests.

## 0.1.1

- Fix: `/tandem` argument completion now keeps the typed subcommand (Pi replaces the whole
  argument text with the completion value, so `/tandem import workbuddy` no longer becomes
  `/tandem workbuddy`).
- Fix: models of a provider disappeared from `/model` when Pi `auth.json` held a legacy
  `oauth` credential for the same provider id (a leftover from another implementation); the
  extension now drops such stale entries (backup `auth.json.tandem.bak`) at load.
- 84 tests.

## 0.1.0

- Initial release.
- Kernel: credential vault, atomic state with file locks, HTTP host allowlist, catalog snapshot,
  check-in orchestration, scheduler, provider factory, account-pool failover with same-model preference.
- Connectors: WorkBuddy (delegate OpenAI), MiniMax Code (delegate Anthropic + shared token rotation),
  Trae CN (custom wire, byteCrypto, node:sqlite catalog, DeviceProof refresh, named-SSE translation).
- Commands: `/tandem` (status / login / import / use / checkin / models / doctor / logout / share / key / pool).
- Headless CLI (`tandem status|checkin|models|doctor`) with prebuilt `dist/` for npm installs.
- 82 tests, portable typecheck.
