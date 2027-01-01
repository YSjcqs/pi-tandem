# Changelog

## 0.1.20

- Fix (default behavior unchanged): MiniMax Code advertised `limit.context`
  (400K/512K) as Pi's `contextWindow`, while the client offers a wider
  `contextWindowOptions` tier (1M). The widest tier is now available **behind
  an opt-in switch**: `tandem.minimaxMaximumContext` in settings.json or
  `TANDEM_MINIMAX_MAX_CONTEXT` (default `false`). The client marks 1M as
  "Higher usage / 用量较高" (400K is "Recommended / 日常使用更省额度"), and
  tandem's requests carry no context-tier signal, so advertising 1M by default
  would let Pi skip compaction between 512K and 1M and could send a prompt past
  the actual tier. Mirrors the reference implementation's
  `useMaximumContextWindow` (default false).
- Fix: `contextMax` no longer has a 200K floor (a model with `limit.context`
  below 200K was over-reported), and non-finite numbers from a malformed
  config.yaml can no longer reach `contextWindow` / the catalog snapshot.
- 162 tests; provider contract check 10 invariants.

## 0.1.19

- Fix: model list is now the union of every account's own catalog
  (`catalog/<platform>/<accountId>.json`) instead of a single platform-level
  snapshot. WorkBuddy enterprise and personal accounts return different
  catalogues; when an enterprise account ran out of quota and the pool switched
  to a personal account, its catalogue overwrote the shared snapshot and the
  enterprise-only models (Claude / GPT / Gemini ...) vanished from `/model`.
  `refreshModels` also no longer lets Pi's persisted `stored` list overwrite our
  newer per-account snapshots, and refreshes each account separately (one
  failing account no longer blocks the others).
- Fix: failover no longer picks an `auth`-failed account back. Its score
  (-1000) plus the same-model bonus (+1000) was exactly 0, so an expired
  account could beat a healthy one and cause repeated 401s.
- Fix: cooled-down outcomes (`quota` after 30 min etc.) no longer force an
  account switch, so a manually chosen active account is respected again.
- Fix: `/tandem models` and `tandem models <platform>` merge all accounts'
  catalogues (and refresh per account) instead of using one credential.
- Fix (review): selecting a model that only another account's catalogue has
  now routes the request to that account; an empty or throwing catalogue no
  longer wipes that account's cached snapshot; legacy platform-level snapshot
  is attributed only to the active account; `refreshModels` only restores a
  snapshot when the in-memory list is empty (does not overwrite a fresh
  `setCatalog`).
- 159 tests; provider contract check 10 invariants.

## 0.1.18

- Fix: chat requests timed out at exactly 120s when generating very large
  outputs (a 24K-48K character `write` or 45K thinking), producing
  "The operation was aborted due to timeout" and half-finished tool calls.
  Root cause: `DEFAULT_TIMEOUT_MS` and WorkBuddy `CHAT_TIMEOUT_MS` were 120s,
  while pi-ai's OpenAI/Anthropic SDK default is 10 minutes. Now a single
  `chatTimeoutMs()` (default 600000, configurable via
  `tandem.chatTimeoutMs` / `TANDEM_CHAT_TIMEOUT_MS`, 30s-1h) drives both the
  pi-ai `timeoutMs` and the custom wire fetches; `prepare()` takes the larger
  of the host value and ours so the host's 300s default does not clamp it back.
- Docs: README config section, DESIGN timeout note and test count.
- 153 tests.

## 0.1.17

- Fix: Trae check-in now records and displays only the base `credits`
  (e.g. +50), reversing 0.1.16's "gained still records the real total of 150"
  decision. `extra_credits` is an upstream-configured optional bonus whose
  conditions the client cannot infer; reference implementations never sum it
  into the reward or account books. It is no longer counted or shown, so an
  ineligible extra bonus cannot appear as if earned.
- Remove the "claim response numbers take precedence" extension (the reference
  explicitly says claim returns only code/message); status base credits are the
  sole source. Add finite && >0 numeric hygiene.
- Docs: PROTOCOL-AUDIT §10 records the MiniMax app.asar finding (official client
  identity + action chain is what tandem lacks, not a viewed/scene parameter)
  and the Trae upstream-configured bonus evidence; README states the base-only rule.
- 151 tests.

## 0.1.16

- Fix: MiniMax Code check-in no longer sends `/signin/claim`. That endpoint rewards
  a separate credit route while the official 7-day sign-in panel (and the agent's
  displayed balance) only advances through the official client's own action, so
  tandem reporting "签到成功 +400" never matched what the user saw. Now read-only:
  statuses are "官方客户端今日已签" / "官方客户端待领" / "无活动"; the status line
  shows 官方客户端待领 and does not count as completed until the official client does it.
- (Superseded by 0.1.17 for the gained/claim-number parts) Fix: Trae check-in message separates the base credits from extra_credits
  ("+50 积分（含额外 +100）") so it matches the official panel's 50 while `gained`
  still records the real total of 150; claim response numbers take precedence.
- Docs: README explains the MiniMax read-only behavior and the pending state;
  PROTOCOL-AUDIT §10 records the two-record finding with evidence limits.
- 150 tests.

## 0.1.15

Pre-release review fixes (three reviewers, all OK with notes):

- CLI status now has a real regression test for the enterprise label; growth
  streak tests actually exercise the missed-day/no-card and unlocked-tier branches.
- growthCall no longer treats a non-JSON 200 as business success; sends the
  Client UA / X-User-Id / X-Domain headers; supports the flat
  `redemption_status.tier_X_status` shape and tier credit fallback.
