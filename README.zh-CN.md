<div align="center">
  <img src="plugin/assets/logo.svg" alt="AGY Vitals Logo" width="72" height="72" />
  <h1>AGY Vitals</h1>
  <p><strong>面向 Google Antigravity 2.0 的原生后台任务监测、双语界面、诊断上下文药丸、可靠性洞察、自定义防呆规则包与安全一键救援插件</strong></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0" /></a>
    <a href="https://github.com/Kazaorus/AGY_Vitals/actions/workflows/ci.yml"><img src="https://github.com/Kazaorus/AGY_Vitals/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.22.0-339933.svg" alt="Node.js >= 22.22.0" />
    <img src="https://img.shields.io/badge/Antigravity-2.0_Native_Plugin-6366f1.svg" alt="Antigravity 2.0 Native Plugin" />
    <img src="https://img.shields.io/badge/Zero_Host_Patch-100%25_Official_APIs-10b981.svg" alt="100% Official APIs" />
  </p>

  <p>
    <a href="README.md">English</a> · <strong>简体中文</strong> · <a href="docs/custom-rule-packs.zh-CN.md">规则包教程</a> · <a href="CHANGELOG.md">更新日志</a> · <a href="SECURITY.md">安全策略</a>
  </p>
</div>

---

## 为什么需要 AGY Vitals？

在 **Google Antigravity 2.0**（尤其是 **Windows 10/11** 环境）中运行异步后台命令或多子代理协作时，开发者经常遇到以下“黑盒卡死”痛点：

- **父退孙留管道句柄泄漏**：无 `-Wait` 且未重定向三路流的 `Start-Process` 或 `cmd /c start` 会留下孤儿孙进程长期占用 stdout/stderr 管道句柄，导致命令永远不返回。
- **输出全缓冲与 `stdin` 交互阻塞**：未开启无缓冲的 Python/CLI 脚本或意外等待键盘输入的命令彻底静默，界面毫无进展提示。
- **深层子代理待权限审批（`NEEDS_APPROVAL`）**：深层子代理暂停在审批闸门，主对话看似卡住却难以一眼定位阻塞点。
- **静默完成不唤醒与僵尸 `RUNNING`**：底层进程已结束，但会话 UI 未被唤醒或状态机仍残留 `RUNNING`。

**AGY Vitals** 100% 基于 **Antigravity 2.0 官方原生扩展路径**（SEP-1865 MCP Apps、Lifecycle Hooks、`rules/AGENTS.md`、`skills/` 与 `ConversationService`）构建——**零宿主二进制篡改、零 CDP DOM 注入、零外部常驻守护进程、部署包零 `node_modules/`**，App 升级不失效。

> **`v2.1.2`（`v2.1.x`）更新**：新增面向 **Antigravity CLI（`agy`）/ Antigravity for VS Code / Antigravity IDE** 等非 UI 宿主的 **纯文本降级与跨端安全兼容**——在不声明 `io.modelcontextprotocol/ui` 的宿主上双层隐藏并阻断全部 18 个 `app`-only 工具（含 `vitals_rescue_kill_tree`）及 3 个 UI 入口，自动从 `${PLUGIN_DATA}` 推导宿主专属 `<app_data_dir>/brain`，并强化 `< 50 KB` 脱敏纯文本 `vitals_get_diagnostics` 输出与非 UI 排障指引；延续 `v2.1.1` 的分叉会话孤儿日志三层过滤、`ZOMBIE_STALE` `90s` 忙时上界与账本终态防回退守卫，以及 `v2.1.0` 的跨界代理边界防护与按需只读 WSL2 Guest `/proc` 探针。完整变更见 [CHANGELOG.md](CHANGELOG.md)。

---

## 三表面实机展示

AGY Vitals 将全部前端打包为单一自包含 `ui://agy-vitals/app.html`（约 `952 KB`，严格遵守 `default-src 'none'` CSP），配备高 DPI 窄屏自适应 5 视图顶栏，实时同步 Antigravity 宿主深浅主题 CSS 变量，覆盖三个原生表面：

