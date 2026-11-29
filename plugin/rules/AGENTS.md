# AGY Vitals — Background Command & Task Hygiene Rules

Follow these mandatory rules when running shell commands or orchestrating background tasks in Antigravity on Windows:

1. **No Detached Pipe-Handle Leaks**: Never launch detached processes via `Start-Process` (`saps` / `start`) without `-Wait` unless BOTH `-RedirectStandardOutput` and `-RedirectStandardError` are specified. Never use `cmd /c start`, detached `[System.Diagnostics.Process]::Start(...)` without `.WaitForExit()`, or `wscript` in command steps.
2. **Unbuffered & Non-Interactive CLI Execution**: Run Python/CLI commands unbuffered (`$env:PYTHONUNBUFFERED='1'; python ...` or `python -u`) and pass non-interactive flags (`--yes`, `-y`, `--no-input`) to prevent silent stdout buffering or `stdin` prompt deadlocks.
3. **Windows PowerShell 5.1 Syntax Hygiene**: Never chain commands with `&&` in Windows PowerShell 5.1; use `;` or separate lines instead. Always wrap `ConvertTo-Json` inputs in `@(...)` (e.g. `@(Get-CimInstance ...) | ConvertTo-Json -Compress`) so single-element results serialize as JSON arrays.
4. **No Polling Sleep Loops for Async Work**: Never run shell `sleep` loops to poll background commands or subagents. Wait reactively, and if a task stays silent longer than expected, inspect it with AGY Vitals or load the `vitals-triage` skill before taking action.
5. **Explicit Escape Hatch**: Only when an intentionally detached background launch is verified safe, append a real trailing PowerShell comment `# agy-vitals:allow` outside quotes. Never re-run a suspected deadlocked command blindly or attempt to bypass `NEEDS_APPROVAL` gates.
