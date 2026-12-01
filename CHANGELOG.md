# Changelog

All notable changes to **AGY Vitals** (`agy-vitals`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.2] - 2026-12-01

### Added

- **Session Workbench & On-Demand Historical Session Loading**: Added an `aux_pane` focus status badge (`Host Bound` / `Pinned` / `Follow Latest`), quick-switch session pills (up to 6 recent root sessions), an `Active Sessions (24h)` + `Older Sessions` switcher backed by a lightweight session catalog (`scanSessionCatalog()`), and on-demand loading for historical sessions beyond the 24-hour active window.
- **Redacted Host Context Key Probe**: Added a keys-only `hostContextProbe` section in **Host Diagnostics** (`CapabilitiesMatrixCard`) displaying `hostBinding`, `hostContext.keys`, `mcp.extra.keys`, `mcpReq.keys`, `mcpReq.envelope.keys`, `mcp._meta.keys`, and `mcp.sessionId` presence with wrapped layout and strict zero-value/zero-secret redaction.
- **Wakeup Anti-Spam Cooldown & Explicit Resend State**: Added a 15-second post-send cooldown synced across both manual `Wakeup Session` and `Auto-Escalate`, transitioning to an explicit `Resend Wakeup` fallback state once cooldown expires (clipboard `Copy Wakeup Prompt` remains unrestricted).

### Fixed

- **Antigravity Native Host Session Binding (MCP SDK v2)**: Fixed MCP SDK v2 request metadata extraction (`extra.mcpReq._meta`, `extra.mcpReq.envelope`, `extra.http.req.headers`) and matched Antigravity's real `antigravity.google/conversation_id` key so every `Session` pane accurately binds to its host conversation (`Host Bound`), while preserving manual `Pinned` overrides for viewing other sessions.
- **Cross-Session Wakeup Safety Guardrail**: Hardened direct `app.sendMessage()` wakeup and `Auto-Escalate` behind `canDirectWakeupTask()`, allowing direct message injection ONLY when `focusSource === "host"` and the target task belongs to the verified host-bound session tree; pinned or unverified views safely degrade to `Copy Wakeup Prompt` to eliminate cross-session misdelivery.
- **Prompt Rewind / Resend Task State Reset**: Handled Antigravity appending restarted `step_index` turns to `transcript.jsonl` after prompt rewind/edit — clearing rolled-back steps, preventing stale pre-rewind `task-*.log` files from resurrecting as ghost tasks, and resetting terminal tasks restarted with a newer timestamp.
- **Undelivered Counter Observer-Effect Fix**: Excluded `sender === "user"` queued messages (e.g., wakeup prompts queued in chat) from session `undeliveredCount` so sending a wakeup no longer inflates the `N undelivered` alert badge.

## [1.0.1] - 2026-11-29

### Fixed

- **Per-Task Undelivered Message Attribution**: `readUndeliveredMessages()` now resolves each `.system_generated/messages/undelivered/<id>` marker against its sibling `messages/<id>.json` `sender` field so subagent replies and unrelated messages remain visible in the session header (`N undelivered`) without falsely flagging older completed/failed shell tasks as `Wakeup Needed (undelivered_messages)`.
- **CI Test Fixture & Timeout Stability**: Restored `tests/fixtures/telemetry/task-log-ansi-sample.log` via `.gitignore` negation and increased Windows telemetry integration test timeouts to `15s`.

## [1.0.0] - 2026-11-29

### Added

#### Native Plugin Shell & Multi-Surface Foundation

- Official Antigravity 2.0 native plugin packaging (`plugin.json`, `mcp_config.json`, `hooks.json`, `assets/logo.svg`, `rules/AGENTS.md`, `skills/vitals-triage/SKILL.md`) with zero host binary patching, zero external daemon, and zero `node_modules/` in the deployed plugin bundle.
- Three self-contained build artifacts via `npm run build`: ESM MCP Server (`dist/server/index.mjs`), zero-dependency CJS Lifecycle Hook (`dist/hooks/entry.cjs`, `< 20 KB`), and single-file SEP-1865 MCP App HTML (`dist/ui/app.html`, `< 10 MiB`, `default-src 'none'` CSP).
- Multi-surface entrypoints (`aux_pane` Session, `global` Global Board, `inline` Snapshot Card) with live Antigravity light/dark theme variable synchronization (`@theme inline`) and a 4-lane `ToolScheduler` enforcing the `<= 4` concurrent `callServerTool()` budget.

#### Incremental Telemetry, State Bridge & Live Log Drawer

- Narrow-scope `.system_generated/` file watcher (`chokidar@6` + `2.5s` `fs.stat` reconciliation) that never recursively scans historical `steps/` directories.
- Byte-offset incremental log reader (`open -> stat -> read -> close` with truncation reset and `StringDecoder("utf8")`) backing an embedded 16-color ANSI SGR log drawer (`< 64 KB` per chunk) with Auto-Follow pause/resume, line wrap, and `<USER>`-redacted clipboard copy.
- Dual-source `ConversationService` (`Connect-Protocol-Version: 1`) state fusion with automatic graceful degradation to `FS-Only Mode`, plus sibling `annotations/<id>.pbtxt` session title resolution and lock-free `${PLUGIN_DATA}` state bridging.