| 展示面                    | 入口位置              | 核心职责                                                                                                                                                                                                                |
| ------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Session（`aux_pane`）** | 右侧辅助面板 `+` 菜单 | 宿主绑定会话与多级子代理血缘树（`宿主绑定` / `已固定`）、行下原位 ANSI 日志抽屉、直开原日志、**诊断上下文药丸**、**可靠性统计洞察**、**防呆规则包管理**、`app.sendMessage()` 一键唤醒、五道护栏整树终止与 Auto-Escalate |
| **Global（`global`）**    | 左侧栏全局看板        | 聚合本机最多 20 个活跃会话、异常置顶、三维筛选栏（状态 + 会话 + 关键词）、宽屏分栏 ANSI 日志抽屉、**可靠性统计洞察**、**防呆规则包管理**及基于宿主能力的复制降级                                                        |
| **Snapshot（`inline`）**  | 对话内联快照卡片      | 严守 `<= 800px` 紧凑高度的对话内联健康快照（由 `vitals_show_snapshot` 或模型调用 `vitals_get_diagnostics` 渲染），支持**诊断上下文药丸**与只读**可靠性统计洞察**（隐藏规则管理与清空历史以保持紧凑）                    |

<table>
  <tr>
    <td align="center" width="33%">
      <strong>Session 侧边面板（<code>aux_pane</code>）</strong><br />
      <img src="docs/screenshots/surface-session.png" alt="AGY Vitals Session Side Pane" width="100%" />
    </td>
    <td align="center" width="33%">
      <strong>Global 全局看板（<code>global</code>）</strong><br />
      <img src="docs/screenshots/surface-global.png" alt="AGY Vitals Global Sidebar Board" width="100%" />
    </td>
    <td align="center" width="33%">
      <strong>Inline 对话快照（<code>inline</code>）</strong><br />
      <img src="docs/screenshots/surface-inline.png" alt="AGY Vitals Inline Snapshot Card" width="100%" />
    </td>
  </tr>
</table>

> _提示：请参考 [docs/screenshots/README.md](docs/screenshots/README.md) 了解三表面截图文件名规范与发布前脱敏核查说明。_

---

## 核心能力

### 1. 六态光学健康诊断、跨界边界防护与按需 WSL2 Guest 探针

- **常态零轮询**：持续输出日志的活跃任务完全不触发 OS 探针，零性能抖动。
- **单次批量 Windows 11/10 CIM 探针**：仅当后台 Shell 任务静默超过阈值（默认 `15s`）时，`Win32ProcessProbe` 合并发起单飞批量 PowerShell 5.1 `Get-CimInstance Win32_Process` 查询（强制 UTF-8、`@(...)` 数组保形、`BigInt` 100ns CPU + 磁盘 I/O + `OtherTransferCount` 增量，彻底摒弃已移除的 `wmic.exe`）。
- **不透明跨界代理边界防护与有界日志尾诊断（`v2.1.0`）**：将进程归属置信度（`probeConfidence`）与跨界可观测性（`boundaryKind`: `wsl_vm` / `remote_ssh` / `container_proxy`）正交解耦，将 `vmmem` / `vmmemwsl` / `wslservice.exe` 加入进程排除与 Guard 1 防误杀黑名单；采集并尊重 `NotificationTimeoutSeconds` 动态宽限（`[600s, 1800s]`）；按需对最多 `8` 个静默候选读取末 `2 KB` 日志尾进行根因精准分类；对 `ZOMBIE_STALE` 实施连续 `>= 2` 次新采样防抖与 `45s` 同会话主循环忙时门控（`exitDeliveryPending`），系统性消除长时跨界编译与回执排队导致的假死锁/假僵尸误报。
- **按需只读 WSL2 Guest 侧轻量 `/proc` 探针（`v2.1.0`）**：零外部守护进程、零新增设置开关（严守 `role="switch" === 5`），仅在存活 `wsl.exe` / `wslhost.exe` 任务静默达死锁确认阈值时按发行版单飞低频采样（`15s` 冷却、`4s` 超时、`-d` 严格白名单、双重防拉起校验绝不冷启动停机发行版、零插值静态 `/bin/sh` `/proc` 脚本），穿透 Hyper-V 边界精准区分 Linux 满载计算（`active_compute`）、活跃 TCP 远端等待（`remote_wait`）、`/dev/null` 非交互等待（`non_interactive_wait`）与真 `stdin` 管道/TTY 阻塞（兼容 Linux 6.18 `anon_pipe_read` / `pipe_read` / `n_tty_read` / `tty_read` / `do_poll`），在 `TaskCapsuleRow`、`LiveLogDrawer` 与 `vitals_get_diagnostics` 中透出脱敏结构化依据，确诊阻塞放行一键 Win32 `Kill Tree` 且绝不触碰 `vmmemWSL`。
- **孤儿孙进程全表拓扑与残留监听端口**：精准捕获 Windows 父退孙留句柄泄漏（`GRANDCHILD_HANDLE_LEAK`），并仅对死锁/僵尸进程树按需执行 `Get-NetTCPConnection -State Listen` 标注残留监听端口（如 `:3000`、`:5173`）。
- **跨平台抽象降级**：通过 `IOsProcessProbe` 与 `IProcessKiller` 接口隔离，非 Windows 平台自动平滑降级（`FallbackNoopProbe` / `FallbackNoopProcessKiller`）。

