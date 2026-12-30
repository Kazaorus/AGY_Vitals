<div align="center">
  <img src="plugin/assets/logo.svg" alt="AGY Vitals Logo" width="72" height="72" />
  <h1>AGY Vitals</h1>
  <p><strong>Native Background Task Diagnostics, Bilingual UI, Context Pills, Reliability Analytics, Custom Rule Packs &amp; Safe Rescue for Google Antigravity 2.0</strong></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0" /></a>
    <a href="https://github.com/Kazaorus/AGY_Vitals/actions/workflows/ci.yml"><img src="https://github.com/Kazaorus/AGY_Vitals/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.22.0-339933.svg" alt="Node.js >= 22.22.0" />
    <img src="https://img.shields.io/badge/Antigravity-2.0_Native_Plugin-6366f1.svg" alt="Antigravity 2.0 Native Plugin" />
    <img src="https://img.shields.io/badge/Zero_Host_Patch-100%25_Official_APIs-10b981.svg" alt="100% Official APIs" />
  </p>

  <p>
    <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a> · <a href="docs/custom-rule-packs.md">Rule Packs Guide</a> · <a href="CHANGELOG.md">Changelog</a> · <a href="SECURITY.md">Security</a>
  </p>
</div>

---

## Why AGY Vitals?

When running asynchronous background commands or multi-agent workflows in **Google Antigravity 2.0** (especially on **Windows 10/11**), tasks frequently hit silent failure modes:

- **Detached Grandchild Pipe-Handle Leaks**: `Start-Process` without `-Wait` and redirected streams (or `cmd /c start`) leaves orphan grandchild processes holding stdout/stderr handles open forever.
- **Unflushed Output & Interactive `stdin` Deadlocks**: Buffered Python/CLI scripts or unexpected prompts sit completely silent while Antigravity waits indefinitely.
- **Hidden Subagent Permission Gates (`NEEDS_APPROVAL`)**: Deep child subagents pause waiting for approval while the parent conversation appears stalled.
- **Silent Completion & Stale `RUNNING` Zombies**: Underlying OS processes finish or exit without waking the conversation UI.

**AGY Vitals** solves these problems end-to-end using **100% official Antigravity 2.0 extension paths** (SEP-1865 MCP Apps, Lifecycle Hooks, `rules/AGENTS.md`, `skills/`, and `ConversationService`) — **zero Electron host patching, zero CDP DOM injection, zero external daemon, and zero `node_modules/` in the deployed plugin bundle**.

> **What's New in `v2.1.2` (`v2.1.x`):** Adds **non-UI MCP host plain-text degradation & safety compatibility** for **Antigravity CLI (`agy`)**, **Antigravity for VS Code**, and **Antigravity IDE** — automatically hiding/blocking all 18 `app`-only tools (including `vitals_rescue_kill_tree`) and 3 UI entrypoints on hosts without `io.modelcontextprotocol/ui`, auto-deriving each host's `<app_data_dir>/brain` from `${PLUGIN_DATA}`, and enriching redacted plain-text `vitals_get_diagnostics` output (`< 50 KB`) — building on `v2.1.1`'s forked-session orphan log filter, `90s` `ZOMBIE_STALE` busy-gate cap, and `HistoryLedger` anti-regression guard, and `v2.1.0`'s cross-boundary proxy guard & on-demand read-only WSL2 Guest `/proc` probe. See [CHANGELOG.md](CHANGELOG.md) for the full release history.

---

## Multi-Surface Showcase

AGY Vitals ships a single self-contained `ui://agy-vitals/app.html` (`~952 KB`, strict `default-src 'none'` CSP) with a responsive high-DPI 5-view header that adapts automatically to Antigravity's light/dark theme tokens across all three native surfaces:

| Surface                  | Entrypoint         | Primary Focus                                                                                                                                                                                                                                            |
| ------------------------ | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Session (`aux_pane`)** | Side Pane `+` Menu | Host-bound conversation & subagent lineage (`Host Bound` / `Pinned`), inline ANSI log drawer, raw log open, **Context Pill** attachment, **Reliability Insights**, **Hygiene Rule Packs**, `app.sendMessage()` wakeup, 5-guard rescue, and Auto-Escalate |
| **Global (`global`)**    | Left Sidebar       | Cross-session health board across up to 20 active conversations, pinned alerts, 3D filter bar (state + session + keyword), split-pane ANSI log viewer, **Reliability Insights**, **Hygiene Rule Packs**, and capability-gated copy degradation           |
| **Snapshot (`inline`)**  | Conversation Card  | Compact `<= 800px` inline diagnostic snapshot via `vitals_show_snapshot` or model `vitals_get_diagnostics`, supporting **Context Pill** attachment and read-only **Reliability Insights** (`Rules` and `Clear History` hidden for compactness)           |

<table>
  <tr>
    <td align="center" width="33%">
      <strong>Session Side Pane (<code>aux_pane</code>)</strong><br />
      <img src="docs/screenshots/surface-session.png" alt="AGY Vitals Session Side Pane" width="100%" />
    </td>
    <td align="center" width="33%">
      <strong>Global Sidebar Board (<code>global</code>)</strong><br />
      <img src="docs/screenshots/surface-global.png" alt="AGY Vitals Global Sidebar Board" width="100%" />
    </td>
    <td align="center" width="33%">
      <strong>Inline Snapshot Card (<code>inline</code>)</strong><br />
      <img src="docs/screenshots/surface-inline.png" alt="AGY Vitals Inline Snapshot Card" width="100%" />
    </td>
  </tr>
</table>

> _Tip: See [docs/screenshots/README.md](docs/screenshots/README.md) for screenshot capture slots and privacy guidelines._

---

## Key Features

### 1. Six-State Optical Health Diagnostics, Cross-Boundary Guard & On-Demand WSL2 Guest Probe

- **Zero Polling When Active**: Running tasks producing log output trigger **zero** OS process queries.
- **Batched Windows 11/10 CIM Probe**: Only when a shell task goes silent past the configurable threshold (`15s` default) does `Win32ProcessProbe` execute a single-flight batched PowerShell 5.1 `Get-CimInstance Win32_Process` query (UTF-8, `@(...)` array normalization, `BigInt` 100ns CPU + disk I/O + `OtherTransferCount` deltas — zero deprecated `wmic.exe`).
- **Opaque Cross-Boundary Proxy Guard & Bounded Log-Tail Diagnostics (`v2.1.0`)**: Decouples `probeConfidence` from `boundaryKind` (`wsl_vm`, `remote_ssh`, `container_proxy`), blocks `vmmem`/`vmmemwsl`/`wslservice.exe` in both exclusion and Guard 1 kill lists, respects `NotificationTimeoutSeconds` (`[600s, 1800s]` fallback grace), inspects up to `8 × 2 KB` log tails on demand for silent candidates, and adds `ZOMBIE_STALE` 2-sample + `45s` same-session busy gating (`exitDeliveryPending`) to eliminate false positives during long builds or queued exit notifications.
- **On-Demand Read-Only WSL2 Guest `/proc` Probe (`v2.1.0`)**: With zero external daemon and zero new Settings toggles (`role="switch" === 5`), automatically samples already-running WSL2 distros (`15s` cooldown, `4s` timeout, strict `-d` allowlist, never cold-starts stopped distros, static zero-interpolation `/bin/sh` `/proc` script) to distinguish active Linux CPU/I/O (`active_compute`), active TCP remote waits (`remote_wait`), and `/dev/null` non-interactive waits (`non_interactive_wait`) from confirmed `stdin` pipe/TTY deadlocks (`pipe_read`, Linux 6.18 `anon_pipe_read`, `n_tty_read`, `tty_read`, `do_poll`) — surfacing redacted guest evidence in `TaskCapsuleRow`, `LiveLogDrawer`, and `vitals_get_diagnostics` while allowing one-click Win32 `Kill Tree` without touching `vmmemWSL`.
- **Two-Phase Orphan Grandchild Topology & Port Detection**: Traces detached orphan grandchildren (`GRANDCHILD_HANDLE_LEAK`) and runs secondary on-demand `Get-NetTCPConnection -State Listen` checks only for deadlocked/zombie trees to surface lingering ports (e.g. `:3000`, `:5173`).
- **Cross-Platform Abstraction**: Pluggable `IOsProcessProbe` and `IProcessKiller` automatically fall back cleanly on Linux/macOS (`FallbackNoopProbe` / `FallbackNoopProcessKiller`).