#### Windows OS Process Probe & 6-State Health Diagnostics

- Pluggable `IOsProcessProbe` abstraction with Windows `Win32ProcessProbe` (zero polling during active output; single-flight batched PowerShell 5.1 `Get-CimInstance Win32_Process` with UTF-8, `@(...)` array normalization, and `BigInt` 100ns CPU/IO/`OtherTransferCount` deltas) and cross-platform `FallbackNoopProbe`.
- Multi-dimensional process attribution matcher (`high`/`medium`/`low`/`none` confidence), two-phase orphan grandchild topology tracking (`GRANDCHILD_HANDLE_LEAK`), secondary on-demand `Get-NetTCPConnection -State Listen` port detection, and debounced 6-state diagnostics (`ACTIVE`, `SILENT_COMPUTING`, `NEEDS_APPROVAL`, `SUSPECTED_DEADLOCK`, `ZOMBIE_STALE`, `DONE`/`FAILED`) with structured root causes and `wakeupNeeded` signals.
- Proper terminal state classification for tasks canceled via `manage_task(kill)` (`was canceled with result:`).

#### Source-Level Governance Hooks, Rules & Zero-Token Alerts

- Sub-75ms zero-dependency synchronous Lifecycle Hooks (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`, `PreInvocation`, `PostInvocation`) with strict Fail-Open behavior.
- Tiered `PreToolUse` (`run_command`) governance: non-destructive unbuffered Python injection on safe single-line commands, hard `deny` with actionable PowerShell 5.1 rewrites for detached handle-leak patterns (`Start-Process` without `-Wait` and stream redirection, `cmd /c start`, etc.), `# agy-vitals:allow` single-use escape hatch, and persisted strict-mode toggle.
- Four-guard `Stop` circuit breaker (zero forced continuation) and zero-token `metadata.user_markdown` inline alerts (`systemMessage: ""`) with 5-minute per-alert cooldown.
- Built-in `< 3 KB` `rules/AGENTS.md` command hygiene rules and on-demand `skills/vitals-triage/SKILL.md` triage playbook.

#### Optical Multi-Surface UI, Subagent Lineage Tree & Persistent Settings

- Optical 6-state capsule UI with graded breathing indicators (`prefers-reduced-motion` compliant), fixed 8-slot summary filter bar, two-tier progressive task cards, and smart terminal task folding.
- Recursive multi-level subagent lineage tree (`Parent Session -> Subagent -> Grandchild / Background Commands`) with depth-capped narrow-pane indentation, `+N past subagents` folding, and upward `NEEDS_APPROVAL` amber highlighting.
- Server-backed persistent Settings panel (`vitals_get_prefs` / `vitals_update_prefs` -> `${PLUGIN_DATA}/ui-prefs.json`, zero `localStorage`) with real-time threshold validation and hot reload.

#### Safe One-Click Rescue, Wakeup, Model Read-Only Tool & Auto-Escalate

- Strictly `app`-only `vitals_rescue_kill_tree` enforcing 5 safety guardrails (self/ancestor/system/host blocklist with `/T` descendant verification, authoritative snapshot D-01 eligibility & confidence check, live single-shot CIM `CreationDate` TOCTOU verification per root & orphan PID, numeric exit-code `taskkill /PID <pid> /T /F` with Exit Code `128` idempotency, and redacted rotating `${PLUGIN_DATA}/rescue-audit.jsonl`) paired with an inline high-risk confirmation bar (`KillConfirmBar`).
- One-click raw log opening via `com.google.antigravity/toggle-aux-pane` (`pathToFileURL()`) with seamless `-32601` / error fallback to `LiveLogDrawer`.
- One-click session wakeup via `app.sendMessage()` in `aux_pane` (auto-degrading to `Copy Wakeup Prompt` in `global`) and one-click redacted Markdown / JSON diagnostic reports (last 40 lines / 8 KB, ANSI-stripped) with `document.execCommand("copy")` sandbox fallback and unified task-scoped `Dismiss Notice` preview.
- Model-visible read-only diagnostics tool `vitals_get_diagnostics` (`visibility: ["model", "app"]`, `< 50 KB` progressive trimming, auto-renders compact `inline` card), strictly isolated from all 10 `app`-only tools.
- Configurable opt-in **Auto-Escalate to Model** (`aux_pane` `app.sendMessage()` + `${PLUGIN_DATA}/escalate-state.json` grace window, `incidentFingerprint` deduplication, 5-second cancelable countdown banner, and customizable per-task cooldown, per-session cooldown, and per-session cap with `0 = disabled/unlimited`).
