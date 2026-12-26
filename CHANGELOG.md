# Changelog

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