| Health State         | Indicator                     | Meaning                                                                                            |
| -------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------- |
| `ACTIVE`             | Soft green breathing (`2.4s`) | Log output actively streaming                                                                      |
| `SILENT_COMPUTING`   | Steady blue micro-ring        | Log quiet, but OS CPU / disk I/O / `OtherTransferCount` is growing                                 |
| `NEEDS_APPROVAL`     | Amber pulse (`1.8s`)          | Subagent or tool paused at an Antigravity permission gate (propagates up the lineage tree)         |
| `SUSPECTED_DEADLOCK` | Rapid red halo (`1.4s`)       | Confirmed zero OS progress past debounce threshold, or detached grandchild holding pipes open      |
| `ZOMBIE_STALE`       | Rapid red halo (`1.4s`)       | OS process exited while session state remained `RUNNING`                                           |
| `DONE` / `FAILED`    | Static green / red dot        | Terminal task (including cleanly canceled tasks via `manage_task(kill)`); alerts if `wakeupNeeded` |

### 2. Source-Level Governance Hooks, Rules & Zero-Token Inline Alerts

- **Sub-75ms Zero-Dependency CJS Hook (`dist/hooks/entry.cjs`, `19.9 KB < 20 KB`)**:
  - `PreToolUse` (`run_command`): Runs a single-pass PowerShell 5.1 lexical scanner (ignoring quoted strings and here-strings) and evaluates **5 fixed tiers**: 4 locked built-in hard denies (`Start-Process`/`saps`/`start`, `cmd /c start`, `[Diagnostics.Process]::Start()`, `wscript.exe`) → custom `deny` rules → automatic `$env:PYTHONUNBUFFERED='1'; ` rewrite on safe single-line Python/Pytest commands → custom `warn` rules → allow. Short-circuits via `fs.existsSync()` when no custom `active-rules.json` is present.
  - `PostToolUse` (`run_command|invoke_subagent|manage_task`): Appends redacted execution metadata (including `matchedRuleId` and `warn` decisions) to `${PLUGIN_DATA}/events.jsonl` to boost PID attribution and feed analytics.
  - `Stop`: Strict 4-guard circuit breaker (`continuationActive` → `terminationReason` → `fullyIdle` → idempotent lock) with **zero forced continuation loops**.
  - `PreInvocation` / `PostInvocation`: Renders concise `metadata.user_markdown` alerts (`systemMessage: ""`) with 5-minute deduplication cooldown — **zero token pollution** in model context.
- **Built-in `rules/AGENTS.md` (`< 3 KB`) & `skills/vitals-triage/SKILL.md`**: Teaches agents Windows background command hygiene and structured deadlock triage.

### 3. Configurable Custom Hygiene Rule Packs (`v2.0.0`)