| 健康态               | 光学视觉指示             | 含义                                                                              |
| -------------------- | ------------------------ | --------------------------------------------------------------------------------- |
| `ACTIVE`             | 绿色柔和呼吸（`2.4s`）   | 日志持续活跃输出                                                                  |
| `SILENT_COMPUTING`   | 蓝色稳态微光环（无闪烁） | 日志暂歇，但 OS CPU / 磁盘 I/O / `OtherTransferCount` 持续增长                    |
| `NEEDS_APPROVAL`     | 琥珀色脉冲（`1.8s`）     | 子代理或工具暂停在权限审批门（沿血缘树向上透传高亮与强制展开）                    |
| `SUSPECTED_DEADLOCK` | 红色急促光晕（`1.4s`）   | 经防抖确认 OS 活跃度归零，或命中孤儿孙进程句柄泄漏                                |
| `ZOMBIE_STALE`       | 红色急促光晕（`1.4s`）   | OS 进程已退出但会话状态机仍残留 `RUNNING`                                         |
| `DONE` / `FAILED`    | 静止实心绿/红点          | 终态任务（含经 `manage_task(kill)` 合法取消的任务）；若未唤醒则标 `Wakeup Needed` |

### 2. 源头分级治理 Hooks、常驻规则与零 Token 提醒

- **毫秒级零依赖 CJS Hook（`dist/hooks/entry.cjs`，`19.9 KB < 20 KB`、Windows 实测 `< 75 ms`、全路径 Fail-Open）**：
  - `PreToolUse`（`run_command`）：内置单趟 PowerShell 5.1 词法扫描器（自动中和引号与 Here-String 避免误报），按 **5 层固定优先级** 评估：4 条只读内置硬拦截（`Start-Process`/`saps`/`start`、`cmd /c start`、`[Diagnostics.Process]::Start()`、`wscript.exe`）→ 自定义 `deny` → 安全单行 Python/Pytest 自动注入 `$env:PYTHONUNBUFFERED='1'; ` → 自定义 `warn` → 放行。未配置 `active-rules.json` 时通过 `fs.existsSync()` 零读取短路。
  - `PostToolUse`（`run_command|invoke_subagent|manage_task`）：脱敏追加执行元数据（含 `matchedRuleId` 与 `warn` 决策）至 `${PLUGIN_DATA}/events.jsonl`，持续提升进程归属置信度并供给统计分析。
  - `Stop`：严格四重熔断守卫（`continuationActive` → `terminationReason` → `fullyIdle` → 持久化幂等锁），**绝不强行续跑引发死循环**。
  - `PreInvocation` / `PostInvocation`：经 `metadata.user_markdown`（配合 `systemMessage: ""`）向用户渲染带 5 分钟去重冷却的内联异常/静默完成提醒，**零 Token 污染模型上下文**。
- **内置 `rules/AGENTS.md`（`< 3 KB`）与 `skills/vitals-triage/SKILL.md`**：固化 Windows 后台命令卫生铁律与按需排障手册。

### 3. 自定义防呆规则包（`v2.0.0`）

