<div align="center">
  <img src="plugin/assets/logo.svg" alt="AGY Vitals Logo" width="72" height="72" />
  <h1>AGY Vitals</h1>
  <p><strong>Native Background Task, Subagent Lineage &amp; Safe Rescue Diagnostics Plugin for Google Antigravity 2.0</strong></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0" /></a>
    <a href="https://github.com/Kazaorus/AGY_Vitals/actions/workflows/ci.yml"><img src="https://github.com/Kazaorus/AGY_Vitals/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.22.0-339933.svg" alt="Node.js >= 22.22.0" />
    <img src="https://img.shields.io/badge/Antigravity-2.0_Native_Plugin-6366f1.svg" alt="Antigravity 2.0 Native Plugin" />
    <img src="https://img.shields.io/badge/Zero_Host_Patch-100%25_Official_APIs-10b981.svg" alt="100% Official APIs" />
  </p>

  <p>
    <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a> · <a href="CHANGELOG.md">Changelog</a> · <a href="SECURITY.md">Security</a>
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

---

## Multi-Surface Showcase

AGY Vitals ships a single self-contained `ui://agy-vitals/app.html` (`~688 KB`, strict `default-src 'none'` CSP) that adapts automatically to Antigravity's light/dark theme tokens across all three native surfaces:

| Surface                  | Entrypoint         | Primary Focus                                                                                                                                                                                      |
| ------------------------ | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Session (`aux_pane`)** | Side Pane `+` Menu | Current conversation & subagent lineage, inline ANSI log drawer, one-click raw log open, `app.sendMessage()` wakeup, 5-guard process tree rescue, and opt-in Auto-Escalate 5s countdown            |
| **Global (`global`)**    | Left Sidebar       | Cross-session health dashboard across up to 20 active conversations, alerts pinned to top, 3D filter bar (state + session + keyword), split-pane ANSI log viewer, and capability-gated degradation |
| **Snapshot (`inline`)**  | Conversation Card  | Compact `<= 800px` inline diagnostic snapshot rendered on demand via `vitals_show_snapshot` or automatically whenever the model calls read-only `vitals_get_diagnostics`                           |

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

### 1. Six-State Optical Health Diagnostics & On-Demand Windows OS Probe

- **Zero Polling When Active**: Running tasks producing log output trigger **zero** OS process queries.
- **Batched Windows 11/10 CIM Probe**: Only when a shell task goes silent past the configurable threshold (`15s` default) does `Win32ProcessProbe` execute a single-flight batched PowerShell 5.1 `Get-CimInstance Win32_Process` query (UTF-8, `@(...)` array normalization, `BigInt` 100ns CPU + disk I/O + `OtherTransferCount` deltas — zero deprecated `wmic.exe`).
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

- **Sub-75ms Zero-Dependency CJS Hook (`dist/hooks/entry.cjs`, `< 20 KB`)**:
  - `PreToolUse` (`run_command`): Safely prepends `$env:PYTHONUNBUFFERED='1'; ` to safe single-line Python commands and hard-denies high-risk Windows handle-leak patterns (`Start-Process` without `-Wait` and stream redirection, `cmd /c start`, etc.) with actionable PowerShell 5.1 rewrites and a `# agy-vitals:allow` escape hatch.
  - `PostToolUse` (`run_command|invoke_subagent|manage_task`): Appends redacted execution metadata to `${PLUGIN_DATA}/events.jsonl` to boost PID attribution accuracy.
  - `Stop`: Strict 4-guard circuit breaker (`continuationActive` -> `terminationReason` -> `fullyIdle` -> idempotent lock) with **zero forced continuation loops**.
  - `PreInvocation` / `PostInvocation`: Renders concise `metadata.user_markdown` alerts (`systemMessage: ""`) with 5-minute deduplication cooldown — **zero token pollution** in model context.
- **Built-in `rules/AGENTS.md` (`< 3 KB`) & `skills/vitals-triage/SKILL.md`**: Teaches agents Windows background command hygiene and structured deadlock triage.

### 3. Safe Five-Guard One-Click Rescue, Wakeup & Redacted Reports

- **Human-in-the-Loop Process Tree Termination (`vitals_rescue_kill_tree`, `app`-only)**:
  - Only exposed on `SUSPECTED_DEADLOCK` / `ZOMBIE_STALE` tasks with `high`/`medium` attribution confidence and killable PIDs, gated by an inline `KillConfirmBar` showing PIDs, redacted command, affected process count, and ports.
  - Executes 5 server-side guardrails: (1) self/ancestor/critical Windows & host process blocklist (including `/T` descendant blast-radius inspection while safely allowing `conhost.exe`), (2) authoritative snapshot confidence check, (3) live single-shot CIM `CreationDate` TOCTOU verification per root & orphan PID, (4) `execFile("taskkill.exe", ["/PID", pid, "/T", "/F"])` branching strictly on numeric exit code (`0` = killed, `128` = idempotent already exited), and (5) rotating redacted audit logging to `${PLUGIN_DATA}/rescue-audit.jsonl`.
- **Raw Log & Embedded ANSI Drawer**: Opens raw logs via `com.google.antigravity/toggle-aux-pane` (`pathToFileURL()`), seamlessly falling back to the embedded byte-offset 16-color ANSI `LiveLogDrawer` on `-32601` or host rejection.
- **One-Click Wakeup & Redacted Reports**: Sends `< 600`-char redacted structured wakeup prompts via `app.sendMessage()` in `aux_pane` (degrading to `Copy Wakeup Prompt` in `global`) and copies redacted Markdown / JSON diagnostic reports (last 40 lines / 8 KB, ANSI-stripped).