- **100% Offline Declarative JSON (`schemaVersion: 1`)**: Manage up to `20` rule packs and `200` total custom rules (`<= 50` per pack) stored under `${PLUGIN_DATA}/rule-packs/*.json` and compiled atomically to the compact `{ v: 1, d, w }` runtime index `${PLUGIN_DATA}/active-rules.json` (`hint` and disabled rules are excluded from runtime execution).
- **Three Matchers + Exemptions**: Supports `commandPrefix`, `substring`, and `regex` (`i`/`m` flags only) with up to `8` `substring` or `regex` exemptions per rule.
- **Zero-Dependency Static ReDoS Guard**: Rejects unsupported flags, backreferences, lookarounds, unsupported group extensions (including ES2025 inline modifiers like `(?i:...)`), nested/nullable quantifiers, ambiguous quantified alternations, and quantifier bounds `> 100` before persisting.
- **Three-Tab `RulesView` (`aux_pane` & `global`, 6 `app`-only tools)**:
  - **Rule List**: Collapsed read-only 5 built-in core guards card, static conflict warnings (`builtin_precedence`, `python_rewrite_order`, `duplicate_pattern`, `prefix_shadow`, capped at `100`), per-pack & per-rule toggles, redacted **Copy JSON** export, and inline delete confirmations.
  - **Dry-Run Tester**: Server-side zero-write simulation of the full 5-tier chain (with optional `Strict PreToolUse` toggle and unsaved draft injection), surfacing `winningMatch`, `shadowedMatches`, `exemptedMatches`, and `hintMatches`.
  - **Import & Draft**: Offline JSON paste, local `.json` file upload (`<= 128 KiB`), one-click **Load Offline Example** starter pack, version/count diff overwrite confirmation, and a single-rule draft form saved to `local-custom` (defaulting to `warn`).
- **Dual Escape Hatches**: Append unquoted `# agy-vitals:allow` (or `<# agy-vitals:allow #>`) for single-command bypass, or switch **Strict PreToolUse Governance** off in Settings.

> **Full Guide:** See [Custom Hygiene Rule Packs Guide (`docs/custom-rule-packs.md`)](docs/custom-rule-packs.md) ([简体中文教程](docs/custom-rule-packs.zh-CN.md)) for the complete JSON Schema, ReDoS constraints, conflict diagnostics, UI walkthroughs, and ready-to-paste recipes.

### 4. Cross-Session Reliability Insights (`v2.0.0`)

- **Rotating Local History Ledger**: Dual-chain (`ingestChain` / `writeChain`) atomic persistence in `${PLUGIN_DATA}/task-history.jsonl` and `${PLUGIN_DATA}/analytics-meta.json` (auto-rotates at `2,000` records / `2 MiB` → keeps newest `1,500`). Works fully in **`FS-Only Mode`** and never scans historical `steps/`.
- **Semantic Command Fingerprinting & Redaction**: Groups recurring hangs and governance hits by normalized command fingerprint while strictly redacting `<USER>` paths and credentials.
- **Three-Surface `InsightsView`**: Filter by `7d` / `30d` / `All` and `Current Session` / `All Sessions` to inspect **4 KPIs** (Success Rate, Deadlock/Zombie Rate, Avg Quiet Duration, and pure Governance Blocks `deny + rewrite` with separate `warn` & `rescue` counts), **Root Cause Distribution**, and **Top Hang & Governance Patterns** with incremental `events.jsonl` polling.
- **Insights → Rule Draft Bridge**: Expand any top hang pattern in `aux_pane` or `global` and click **Draft Rule** to auto-derive a safe `severity: "warn"` rule draft directly in **Hygiene Rule Packs**.
- **Export & Safe Clear**: One-click redacted Markdown / JSON export with sandbox fallback preview. **Clear History** (hidden on `inline`) resets `task-history.jsonl` and advances the `clearedAt` watermark to prevent resurrection while keeping `${PLUGIN_DATA}/rescue-audit.jsonl` **strictly read-only and preserved**.

### 5. SEP-1865 Diagnostic Context Pill (`v2.0.0`)