- **100% 离线声明式 JSON（`schemaVersion: 1`）**：支持最多 `20` 个规则包、累计 `200` 条自定义规则（单包 `<= 50` 条），源文件落盘于 `${PLUGIN_DATA}/rule-packs/*.json`，每次变更自动原子编译为紧凑运行时索引 `${PLUGIN_DATA}/active-rules.json`（`{ v: 1, d, w }`；自动剔除停用规则与 `hint` 规则）。
- **三种匹配方式 + 豁免条件**：支持 `commandPrefix`（命令前缀）、`substring`（子串）与 `regex`（仅允许 `i` / `m` 标志），每条规则最多挂载 `8` 条 `substring` 或 `regex` 豁免条件。
- **零依赖静态 ReDoS 安全校验**：保存前自动拦截非白名单标志、反向引用、前瞻/后顾断言、不支持的扩展分组（含 ES2025 内联修饰符如 `(?i:...)`）、嵌套/可空重复量词、重叠分支与 `> 100` 的量词上界。
- **三标签页 `RulesView`（`aux_pane` / `global` 可用，6 个严格 `app`-only 工具）**：
  - **规则清单**：默认折叠的 5 条只读内置核心规则卡片、静态冲突提示（`builtin_precedence`、`python_rewrite_order`、`duplicate_pattern`、`prefix_shadow`，上限 `100` 条）、整包/单条启停开关、脱敏 **复制 JSON** 导出与原位删除二次确认。
  - **试跑校验**：服务端同源引擎零写盘仿真完整 5 层链路（支持切换严格模式与附带未保存草稿），清晰展示胜出规则、被遮蔽命中、豁免命中与 `hint` 命中。
  - **导入与草拟**：支持纯离线 JSON 粘贴、本地 `.json` 文件选择（`<= 128 KiB`）、一键 **填充示例模板**、同名包版本/规则数对比覆盖确认，以及写入个人包 `local-custom` 的单条规则草拟表单（默认 `warn`）。
- **双通道绕过机制**：单条命令追加非引号内 `# agy-vitals:allow`（或 `<# agy-vitals:allow #>`）可单次放行，也可在设置页关闭 **严格 PreToolUse 治理**。

> **完整配置文档**：请参阅 [自定义防呆规则包配置教程（`docs/custom-rule-packs.zh-CN.md`）](docs/custom-rule-packs.zh-CN.md)（[English Guide](docs/custom-rule-packs.md)），了解完整 JSON Schema、ReDoS 限制、冲突说明、面板操作步骤与开箱即用范例。

### 4. 跨会话可靠性统计洞察（`v2.0.0`）

- **本地原子轮转历史账本**：基于双串行链（`ingestChain` / `writeChain`）写入 `${PLUGIN_DATA}/task-history.jsonl` 与 `${PLUGIN_DATA}/analytics-meta.json`（达到 `2,000` 条或 `2 MiB` 时自动保留最新 `1,500` 条原子轮转），在 **`FS-Only Mode`** 下完整可用且绝不扫描历史 `steps/`。
- **命令语义指纹与严格脱敏**：将同类卡死与治理命中归一化为语义指纹，自动脱敏 `<USER>` 路径与凭据片段。
- **三表面 `InsightsView`**：支持 `7 天` / `30 天` / `全部` 时间窗与 `当前会话` / `全部会话` 作用域，展示 **4 项核心 KPI**（终态成功率、死锁/僵尸率、平均静默时长、纯净的源头治理拦截 `deny + rewrite` 并在副标题分层列出 `告警 warn` 与 `救援 rescue`）、**根因分布** 及 **高频卡死与拦截命令排行**，切换至洞察页时自动增量轮询 `events.jsonl`。
- **洞察 → 规则草拟闭环**：在 `aux_pane` / `global` 中展开任意高频模式卡片，点击 **草拟防呆规则** 即可自动派生安全的 `warn` 规则草稿并跳转至规则管理页。
- **脱敏导出与安全清空**：一键复制脱敏 Markdown / JSON 摘要（含沙盒回退预览）。**清空历史**（`inline` 隐藏）仅清空 `task-history.jsonl` 并推进 `clearedAt` 水位线防止复活，**严格只读保留** `${PLUGIN_DATA}/rescue-audit.jsonl` 安全审计日志。

### 5. SEP-1865 诊断上下文药丸（`v2.0.0`）

