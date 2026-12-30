# Changelog

All notable changes to **AGY Vitals** (`agy-vitals`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.1.2] - 2026-12-30

### Security

- **Dual-Layer MCP UI Capability Gating for Non-UI Hosts (`src/server/mcp/create-server.ts`, `src/server/mcp/register-tools.ts`)**: Added `isUiCapableClient(server)` checking `io.modelcontextprotocol/ui` (via `@modelcontextprotocol/ext-apps/server`'s `getUiCapability()`) and `com.google.antigravity/ui` during MCP initialization (`capabilities.tools.listChanged: true`). On non-UI MCP clients such as **Antigravity CLI (`agy`)**, **Antigravity for VS Code**, and **Antigravity IDE** (which do not render `ui://` iframes and ignore `_meta.ui.visibility`), AGY Vitals now automatically disables all **18 `app`-only tools** (including `vitals_rescue_kill_tree`) and all **3 UI entrypoint tools** (`vitals_open_session`, `vitals_open_global`, `vitals_show_snapshot`) on `oninitialized` with a single batched `sendToolListChanged()`, plus enforces a synchronous call-time guard in every UI-dependent handler to block race-window invocations. Read-only `vitals_get_diagnostics` stays available across all hosts.

### Fixed

- **Host-Aware `brainRoot` Resolution from `${PLUGIN_DATA}` (`src/server/telemetry/brain-scanner.ts`, `src/server/telemetry/telemetry-service.ts`, `src/server/telemetry/transcript-parser.ts`)**: Updated `resolveDefaultBrainRoot(env, dataDir)` to resolve in priority order: (1) explicit `AGY_VITALS_BRAIN_ROOT` / `--brain-root`, (2) sibling `../../brain` derived from `--data-dir` (`${PLUGIN_DATA}`) strictly when its parent directory is `plugin_data` (automatically matching `~/.gemini/antigravity/brain`, `~/.gemini/antigravity-cli/brain`, and `~/.gemini/antigravity-ide/brain` without mis-resolving arbitrary temp directories), and (3) fallback to `~/.gemini/antigravity/brain`. Added `"antigravity-cli"` and `"antigravity-ide"` to `IGNORED_DIR_NAMES` in `transcript-parser.ts`.

### Improved

- **Enriched Redacted Plain-Text `vitals_get_diagnostics` Output & Non-UI Guidance (`src/server/diagnostics/model-diagnostics.ts`)**: Preserved the existing single-line header summary in `content[0].text` while appending concise, fully redacted, severity-sorted plain-text task lines (health state, `taskKey`, title, `rootCause`, quiet duration, PID/ports, WSL guest verdict, suggested actions, and bounded log tails) strictly under the `50 KB` envelope budget. Passed `hostUiSupported` from MCP capability negotiation so non-UI hosts receive plain-text remediation steps instead of UI-panel button prompts.
- **Bilingual Platform Compatibility Documentation (`README.md`, `README.zh-CN.md`)**: Clarified that full interactive monitoring, safe rescue UI, wakeup, context pills, insights, and rule workbench require **Google Antigravity App (Antigravity 2.0)**, while CLI / VS Code / Antigravity IDE automatically run in plain-text safety degradation mode.

## [2.1.1] - 2026-12-27

### Fixed

- **Forked / Truncated-Transcript Orphan `task-N.log` False `ZOMBIE_STALE` Alerts (`src/server/telemetry/transcript-parser.ts`)**: Tracked `seenStepIndices` in `TranscriptSessionState` (pruned symmetrically on `USER_INPUT` rewind) and added a 3-layer disk fallback filter in `scanSessionFilesystemTelemetry()` — skipping slots already occupied in `transcript.jsonl` by non-background steps, skipped step gaps (`stepIndex <= maxSeenStepIndex`), and future copied logs that are already silent (`>= silentThresholdMs`) or older than `lastEventTs` by `> 5s`, eliminating permanent false `ZOMBIE_STALE` alerts caused by Antigravity copying post-fork task logs when branching a conversation while preserving legitimate transient disk logs.
- **`isSameSessionMainLoopBusy()` Observer-Effect Self-Concealment & `exitDeliveryPending` Passthrough (`src/shared/constants.ts`, `src/shared/types.ts`, `src/server/diagnostics/health-state-machine.ts`, `src/server/diagnostics/model-diagnostics.ts`)**: Added single numeric literal `ZOMBIE_EXIT_DELIVERY_MAX_QUIET_MS = 90_000` so `isSameSessionMainLoopBusy()` only suppresses `ZOMBIE_STALE` within the fresh exit-delivery window and never conceals stale zombies (`>= 90s` quiet) when Wakeup, Auto-Escalate, or `vitals_get_diagnostics` refreshes session activity timestamps. Exposed optional `exitDeliveryPending` on `ModelDiagnosticsTaskSummary` (with runtime type-guard validation and accurate read-only guidance during the brief delivery grace window).
- **`HistoryLedger` Terminal Anti-Regression Guard (`src/server/analytics/history-ledger.ts`)**: Hardened `buildUpsertedTask()` so already-terminal (`DONE` / `FAILED`) records are never downgraded back to non-terminal / `ZOMBIE_STALE` by undated or older `taskKind: "unknown"` samples without verifiable restart evidence (`startedAt > existing.finishedAt`).

## [2.1.0] - 2026-12-25

### Added

#### On-Demand Read-Only WSL2 Guest-Side Lightweight Probe (`WSLG-01..03`)

- **Zero-Daemon, Zero-New-Switch WSL2 Guest Probe (`src/server/probe/wsl-guest-probe.ts`)**: Automatically inspects running WSL2 guest `/proc` state on demand when a matched Win32 `wsl.exe` / `wslhost.exe` task stays silent past `deadlockConfirmMs` (keeping `SettingsView` at `role="switch" === 5` with zero new toggles). Enforces dual anti-cold-start protection (`wsl.exe --list --running --quiet` 15s TTL + strict `-d` allowlist `/^[A-Za-z0-9_][A-Za-z0-9._-]*$/` with no default-distro fallback), per-distro single-flight / `15s` cooldown / `4s` timeout, dual UTF-8 (`WSL_UTF8=1`) & UTF-16LE Buffer decoding, static zero-interpolation POSIX `/bin/sh` `/proc` collection (`stat`, `cmdline`, `wchan`, `fd/0`, `/proc/net/tcp`, `512`-PID cap skipping kernel threads, `===AGY_END===` truncation guard), and full Fail-Open resilience.
- **In-Memory Linux Subtree Matcher & Tiered Health Arbitration (`src/server/diagnostics/wsl-process-matcher.ts`, `health-state-machine.ts`)**: Matches Windows `wsl.exe` tasks (supporting quoted Windows paths like `"C:\WINDOWS\system32\wsl.exe"` and Antigravity PowerShell preambles) to Linux process subtrees purely in memory without leaking raw `cmdline` or paths into `WslGuestDiagnostics`. Fuses guest signals with `sampledAtMs` anti-double-count protection and tiered arbitration: active Linux CPU/I/O growth (`active_compute`), established TCP waits (`remote_wait`, including `hrtimer_nanosleep`), and `/dev/null` non-interactive waits (`non_interactive_wait`) stay `SILENT_COMPUTING`; 2 consecutive new zero-growth samples blocked in `pipe_read` / `anon_pipe_read` (Linux 6.18+) / `n_tty_read` / `tty_read` / `do_poll` (with `pipe`/`tty` stdin) escalate to high-confidence `SUSPECTED_DEADLOCK (STDIN_BLOCKED)` (`opaqueTimeoutOnly: false`), retaining safe one-click Win32 `Kill Tree` on the client subtree while never touching `vmmem` / `vmmemWSL` / `wslservice.exe`.
- **Progressive Bilingual UI, Model Diagnostics & `T1–T7` Regression Matrix**: Refined `TaskCapsuleRow` boundary badges (`boundary.wsl_active_compute`, `boundary.wsl_remote_wait`, `boundary.wsl_non_interactive_wait`, `boundary.wsl_stdin_blocked`) and `LiveLogDrawer` structured sanitized guest health summary (`drawer.healthWsl*` / `drawer.healthWslFallback`, `673` paired `en`/`zh-CN` keys), exposed redacted `wslGuestSummary` + English suggestions in `vitals_get_diagnostics`, and added centralized `tests/integration/v21-regression-matrix.test.ts` (`62` test files / `639` tests total).

#### Cross-Boundary Proxy Guard & Dynamic Timeout Grace (`PREC-01`, `PREC-04`)

- **Orthogonal `boundaryKind` & `probeConfidence` Decoupling**: Classified `wsl_vm` (`wsl.exe`/`wslhost.exe`), `remote_ssh` (`ssh.exe`/`plink.exe`), and `container_proxy` (`docker.exe`/`podman.exe`/`kubectl.exe`/`adb.exe`) independently from `probeConfidence`, keeping Win32 zero-growth cross-boundary tasks in `SILENT_COMPUTING` until strong evidence or dynamic fallback grace (`opaqueTimeoutOnly: true` blocks `Auto-Escalate` while confirmed deadlocks retain one-click `Kill Tree`). Added `vmmem`, `vmmemwsl`, and `wslservice.exe` to both process exclusion and Guard 1 anti-kill blocklists.
- **`NotificationTimeoutSeconds` Dynamic Grace**: Extracted `NotificationTimeoutSeconds` from `transcript.jsonl` (`PLANNER_RESPONSE.tool_calls`) and `PreToolUse` hook events (`dist/hooks/entry.cjs` `19,887 B < 20,480 B`) to raise opaque-boundary fallback deadlines within `[600s, 1800s]` without delaying native Windows deadlock detection.

### Fixed

- **Bounded Log-Tail Diagnostics & Root-Cause Classifier Refactor (`PREC-02`, Bug B)**: Wired on-demand bounded `<= 8 × 2_048 B` `readLogTailWindow()` log-tail inspection (`logTailHintByTaskId`, zero disk reads when active) into `OsProbeCoordinator`. Refactored `classifyDeadlockRootCause()` with per-segment non-interactive exemptions (`</dev/null`, `< NUL`, `ssh -n`, `BatchMode=yes`, `--yes`, `--no-input`), removed the Python `-u` / `PYTHONUNBUFFERED=1` inverse penalty and unconditional `STDIN_BLOCKED` catch-all, narrowed strong log-tail evidence to the last 2 non-empty lines, and added `OPAQUE_PROXY_WAIT` / `UNKNOWN_SILENT` bilingual root causes (`bg-status-info` tone).
- **`ZOMBIE_STALE` Debounce & Main-Loop Busy Gate (`PREC-03`)**: Required `>= 2` distinct fresh `match=none` probe samples (`lastSampledAtMs` dedupe) plus `deadlockConfirmMs`, and added a `45s` same-session main-loop busy gate (`transcript.jsonl` `mtimeMs` + `events.jsonl` timestamps strictly newer than `taskStartedAtMs`) that holds `SILENT_COMPUTING` (`exitDeliveryPending: true`, `wakeupNeeded: false`) while exit delivery is queued behind an active turn.
- **History Ledger & Command Fingerprint Integrity (`LDGR-01..03`, Bugs A/C/D)**: Froze terminal `quietDurationMs` (`transcript-parser.ts`) and `maxQuietDurationMs` (`HistoryLedger.buildUpsertedTask()` when `wasTerminal && isTerminal`) to stop redundant 5s disk rewrites; aligned `HistoryLedger` `rootCause` with peak severity (`getPeakHealthSeverityRank()`) so transient `PROCESS_EXITED_STALE_STATE` never overwrites peak `SUSPECTED_DEADLOCK`; added linear quote-aware `<HEREDOC>` folding for PowerShell here-strings (closed/empty/truncated) and POSIX `<<` / `<<-` heredocs with single-token `executable` sanitization plus read-only legacy clamping in `analytics.ts`.
- **Breathing-Dot Left-Edge Halo Clipping (D-13)**: Removed outer `overflow-hidden` wrappers around status breathing dots in `TaskCapsuleRow` and `SubagentNodeRow` while preserving `min-w-0 flex-1` and `truncate` on titles so optical halos render symmetrically on all 4 sides.

## [2.0.2] - 2026-12-16

### Fixed

- **Telemetry Snapshot `512 KiB` Payload Overflow (`TELEMETRY_TOOL_ERROR` Lockout)**: Added `src/server/mcp/telemetry-budget.ts` (`fitTelemetrySnapshotUnderBudget`) and wired it into both `vitals_list_tasks` and `vitals_retry_conversation`. Outbound MCP response copies now deduplicate `sessions[].tasks` to `[]` (eliminating ~50% redundant serialization while `buildLineageForest()` losslessly re-attaches tasks from top-level `snapshot.tasks` and `isTelemetrySnapshot()` remains 100% valid), cap oversized outbound `commandLine` / `rootCommandLineRedacted` (`512` chars) and `title` (`200` chars) without mutating internal `TelemetryService` state, and progressively trim extreme snapshots across 4 priority stages (compact strings + strip optional `subagent.workspaceUris` -> trim unreferenced empty historical `subagents` by `spawnStepIndex` -> binary-trim non-focused then focused terminal `DONE`/`FAILED` tasks & `sessionCatalog` while always protecting active/alert/`NEEDS_APPROVAL`/`wakeupNeeded` tasks -> severity fallback), keeping `summary` totals accurate and responses strictly `< 524,288 B`.
- **Actionable Telemetry Tool Error Surfacing**: Added `extractTelemetryToolError()` in `src/ui/bridge/use-mcp-app.ts` (`refreshTelemetry`, `retryConversation`, `readLogTail`) so server `isError` responses are no longer swallowed into generic `TELEMETRY_TOOL_ERROR`. Budget overflows map to `TELEMETRY_PAYLOAD_TOO_LARGE` with a dedicated bilingual banner (`workspace.error.payloadTooLarge` in `en.ts` / `zh-CN.ts`, `657` paired keys), other server errors surface with local Windows/POSIX paths redacted to `<PATH>` (`<= 120` chars), and `workspace.error.fetchFailed` now accurately guides users to check **Antigravity Plugins Manager** as well as `agy-vitals_core`.

## [2.0.1] - 2026-12-07

### Fixed

- **MCP Server Shutdown `EPIPE` Infinite Loop & Orphan Lock (Windows)**: Added `src/server/safe-stderr.ts` (`isBrokenPipeError`, `stderrBroken` guard, `safeWriteStderr`, `safeLogStderr`) and routed all `src/server/` stderr writes through it; hardened `src/server/index.ts` with `stderr`/`stdout`/`stdin` `error` and `stdin` `end`/`close` listeners, `SIGBREAK`/`SIGHUP` signal handlers, non-recursive `uncaughtException`/`unhandledRejection` broken-pipe short-circuiting, quiet disconnect shutdown, and a `2,000 ms` `unref()` forced-exit watchdog. Eliminates 100%+ single-core CPU spin and lingering orphan `node.exe` locks on the plugin directory when Antigravity or VS Code exits (verified `< 10 ms` clean exit with code `0`).
- **Idle Telemetry ~5.5% CPU & Metadata I/O Spin**: Switched `createVitalsServer()` to lazy telemetry startup by default (preserving explicit `autoStartTelemetry: true` compatibility), added deadlock-free `TelemetryWatcher.pause()` / `start()` / `isActive()` lifecycle control, and added single-flight lazy start + `60,000 ms` (`TELEMETRY_IDLE_PAUSE_MS`) idle auto-pause/auto-resume with `activeOperationCount` protection in `TelemetryService`. Idle MCP servers with no open panel drop to `~0%` CPU and zero background `fs.stat` polling while resuming seamlessly on the next tool call.
- **Live `run_command` `NEEDS_APPROVAL` Detection & Subagent Task Badge Disambiguation**: Extended `BridgeEvent` / `PreToolUse` hook capture with `BypassSandbox` and `WaitMsBeforeAsync`, added tiered `synthesizeDanglingApprovalTasks()` (`ask`/`force_ask` `0 ms`, `bypassSandbox` `2,000 ms`, normal `max(8_000, min(waitMs ?? 5_000, 10_000) + 4_000)` with 5 clear guards and `1,800,000 ms` TTL) plus early registered subagent discovery so live manual-approval gates highlight amber `Approval` / `待审批` and propagate upward before `task-*.log` is created (while skipping transient approval-pending rows in `HistoryLedger`). Prefixed subagent task badges with a muted 4-character conversation ID (`<id4>/task-N` + full `taskKey` hover tooltip) in `TaskCapsuleRow` and `LiveLogDrawer` to distinguish them from main-session `task-N` badges.
- **`KillConfirmBar` 15s Wakeup Cooldown & `Resend Wakeup` State**: Wired `wakeupFeedback`, `wakeupBusy`, `wakeupCooldownSeconds`, and `wakeupPreviouslySent` into the post-kill green receipt's `Wakeup Session` button (`ready` → 15s disabled `Wakeup Sent (retry in Xs)` countdown → unlocked `Resend Wakeup` fallback, reusing existing bilingual i18n keys), preserved `wakeupSentAtByTaskId` across 2.5s telemetry polls while an ok kill receipt stays open on terminal `Failed` tasks (`wakeupNeeded === false`), and added a synchronous `wakeupInFlightTaskIdsRef` guard against concurrent double-clicks.
- **1-Step Lagged Host Theme CSS Variables on `Session` & `Global`**: Added `HostThemeVariableGuard` (`src/ui/bridge/theme-guard.ts`) to detect polarity contradictions in Antigravity's `ui/notifications/host-context-changed` notifications (e.g. `theme: "dark"` paired with stale light `#f4f7fb` variables) using safe bounded color luminance parsing with neutral mid-gray deadbands. Passing matching/indeterminate updates through verbatim, it archives lagged tokens into their true `light`/`dark` cache bucket, restores cached real host variables when available, or clears stale inline `--color-*` properties to reveal accessible dual-polarity `--vitals-fb-*` fallbacks in `:root` and `:root[data-theme="dark"]` (`src/ui/styles/theme.css`, preserving honest `Fallback` reporting in `ThemeTokenSwatchesCard`).

## [2.0.0] - 2026-12-04

### Added

#### Bilingual UI & Extensible i18n Framework

- Added a zero-dependency extensible i18n engine (`en` single source of truth + `registerLocalePack()` registry with automatic `en` fallback) with **656 statically verified paired `en` / `zh-CN` keys** across all UI surfaces.
- Added automatic `hostContext.locale` detection (`zh-*` -> `zh-CN`), manual `Auto` / `English` / `简体中文` selector in **Settings**, and cross-iframe preference sync via `ui-prefs.json` (`TelemetrySnapshot.uiPrefs`).
- Kept all wire formats (wakeup prompts, redacted diagnostic reports, context pills, and model tool payloads) in deterministic English and physically isolated locale catalogs from `dist/hooks/entry.cjs`.

#### SEP-1865 Diagnostic Context Pill (`app.updateModelContext()`)

- Added single-task and current-session alert context attachment to the composer via `app.updateModelContext()` in two UTF-8-safe plain-text granularities: `compact` (`<= 2 KB`) and `with_log_tail` (`<= 6 KB`), with bounded Lane B log fetching (`<= 2` concurrent) and default granularity selection in **Settings**.
- Guarded direct attachment behind `canDirectAttachContext()` (`focusSource === "host"` on `aux_pane` / `inline`); `global`, pinned views, and foreign-session tasks safely degrade to clipboard copy of the redacted context.
- Added a persistent top-level `AttachedContextPillBar` (`Refresh` / `Clear` via `{ content: [] }`) and a permanent **Context Pill Self-Test** card in **Host Diagnostics**.

#### Cross-Session Reliability Insights & History Ledger

- Added dual-chain (`ingestChain` / `writeChain`) atomic `HistoryLedger` storing `${PLUGIN_DATA}/task-history.jsonl` and `${PLUGIN_DATA}/analytics-meta.json` with automatic NTFS-safe rotation (`2,000` records / `2 MiB` -> keeps `1,500`), `clearedAt` watermark anti-resurrection, strict read-only preservation of `${PLUGIN_DATA}/rescue-audit.jsonl`, full `FS-Only Mode` support, and zero `steps/` scanning.
- Added semantic command fingerprinting (`Command Fingerprint`) and strict credential/`<USER>` path redaction (`redactAnalyticsCommandText`).
- Added 2 strictly `app`-only MCP tools (`vitals_get_analytics`, `vitals_clear_analytics`) and a 3-surface **Reliability Insights** view (`7d` / `30d` / `All`, `Current Session` / `All Sessions`, 4 KPIs with pure `deny + rewrite` and layered `warn` / `rescue` counts, Root Cause Distribution, Top Hang & Governance Patterns, redacted Markdown/JSON export, and `inline` Clear History suppression).
- Added incremental `events.jsonl` polling serialized via `bridgePollChain` inside `TelemetryService.getAnalytics()` so live `PreToolUse` events surface while `InsightsView` pauses task polling.

#### Configurable Custom Hygiene Rule Packs (`schemaVersion: 1`)

- Compacted `dist/hooks/entry.cjs` (`19,251 B < 20,480 B`) using `process.getBuiltinModule` and upgraded `PreToolUse` (`run_command`) to a **5-tier evaluation chain**: 4 locked built-in hard denies -> custom `deny` -> built-in `python_unbuffered` rewrite -> custom `warn` -> allow (plus `hint` in Dry-Run only), with `fs.existsSync()` zero-read fast path and sub-75ms 200-rule latency on Windows.
- Added declarative `RulePack` validation (`src/shared/hygiene-rules.ts`): `commandPrefix` / `substring` / `regex` (`i`, `m` flags), up to `8` `substring` / `regex` exemptions per rule, capacity caps (`20` packs / `200` total rules / `50` per pack / `128 KiB` JSON import), slug & Windows NTFS reserved device-name checks, **zero-dependency single-pass static ReDoS guard** (rejecting backreferences, lookarounds, ES2025 inline modifier groups `(?i:...)`, nested/nullable quantifiers, ambiguous alternations, and bounds `> 100`), and 4 static conflict warnings capped at `100` (`MAX_RULE_CONFLICTS`).
- Added server-side `RulePackStore` (`${PLUGIN_DATA}/rule-packs/*.json` -> atomic compiled `${PLUGIN_DATA}/active-rules.json`), overwrite version/count diff previews, and **6 strictly `app`-only MCP tools** (`vitals_list_rules`, `vitals_save_rule_pack`, `vitals_save_local_rule`, `vitals_toggle_rule`, `vitals_delete_rule`, `vitals_test_rules`), bringing total tools to **22** (`4` model-visible + `18` `app`-only).
- Added a 3-tab **Hygiene Rule Packs** UI (`Rule List`, zero-write `Dry-Run Tester`, `Import & Draft` supporting paste, local `.json` upload, offline starter pack `community-cli-hygiene`, and single-rule drafting into `local-custom`), plus a one-click **Draft Rule** bridge from **Reliability Insights**.
- Added dedicated bilingual configuration documentation: [docs/custom-rule-packs.md](docs/custom-rule-packs.md) and [docs/custom-rule-packs.zh-CN.md](docs/custom-rule-packs.zh-CN.md).

### Fixed

- **High-DPI Narrow-Pane Header Layout**: Hardened `SurfaceHeader` and `FsOnlyStatusBadge` with progressive responsive breakpoints (`400px` / `500px` / `580px` / `660px`) and `flex-1 overflow-hidden` so title/pills no longer overlap or jitter right-hand icon buttons in narrow side panes at 150% DPI scaling.
- **Rules Payload & Conflict Resilience**: Capped conflict output (`MAX_RULE_CONFLICTS = 100`) and added `fitRulesPayloadUnderBudget()` so dense overlapping packs stay within the `262,144 B` budget without blocking `vitals_toggle_rule` / `vitals_delete_rule`.
- **Static 7d Fixture Date Drift**: Added `rebaseTimestampsToNow` in `tests/server/telemetry-tools-e2e.test.ts` so `7d` analytics window tests never drift past fixture dates.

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