- **Composer Context Injection (`app.updateModelContext()`)**: Attach a single task or current-session active alerts directly as a structured diagnostic context pill for your next prompt — in `compact` (`<= 2 KB`) or `with_log_tail` (`<= 6 KB`) UTF-8-safe plain text (configurable default in **Settings**).
- **Host-Bound Safety & Degradation**: Direct pill attachment requires verified host session binding (`focusSource === "host"`) on `aux_pane` or `inline`. On `global`, pinned sessions, or foreign-session tasks, AGY Vitals safely degrades to copying redacted context to the clipboard.
- **Persistent Bar & Host Self-Test**: A top-level `AttachedContextPillBar` tracks the active pill across views with **Refresh** and **Clear** (`{ content: [] }`), while **Host Diagnostics** includes a permanent **Context Pill Self-Test** card (`Test Attach (2 KB)` / `Test Replace (6 KB)` / `Test Clear`).

### 6. Bilingual UI & Extensible i18n (`v2.0.0`)

- **English & Simplified Chinese (`zh-CN`)**: `673` statically verified paired translation keys with zero external i18n runtime dependencies, physically isolated from `dist/hooks/entry.cjs` to protect hook size and cold-start speed.
- **Auto-Detection & Cross-Surface Sync**: Automatically maps `hostContext.locale` (`zh-*` → `zh-CN`, fallback `en`), lets you pick `Auto` / `English` / `简体中文` in **Settings**, and syncs across open iframes via `ui-prefs.json` (`TelemetrySnapshot.uiPrefs`). Extensible via `registerLocalePack()`.
- **Stable English Wire Formats**: Wakeup prompts, diagnostic reports, context pills, and model tool payloads remain in deterministic English for consistent LLM parsing regardless of UI language.

### 7. Safe Five-Guard One-Click Rescue, Wakeup & Auto-Escalate

- **Human-in-the-Loop Process Tree Termination (`vitals_rescue_kill_tree`, `app`-only)**:
  - Only exposed on `SUSPECTED_DEADLOCK` / `ZOMBIE_STALE` tasks with `high`/`medium` attribution confidence and killable PIDs, gated by an inline `KillConfirmBar` showing PIDs, redacted command, affected process count, and ports.
  - Executes 5 server-side guardrails: (1) self/ancestor/critical Windows & host process blocklist (including `/T` descendant blast-radius inspection while safely allowing `conhost.exe`), (2) authoritative snapshot confidence check, (3) live single-shot CIM `CreationDate` TOCTOU verification per root & orphan PID, (4) `execFile("taskkill.exe", ["/PID", pid, "/T", "/F"])` branching strictly on numeric exit code (`0` = killed, `128` = idempotent already exited), and (5) rotating redacted audit logging to `${PLUGIN_DATA}/rescue-audit.jsonl`.
- **Native Host Session Binding & Cross-Session Guardrail**: Extracts Antigravity's `antigravity.google/conversation_id` request metadata to verify `Host Bound` sessions. Direct `app.sendMessage()` wakeup and `Auto-Escalate` are permitted only for the host-bound session tree (with a 15-second cooldown); pinned or `global` views degrade to `Copy Wakeup Prompt`.
- **Raw Log & Embedded ANSI Drawer**: Opens raw logs via `com.google.antigravity/toggle-aux-pane` (`pathToFileURL()`), falling back seamlessly to the embedded byte-offset 16-color ANSI `LiveLogDrawer` (`< 64 KB`/chunk).
- **Model-Safe Read-Only Diagnostics (`vitals_get_diagnostics`)**: Returns `< 50 KB` progressively trimmed, fully redacted diagnostics and auto-renders a compact `inline` snapshot card — isolated from all 18 `app`-only tools.
- **Configurable Auto-Escalate to Model (Opt-In, Default Off)**: Persists circuit-breaker state in `${PLUGIN_DATA}/escalate-state.json`, waits through a grace window (`30s` deadlock/zombie, `20s` silent completion) and a **5-second cancelable countdown banner** (never triggers on `NEEDS_APPROVAL`), with configurable **Task Cooldown**, **Session Cooldown**, **Max Escalations per Session** (`0 = disabled / unlimited`), and one-click **Reset Circuit Breaker**.

---

## Architecture