- **输入框上下文附着（`app.updateModelContext()`）**：支持将单个任务或当前会话的活跃异常一键附着为下一条消息的诊断上下文药丸，提供 `compact`（`<= 2 KB`）与 `with_log_tail`（`<= 6 KB`）两档 UTF-8 安全纯文本粒度（可在 **设置** 中配置默认档位）。
- **宿主绑定校验与安全降级**：仅在 `aux_pane` / `inline` 且已验证宿主绑定（`focusSource === "host"`）时直接注入模型上下文；在 `global`、固定浏览其他会话或跨会话任务上自动降级为复制脱敏文本。
- **常驻状态条与宿主自检**：顶层 `AttachedContextPillBar` 跨视图展示当前已附着药丸并支持 **刷新** 与 **清除**（`{ content: [] }`）；**宿主诊断** 内置常驻 **上下文药丸自检** 卡片（`2 KB 附着` / `6 KB 替换` / `清空`）。

### 6. 中英文双语界面与可扩展 i18n（`v2.0.0`）

- **完整中英文覆盖**：`673` 组经静态类型校验 100% 对齐的双语词条，零外部 i18n 运行时依赖，并与 `dist/hooks/entry.cjs` 物理隔离以守护 Hook 体积与冷启动性能。
- **自动识别与跨面板同步**：自动读取 `hostContext.locale`（`zh-*` → `zh-CN`，其余回退 `en`），支持在 **设置** 中手动切换 `自动` / `English` / `简体中文`，并通过 `ui-prefs.json`（`TelemetrySnapshot.uiPrefs`）在多个打开的 iframe 间实时同步；底层提供 `registerLocalePack()` 便于扩展新语言包。
- **稳定英文协议输出**：唤醒提示词、脱敏诊断报告、上下文药丸与模型诊断工具载荷始终保持稳定的英文结构化格式，确保模型解析一致性。

### 7. 五道安全护栏一键救援、唤醒与 Auto-Escalate

- **Human-in-the-Loop 整树安全终止（`vitals_rescue_kill_tree`，严格 `app`-only）**：
  - 仅在 `SUSPECTED_DEADLOCK` / `ZOMBIE_STALE` + `high`/`medium` 置信度 + 存在可终止 PID 时显露，点击在卡片下方原位展开 `KillConfirmBar`（展示目标 PID、脱敏命令行、波及子进程数与端口）。
  - 服务端严格依次执行五道护栏：(1) 自身/祖先链/Windows 核心系统与宿主进程黑名单（含 `/T` 波及子树校验并豁免 `conhost.exe`）；(2) 权威快照资格与置信度校验；(3) 杀前单次轻量 CIM `CreationDate` 逐 PID TOCTOU 防复用核验；(4) `execFile("taskkill.exe", ["/PID", pid, "/T", "/F"])` 严格按数值退出码分支（`0` 成功、`128` 幂等已退出，不受中文 GBK 乱码影响）；(5) 脱敏轮转落盘 `${PLUGIN_DATA}/rescue-audit.jsonl`。
- **原生宿主会话绑定与跨会话防误发护栏**：解析 Antigravity 注入的 `antigravity.google/conversation_id` 元数据确认 `宿主绑定` 会话，仅允许对当前宿主绑定会话树直接发送 `app.sendMessage()` 唤醒或触发 `Auto-Escalate`（内置 15 秒防连发冷却）；固定浏览或 `global` 看板自动降级为一键复制提示词。
- **侧栏直开原日志与内嵌 ANSI 抽屉**：在 `aux_pane` 调用 `com.google.antigravity/toggle-aux-pane`（服务端 `pathToFileURL()`），遇 `-32601` 或拒绝自动无感降级展开按字节偏移分页的 16 色 ANSI 日志抽屉（单次 `< 64 KB`）。
- **模型只读诊断工具（`vitals_get_diagnostics`）**：面向模型返回 `< 50 KB` 渐进裁剪的全脱敏只读诊断并自动渲染紧凑 `inline` 卡片，与全部 18 个 `app`-only 工具彻底隔离。
- **可开关、可配置熔断的 Auto-Escalate to Model（默认关闭）**：通过 `${PLUGIN_DATA}/escalate-state.json` 持久化熔断状态，经宽限期（死锁/僵尸 `30s`、静默终结 `20s`，**绝不针对 `NEEDS_APPROVAL` 触发**）与 **5 秒可撤回倒计时条** 后自动唤醒会话；支持自定义 **单任务冷却**、**单会话冷却**、**单会话上限**（`0 = 不限制`）及一键 **重置熔断器**。

---

## 系统架构

