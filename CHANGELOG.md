# Changelog

## 0.1.0

- Initial release.
- Kernel: credential vault, atomic state with file locks, HTTP host allowlist, catalog snapshot,
  check-in orchestration, scheduler, provider factory, account-pool failover with same-model preference.
- Connectors: WorkBuddy (delegate OpenAI), MiniMax Code (delegate Anthropic + shared token rotation),
  Trae CN (custom wire, byteCrypto, node:sqlite catalog, DeviceProof refresh, named-SSE translation).
- Commands: `/tandem` (status / login / import / use / checkin / models / doctor / logout / share / key / pool).
- Headless CLI (`tandem status|checkin|models|doctor`) with prebuilt `dist/` for npm installs.
- 82 tests, portable typecheck.
