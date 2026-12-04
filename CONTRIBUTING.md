# Contributing to AGY Vitals

Thank you for your interest in contributing to **AGY Vitals**!

## Development Setup

- **Node.js**: `>= 22.22.0` (Node 24 LTS recommended)
- **OS**: Windows 10/11 recommended for testing `Win32ProcessProbe` and `Win32ProcessKiller`; Linux and macOS run the full test suite and `FallbackNoopProbe` / `FallbackNoopProcessKiller`.

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

## Non-Negotiable Architecture Guardrails

Before opening a Pull Request, verify that your changes preserve all core safety invariants:

1. **Official Native Paths Only**: Never patch Antigravity host binaries, inject into Electron DOM via CDP, or introduce an external background daemon.
2. **Strict Tool Visibility Isolation**: Destructive, analytics, rule-pack, and state-mutating tools (`vitals_rescue_kill_tree`, `vitals_record_escalation`, `vitals_reset_escalation`, `vitals_update_prefs`, `vitals_get_analytics`, `vitals_clear_analytics`, `vitals_list_rules`, `vitals_save_rule_pack`, `vitals_save_local_rule`, `vitals_toggle_rule`, `vitals_delete_rule`, `vitals_test_rules`) must remain `visibility: ["app"]` only. Never expose process termination or rule-pack mutations to the LLM.
3. **Hook Bundle & Latency Budget**: Keep `dist/hooks/entry.cjs` strictly `< 20,480 B` with zero external runtime dependencies and Fail-Open error handling. Never introduce forced continuation loops into the `Stop` hook.
4. **Stdio & Shell Hygiene**: Never call `console.log()` or `process.stdout.write()` inside `src/server/` (use `console.error()`). Always execute external binaries via `child_process.execFile` argument arrays (never `exec`).
5. **MCP App CSP & Theme Rules**: Never use `localStorage`, `sessionStorage`, external CDN links, or static Tailwind `dark:` overrides in `src/ui/`. Derive all UI styling from Antigravity host CSS variables in `src/ui/styles/theme.css`.
6. **Zero `node_modules/` in `dist-plugin/`**: `npm run build` must output a self-contained plugin staging bundle with no `node_modules/`.

## Code Style & Language

- Code, comments, and Git commit messages are written in **English**.
- Formatting and linting are enforced by **Biome 2** (`npm run lint`, `npm run format`).
- All new features and bugfixes should include Vitest unit or integration tests using `os.tmpdir()` isolation.