```mermaid
flowchart TD
  subgraph Host["Google Antigravity 2.0 宿主"]
    LLM["主代理 / 子代理"]
    AuxUI["Session 侧边面板 (aux_pane)"]
    GlobalUI["Global 全局看板 (global)"]
    InlineUI["Inline 对话快照卡片 (inline)"]
    Hooks["同步 Lifecycle Hooks (entry.cjs 19.9 KB)"]
    LS["ConversationService (Connect HTTP+JSON)"]
  end

  subgraph Server["AGY Vitals MCP Server (dist/server/index.mjs — Stdio)"]
    ModelTools["4 个模型可见只读工具 (含 vitals_get_diagnostics < 50 KB)"]
    AppTools["18 个 App-Only 工具 (遥测/设置/救援/统计/规则)"]
    TelSvc["TelemetryService + Chokidar 窄监听 + Byte-Offset 增量日志器"]
    Diag["Win32ProcessProbe (CIM) + WslGuestProbe (/proc) + 六态 HealthStateMachine"]
    Killer["Win32ProcessKiller (五道护栏 + TOCTOU + taskkill /T /F)"]
    EscMgr["EscalationManager (宽限期 + 指纹去重 + 持久化熔断)"]
    Ledger["HistoryLedger (双链原子轮转 JSONL + 命令指纹)"]
    RuleStore["RulePackStore (ReDoS 校验 + 冲突检测 + 规则编译器)"]
  end

  subgraph Storage["本地磁盘与 Windows OS"]
    Brain[".system_generated/ (tasks, transcript, subagents, undelivered)"]
    Data["${PLUGIN_DATA} (events.jsonl, health-snap.json, ui-prefs.json, escalate-state.json, rescue-audit.jsonl, task-history.jsonl, analytics-meta.json, rule-packs/*.json, active-rules.json)"]
    WinOS["Windows PowerShell 5.1 CIM / NetTCP / taskkill.exe"]
  end

  LLM -->|"只读查询"| ModelTools
  ModelTools -.->|"ui:// 自动渲染"| InlineUI
  AuxUI -->|"4 车道 ToolScheduler (<= 4 并发)"| AppTools
  GlobalUI -->|"4 车道 ToolScheduler (<= 4 并发)"| AppTools
  InlineUI -->|"4 车道 ToolScheduler (<= 4 并发)"| AppTools
  AuxUI -->|"toggle-aux-pane / sendMessage / updateModelContext"| Host
  InlineUI -->|"updateModelContext"| Host

  Hooks -->|"追加 events.jsonl / 读取 active-rules.json 与 health-snap.json"| Data
  TelSvc <-->|"LS 不可达时自动降级 FS-Only"| LS
  TelSvc -->|"窄范围监听 (严禁扫描 steps/)"| Brain
  TelSvc --> Diag --> WinOS
  TelSvc <--> Data
  TelSvc --> Ledger <--> Data
  AppTools --> RuleStore <--> Data
  AppTools --> Killer --> WinOS
  Killer --> Data
  TelSvc --> EscMgr <--> Data
```

### MCP 工具权限隔离清单（共 22 个工具）

| 可见性                         | 工具清单                                                                                                                                                                                                                                                                                                                                                                                                                                            | 职责边界                                                                                                        |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **`["model", "app"]`（4 个）** | `vitals_open_session`、`vitals_open_global`、`vitals_show_snapshot`、`vitals_get_diagnostics`                                                                                                                                                                                                                                                                                                                                                       | 安全只读 UI 入口与 `< 50 KB` 脱敏模型诊断查询                                                                   |
| **`["app"]` 独占（18 个）**    | `vitals_list_tasks`、`vitals_read_log_tail`、`vitals_retry_conversation`、`vitals_get_host_diagnostics`、`vitals_ping_lane`、`vitals_get_prefs`、`vitals_update_prefs`、`vitals_rescue_kill_tree`、`vitals_record_escalation`、`vitals_reset_escalation`、`vitals_get_analytics`、`vitals_clear_analytics`、`vitals_list_rules`、`vitals_save_rule_pack`、`vitals_save_local_rule`、`vitals_toggle_rule`、`vitals_delete_rule`、`vitals_test_rules` | 仅限 MCP App 面板调用的遥测分页、设置持久化、整树终止、熔断管理、历史洞察与防呆规则包管理——**对模型完全不可见** |

