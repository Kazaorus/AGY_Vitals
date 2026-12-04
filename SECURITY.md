# Security Policy

## Supported Versions

| Version | Supported           |
| ------- | ------------------- |
| `2.x`   | Yes                 |
| `1.x`   | Security fixes only |

## Security Architecture Highlights

AGY Vitals is designed around strict least-privilege and Human-in-the-Loop safety boundaries:

- **No LLM Access to Destructive or Governance-Mutating Actions**: All 18 state-mutating, analytics, rule-pack, and rescue tools (including `vitals_rescue_kill_tree`, `vitals_clear_analytics`, `vitals_save_rule_pack`, `vitals_save_local_rule`, `vitals_toggle_rule`, `vitals_delete_rule`, and `vitals_test_rules`) are registered strictly with `visibility: ["app"]` and are invisible to models.
- **Declarative Offline Rule Packs & Static ReDoS Protection**: Custom `PreToolUse` hygiene rule packs execute zero arbitrary code and make zero network requests. Every `regex` rule and exemption is statically checked to reject unsupported flags, backreferences, lookarounds, unsupported group extensions (including ES2025 `(?i:...)`), nested/nullable quantifiers, ambiguous alternations, and quantifier bounds `> 100`. Pack IDs enforce strict ASCII slugs, reject Windows NTFS reserved device names, and enforce path containment within `${PLUGIN_DATA}/rule-packs/`.
- **Preserved Safety Audit Log**: Clearing analytics history (`vitals_clear_analytics`) only clears `task-history.jsonl` and advances the `clearedAt` watermark; `${PLUGIN_DATA}/rescue-audit.jsonl` remains strictly read-only and preserved.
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
