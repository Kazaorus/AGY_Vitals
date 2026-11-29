---
name: vitals-triage
description: Diagnose and safely triage stuck, silent, deadlocked, zombie, or approval-blocked Antigravity background tasks and subagents using AGY Vitals diagnostics and Windows PowerShell 5.1 remediation recipes.
---

# AGY Vitals Triage & Remediation Playbook

Use this playbook to diagnose silent or stalled Antigravity background tasks and subagents without introducing orphan processes, port conflicts, or unsafe retries.

## When to Use

- A background `run_command` task stops producing output beyond the silence threshold.
- A spawned subagent appears unresponsive or completed without waking the parent session.
- AGY Vitals surfaces a zero-token inline alert (`SUSPECTED_DEADLOCK`, `ZOMBIE_STALE`, `NEEDS_APPROVAL`, or `wakeupNeeded`).
- `PreToolUse` blocks a command due to a Windows pipe-handle leak pattern.

## 6-State Health Model (7 Literals)

| Health State         | Meaning                                                                                                 | Standard Action                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `ACTIVE`             | Log output is actively growing or task just started within grace window.                                | Let it run; do not interrupt or poll.                                |
| `SILENT_COMPUTING`   | Log is quiet, but OS probe confirms CPU or I/O delta is progressing.                                    | Wait reactively; task is computing normally.                         |
| `NEEDS_APPROVAL`     | Command is paused waiting for explicit user confirmation in the UI.                                     | Ask the user to approve or reject in the UI; never bypass.           |
| `SUSPECTED_DEADLOCK` | Log is quiet and OS CPU/I/O counters stalled across consecutive samples (or pipe-handle leak detected). | Inspect snapshot, root cause, and ports; remediate safely.           |
| `ZOMBIE_STALE`       | OS process already exited or FS finished, but ConversationService still reports running/undelivered.    | Inspect log tail and final state; notify user to wake/retry session. |
| `DONE`               | Task and process exited cleanly (`exitCode === 0`) and state is settled.                                | Read results and proceed.                                            |
| `FAILED`             | Task exited with non-zero status or fatal execution error.                                              | Inspect tail logs and fix root cause before re-running.              |

## 5 Root Causes & PowerShell 5.1 Remediation Recipes

| Root Cause                   | Typical Symptom                                                                                              | PowerShell 5.1 Remediation Recipe                                                                                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GRANDCHILD_HANDLE_LEAK`     | Child exited or detached, but grandchild inherited stdout/stderr pipe handles and keeps the step open.       | `Start-Process -Wait -FilePath "node.exe" -ArgumentList "server.js"` or redirect both streams: `Start-Process -FilePath "node.exe" -ArgumentList "server.js" -RedirectStandardOutput "out.log" -RedirectStandardError "err.log"` |
| `STDOUT_BUFFERING`           | Python or CLI worker is running with CPU/I/O activity, but log file stays at 0 bytes due to block buffering. | `$env:PYTHONUNBUFFERED='1'; python -u worker.py`                                                                                                                                                                                 |
| `STDIN_BLOCKED`              | Interactive CLI prompt is waiting for keyboard input on `stdin` with zero CPU/I/O progress.                  | Pass non-interactive flags (`--yes`, `-y`, `--no-input`) or close stdin: `cmd.exe /c "tool.exe --yes < NUL"`                                                                                                                     |
| `APPROVAL_GATE`              | Execution paused at Antigravity command approval gate.                                                       | Do not alter or retry via shell; wait for the user to click Approve/Reject in Antigravity.                                                                                                                                       |
| `PROCESS_EXITED_STALE_STATE` | Target PID already terminated (often with exit code recorded), yet host UI remains stuck in `RUNNING`.       | Check log tail via AGY Vitals, verify no orphan PIDs remain (`Get-Process -Id <pid> -ErrorAction SilentlyContinue`), and inform the user to review/wake the session.                                                             |

## Safe Triage Workflow

1. **Inspect Before Acting (Read-Only)**: Call `vitals_get_diagnostics` (preferred model-callable read-only tool; supports optional `scope`, `conversationId`, `onlyAlerts`, `includeLogTail`, `maxLogLines`, always `< 50 KB` and redacted, automatically rendering an inline snapshot card) — or call `vitals_show_snapshot` for a zero-argument inline card — to inspect `healthState`, `rootCause`, `processTreeSummary` (`rootPid` / `orphanPids`), `listeningPorts`, and the redacted tail log.
2. **Verify Log & Process Evidence**: Confirm whether the process is genuinely deadlocked, buffering output, waiting for approval, or already exited (`ZOMBIE_STALE`).
3. **Report Clear Findings**: Summarize the exact `healthState`, `rootCause`, affected PIDs/ports, and safe remediation command so the user can decide next steps.

## Strict Safety Rules (SOP)

- **No Blind Retries**: Never re-run a stuck or deadlocked command without diagnosing and cleaning up first; blind retries stack orphan processes and trigger port collisions (`EADDRINUSE`).
- **Never Bypass Approval Gates**: Never attempt to work around `NEEDS_APPROVAL` or host permission checks.
- **UI-Only Process Termination**: Process tree termination (`vitals_rescue_kill_tree`) is strictly app-only (`visibility: ["app"]`) and never callable by models. Never guess-kill processes; instead report the verified `rootPid` / `orphanPids` from `vitals_get_diagnostics` and ask the user to confirm termination via the AGY Vitals panel.
- **Scoped Escape Hatch**: Only append a trailing PowerShell comment `# agy-vitals:allow` (outside quotes) when an intentionally detached launch has been verified safe and non-blocking.
