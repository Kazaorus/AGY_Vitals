# 自定义防呆规则包配置教程

> [English](custom-rule-packs.md) · **简体中文** · [返回 README](../README.zh-CN.md) · [更新日志](../CHANGELOG.md)

从 **v2.0.0** 开始，**AGY Vitals** 支持声明式、**100% 本地离线**的自定义 `PreToolUse` 防呆规则包。你可以导入社区或团队共享的 JSON 规则包、在个人规则包 `local-custom` 中草拟单条规则、将 **可靠性统计洞察（Reliability Insights）** 中的高频卡死命令一键转为防呆规则、使用零写盘 **试跑校验（Dry-Run Tester）** 验证命中效果，并导出脱敏 JSON 与团队共享——全程零可执行脚本、零外网请求、不拖慢 Hook 启动速度。

---

## 目录

1. [工作原理与存储结构](#工作原理与存储结构)
2. [五层评估优先级](#五层评估优先级)
3. [PowerShell 词法预扫描机制](#powershell-词法预扫描机制)
4. [规则包 JSON Schema（`schemaVersion: 1`）](#规则包-json-schemaschemaversion-1)
5. [匹配方式与豁免条件语义](#匹配方式与豁免条件语义)
6. [容量上限与体积预算](#容量上限与体积预算)
7. [静态 ReDoS 安全校验](#静态-redos-安全校验)
8. [静态冲突与优先级提示](#静态冲突与优先级提示)
9. [面板操作流程](#面板操作流程)
10. [开箱即用规则包范例](#开箱即用规则包范例)
11. [临时绕过与严格模式开关](#临时绕过与严格模式开关)
12. [常见问题与校验错误码速查](#常见问题与校验错误码速查)

---

## 工作原理与存储结构

- **纯声明式、纯离线**：规则包仅包含经严格校验的 JSON 数据，不拉取任何远程 URL，不执行自定义 JS/Shell 代码，也不引入外部 npm 依赖。
- **严格 `app`-only 权限隔离**：全部 6 个规则管理 MCP 工具（`vitals_list_rules`、`vitals_save_rule_pack`、`vitals_save_local_rule`、`vitals_toggle_rule`、`vitals_delete_rule`、`vitals_test_rules`）均声明 `visibility: ["app"]`。大语言模型**无法**读取、新增、停用或删除你的规则包。
- **支持表面**：可在 **会话侧边面板（`aux_pane`）** 与 **全局看板（`global`）** 中点击右上角 **切换防呆规则** 按钮（盾牌图标）进入。为保持对话内联卡片紧凑，**快照卡片（`inline`）** 默认隐藏规则管理入口。
- **零读取快路径**：未安装自定义规则（即 `active-rules.json` 不存在）时，`PreToolUse` Hook 通过单次 `fs.existsSync()` 立即短路返回。即便开启满额 200 条规则，Windows 同步 CJS Hook 依然保持 `< 75 ms` 端到端预算（JS 进程内耗时 `< 15 ms`）。
- **全路径 Fail-Open**：若 `active-rules.json` 缺失、不可读或损坏，Hook 自动降级放行，绝不会阻塞正常的 `run_command` 调用。

### 本地落盘路径（`${PLUGIN_DATA}`）

在 Windows 上，`${PLUGIN_DATA}` 默认位于：

```text
%USERPROFILE%\.gemini\antigravity\plugin_data\agy-vitals\
```

| 文件路径                    | 职责说明                                                                                                                                                  | 是否建议手工编辑？                                                                        |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `rule-packs/<pack-id>.json` | 经校验的规则包源文件（每包一文件，NTFS 原子写盘）。单条草拟的个人规则统一保存在 `rule-packs/local-custom.json`。                                          | **否**——请通过面板导入/更新，以确保自动执行 Schema 校验、ReDoS 检查、冲突检测与重新编译。 |
| `active-rules.json`         | 服务端自动编译的紧凑运行时索引（`{ "v": 1, "d": [...], "w": [...] }`），供 `dist/hooks/entry.cjs` 同步读取。自动排除已停用的包/规则以及 `hint` 级别规则。 | **否**——每次保存、启停或删除规则时都会被原子覆盖重写。                                    |

---

## 五层评估优先级

每次 `run_command` 调用（以及 **试跑校验** 仿真）均严格按以下 5 层顺序自上而下评估，**命中最高优先级者胜出**：

| 层级       | 来源                                                                                                           | 级别 / 动作             | 运行时效果                                                                                                                                        | 是否可绕过？                                                  |
| ---------- | -------------------------------------------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| **Tier 1** | **内置核心硬拦截规则**（`start_process_detached`、`cmd_c_start`、`dotnet_detached_start`、`wscript_detached`） | `deny`（只读锁定）      | 直接拦截并返回可直接复制的 PowerShell 5.1 修正建议。                                                                                              | 是（`# agy-vitals:allow` 或关闭严格模式）                     |
| **Tier 2** | **自定义 `deny` 规则**（已启用规则包按 `pack.id` 字典序升序，包内按数组顺序）                                  | `deny`                  | 直接拦截并返回 `Blocked [<packId>/<ruleId>]: <message> To bypass: # agy-vitals:allow`（自动截断至 `< 400` 字符）。                                | 是（`# agy-vitals:allow` 或关闭严格模式）                     |
| **Tier 3** | **内置 Python 无缓冲改写**（`python_unbuffered`）                                                              | `overwrite`（只读锁定） | 对安全单行 `python` / `python3` / `py` / `pytest` 命令自动注入 `$env:PYTHONUNBUFFERED='1'; `。                                                    | 多行/管道/含注释或已包含 `-u` / `PYTHONUNBUFFERED` 时自动跳过 |
| **Tier 4** | **自定义 `warn` 规则**（已启用规则包按 `pack.id` 字典序升序，包内按数组顺序）                                  | `warn`                  | **放行执行**（向宿主返回 `decision: "allow"`），同时在 `events.jsonl` 记录 `decision: "warn"` 与 `matchedRuleId` 供 **可靠性统计洞察** 分层归因。 | 不适用（非阻断）                                              |
| **Tier 5** | **自定义 `hint` 规则**                                                                                         | `hint`                  | **不编译**进 `active-rules.json`（零 Hook 运行时开销），仅在 **试跑校验** 中展示，适合团队规范提示与规则灰度试运行。                              | 不适用（仅试跑可见）                                          |

> **关键顺序提醒：**
> - **内置 Tier 1 规则不可被自定义规则包覆盖、关闭或删除**。
> - **自定义 `deny`（Tier 2）先于 `python_unbuffered`（Tier 3）执行**，而 **自定义 `warn`（Tier 4）晚于 `python_unbuffered`（Tier 3）执行**。因此，若你编写了一条匹配裸单行 `python script.py` 的 `warn` 规则，它会先被 `python_unbuffered` 改写命中而遮蔽（除非该命令本身跳过了 Python 改写，例如已带 `-u`）。
> - 在 **可靠性统计洞察** 中，`warn` 命中**不会污染** **源头治理拦截** 主 KPI（主数值保持纯净的 `deny + rewrite`），而是单独展示在副标题（`告警 N`）与高频命令卡片徽章中。

---

## PowerShell 词法预扫描机制

在匹配自定义规则与豁免条件前，AGY Vitals 会先执行一次单趟 **PowerShell 5.1 词法扫描**：

1. **中和字符串与 Here-String**：单引号（`'...'`）、双引号（`"..."`）以及 Here-String（`@'...'@`、`@"..."@`）中的内容会被替换为空占位符（`''`、`""` 或空格）。
2. **剥离注释**：非引号内的 `# ...` 行注释与 `<# ... #>` 块注释会从可执行代码片段中剥离，并单独提取用于检查 `# agy-vitals:allow`。
3. **拆分复合语句**：按非引号内的 `;`、`|`、`||`、`&&`、`{`、`}` 与换行符拆分为独立语句片段。

**这意味着：**

- 执行 `git commit -m "avoid rm -rf"` **不会**误触发自定义的 `rm -rf` 规则，因为双引号内文本在匹配前已被中和为 `""`。
- 同样地，自定义规则也**无法**匹配仅出现在引号内部的字符串内容（例如 `python -c "input()"` 在扫描后会变成 `python -c ""`）。编写规则与豁免条件时，请面向**非引号内的可执行文件名、子命令与 CLI 参数标志**。

---

## 规则包 JSON Schema（`schemaVersion: 1`）

### 完整内置示例

以下即面板中点击 **填充示例模板** 加载的离线示例包（`community-cli-hygiene`）：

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

### 顶层 `RulePack` 字段说明

| 字段            | 类型                  | 必填 | 约束说明                                                                                                                                                                                                                                       |
| --------------- | --------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion` | `1`                   | 是   | 必须为数字字面量 `1`。                                                                                                                                                                                                                         |
| `id`            | `string`              | 是   | 小写 ASCII slug，匹配 `/^[a-z0-9][a-z0-9_-]{0,47}$/`（1–48 字符）。禁止使用 `"builtin"` 及 Windows NTFS 保留设备名（`con`、`prn`、`aux`、`nul`、`com1`–`com9`、`lpt1`–`lpt9`）。该值同时决定落盘文件名 `rule-packs/<id>.json` 与跨包评估排序。 |
| `name`          | `string`              | 是   | 规则包展示名称（自动去首尾空白），1–80 字符。                                                                                                                                                                                                  |
| `version`       | `string`              | 是   | 版本号字符串（如 `"1.0.0"`，自动去首尾空白），1–32 字符。用于卡片徽章与覆盖升级对比提示。                                                                                                                                                      |
| `description`   | `string`              | 否   | 可选简介（自动去首尾空白），`<= 240` 字符；空字符串保存时自动省略。                                                                                                                                                                            |
| `author`        | `string`              | 否   | 可选作者或团队名称（自动去首尾空白），`<= 64` 字符；空字符串保存时自动省略。                                                                                                                                                                   |
| `enabled`       | `boolean`             | 是   | 整包总开关。设为 `false` 时，包内所有规则均不会编译入 `active-rules.json`。                                                                                                                                                                    |
| `updatedAt`     | `string`              | 否   | ISO-8601 更新时间戳；每次保存或启停规则时由服务端自动刷新。                                                                                                                                                                                    |
| `rules`         | `CustomHygieneRule[]` | 是   | 包含 `1..50` 条 `id` 互异的规则（仅 `local-custom` 在删除最后一条规则后允许保持 `0` 条空壳）。                                                                                                                                                 |

### 单条 `CustomHygieneRule` 字段说明

| 字段         | 类型                                        | 必填 | 约束说明                                                                                                                                                                                                                                                        |
| ------------ | ------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`         | `string`                                    | 是   | 包内唯一的小写 ASCII slug，匹配 `/^[a-z0-9][a-z0-9_-]{0,63}$/`（1–64 字符）。不可与 5 条内置规则 ID 重名（`start_process_detached`、`cmd_c_start`、`dotnet_detached_start`、`wscript_detached`、`python_unbuffered`）。运行时完整标识为 `<pack.id>/<rule.id>`。 |
| `title`      | `string`                                    | 否   | 可选简短标题（面板展示用），`<= 80` 字符。                                                                                                                                                                                                                      |
| `enabled`    | `boolean`                                   | 是   | 单条规则启停开关。                                                                                                                                                                                                                                              |
| `matcher`    | `"commandPrefix" \| "substring" \| "regex"` | 是   | 匹配方式（详见[匹配方式与豁免条件语义](#匹配方式与豁免条件语义)）。                                                                                                                                                                                             |
| `pattern`    | `string`                                    | 是   | 非空字符串，`<= 256` UTF-16 字符。`commandPrefix` 会自动裁剪首尾空白；`substring` 与 `regex` 保留原始空格。                                                                                                                                                     |
| `flags`      | `string`                                    | 否   | 仅 `matcher === "regex"` 时生效。仅允许 `"i"` 与 `"m"`，自动去重归一化为 `""`、`"i"`、`"m"` 或 `"im"`。                                                                                                                                                         |
| `severity`   | `"deny" \| "warn" \| "hint"`                | 是   | `"deny"` = Tier 2 硬拦截；`"warn"` = Tier 4 非阻断告警遥测；`"hint"` = Tier 5 仅试跑提示。                                                                                                                                                                      |
| `message`    | `string`                                    | 是   | 可执行的修正建议或拦截说明，1–240 UTF-16 字符。`deny` 时返回给代理，试跑时直接展示。                                                                                                                                                                            |
| `exemptions` | `(string \| HygieneRuleExemption)[]`        | 否   | 最多 `8` 条豁免条件；命中**任意一条**即跳过该规则。                                                                                                                                                                                                             |

### `HygieneRuleExemption` 格式

`exemptions` 数组中的每一项支持两种写法：

- **标准对象写法**：

  ```json
  { "matcher": "substring", "pattern": "--no-input" }
  ```

  或正则豁免：

  ```json
  { "matcher": "regex", "pattern": "(?:^|\\s)(?:-y|--yes)(?:\\s|$)", "flags": "i" }
  ```
- **JSON 字符串简写**（导入时自动归一化为 `matcher: "substring"`）：

  ```json
  "--no-input"
  ```

豁免模式必须非空且 `<= 128` UTF-16 字符；当 `matcher === "regex"` 时，同样会经过[静态 ReDoS 安全校验](#静态-redos-安全校验)。

---

## 匹配方式与豁免条件语义

| 匹配方式                    | 大小写敏感性                  | 匹配行为                                                                                                            | 示例模式                            | 会命中                                                                                      | 不会命中                                       |
| --------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `commandPrefix`（命令前缀） | 不敏感                        | 先去除语句开头的 `$var = `、`& ` 或 `. ` 调用前缀，再要求完全相等**或**前缀后紧跟空白字符（`\s`）。                 | `"pip install"`                     | `pip install requests`、`PIP INSTALL -U wheel`、`& pip install foo`、`$x = pip install bar` | `pip installer`、`echo pip install`            |
| `substring`（子串匹配）     | 不敏感                        | 检查任意剥离引号后的语句片段是否包含该字面子串，保留前后空格（例如 `"-r "` 会保留尾部空格）。                       | `"npx create-"`                     | `npx create-vite my-app`、`cd app; npx create-next-app`                                     | `echo "npx create-vite"`（引号内文本已被剥离） |
| `regex`（正则匹配）         | 默认敏感（加 `"i"` 后不敏感） | 使用 JavaScript `RegExp` 逐段测试剥离后的语句片段。仅支持 `i` / `m` 标志；JSON 中反斜杠需双重转义（`\\s`、`\\b`）。 | `"^npm\\s+init\\b"`（`flags: "i"`） | `npm init`、`NPM   init vite`                                                               | `pnpm init`、`npm initialize`                  |

**复合命令的豁免范围：**  
豁免条件会扫描整条 `run_command` 拆分后的所有非引号语句片段。只要**任意一条**豁免命中**任意一个**片段，该规则即被判定为豁免跳过（并在 **试跑校验** 的「因豁免条件跳过的命中」区域展示）。

---

## 容量上限与体积预算

所有上限在校验、导入、草拟保存与运行时编译阶段保持严格一致：

| 限制项                              | 上限值                                   | 内部常量                      |
| ----------------------------------- | ---------------------------------------- | ----------------------------- |
| 最大已安装规则包数量                | `20` 个                                  | `MAX_RULE_PACKS`              |
| 全部规则包累计最大规则数            | `200` 条                                 | `MAX_TOTAL_CUSTOM_RULES`      |
| 单个规则包最大规则数                | `50` 条                                  | `MAX_RULES_PER_PACK`          |
| 单次导入 `.json` 文件 / 文本体积    | `128 KiB`（`131,072 B`）                 | `MAX_RULE_PACK_JSON_BYTES`    |
| 编译后 `active-rules.json` 最大体积 | `256 KiB`（`262,144 B`）                 | `MAX_ACTIVE_RULES_BYTES`      |
| 单条规则 `pattern` 最大长度         | `256` UTF-16 字符                        | `MAX_RULE_PATTERN_CHARS`      |
| 单条规则最大 `exemptions` 数量      | `8` 条                                   | `MAX_RULE_EXEMPTIONS`         |
| 单条豁免 `pattern` 最大长度         | `128` UTF-16 字符                        | `MAX_EXEMPTION_PATTERN_CHARS` |
| 单条规则 `message` 最大长度         | `240` UTF-16 字符                        | `MAX_RULE_MESSAGE_CHARS`      |
| 返回给宿主的 `deny` 原因长度        | `< 400` 字符（自动截断）                 | `MAX_DENY_REASON_CHARS`       |
| 返回的静态冲突提示上限              | `100` 条（按 `deny > warn > hint` 排序） | `MAX_RULE_CONFLICTS`          |
| 正则 `{n}` / `{n,m}` 量词上界       | `100`                                    | `MAX_REGEX_QUANTIFIER_BOUND`  |

---

## 静态 ReDoS 安全校验

由于 `PreToolUse` Hook 会同步阻塞每一次 `run_command`，所有 `regex` 规则与 `regex` 豁免在保存前都必须通过**零依赖单趟静态 ReDoS 分析器**校验。

以下高危语法会在导入或保存阶段被**直接拒绝**：

| 禁止的语法结构                                                         | 反例                                            | 错误码                             | 安全改写建议                                                                                                |
| ---------------------------------------------------------------------- | ----------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 非白名单标志（`g`、`s`、`u`、`v`、`y`、`d`）                           | `"flags": "gi"`                                 | `REGEX_INVALID_FLAGS`              | 仅使用 `"i"` 和/或 `"m"`。                                                                                  |
| 反向引用（`\1`–`\9`、`\k<name>`）                                      | `([a-z]+)\1`                                    | `REGEX_BACKREFERENCE_FORBIDDEN`    | 改用明确的字面量或 token 匹配。                                                                             |
| 前瞻 / 后顾断言（`(?=`, `(?!`, `(?<=`, `(?<!`）                        | `^pip\s+install(?!.*--no-input)`                | `REGEX_LOOKAROUND_FORBIDDEN`       | 主规则匹配 `^pip\s+install\b`（或使用 `commandPrefix: "pip install"`），将 `--no-input` 放入 `exemptions`。 |
| 不支持的 `(?...)` 扩展分组（含 ES2025 内联修饰符 `(?i:...)`）          | `(?i:npm\|yarn)`                                | `REGEX_SYNTAX_ERROR`               | 改用 `(?:npm\|yarn)` 或 `(?<tool>npm\|yarn)`，并在 `flags` 中声明 `"i"`。                                   |
| 嵌套重复量词或可匹配空串的循环                                         | `(a+)+`、`(?:a?a)+`、`(a*)*`                    | `REGEX_NESTED_QUANTIFIER`          | 扁平化为单一非嵌套量词（如 `[a-z]+`）。                                                                     |
| 带重复量词的重叠 / 可空分支（含十六进制/Unicode 转义与大小写折叠重叠） | `(a\|ab)+`、`(\x61\|a)+`、带 `"i"` 的 `(a\|A)+` | `REGEX_AMBIGUOUS_ALTERNATION`      | 提取公共前缀（如 `ab?` 或确保分支首字符互斥），避免对分支组套用 `+`/`*`。                                   |
| 超过 `100` 的量词上界                                                  | `[a-z]{1,200}`                                  | `REGEX_QUANTIFIER_BOUND_TOO_LARGE` | 将 `{n}` / `{n,m}` 控制在 `100` 以内或使用 `+`。                                                            |

---

## 静态冲突与优先级提示

加载或变更规则时，服务端会自动执行非阻断静态冲突检测（最多返回 `100` 条，按 `deny` → `warn` → `hint` 排序）：

| 冲突类型               | 触发场景                                                                                                                       | 建议处理方式                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `builtin_precedence`   | 自定义规则涉及 `Start-Process` / `saps`、`cmd /c start`、`Diagnostics.Process` 或 `wscript`。                                  | 内置 Tier 1 硬拦截永远优先执行；仅当你希望进一步约束内置规则放行的变体（如 `Start-Process -Wait`）时保留该规则。                                          |
| `python_rewrite_order` | 自定义规则涉及 `python`、`python3`、`py` 或 `pytest`。                                                                         | 留意提示方向：自定义 `deny` 先于 `python_unbuffered` 执行；自定义 `warn`/`hint` 晚于 `python_unbuffered` 执行（裸单行 Python 命令会先落入 `rewritten`）。 |
| `duplicate_pattern`    | 两条已启用规则（同包或跨包）具有相同的归一化匹配方式与模式（正则区分大小写标志）。                                             | 停用或合并重复规则，避免统计归因混乱。                                                                                                                    |
| `prefix_shadow`        | 更具体的 `commandPrefix`（如 `git push --force`）排在更宽泛的 `commandPrefix`（如 `git push`）之后，且宽泛规则未配置对应豁免。 | 为宽泛规则补充豁免，或调整严重级别与 `pack.id` 排序。                                                                                                     |

---

## 面板操作流程

打开 **会话侧边面板（`aux_pane`）** 或 **全局看板（`global`）**，点击右上角 **切换防呆规则** 按钮（盾牌图标）即可进入 **防呆规则包管理**。

### 1. 导入社区 / 团队 JSON 规则包

1. 切换到 **导入与草拟** 标签页。
2. 找到 **导入社区 JSON 规则包** 区域。
3. 任选一种纯离线方式输入：
   - 点击 **填充示例模板** 加载 `community-cli-hygiene`。
   - 点击 **选择本地 .json 文件** 选取本地 `.json` 文件（上限 `128 KiB`）。
   - 直接在 **规则包 JSON 内容** 输入框粘贴 JSON。
4. 点击 **导入规则包**。
5. 若同 `id` 规则包已存在，面板会原位展示版本与规则数对比（例如 `当前版本 1.0.0（3 条规则）→ 新版本 1.1.0（5 条规则）`），点击 **确认覆盖升级** 即可原子替换。

### 2. 草拟单条个人规则（写入 `local-custom`）

1. 切换到 **导入与草拟** 标签页。
2. 在 **草拟单条规则（写入 local-custom）** 表单中填写：
   - **规则 ID (slug)**（例如 `block-git-push-force`）
   - **标题（可选）**
   - **匹配方式**（`命令前缀`、`子串匹配` 或 `正则匹配`）
   - **严重级别**（默认 `告警 (warn)`，便于先观察再升级为 `拦截 (deny)`）
   - **匹配模式**（选择正则时可填写 **正则标志** `i` / `m`）
   - **修正建议 / 拦截提示**
   - **豁免条件**（可选，每行一条子串；如需配置正则豁免，可导出 JSON 编辑后重新导入）
3. 点击 **试跑草稿** 可立即携带未保存草稿跳转至 **试跑校验**；确认无误后点击 **保存至 local-custom** 落盘并重新编译 `active-rules.json`。

> **提示——如何修改 `local-custom` 的版本号或元信息？**  
> 单条草拟表单按设计不提供包级 `version` 输入框（`local-custom` 首次创建时默认版本号为 `1.0.0`）。如需修改 `version`、`name`、`description` 或 `author`，请在 **规则清单** 中点击 `local-custom` 卡片上的 **复制 JSON**，编辑对应字段后粘贴回 **导入社区 JSON 规则包** 并确认覆盖即可。

### 3. 从「可靠性统计洞察」一键草拟规则

1. 点击右上角 **切换统计洞察** 按钮（柱状图图标）打开 **可靠性统计洞察**。
2. 在 **高频卡死与拦截命令排行** 中展开目标模式卡片。
3. 点击 **草拟防呆规则**（`aux_pane` 与 `global` 可用）。
4. 系统会自动基于脱敏样本与主导根因派生一条安全的 `severity: "warn"` 规则草稿（可执行文件名干净时优先生成 `commandPrefix`，否则回退为去除占位符后的 `substring`），并自动跳转至 **导入与草拟** 表单供你微调与试跑。

### 4. 使用零副作用「试跑校验」验证命令

1. 切换到 **试跑校验** 标签页。
2. 输入待测试的 PowerShell 命令（可测试含 `# agy-vitals:allow`、引号、管道或 `;` 拼接的复合命令）。
3. 可切换 **模拟严格 PreToolUse 模式**，分别核验严格模式开启与关闭时的最终决策。
4. 若当前有未保存的规则草稿，可勾选 **附带当前未保存草稿规则** 提前预览效果。
5. 点击 **执行试跑**，即可查看：
   - **最终决策**（`allow`、`deny`、`rewritten`、`warn` 或 `bypassed`）
   - **胜出规则** 与完整的拦截原因 / 改写后命令
   - **被高优先级遮蔽的命中**
   - **因豁免条件跳过的命中**（附命中的具体豁免项）
   - **提示级规则命中**（Tier 5 `hint`）

### 5. 启停、导出与删除规则包

在 **规则清单** 标签页中：

- **内置核心规则** 卡片默认折叠，展开可只读查看 5 条锁定核心规则及当前 `严格 PreToolUse：开启 / 关闭` 状态。
- 切换整包或单条规则开关后，服务端会立即原子重新编译 `active-rules.json`。
- 点击规则包卡片上的 **复制 JSON** 可一键导出 `<USER>` 路径脱敏后的标准 JSON（若 iframe 沙盒限制剪贴板写入，会自动展开回退预览框供 `Ctrl+C` 复制）。
- 点击 **删除规则** 或 **删除规则包** 并二次确认：
  - 删除 **`local-custom` 的最后一条规则**时，会保留空壳 `local-custom.json`。
  - 删除 **其他规则包的最后一条规则**时，会自动移除整个规则包文件。

---

## 开箱即用规则包范例

### 范例 1：Windows 包管理器非交互防呆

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

### 范例 2：Git 与 SSH 交互式阻塞防护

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

### 范例 3：高危 Git 操作软护栏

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

> **最佳实践**：新增较严格的规则时，建议先将 `"severity"` 设为 `"warn"` 观察几个会话，在 **可靠性统计洞察** 中核验误报率并完善 `exemptions` 后，再升级为 `"deny"`。

---

## 临时绕过与严格模式开关

### 单次命令逃生注释（`# agy-vitals:allow`）

在命令末尾追加一条**非引号内**的真实 PowerShell 注释，即可单次绕过 Tier 1 或 Tier 2 `deny` 规则：

```powershell
# 行注释（位于引号外部）
git reset --hard HEAD~1 # agy-vitals:allow

# 块注释（位于引号外部）
git reset --hard HEAD~1 <# agy-vitals:allow #>
```

> 位于引号内的字符串（例如 `echo "# agy-vitals:allow"`）会被词法扫描器中和，**不会**触发绕过。

### 全局降级开关

在 **设置（Settings）** 页面关闭 **严格 PreToolUse 治理**（对应 `${PLUGIN_DATA}/ui-prefs.json` 中的 `governanceStrictPreToolUse: false`）后：

- 内置 Tier 1 与自定义 Tier 2 `deny` 规则均降级为 `bypassed`（放行执行并记录遥测）。
- Tier 3 `python_unbuffered` 自动改写与 Tier 4 自定义 `warn` 告警继续正常运行。

---

## 常见问题与校验错误码速查

### 常见问题

- **为什么我的 `substring` / `regex` 规则匹配不到引号里的内容？**  
  PowerShell 词法扫描器会主动将 `'...'`、`"..."` 与 Here-String 替换为空占位符，避免 `git commit -m` 或 `echo` 文本造成误拦截。请改为匹配非引号内的命令名、子命令或参数标志。
- **为什么 `hint` 规则在试跑校验里命中了，但「运行时生效规则」数量没增加？**  
  这是预期设计：`hint`（Tier 5）不会编译进 `active-rules.json`，从而保持零 Hook 运行时开销。若希望在真实运行中记录或拦截，请将 `severity` 改为 `"warn"` 或 `"deny"`。
- **为什么针对 `python train.py` 的 `warn` 规则没有触发？**  
  内置 `python_unbuffered`（Tier 3）优先于自定义 `warn`（Tier 4），裸单行 Python 命令会被先改写为 `$env:PYTHONUNBUFFERED='1'; python train.py`。若需在改写前拦截，请将级别设为 `"deny"`（Tier 2）。
- **如何在多台电脑或团队内同步规则包？**  
  在 **规则清单** 中点击对应规则包的 **复制 JSON**，保存为 `.json` 文件提交至团队仓库（例如 `.team/agy-vitals-rules.json`），其他成员通过 **选择本地 .json 文件** 离线导入即可。

### 校验错误码速查表

| 错误码                                     | 含义                                                                                                                      | 处理方法                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `INVALID_INPUT`                            | JSON 语法错误、体积超过 `128 KiB`、根节点非对象、`schemaVersion !== 1` 或缺少 `rules` 数组。                              | 检查 JSON 语法并确认包含 `"schemaVersion": 1`。                    |
| `INVALID_SLUG`                             | `pack.id` 或 `rule.id` 不符合小写 slug 正则，或命中 Windows 保留设备名（`con`、`nul`、`com1` 等）。                       | 仅使用 `[a-z0-9_-]` 且以 `[a-z0-9]` 开头。                         |
| `RESERVED_ID`                              | `pack.id` 为 `"builtin"` 或 `rule.id` 与 5 条内置规则 ID 冲突。                                                           | 更换为不冲突的自定义 slug。                                        |
| `DUPLICATE_RULE_ID`                        | 同一规则包内存在重复 `rule.id`（或草拟保存时未确认覆盖同名规则）。                                                        | 修改其中一条规则的 ID 或确认覆盖。                                 |
| `PACK_LIMIT_EXCEEDED`                      | 已安装规则包总数超过 `20` 个。                                                                                            | 删除或合并闲置规则包。                                             |
| `PACK_RULES_EMPTY`                         | 非 `local-custom` 规则包的 `rules` 数组为空。                                                                             | 至少保留 1 条规则。                                                |
| `PACK_RULES_LIMIT_EXCEEDED`                | 单个规则包规则数超过 `50` 条。                                                                                            | 拆分为多个规则包。                                                 |
| `TOTAL_RULE_LIMIT_EXCEEDED`                | 全部规则包累计规则数超过 `200` 条。                                                                                       | 精简不再使用的规则。                                               |
| `INVALID_PACK_METADATA`                    | `name`（`<= 80`）、`version`（`<= 32`）、`description`（`<= 240`）、`author`（`<= 64`）缺失/超长，或 `enabled` 非布尔值。 | 修正字段类型与字符长度。                                           |
| `INVALID_MATCHER`                          | `matcher` 不是 `"commandPrefix"`、`"substring"` 或 `"regex"`。                                                            | 改为三种合法值之一（区分大小写）。                                 |
| `INVALID_SEVERITY`                         | `severity` 不是 `"deny"`、`"warn"` 或 `"hint"`。                                                                          | 改为三种合法级别之一。                                             |
| `PATTERN_EMPTY` / `PATTERN_TOO_LONG`       | 匹配模式为空或超过 `256` UTF-16 字符。                                                                                    | 填写精简的非空模式。                                               |
| `MESSAGE_EMPTY` / `MESSAGE_TOO_LONG`       | 提示文案为空或超过 `240` UTF-16 字符。                                                                                    | 将修正建议控制在 240 字符以内。                                    |
| `EXEMPTIONS_LIMIT_EXCEEDED`                | 单条规则豁免条件超过 `8` 条。                                                                                             | 将同类标志合并为一条安全的 `regex` 豁免。                          |
| `EXEMPTION_INVALID` / `EXEMPTION_TOO_LONG` | 豁免格式/matcher 非法或模式超过 `128` UTF-16 字符。                                                                       | 使用非空字符串或 `{ matcher, pattern, flags? }` 且 `<= 128` 字符。 |
| `REGEX_*`                                  | 正则语法错误或被静态 ReDoS 分析器拦截。                                                                                   | 参照[静态 ReDoS 安全校验](#静态-redos-安全校验)改写。              |