```mermaid
flowchart TD
  subgraph Host["Google Antigravity 2.0 Host"]
    LLM["Model / Subagents"]
    AuxUI["Session Side Pane (aux_pane)"]
    GlobalUI["Global Sidebar Board (global)"]
    InlineUI["Inline Snapshot Card (inline)"]
    Hooks["Lifecycle Hooks (entry.cjs 19.9 KB)"]
    LS["ConversationService (Connect HTTP+JSON)"]
  end

  subgraph Server["AGY Vitals MCP Server (dist/server/index.mjs — Stdio)"]
    ModelTools["4 Model-Visible Tools (incl. vitals_get_diagnostics < 50 KB)"]
    AppTools["18 App-Only Tools (telemetry, prefs, rescue, analytics, rules)"]
    TelSvc["TelemetryService + Chokidar Narrow Watcher + Byte-Offset Tailer"]
    Diag["Win32ProcessProbe (CIM) + WslGuestProbe (/proc) + 6-State HealthStateMachine"]
    Killer["Win32ProcessKiller (5 Guards + TOCTOU + taskkill /T /F)"]
    EscMgr["EscalationManager (Grace + Fingerprint + Circuit Breaker)"]
    Ledger["HistoryLedger (Dual-Chain Atomic JSONL + Fingerprinter)"]
    RuleStore["RulePackStore (ReDoS Guard + Conflict Check + Compiler)"]
  end

  subgraph Storage["Local Disk & Windows OS"]
    Brain[".system_generated/ (tasks, transcript, subagents, undelivered)"]
    Data["${PLUGIN_DATA} (events.jsonl, health-snap.json, ui-prefs.json, escalate-state.json, rescue-audit.jsonl, task-history.jsonl, analytics-meta.json, rule-packs/*.json, active-rules.json)"]
    WinOS["Windows PowerShell 5.1 CIM / NetTCP / taskkill.exe"]
  end

  LLM -->|"Read-only"| ModelTools
  ModelTools -.->|"ui:// auto-render"| InlineUI
  AuxUI -->|"4-Lane ToolScheduler (<= 4)"| AppTools
  GlobalUI -->|"4-Lane ToolScheduler (<= 4)"| AppTools
  InlineUI -->|"4-Lane ToolScheduler (<= 4)"| AppTools
  AuxUI -->|"toggle-aux-pane / sendMessage / updateModelContext"| Host
  InlineUI -->|"updateModelContext"| Host

  Hooks -->|"Append events.jsonl / Read active-rules.json & health-snap.json"| Data
  TelSvc <-->|"FS-Only fallback when LS unavailable"| LS
  TelSvc -->|"Narrow watch (never scans steps/)"| Brain
  TelSvc --> Diag --> WinOS
  TelSvc <--> Data
  TelSvc --> Ledger <--> Data
  AppTools --> RuleStore <--> Data
  AppTools --> Killer --> WinOS
  Killer --> Data
  TelSvc --> EscMgr <--> Data
```

### MCP Tool Visibility Isolation (22 Tools Total)

| Visibility                       | Tools                                                                                                                                                                                                                                                                                                                                                                                                                                               | Purpose                                                                                                                                                               |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`["model", "app"]` (4 tools)** | `vitals_open_session`, `vitals_open_global`, `vitals_show_snapshot`, `vitals_get_diagnostics`                                                                                                                                                                                                                                                                                                                                                       | Safe read-only UI entrypoints and `< 50 KB` redacted model diagnostics                                                                                                |
| **`["app"]` Only (18 tools)**    | `vitals_list_tasks`, `vitals_read_log_tail`, `vitals_retry_conversation`, `vitals_get_host_diagnostics`, `vitals_ping_lane`, `vitals_get_prefs`, `vitals_update_prefs`, `vitals_rescue_kill_tree`, `vitals_record_escalation`, `vitals_reset_escalation`, `vitals_get_analytics`, `vitals_clear_analytics`, `vitals_list_rules`, `vitals_save_rule_pack`, `vitals_save_local_rule`, `vitals_toggle_rule`, `vitals_delete_rule`, `vitals_test_rules` | UI-exclusive telemetry, pagination, persistence, process tree termination, escalation accounting, analytics ledger, and rule pack management — **hidden from models** |

