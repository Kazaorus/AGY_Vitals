# Custom Hygiene Rule Packs Guide

> **English** · [简体中文](custom-rule-packs.zh-CN.md) · [Back to README](../README.md) · [Changelog](../CHANGELOG.md)

Starting in **v2.0.0**, **AGY Vitals** supports declarative, **100% offline** custom `PreToolUse` hygiene rule packs. You can import community/team JSON packs, draft personal rules into `local-custom`, turn recurring hangs from **Reliability Insights** directly into guards, verify behavior with a zero-write **Dry-Run Tester**, and export sanitized JSON packs for sharing — without writing executable code or adding runtime latency.

---

## Table of Contents

1. [How Rule Packs Work](#how-rule-packs-work)
2. [Five-Tier Evaluation Precedence](#five-tier-evaluation-precedence)
3. [PowerShell Lexical Pre-Scanning](#powershell-lexical-pre-scanning)
4. [Rule Pack JSON Schema (`schemaVersion: 1`)](#rule-pack-json-schema-schemaversion-1)
5. [Matcher & Exemption Semantics](#matcher--exemption-semantics)
6. [Capacity Limits & Budgets](#capacity-limits--budgets)
7. [Static ReDoS Safety Guard](#static-redos-safety-guard)
8. [Static Conflict & Precedence Warnings](#static-conflict--precedence-warnings)
9. [UI Workflows](#ui-workflows)
10. [Ready-to-Use Recipes](#ready-to-use-recipes)
11. [Bypassing & Escape Hatches](#bypassing--escape-hatches)
12. [Troubleshooting & Error Codes](#troubleshooting--error-codes)

---

## How Rule Packs Work

- **Purely Declarative & Offline**: Rules are validated JSON data only — no remote URL fetching, no shell/JS callbacks, and no external npm packages.
- **Strictly App-Only Management**: All 6 rule management MCP tools (`vitals_list_rules`, `vitals_save_rule_pack`, `vitals_save_local_rule`, `vitals_toggle_rule`, `vitals_delete_rule`, `vitals_test_rules`) use `visibility: ["app"]`. Language models **cannot** inspect, add, disable, or delete your rules.
- **Surface Availability**: Available in **Session (`aux_pane`)** and **Global (`global`)** via the **Toggle Rules** button (shield icon) in the top-right header. Intentionally hidden in **Snapshot (`inline`)** cards to keep conversation cards compact.
- **Zero-Read Fast Path**: When no custom rules are installed (`active-rules.json` is absent), `PreToolUse` short-circuits on a single `fs.existsSync()` check. Even with 200 active rules, the synchronous CJS hook stays under the `< 75 ms` Windows budget (`< 15 ms` in-process JS).
- **Fail-Open Safety**: If `active-rules.json` is missing, unreadable, or corrupted, the hook falls back cleanly to allowing the command so a bad file never locks up `run_command`.

### Storage Layout (`${PLUGIN_DATA}`)

On Windows, `${PLUGIN_DATA}` typically resolves to:

```text
%USERPROFILE%\.gemini\antigravity\plugin_data\agy-vitals\
```

| Path                        | Role                                                                                                                                                                     | Edit Manually?                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `rule-packs/<pack-id>.json` | Validated source-of-truth rule pack files (one file per pack, atomic NTFS write). Personal rules live in `rule-packs/local-custom.json`.                                 | **No** — import/update via UI so validation, conflict checks, and recompilation run automatically. |
| `active-rules.json`         | Auto-compiled compact runtime index (`{ "v": 1, "d": [...], "w": [...] }`) read synchronously by `dist/hooks/entry.cjs`. Excludes disabled packs/rules and `hint` rules. | **No** — overwritten atomically on every save, toggle, or delete.                                  |

---

## Five-Tier Evaluation Precedence

Every `run_command` invocation (and every **Dry-Run Tester** simulation) is evaluated top-to-bottom across 5 fixed tiers. The **first matching tier** wins:

| Tier       | Source                                                                                                               | Severity / Action               | Runtime Effect                                                                                                                                     | Bypassable?                                                                                               |
| ---------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **Tier 1** | **Built-in Core Hard Denies** (`start_process_detached`, `cmd_c_start`, `dotnet_detached_start`, `wscript_detached`) | `deny` (locked, read-only)      | Blocks command with PowerShell 5.1 remediation guidance.                                                                                           | Yes (`# agy-vitals:allow` or Strict Mode OFF)                                                             |
| **Tier 2** | **Custom `deny` Rules** (enabled packs, sorted ascending by `pack.id`, then rule order)                              | `deny`                          | Blocks command with `Blocked [<packId>/<ruleId>]: <message> To bypass: # agy-vitals:allow` (clamped to `< 400` chars).                             | Yes (`# agy-vitals:allow` or Strict Mode OFF)                                                             |
| **Tier 3** | **Built-in Python Unbuffered Rewrite** (`python_unbuffered`)                                                         | `overwrite` (locked, read-only) | Prepends `$env:PYTHONUNBUFFERED='1'; ` on safe single-line `python` / `python3` / `py` / `pytest` commands.                                        | Skipped automatically on multi-line/piped/commented commands or when `-u` / `PYTHONUNBUFFERED` is present |
| **Tier 4** | **Custom `warn` Rules** (enabled packs, sorted ascending by `pack.id`, then rule order)                              | `warn`                          | **Allows execution** (`decision: "allow"` to host), records `decision: "warn"` and `matchedRuleId` in `events.jsonl` for **Reliability Insights**. | N/A (non-blocking)                                                                                        |
| **Tier 5** | **Custom `hint` Rules**                                                                                              | `hint`                          | **Not compiled** into `active-rules.json` (zero hook runtime cost). Shown only inside the **Dry-Run Tester** for guidance and rollout previews.    | N/A (Dry-Run only)                                                                                        |

> **Important Ordering Notes:**
> - **Built-in Tier 1 rules can never be overridden, disabled, or deleted** by custom rule packs.
> - **Custom `deny` (Tier 2) runs _before_ `python_unbuffered` (Tier 3)**, while **custom `warn` (Tier 4) runs _after_ `python_unbuffered` (Tier 3)**. Therefore, a custom `warn` rule targeting a bare single-line `python script.py` command will be shadowed by `python_unbuffered` unless the command skips Python rewriting (e.g. already passes `-u`).
> - In **Reliability Insights**, `warn` hits are tracked **separately** from the pure **Governance Blocks** KPI (`deny + rewrite`) and surfaced via the KPI subtitle (`warn N`) and per-pattern warning badges.

---

## PowerShell Lexical Pre-Scanning

Before evaluating custom rules or exemptions, AGY Vitals runs a single-pass **PowerShell 5.1 lexical scanner**:

1. **Quoted strings and here-strings are neutralized**: Single-quoted (`'...'`), double-quoted (`"..."`), and here-strings (`@'...'@`, `@"..."@`) are replaced with empty placeholders (`''`, `""`, or space).
2. **Comments are stripped from code segments**: Unquoted `# ...` line comments and `<# ... #>` block comments are removed from executable segments and collected separately to check for `# agy-vitals:allow`.
3. **Statements are split**: Unquoted separators (`;`, `|`, `||`, `&&`, `{`, `}`, and newlines) split compound commands into individual segments.

**Why this matters:**

- Running `git commit -m "avoid rm -rf"` will **not** trigger a custom `rm -rf` rule because `"avoid rm -rf"` is replaced with `""` before matching.
- Likewise, a custom rule **cannot** match text that appears solely inside quotes (for example, arguments wrapped inside double quotes like `python -c "input()"` become `python -c ""`). Design rules and exemptions against **unquoted command names, subcommands, and CLI flags**.

---

## Rule Pack JSON Schema (`schemaVersion: 1`)

### Complete Annotated Example

This is the built-in offline starter pack (**Load Offline Example** in the UI):

```json
{
  "schemaVersion": 1,
  "id": "community-cli-hygiene",
  "name": "Community CLI Hygiene",
  "version": "1.0.0",
  "description": "Sample declarative rules demonstrating commandPrefix, substring, and safe regex with exemptions.",
  "author": "AGY Vitals",
  "enabled": true,
  "rules": [
    {
      "id": "pip-install-no-input",
      "title": "Warn on interactive pip install",
      "enabled": true,
      "matcher": "commandPrefix",
      "pattern": "pip install",
      "severity": "warn",
      "message": "Pass --no-input or -r requirements.txt so pip never blocks on hidden prompts.",
      "exemptions": [
        { "matcher": "substring", "pattern": "--no-input" },
        { "matcher": "substring", "pattern": "-r " }
      ]
    },
    {
      "id": "npx-create-non-interactive",
      "title": "Warn on interactive npx create scaffolds",
      "enabled": true,
      "matcher": "substring",
      "pattern": "npx create-",
      "severity": "warn",
      "message": "Add --yes so npx scaffolding does not wait silently for confirmation.",
      "exemptions": [{ "matcher": "substring", "pattern": "--yes" }]
    },
    {
      "id": "npm-init-prompt-hint",
      "title": "Hint on interactive npm init",
      "enabled": true,
      "matcher": "regex",
      "pattern": "^npm\\s+init\\b",
      "flags": "i",
      "severity": "hint",
      "message": "Use npm init -y in automated runs to avoid interactive prompts.",
      "exemptions": [
        { "matcher": "regex", "pattern": "(?:^|\\s)(?:-y|--yes)(?:\\s|$)", "flags": "i" }
      ]
    }
  ]
}
```

### Top-Level `RulePack` Fields

| Field           | Type                  | Required | Constraints                                                                                                                                                                                                                                                                                 |
| --------------- | --------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion` | `1`                   | Yes      | Must be the exact numeric literal `1`.                                                                                                                                                                                                                                                      |
| `id`            | `string`              | Yes      | ASCII lowercase slug matching `/^[a-z0-9][a-z0-9_-]{0,47}$/` (1–48 chars). Cannot be `"builtin"` or a Windows NTFS reserved device name (`con`, `prn`, `aux`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`). Determines the filename `rule-packs/<id>.json` and deterministic evaluation sort order. |
| `name`          | `string`              | Yes      | Human-readable pack title, trimmed, 1–80 chars.                                                                                                                                                                                                                                             |
| `version`       | `string`              | Yes      | Version string (e.g. `"1.0.0"`), trimmed, 1–32 chars. Displayed on pack cards and overwrite diff confirmations.                                                                                                                                                                             |
| `description`   | `string`              | No       | Optional summary, trimmed, `<= 240` chars. Blank strings are omitted on save.                                                                                                                                                                                                               |
| `author`        | `string`              | No       | Optional maintainer/team name, trimmed, `<= 64` chars. Blank strings are omitted on save.                                                                                                                                                                                                   |
| `enabled`       | `boolean`             | Yes      | Master toggle for the entire pack. When `false`, none of its rules are compiled into `active-rules.json`.                                                                                                                                                                                   |
| `updatedAt`     | `string`              | No       | ISO-8601 timestamp; automatically refreshed by the server whenever the pack is saved or toggled.                                                                                                                                                                                            |
| `rules`         | `CustomHygieneRule[]` | Yes      | Array of `1..50` unique rules (only `local-custom` is allowed to hold `0` rules after deleting its last rule).                                                                                                                                                                              |

### `CustomHygieneRule` Fields

| Field        | Type                                        | Required | Constraints                                                                                                                                                                                                                                                                                |
| ------------ | ------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`         | `string`                                    | Yes      | Unique within the pack. ASCII lowercase slug matching `/^[a-z0-9][a-z0-9_-]{0,63}$/` (1–64 chars). Cannot collide with built-in IDs (`start_process_detached`, `cmd_c_start`, `dotnet_detached_start`, `wscript_detached`, `python_unbuffered`). Full runtime ID is `<pack.id>/<rule.id>`. |
| `title`      | `string`                                    | No       | Optional short label displayed in the UI, trimmed, `<= 80` chars.                                                                                                                                                                                                                          |
| `enabled`    | `boolean`                                   | Yes      | Individual rule toggle.                                                                                                                                                                                                                                                                    |
| `matcher`    | `"commandPrefix" \| "substring" \| "regex"` | Yes      | Pattern matching mode (see [Matcher & Exemption Semantics](#matcher--exemption-semantics)).                                                                                                                                                                                                |
| `pattern`    | `string`                                    | Yes      | Non-empty string, `<= 256` UTF-16 chars. Trimmed automatically for `commandPrefix` (whitespace preserved for `substring` and `regex`).                                                                                                                                                     |
| `flags`      | `string`                                    | No       | Used only when `matcher === "regex"`. Only `"i"` and `"m"` are permitted; duplicates/order are normalized to `""`, `"i"`, `"m"`, or `"im"`.                                                                                                                                                |
| `severity`   | `"deny" \| "warn" \| "hint"`                | Yes      | `"deny"` = Tier 2 block, `"warn"` = Tier 4 non-blocking telemetry warning, `"hint"` = Tier 5 Dry-Run only.                                                                                                                                                                                 |
| `message`    | `string`                                    | Yes      | Actionable guidance or remediation hint, trimmed, 1–240 UTF-16 chars. Shown to the agent on `deny` and in Dry-Run results.                                                                                                                                                                 |
| `exemptions` | `(string \| HygieneRuleExemption)[]`        | No       | Up to `8` optional exemptions. If **any** exemption matches, the rule is skipped.                                                                                                                                                                                                          |

### `HygieneRuleExemption` Format

Each entry inside `exemptions` accepts either:

- **Canonical object form**:

  ```json
  { "matcher": "substring", "pattern": "--no-input" }
  ```

  or

  ```json
  { "matcher": "regex", "pattern": "(?:^|\\s)(?:-y|--yes)(?:\\s|$)", "flags": "i" }
  ```
- **JSON shorthand string** (automatically normalized to `matcher: "substring"` on import):

  ```json
  "--no-input"
  ```

Exemption patterns must be non-empty and `<= 128` UTF-16 chars. When `matcher === "regex"`, the exemption passes through the exact same [Static ReDoS Safety Guard](#static-redos-safety-guard) as rule patterns.

---

## Matcher & Exemption Semantics

| Matcher         | Case Sensitivity                             | Matching Behavior                                                                                                                                                             | Example Pattern                    | Matches                                                                                     | Does NOT Match                                     |
| --------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `commandPrefix` | Case-insensitive                             | Strips optional leading `$var = `, `& `, or `. ` call operators from each statement segment, then requires exact match **or** prefix followed by whitespace (`\s`).           | `"pip install"`                    | `pip install requests`, `PIP INSTALL -U wheel`, `& pip install foo`, `$x = pip install bar` | `pip installer`, `echo pip install`                |
| `substring`     | Case-insensitive                             | Checks whether any stripped statement segment contains the literal substring. Leading/trailing spaces are preserved (`"-r "` keeps its trailing space).                       | `"npx create-"`                    | `npx create-vite my-app`, `cd app; npx create-next-app`                                     | `echo "npx create-vite"` (quoted text is stripped) |
| `regex`         | Case-sensitive unless `flags` includes `"i"` | Tests compiled JavaScript `RegExp` against each stripped statement segment. Only `i` and `m` flags are allowed. Remember to double-escape backslashes in JSON (`\\s`, `\\b`). | `"^npm\\s+init\\b"` (`flags: "i"`) | `npm init`, `NPM   init vite`                                                               | `pnpm init`, `npm initialize`                      |

**How exemptions apply to compound commands:**  
Exemptions are checked across all stripped segments of the submitted `run_command` string. If **any** exemption matches **any** segment, the rule is treated as exempted (and listed under **Exempted Matches** in the **Dry-Run Tester**).

---

## Capacity Limits & Budgets

All limits are enforced symmetrically during validation, import, single-rule save, and runtime compilation:

| Limit                                          | Value                               | Constant                      |
| ---------------------------------------------- | ----------------------------------- | ----------------------------- |
| Maximum installed rule packs                   | `20`                                | `MAX_RULE_PACKS`              |
| Maximum total custom rules (across all packs)  | `200`                               | `MAX_TOTAL_CUSTOM_RULES`      |
| Maximum rules per pack                         | `50`                                | `MAX_RULES_PER_PACK`          |
| Maximum single import `.json` file / text size | `128 KiB` (`131,072 B`)             | `MAX_RULE_PACK_JSON_BYTES`    |
| Maximum compiled `active-rules.json` size      | `256 KiB` (`262,144 B`)             | `MAX_ACTIVE_RULES_BYTES`      |
| Maximum rule `pattern` length                  | `256` UTF-16 chars                  | `MAX_RULE_PATTERN_CHARS`      |
| Maximum `exemptions` per rule                  | `8`                                 | `MAX_RULE_EXEMPTIONS`         |
| Maximum exemption `pattern` length             | `128` UTF-16 chars                  | `MAX_EXEMPTION_PATTERN_CHARS` |
| Maximum rule `message` length                  | `240` UTF-16 chars                  | `MAX_RULE_MESSAGE_CHARS`      |
| Maximum `deny` reason returned to host         | `< 400` chars (auto-clamped)        | `MAX_DENY_REASON_CHARS`       |
| Maximum static conflict warnings returned      | `100` (sorted `deny > warn > hint`) | `MAX_RULE_CONFLICTS`          |
| Maximum regex `{n}` / `{n,m}` quantifier bound | `100`                               | `MAX_REGEX_QUANTIFIER_BOUND`  |

---

## Static ReDoS Safety Guard

Because `PreToolUse` runs synchronously on every `run_command`, AGY Vitals validates every `regex` rule and `regex` exemption through a **zero-dependency single-pass static ReDoS analyzer** before saving.

The following constructs are **blocked at import/save time**:

| Disallowed Construct                                                                                  | Example                                        | Error Code                         | Recommended Safe Alternative                                                                          |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Unsupported flags (`g`, `s`, `u`, `v`, `y`, `d`)                                                      | `"flags": "gi"`                                | `REGEX_INVALID_FLAGS`              | Use only `"i"` and/or `"m"`.                                                                          |
| Backreferences (`\1`–`\9`, `\k<name>`)                                                                | `([a-z]+)\1`                                   | `REGEX_BACKREFERENCE_FORBIDDEN`    | Replace with an explicit literal/token pattern.                                                       |
| Lookahead / lookbehind (`(?=`, `(?!`, `(?<=`, `(?<!`)                                                 | `^pip\s+install(?!.*--no-input)`               | `REGEX_LOOKAROUND_FORBIDDEN`       | Match `^pip\s+install\b` (or `commandPrefix: "pip install"`) and move `--no-input` into `exemptions`. |
| Unsupported `(?...)` group extensions (incl. ES2025 inline modifiers `(?i:...)`)                      | `(?i:npm\|yarn)`                               | `REGEX_SYNTAX_ERROR`               | Use `(?:npm\|yarn)` or `(?<tool>npm\|yarn)` and set `"flags": "i"`.                                   |
| Nested repeating quantifiers or empty-matching loops                                                  | `(a+)+`, `(?:a?a)+`, `(a*)*`                   | `REGEX_NESTED_QUANTIFIER`          | Flatten to a single non-nested quantifier (e.g. `[a-z]+`).                                            |
| Quantified overlapping / nullable alternations (including hex/Unicode escapes & case-folded overlaps) | `(a\|ab)+`, `(\x61\|a)+`, `(a\|A)+` with `"i"` | `REGEX_AMBIGUOUS_ALTERNATION`      | Factor out shared prefixes (`ab?` or disjoint branches) and avoid wrapping alternations in `+`/`*`.   |
| Quantifier bounds `> 100`                                                                             | `[a-z]{1,200}`                                 | `REGEX_QUANTIFIER_BOUND_TOO_LARGE` | Keep `{n}` / `{n,m}` bounds `<= 100` or use `+`.                                                      |

---

## Static Conflict & Precedence Warnings

Whenever rules are loaded or mutated, AGY Vitals computes non-blocking static conflict warnings (capped at `100`, prioritized `deny` → `warn` → `hint`):

| Conflict Kind          | When It Appears                                                                                                                                           | Recommended Action                                                                                                                                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `builtin_precedence`   | A custom rule targets `Start-Process` / `saps`, `cmd /c start`, `Diagnostics.Process`, or `wscript`.                                                      | Remember built-in Tier 1 hard denies always execute first; keep your rule only if you want stricter coverage on variants built-in rules allow (e.g. `Start-Process -Wait`).                                             |
| `python_rewrite_order` | A custom rule references `python`, `python3`, `py`, or `pytest`.                                                                                          | Check the label direction: custom `deny` runs **before** `python_unbuffered`; custom `warn`/`hint` runs **after** `python_unbuffered` (so bare single-line Python calls will resolve to `rewritten` instead of `warn`). |
| `duplicate_pattern`    | Two enabled rules (in the same pack or across packs) share the same normalized matcher + pattern (preserving regex case sensitivity).                     | Disable or consolidate the duplicate to avoid confusing attribution.                                                                                                                                                    |
| `prefix_shadow`        | A narrower `commandPrefix` rule (e.g. `git push --force`) appears after a broader `commandPrefix` rule (e.g. `git push`) that lacks a matching exemption. | Add an exemption on the broader rule or adjust severity/order (`pack.id` sorts alphabetically).                                                                                                                         |

---

## UI Workflows

Open **Session (`aux_pane`)** or **Global (`global`)**, then click the **Toggle Rules** button (shield icon in the top-right header) to open **Hygiene Rule Packs**.

### 1. Import a Community or Team JSON Rule Pack

1. Switch to the **Import & Draft** tab.
2. Scroll to **Import Community Rule Pack JSON**.
3. Choose one of three 100% offline inputs:
   - Click **Load Offline Example** to pre-fill `community-cli-hygiene`.
   - Click **Select .json File** to load a local `.json` file (`<= 128 KiB`).
   - Paste raw JSON directly into the **Rule Pack JSON** textarea.
4. Click **Import Rule Pack**.
5. If a pack with the same `id` already exists, an inline confirmation bar shows the version and rule-count diff (e.g. `Version 1.0.0 (3 rules) -> Version 1.1.0 (5 rules)`). Click **Confirm Overwrite** to replace it atomically.

### 2. Draft a Single Personal Rule (`local-custom`)

1. Switch to the **Import & Draft** tab.
2. Under **Draft Single Rule (local-custom)**, fill in:
   - **Rule ID (slug)** (e.g. `block-git-push-force`)
   - **Title (optional)**
   - **Matcher** (`commandPrefix`, `substring`, or `regex`)
   - **Severity** (defaults to `warn` for safe observation before promoting to `deny`)
   - **Pattern** (and **Regex Flags** `i` / `m` when using `regex`)
   - **Guidance / Block Message**
   - **Exemptions** (optional, one substring per line; for `regex` exemptions, export/edit/re-import as JSON)
3. Click **Test Draft** to jump straight to the **Dry-Run Tester** with your unsaved draft active, or click **Save to local-custom** to persist and recompile `active-rules.json`.

> **Tip — Changing `local-custom` Pack Metadata / Version:**  
> The single-rule form intentionally omits a pack `version` input (`local-custom` initializes at `1.0.0` automatically). To customize `version`, `name`, `description`, or `author`, click **Copy JSON** on the `local-custom` card in **Rule List**, edit the metadata fields, paste back into **Import Community Rule Pack JSON**, and confirm overwrite.

### 3. Draft a Rule Directly from Reliability Insights

1. Open **Reliability Insights** (bar-chart icon in the header).
2. Expand any recurring item under **Top Hang & Governance Patterns**.
3. Click **Draft Rule** (available on `aux_pane` and `global`).
4. AGY Vitals automatically derives a sanitized `severity: "warn"` rule draft (preferring `commandPrefix` for clean executables/subcommands, falling back to placeholder-stripped `substring`) and navigates directly to **Import & Draft** so you can refine, test, and save it.

### 4. Test Commands with the Zero-Write Dry-Run Tester

1. Switch to the **Dry-Run Tester** tab.
2. Enter a sample PowerShell command (you can also test commands containing `# agy-vitals:allow`, quotes, pipes, or `;` chains).
3. Toggle **Simulate strict PreToolUse mode** to preview behavior under both strict (`ON`) and relaxed (`OFF`) settings.
4. Optionally check **Include unsaved draft rule** when validating a rule you have not saved yet.
5. Click **Run Dry-Run** to inspect:
   - Final **Decision** (`allow`, `deny`, `rewritten`, `warn`, or `bypassed`)
   - **Winning Rule** and exact block `reason` / `rewrittenCommand`
   - **Shadowed Matches** (lower-priority matches superseded by the winner)
   - **Exempted Matches** (skipped rules and which exemption matched)
   - **Hint Matches** (Tier 5 `hint` rules matched in Dry-Run)

### 5. Manage, Export & Delete Rule Packs

In the **Rule List** tab:

- **Built-in Core Guards** stays collapsed by default and displays all 5 locked read-only rules alongside the live `Strict PreToolUse: ON / OFF` status badge.
- Toggle any pack switch or individual rule switch to immediately recompile `active-rules.json`.
- Click **Copy JSON** on a pack card to copy a `<USER>`-path-redacted JSON snapshot ready for Git or sharing (if the iframe sandbox blocks clipboard writes, an inline fallback preview opens for `Ctrl+C`).
- Click **Delete Rule** or **Delete Pack** and confirm inline:
  - Deleting the **last rule of `local-custom`** preserves an empty `local-custom` shell.
  - Deleting the **last rule of any other pack** automatically removes that pack file.

---

## Ready-to-Use Recipes

### Recipe 1: Windows Package Managers (Non-Interactive Guard)

```json
{
  "schemaVersion": 1,
  "id": "win-pkg-non-interactive",
  "name": "Windows Package Manager Non-Interactive",
  "version": "1.0.0",
  "description": "Prevents winget, choco, and npm/pnpm commands from stalling on hidden confirmation prompts.",
  "author": "AGY Vitals Community",
  "enabled": true,
  "rules": [
    {
      "id": "winget-install-accept-agreements",
      "title": "Require silent agreement flags on winget install",
      "enabled": true,
      "matcher": "commandPrefix",
      "pattern": "winget install",
      "severity": "deny",
      "message": "Pass --accept-package-agreements and --accept-source-agreements (or --silent) so winget never stalls on EULA prompts.",
      "exemptions": [
        { "matcher": "substring", "pattern": "--accept-package-agreements" },
        { "matcher": "substring", "pattern": "--silent" }
      ]
    },
    {
      "id": "choco-install-confirm",
      "title": "Warn when choco install lacks -y",
      "enabled": true,
      "matcher": "commandPrefix",
      "pattern": "choco install",
      "severity": "warn",
      "message": "Add -y (--confirm) to choco install to avoid interactive confirmation hangs.",
      "exemptions": [
        { "matcher": "regex", "pattern": "(?:^|\\s)(?:-y|--yes|--confirm)(?:\\s|$)", "flags": "i" }
      ]
    }
  ]
}
```

### Recipe 2: Interactive Git & SSH Deadlock Prevention

```json
{
  "schemaVersion": 1,
  "id": "git-ssh-non-interactive",
  "name": "Git & SSH Non-Interactive Hygiene",
  "version": "1.0.0",
  "description": "Blocks interactive Git editors and warns on SSH calls that can hang waiting for passwords or host-key prompts.",
  "author": "AGY Vitals Community",
  "enabled": true,
  "rules": [
    {
      "id": "git-interactive-rebase",
      "title": "Block interactive git rebase",
      "enabled": true,
      "matcher": "regex",
      "pattern": "^git\\s+rebase\\b.*\\s(?:-i|--interactive)(?:\\s|$)",
      "flags": "i",
      "severity": "deny",
      "message": "Interactive git rebase spawns an editor and hangs headless shells. Use non-interactive git rebase or GIT_SEQUENCE_EDITOR."
    },
    {
      "id": "git-interactive-add",
      "title": "Block interactive git add -p/-i",
      "enabled": true,
      "matcher": "regex",
      "pattern": "^git\\s+add\\b.*\\s(?:-p|--patch|-i|--interactive)(?:\\s|$)",
      "flags": "i",
      "severity": "deny",
      "message": "git add -p/-i requires TTY stdin and stalls background commands. Stage explicit file paths instead."
    },
    {
      "id": "ssh-batch-mode",
      "title": "Warn on ssh without BatchMode",
      "enabled": true,
      "matcher": "commandPrefix",
      "pattern": "ssh",
      "severity": "warn",
      "message": "Pass -o BatchMode=yes so ssh fails fast instead of blocking on password or passphrase prompts.",
      "exemptions": [
        { "matcher": "substring", "pattern": "BatchMode=yes" },
        { "matcher": "substring", "pattern": "-V" }
      ]
    }
  ]
}
```

### Recipe 3: High-Risk Local Cleanup Guard (PowerShell)

```json
{
  "schemaVersion": 1,
  "id": "safe-cleanup-guards",
  "name": "Safe Cleanup Guards",
  "version": "1.0.0",
  "description": "Adds a soft stop before hard git resets or forced pushes; bypass one-off commands with # agy-vitals:allow.",
  "author": "AGY Vitals Community",
  "enabled": true,
  "rules": [
    {
      "id": "git-reset-hard",
      "title": "Block unconfirmed git reset --hard",
      "enabled": true,
      "matcher": "regex",
      "pattern": "^git\\s+reset\\b.*\\s--hard(?:\\s|$)",
      "flags": "i",
      "severity": "deny",
      "message": "git reset --hard discards uncommitted work. Verify target files first or append # agy-vitals:allow."
    },
    {
      "id": "git-push-force",
      "title": "Prefer --force-with-lease over --force",
      "enabled": true,
      "matcher": "regex",
      "pattern": "^git\\s+push\\b.*\\s(?:-f|--force)(?:\\s|$)",
      "flags": "i",
      "severity": "deny",
      "message": "Use git push --force-with-lease instead of --force to avoid overwriting remote commits.",
      "exemptions": [{ "matcher": "substring", "pattern": "--force-with-lease" }]
    }
  ]
}
```

> **Tip:** Start new strict rules with `"severity": "warn"` for a few sessions, monitor hits in **Reliability Insights**, tune `exemptions`, and only promote proven rules to `"severity": "deny"`.

---

## Bypassing & Escape Hatches

### Single-Command Escape Hatch (`# agy-vitals:allow`)

Append a real **unquoted** PowerShell comment to bypass a Tier 1 or Tier 2 `deny` rule once:

```powershell
# Line comment (outside quotes)
git reset --hard HEAD~1 # agy-vitals:allow

# Block comment (outside quotes)
git reset --hard HEAD~1 <# agy-vitals:allow #>
```

> Strings like `echo "# agy-vitals:allow"` are neutralized by the lexical scanner and **do not** bypass guards.

### Global Relaxed Toggle

In **Settings**, disable **Strict PreToolUse Governance** (`governanceStrictPreToolUse: false` in `${PLUGIN_DATA}/ui-prefs.json`). When disabled:

- Both built-in Tier 1 and custom Tier 2 `deny` rules downgrade to `bypassed` (allowing the command while still logging telemetry).
- Tier 3 `python_unbuffered` rewrites and Tier 4 custom `warn` rules remain active.

---

## Troubleshooting & Error Codes

### Common Questions

- **Why didn't my `substring` / `regex` rule match text inside quotes?**  
  The PowerShell lexical scanner intentionally replaces `'...'`, `"..."`, and here-strings with empty placeholders to eliminate false positives in commit messages and `echo` arguments. Match unquoted executables, subcommands, or flags instead.
- **Why did my `hint` rule match in Dry-Run Tester, but `Active Runtime Rules` count didn't increase?**  
  By design, `hint` rules (Tier 5) are excluded from `active-rules.json` so they consume zero runtime hook budget. Change `severity` to `"warn"` or `"deny"` to activate them at runtime.
- **Why didn't my `warn` rule trigger on `python train.py`?**  
  Built-in `python_unbuffered` (Tier 3) runs _before_ custom `warn` (Tier 4) and rewrites bare single-line Python commands to `$env:PYTHONUNBUFFERED='1'; python train.py`. Use `severity: "deny"` (Tier 2) if you need to intercept bare Python commands before rewriting.
- **Can I copy rules across machines?**  
  Yes — click **Copy JSON** on any pack card in **Rule List**, commit the `.json` file to your repository (for example, under `.team/agy-vitals-rules.json`), and import it via **Select .json File** on another machine.

### Validation Error Code Reference

| Error Code                                 | Meaning                                                                                                                          | Fix                                                                          |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `INVALID_INPUT`                            | Malformed JSON, file `> 128 KiB`, non-object root, `schemaVersion !== 1`, or missing `rules` array.                              | Validate JSON syntax and include `"schemaVersion": 1`.                       |
| `INVALID_SLUG`                             | `pack.id` or `rule.id` violates lowercase slug regex or uses a Windows reserved device name (`con`, `nul`, `com1`, etc.).        | Use lowercase ASCII letters, digits, `-`, and `_`, starting with `[a-z0-9]`. |
| `RESERVED_ID`                              | `pack.id` is `"builtin"` or `rule.id` matches one of the 5 built-in rule IDs.                                                    | Pick a distinct custom slug.                                                 |
| `DUPLICATE_RULE_ID`                        | Two rules inside the same pack share an `id` (or single-rule draft collides without overwrite confirmation).                     | Rename one rule or confirm overwrite.                                        |
| `PACK_LIMIT_EXCEEDED`                      | More than `20` packs installed.                                                                                                  | Delete or merge unused packs.                                                |
| `PACK_RULES_EMPTY`                         | Non-`local-custom` pack contains `0` rules.                                                                                      | Add at least one rule.                                                       |
| `PACK_RULES_LIMIT_EXCEEDED`                | Single pack contains `> 50` rules.                                                                                               | Split rules across multiple packs.                                           |
| `TOTAL_RULE_LIMIT_EXCEEDED`                | Total custom rules across all packs exceed `200`.                                                                                | Prune unused rules/packs.                                                    |
| `INVALID_PACK_METADATA`                    | Missing/oversized `name` (`<= 80`), `version` (`<= 32`), `description` (`<= 240`), `author` (`<= 64`), or non-boolean `enabled`. | Check types and trim lengths.                                                |
| `INVALID_MATCHER`                          | `matcher` is not `"commandPrefix"`, `"substring"`, or `"regex"`.                                                                 | Use one of the 3 supported matchers (case-sensitive).                        |
| `INVALID_SEVERITY`                         | `severity` is not `"deny"`, `"warn"`, or `"hint"`.                                                                               | Use one of the 3 supported severities.                                       |
| `PATTERN_EMPTY` / `PATTERN_TOO_LONG`       | Empty pattern or `> 256` UTF-16 chars.                                                                                           | Provide a concise non-empty pattern.                                         |
| `MESSAGE_EMPTY` / `MESSAGE_TOO_LONG`       | Empty message or `> 240` UTF-16 chars.                                                                                           | Keep remediation guidance under 240 chars.                                   |
| `EXEMPTIONS_LIMIT_EXCEEDED`                | More than `8` exemptions on a single rule.                                                                                       | Combine related flags into a single safe `regex` exemption.                  |
| `EXEMPTION_INVALID` / `EXEMPTION_TOO_LONG` | Bad exemption shape/matcher or pattern `> 128` UTF-16 chars.                                                                     | Use a non-empty string or `{ matcher, pattern, flags? }` under 128 chars.    |
| `REGEX_*`                                  | Blocked by syntax check or static ReDoS analyzer.                                                                                | See [Static ReDoS Safety Guard](#static-redos-safety-guard).                 |