### 4. Model-Safe Read-Only Diagnostics & Opt-In Auto-Escalate

- **`vitals_get_diagnostics` (`visibility: ["model", "app"]`)**: Returns `< 50 KB` progressively trimmed, fully redacted diagnostics and automatically renders a compact `inline` snapshot card — completely isolated from all 10 `app`-only tools.
- **Configurable Auto-Escalate to Model (Opt-In, Default Off)**: Persists preferences in `${PLUGIN_DATA}/ui-prefs.json` and circuit-breaker state in `${PLUGIN_DATA}/escalate-state.json`. When enabled in `aux_pane`, waits through a grace window (`30s` deadlock/zombie, `20s` silent completion) and a **5-second cancelable countdown banner** (`Cancel Escalation` / `Send Escalation Now`) before waking the session via `app.sendMessage()`. Never triggers on `NEEDS_APPROVAL`. All 3 circuit-breaker knobs (**Task Cooldown**, **Session Cooldown**, **Max Escalations per Session**, with `0 = disabled / unlimited`) are configurable in Settings alongside one-click **Reset Circuit Breaker**.

---

## Architecture

```mermaid
flowchart TD
  subgraph Host["Google Antigravity 2.0 Host"]
    LLM["Model / Subagents"]
    AuxUI["Session Side Pane (aux_pane)"]
    GlobalUI["Global Sidebar Board (global)"]
    InlineUI["Inline Snapshot Card (inline)"]
    Hooks["Lifecycle Hooks (entry.cjs < 20 KB)"]
    LS["ConversationService (Connect HTTP+JSON)"]
  end

  subgraph Server["AGY Vitals MCP Server (dist/server/index.mjs — Stdio)"]
    ModelTools["4 Model-Visible Tools (incl. vitals_get_diagnostics < 50 KB)"]
    AppTools["10 App-Only Tools (incl. vitals_rescue_kill_tree & escalation)"]
    TelSvc["TelemetryService + Chokidar Narrow Watcher + Byte-Offset Tailer"]
    Diag["Win32ProcessProbe (On-Demand CIM) + 6-State HealthStateMachine"]
    Killer["Win32ProcessKiller (5 Guards + TOCTOU + taskkill /T /F)"]
    EscMgr["EscalationManager (Grace + Fingerprint + Circuit Breaker)"]
  end

  subgraph Storage["Local Disk & Windows OS"]
    Brain[".system_generated/ (tasks, transcript, subagents, undelivered)"]
    Data["${PLUGIN_DATA} (events.jsonl, health-snap.json, ui-prefs.json, escalate-state.json, rescue-audit.jsonl)"]
    WinOS["Windows PowerShell 5.1 CIM / NetTCP / taskkill.exe"]
  end

  LLM -->|"Read-only"| ModelTools
  ModelTools -.->|"ui:// auto-render"| InlineUI
  AuxUI -->|"4-Lane ToolScheduler (<= 4)"| AppTools
  GlobalUI -->|"4-Lane ToolScheduler (<= 4)"| AppTools
  AuxUI -->|"toggle-aux-pane / app.sendMessage()"| Host

  Hooks -->|"Append events.jsonl / Read health-snap.json"| Data
  TelSvc <-->|"FS-Only fallback when LS unavailable"| LS
  TelSvc -->|"Narrow watch (never scans steps/)"| Brain
  TelSvc --> Diag --> WinOS
  TelSvc <--> Data
  AppTools --> Killer --> WinOS
  Killer --> Data
  TelSvc --> EscMgr <--> Data
```

### MCP Tool Visibility Isolation (14 Tools Total)

| Visibility                       | Tools                                                                                                                                                                                                                                                    | Purpose                                                                                                                                  |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **`["model", "app"]` (4 tools)** | `vitals_open_session`, `vitals_open_global`, `vitals_show_snapshot`, `vitals_get_diagnostics`                                                                                                                                                            | Safe read-only UI entrypoints and `< 50 KB` redacted model diagnostics                                                                   |
| **`["app"]` Only (10 tools)**    | `vitals_list_tasks`, `vitals_read_log_tail`, `vitals_retry_conversation`, `vitals_get_host_diagnostics`, `vitals_ping_lane`, `vitals_get_prefs`, `vitals_update_prefs`, `vitals_rescue_kill_tree`, `vitals_record_escalation`, `vitals_reset_escalation` | UI-exclusive telemetry, pagination, persistence, process tree termination, and escalation accounting — **completely hidden from models** |

---

## Quick Start

### Requirements

- **Google Antigravity 2.0**
- **Node.js `>= 22.22.0`** (Node 24 LTS recommended)
- **Windows 10/11** for full OS process-tree probing and termination (Linux/macOS supported in graceful fallback mode)

### Option 1: Install from GitHub Release (Zero `node_modules`)

1. Download the latest `agy-vitals-v*.zip` archive (e.g. `agy-vitals-v1.0.2.zip`) from [GitHub Releases](https://github.com/Kazaorus/AGY_Vitals/releases).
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

## Development & Verification

```bash
npm run typecheck   # TypeScript 7.0 strict type checking
npm run lint        # Biome 2 lint & formatting verification
npm test            # Vitest 5 full suite (44 test files / 365 tests across shared, server, hooks, scripts, UI)
npm run build       # Builds server ESM, < 20 KB hook CJS, single-file UI HTML, and validates dist-plugin/ gates
```

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE). Copyright 2026 Kazaorus.