> **Non-UI Host Safety Degradation:** On MCP clients that do not advertise `io.modelcontextprotocol/ui` (or `com.google.antigravity/ui`) — such as **Antigravity CLI (`agy`)**, **Antigravity for VS Code**, and **Antigravity IDE** — AGY Vitals automatically hides and blocks all **18 `app`-only tools** (including `vitals_rescue_kill_tree`) and all **3 UI entrypoint tools** at both `tools/list` and `tools/call`. Only read-only plain-text `vitals_get_diagnostics` remains exposed, with host-specific `<app_data_dir>/brain` auto-derived from `${PLUGIN_DATA}`.

---

## Quick Start

### Requirements

- **Google Antigravity App (Antigravity 2.0)** — required for the full interactive monitoring UI, safe rescue (`Kill Tree`), session wakeup, Context Pill attachment, Reliability Insights, and Hygiene Rule Packs workbench.
- **Antigravity CLI (`agy`) / Antigravity for VS Code / Antigravity IDE (Non-UI MCP Hosts)** — supported in **automatic plain-text degradation mode**: source-level Lifecycle Hooks + `rules/AGENTS.md` + `skills/vitals-triage` + read-only plain-text `vitals_get_diagnostics` (with `<app_data_dir>/brain` auto-derived from `${PLUGIN_DATA}`). The 18 `app`-only tools (including `vitals_rescue_kill_tree`) and 3 UI entrypoint tools are automatically hidden and blocked for safety.
- **Node.js `>= 22.22.0`** (Node 24 LTS recommended)
- **Windows 10/11** for full OS process-tree probing and termination (Linux/macOS supported in graceful fallback mode)

### Option 1: Install from GitHub Release (Zero `node_modules`)

1. Download the latest `agy-vitals-v*.zip` archive (e.g. `agy-vitals-v2.1.2.zip`) from [GitHub Releases](https://github.com/Kazaorus/AGY_Vitals/releases).
2. Extract the archive directly into:
   - **Windows**: `%USERPROFILE%\.gemini\config\plugins\agy-vitals\`
   - **macOS / Linux**: `~/.gemini/config/plugins/agy-vitals/`
3. Open **Antigravity → Customizations / Plugins Manager** and enable **AGY Vitals**.

### Option 2: Build & Deploy from Source

```bash
git clone https://github.com/Kazaorus/AGY_Vitals.git
cd AGY_Vitals
npm ci
npm run build
npm run deploy
```

`npm run deploy` performs a **Clean Mirror Copy** of the self-contained `dist-plugin/` staging directory (9 files, zero `node_modules/`) into `~/.gemini/config/plugins/agy-vitals/`.

> **Upgrading on Windows:** Temporarily disable **AGY Vitals** in Antigravity's Plugins Manager before running `npm run deploy` so the running MCP server releases file locks, then re-enable it.

### Uninstall

```bash
npm run deploy:uninstall
```

---

## Documentation

- [Custom Hygiene Rule Packs Guide (English)](docs/custom-rule-packs.md)
- [自定义防呆规则包配置教程（简体中文）](docs/custom-rule-packs.zh-CN.md)
- [Changelog](CHANGELOG.md)
- [Security Policy](SECURITY.md)
- [Contributing Guide](CONTRIBUTING.md)
- [Screenshot Guidelines](docs/screenshots/README.md)

---

## Development & Verification

```bash
npm run typecheck   # TypeScript 7.0 strict type checking
npm run lint        # Biome 2 lint & formatting verification
npm test            # Vitest 5 full suite (62 test files / 648 tests across shared, server, hooks, scripts, integration, UI)
npm run build       # Builds server ESM, < 20 KB hook CJS, single-file UI HTML, and validates dist-plugin/ gates
```

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE). Copyright 2026 Kazaorus.
