# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `1.x`   | Yes       |

## Security Architecture Highlights

AGY Vitals is designed around strict least-privilege and Human-in-the-Loop safety boundaries:

- **No LLM Access to Destructive Actions**: `vitals_rescue_kill_tree` is registered strictly with `visibility: ["app"]` and is invisible to models.
- **Five-Guard Process Termination**: Before running `taskkill.exe /PID <pid> /T /F` (via `execFile` argument arrays, never `exec`), the server verifies:
  1. Self PID, full ancestor chain, critical Windows system processes, Antigravity host processes, and `/T` descendant blast-radius blocklist.
  2. Authoritative server snapshot state (`SUSPECTED_DEADLOCK` or `ZOMBIE_STALE`) and attribution confidence (`high` or `medium`).
  3. Live pre-kill CIM `CreationDate` TOCTOU verification per target root/orphan PID to prevent PID-reuse kills.
  4. Numeric exit-code handling (`0` = terminated, `128` = idempotent already exited).
  5. Redacted audit logging to `${PLUGIN_DATA}/rescue-audit.jsonl`.
- **Default Redaction**: Paths (`<USER>`), CSRF tokens (SHA-256 prefix), and credential patterns are redacted across diagnostics, logs, model tool responses, and audit trails.
- **Path Containment**: Log readers and `file:///` URI generation strictly enforce containment within the Antigravity `brainRoot`.

## Reporting a Vulnerability

If you discover a security vulnerability, please **do not** open a public GitHub issue with exploit details. Instead, open a private [GitHub Security Advisory](https://github.com/Kazaorus/AGY_Vitals/security/advisories/new) on this repository and include reproduction steps and impact assessment.