- Enterprise status label reads "企业账号（不参与签到）"; README documents the
  conservative enterpriseId filter and the upstream counter-evidence
  (personal accounts carrying a stale enterpriseId need a fresh import/login).
- Docs: PROTOCOL-AUDIT §9 (enterprise + growth tradeoffs), REVIEW release notes,
  DESIGN test count / state text drift fixed.
- 144 tests.

## 0.1.14

- Enterprise accounts are labeled explicitly as "企业账号" in `/tandem status`
  and the CLI status (instead of a misleading "无活动" read from a stale record).
  They are never sent a check-in request, never counted in check-in totals, and
  never eligible for the growth center.
- 139 tests.

## 0.1.13

- WorkBuddy growth center (domestic personal accounts only):
  - `/tandem growth workbuddy [status|tasks|streak|travel]` — read-only overview,
    claim already-completed task rewards, streak (makeup/redeem/lottery), cat travel.
  - Deliberately does NOT forge behavior events to light up unfinished tasks
    (cheating risk); unfinished/locked tasks are reported as skipped.
- Enterprise accounts are fully excluded from check-in: never sent a check-in
  request, not counted in the check-in totals (footer, /tandem status, CLI), and
  never eligible for the growth center. Enterprise credit query already uses the
  enterprise endpoint.
- 138 tests.

## 0.1.12

- README rewritten for end users: install section keeps only the
  `pi install npm:@ysjcqs/pi-tandem` command; removed development progress,
  test counts, local-dev, directory-tree, build and verification sections.
- package.json description rewritten with platform and feature keywords
  (WorkBuddy / MiniMax Code / Trae CN, check-in, credits, multi-account) to
  rank better in npm relevance for the pi.dev/packages gallery.

# Changelog

## 0.1.11

Multi-angle review (protocol-diff against all 5 connect/ references, correctness,
tests/release, official Pi docs + npm tarballs, and community sign-in repos) and fixes:

- Startup catalog refresh converged to the official refreshModels network phase;
  removed the duplicate factory syncCatalog that competed for the same publish
  generation. Command-path syncCatalog remains for immediate effect.
- WorkBuddy: code 10001 now splits into already / unavailable by message, and
  enterprise accounts short-circuit before any request.
- Trae: did_checked_in is device-level and no longer blocks an account's claim;
  missing x-device-id short-circuits with an actionable re-import hint.
- use/logout accept the masked display name including spaces; configBool moved to
  core/fields.ts so the test asserts the real implementation.
- Test hardening: terminal failures not re-hit by scheduler, dedup for non-terminal
  repeats, status overview lists only configured platforms, 10001 / did_checked_in,
  masked-name resolution, completion-to-command end-to-end.
- Docs: PROTOCOL-AUDIT.md rewritten with fixed/open/intentional states plus official
  (§7) and community (§8) evidence; DESIGN.md drift fixed; local-machine traces
  removed from published docs.
- CLI status no longer lists platforms with no accounts (matches /tandem status).
- Post-review notes applied: scrub the notification output, show skipped terminal
  failures in the no-pending summary, normalize account label matching, sync
  dist/ and DESIGN/README contracts with the source.
- 131 tests.

## 0.1.10

- Fix: WorkBuddy HTML 401 now says the account's login state expired and needs a
  new login (retryable:false -> same-day terminal), instead of guessing WAF.
  Verified against both billing bases, all check-in paths and the reference
  implementation's full header set.
- Fix: Trae auth-class failures (401 / 1001 / 4014) append an actionable
  "re-import trae after logging in with that account" hint and mark terminal.
- Docs: Trae credential snapshots expire when the client switches account or
  re-logs in; PROTOCOL-AUDIT.md section 6 records the 401 attribution.
- 126 tests.

## 0.1.9

- Fix: `/tandem logout <platform> <account>` rejected the 6-char id shown by
  `/tandem status` because it only accepted the full accountId. use/logout now
  share one resolver (exact id > unique prefix > label); ambiguous prefixes are
  refused instead of guessing.
- Argument completion for `use` / `logout` account position now offers the
  6-char ids with masked display names, never the full accountId.
- Logout success message includes the account name; docs updated to match.
- 124 tests.

## 0.1.8

- Fix: repeated check-in warnings on every Pi start. Credential-class failures
  (HTTP 401 / Trae 4014 / "not able to authenticate" / retryable:false) are now a
  same-day terminal state: no more automatic retries, and failure notifications
  deduplicated by (Beijing day, platform, account, reason). An explicit
  `/tandem checkin` can still force a retry after re-login.
- Fix: `/tandem status` no longer lists platforms with no accounts.
- Scope WorkBuddy failure text to the actual call (check-in status / claim / credits /
  refresh) so a failed check-in is not reported as a billing failure.
- Add docs/PROTOCOL-AUDIT.md: connect/ protocol judgement differences, why these
  issues were not caught earlier, and what remains open.
- 123 tests.

## 0.1.7

- Startup: the async factory no longer awaits network catalog refreshes. Providers
  are filled from the local catalog snapshot immediately, and syncCatalog runs in
  the background with an 8s per-platform timeout. Auto check-in was already async.
- Fix: MiniMax Code check-in reported "当前没有可领取的签到" while the client still
  offered "签到得 400". Today's `status: 2` is claimable (1 = claimable, 3 =
  claimed, measured on a live account). Also `unavailable` is no longer a
  terminal replay state, so an explicit `/tandem checkin` retries upstream while
  automatic check-in still skips it.
- Fix: WorkBuddy failure text is scoped to the actual call (签到状态查询 / 签到请求 /
  积分查询 / 续期) instead of always saying 计费接口不可用, so a failed check-in
  does not look like a billing problem.
- 121 tests.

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
