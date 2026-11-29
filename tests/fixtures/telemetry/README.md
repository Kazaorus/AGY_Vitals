# Phase 2 Telemetry Schema Spike Fixtures

All fixtures in this directory are derived from read-only inspection of 58 real Antigravity 2.0 conversation directories under `%USERPROFILE%\.gemini\antigravity\brain\` on Windows 11 Build 26100 (`2026-11-27`), with all user path segments redacted to `<USER>` and all tokens/private payloads removed.

## What Was Directly Observed on Disk

1. **`logs/transcript.jsonl`** (`transcript-sample.jsonl` lines 1–10):
   - Observed `type` enum values: `USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC`, `SYSTEM_MESSAGE`, `CHECKPOINT`, `EPHEMERAL_MESSAGE`, `ERROR_MESSAGE`.
   - Observed `status` enum values: `DONE`, `RUNNING`, `ERROR`.
   - Observed `source` enum values: `USER_EXPLICIT`, `MODEL`, `SYSTEM`, `SYSTEM_SDK`.
   - **Critical Finding 1 (Stale `RUNNING` Step):** When `run_command` transitions to background (`Tool is running as a background task with task id: <convId>/task-<stepIndex>`), the `GENERIC` step at `step_index` remains `status: "RUNNING"` permanently in `transcript.jsonl` (407/407 observed background tasks). Completion and exit codes (`Command exited with code <N>.`) arrive in a _later_ `SYSTEM_MESSAGE` step (`sender=<convId>/task-<stepIndex>`), even when output is truncated. Mid-flight `Background command is still running after 300s:` messages also appear as `SYSTEM_MESSAGE` steps and must NOT be treated as completion.
   - **Critical Finding 2 (Non-Monotonic `step_index`):** After turn restarts or branches, `step_index` in `transcript.jsonl` can repeat (line 9 in `transcript-sample.jsonl` mirrors an observed `step_index` collision). Parsers must key background tasks by `<convId>/task-<stepIndex>` rather than overwriting a `Map<step_index, Step>`.
   - **Critical Finding 3 (`args` Encoding):** Inside `PLANNER_RESPONSE.tool_calls[].args`, values are JSON-encoded strings (e.g., `"\"npm test\""`).
   - **Critical Finding 4 (No OS PID on Disk):** Neither `transcript.jsonl` nor `tasks/task-*.log` records child OS PIDs directly; correlation relies on `(conversationId, task-<stepIndex>, created_at, CommandLine)` + Phase 4 `events.jsonl` metadata.

2. **`subagents/<uuid>.json`** (`subagent-sample.json`):
   - Exact schema: `{ conversationId, subagentDescriptor: { typeName, role }, state, spawnStepIndex, workspaceUris }`.
   - Observed `state` enum values: `SUBAGENT_STATE_ALIVE`, `SUBAGENT_STATE_KILLED`.

3. **`tasks/task-<step>.log`** (`task-log-sample.log`):
   - Raw stdout/stderr stream with **no** Antigravity-injected header, footer, or exit-code wrapper lines inside the `.log` file itself.
   - Filename index `<step>` matches the `GENERIC` step's `step_index` in `transcript.jsonl`.

4. **`messages/` & `messages/undelivered/`** (`messages-sample.json`):
   - `messages/<uuid>.json` stores `{ id, recipient, sender, priority, timestamp, renderDetails?, hideFromUser?, deliveryStrategy?, content, sourceMetadata? }`.
   - `messages/read.json` maps `<uuid>: true`.
   - `messages/undelivered/<uuid>` has **no `.json` extension** and is removed by Antigravity as soon as the message is delivered to the recipient conversation.

## What Was Synthesized (Not Caught Mid-Flight on Disk)

- **Approval Pause (`NEEDS_APPROVAL` / `ask` / `force_ask`)**: Zero live mid-flight approval pauses were resting on disk across the 58 inspected conversations (`UNIQUE_STATUSES` only contained `DONE`, `RUNNING`, `ERROR`). Lines 11–12 in `transcript-sample.jsonl` represent a synthesized pre-completion `run_command` step (`status: "RUNNING"` without `"Tool is running as a background task..."`) to test pending-command classification alongside `ask_question` (`line 9`) and `HookPreToolUse` `ask`/`force_ask` events in `events.jsonl`.
- **ANSI SGR Sample (`task-log-ansi-sample.log`)**: All inspected historical `task-*.log` files on this Windows host happened to emit plain text without ESC sequences (`0/408` had `\x1b[`). `task-log-ansi-sample.log` provides deterministic ANSI SGR 16-color, bold/dim, `\r` carriage-return overwrite, non-SGR CSI/OSC stripping, and `[WARN]`/`[ERROR]` row-highlight test coverage for Phase 2 UI-05.