> **非 UI 宿主自动安全降级**：在不声明 `io.modelcontextprotocol/ui`（或 `com.google.antigravity/ui`）的非 UI MCP 客户端上——例如 **Antigravity CLI（`agy`）**、**Antigravity for VS Code** 与 **Antigravity IDE**——AGY Vitals 会在 `tools/list` 与 `tools/call` 双层自动隐藏并阻断全部 **18 个 `app`-only 工具**（含 `vitals_rescue_kill_tree`）及 **3 个 UI 入口工具**，仅保留只读纯文本 `vitals_get_diagnostics`，并自动从 `${PLUGIN_DATA}` 推导对应宿主的 `<app_data_dir>/brain`。

---

## 快速开始

### 环境要求

- **Google Antigravity App（Antigravity 2.0）**：完整交互式监测 UI、一键安全救援（`Kill Tree`）、会话唤醒、诊断上下文药丸、可靠性统计洞察与自定义防呆规则包工作台仅支持 Antigravity App。
- **Antigravity CLI（`agy`）/ Antigravity for VS Code / Antigravity IDE（非 UI MCP 宿主）**：以**自动纯文本降级模式**运行——保留源头 Lifecycle Hooks + `rules/AGENTS.md` + `skills/vitals-triage` + 只读纯文本 `vitals_get_diagnostics`（自动从 `${PLUGIN_DATA}` 推导宿主专属 `<app_data_dir>/brain`），并出于安全自动隐藏且阻断全部 18 个 `app`-only 工具（含 `vitals_rescue_kill_tree`）及 3 个 UI 入口工具。
- **Node.js `>= 22.22.0`**（推荐 Node 24 LTS）
- **Windows 10/11**（完整支持 Windows 进程树探针与五道护栏终止；Linux/macOS 自动运行于优雅降级模式）

### 方式一：从 GitHub Release 直接安装（零 `node_modules`）

1. 前往 [GitHub Releases](https://github.com/Kazaorus/AGY_Vitals/releases) 下载最新版 `agy-vitals-v*.zip`（例如 `agy-vitals-v2.1.2.zip`）。
2. 解压至插件目录：
   - **Windows**：`%USERPROFILE%\.gemini\config\plugins\agy-vitals\`
   - **macOS / Linux**：`~/.gemini/config/plugins/agy-vitals/`
3. 在 **Antigravity → Customizations / Plugins Manager** 中启用 **AGY Vitals** 即可使用。

### 方式二：从源码一键构建并部署

```bash
git clone https://github.com/Kazaorus/AGY_Vitals.git
cd AGY_Vitals
npm ci
npm run build
npm run deploy
```

`npm run deploy` 会将自包含的 `dist-plugin/` 净包（9 份文件、零 `node_modules/`）以 Clean Mirror Copy 方式部署至 `~/.gemini/config/plugins/agy-vitals/`。

> **Windows 覆盖升级提示**：执行 `npm run deploy` 前，请先在 Antigravity Plugins Manager 中暂时关闭 **AGY Vitals** 以释放正在运行的 MCP Server 文件锁，部署完成后重新启用即可。

### 卸载

```bash
npm run deploy:uninstall
```

---

## 相关文档

- [自定义防呆规则包配置教程（简体中文）](docs/custom-rule-packs.zh-CN.md)
- [Custom Hygiene Rule Packs Guide (English)](docs/custom-rule-packs.md)
- [更新日志（Changelog）](CHANGELOG.md)
- [安全策略（Security Policy）](SECURITY.md)
- [贡献指南（Contributing Guide）](CONTRIBUTING.md)
- [截图规范与脱敏说明](docs/screenshots/README.md)

---

## 开发与验证命令

```bash
npm run typecheck   # TypeScript 7.0 严格类型检查
npm run lint        # Biome 2 静态检查与格式化核验
npm test            # Vitest 5 全量测试（62 个测试文件 / 648 项测试覆盖 shared/server/hooks/scripts/integration/ui）
npm run build       # 构建 ESM Server、< 20 KB CJS Hook、单文件 UI HTML 并校验 dist-plugin/ 门禁
```

---

## 开源协议

本项目基于 [Apache License 2.0](LICENSE) 开源发布。Copyright 2026 Kazaorus.
