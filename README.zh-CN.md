<div align="center">
  <img src="plugin/assets/logo.svg" alt="AGY Vitals Logo" width="72" height="72" />
  <h1>AGY Vitals</h1>
  <p><strong>面向 Google Antigravity 2.0 的原生后台任务监测、子代理血缘追踪与安全一键救援插件</strong></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0" /></a>
    <a href="https://github.com/Kazaorus/AGY_Vitals/actions/workflows/ci.yml"><img src="https://github.com/Kazaorus/AGY_Vitals/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.22.0-339933.svg" alt="Node.js >= 22.22.0" />
    <img src="https://img.shields.io/badge/Antigravity-2.0_Native_Plugin-6366f1.svg" alt="Antigravity 2.0 Native Plugin" />
    <img src="https://img.shields.io/badge/Zero_Host_Patch-100%25_Official_APIs-10b981.svg" alt="100% Official APIs" />
  </p>

  <p>
    <a href="README.md">English</a> · <strong>简体中文</strong> · <a href="CHANGELOG.md">更新日志</a> · <a href="SECURITY.md">安全策略</a>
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

---

## 三表面实机展示

AGY Vitals 将全部前端打包为单一自包含 `ui://agy-vitals/app.html`（约 `688 KB`，严格遵守 `default-src 'none'` CSP），实时同步 Antigravity 宿主深浅主题 CSS 变量，覆盖三个原生表面：

| 展示面                    | 入口位置              | 核心职责                                                                                                                                               |
| ------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Session（`aux_pane`）** | 右侧辅助面板 `+` 菜单 | 聚焦当前会话与多级子代理血缘树、行下原位 ANSI 日志抽屉、侧栏直开原日志、`app.sendMessage()` 一键唤醒、五道护栏整树终止与可开关 Auto-Escalate 5s 倒计时 |
| **Global（`global`）**    | 左侧栏全局看板        | 聚合本机最多 20 个活跃会话、异常任务自动置顶、三维筛选栏（状态 + 会话 + 关键词）、宽屏分栏 ANSI 日志抽屉及基于宿主能力的严格降级                       |
| **Snapshot（`inline`）**  | 对话内联快照卡片      | 严守 `<= 800px` 紧凑高度的对话内联健康快照，支持由 `vitals_show_snapshot` 手动触发或模型调用 `vitals_get_diagnostics` 时自动附带渲染                   |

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

### 1. 六态光学健康诊断与 Windows 按需 OS 进程树探针

- **常态零轮询**：持续输出日志的活跃任务完全不触发 OS 探针，零性能抖动。
- **单次批量 Windows 11/10 CIM 探针**：仅当后台 Shell 任务静默超过阈值（默认 `15s`）时，`Win32ProcessProbe` 合并发起单飞批量 PowerShell 5.1 `Get-CimInstance Win32_Process` 查询（强制 UTF-8、`@(...)` 数组保形、`BigInt` 100ns CPU + 磁盘 I/O + `OtherTransferCount` 增量，彻底摒弃已移除的 `wmic.exe`）。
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

- **毫秒级零依赖 CJS Hook（`dist/hooks/entry.cjs`，`< 20 KB`、Windows 实测 `< 75 ms`、全路径 Fail-Open）**：
  - `PreToolUse`（`run_command`）：对安全单行 Python 命令自动注入 `$env:PYTHONUNBUFFERED='1'; `；对无 `-Wait` 且未重定向三路流的 `Start-Process`、`cmd /c start` 等高危句柄泄漏模式硬 `deny` 并返回可直接复制的 PowerShell 5.1 修正范例，支持 `# agy-vitals:allow` 单次逃生与设置页开关。
  - `PostToolUse`（`run_command|invoke_subagent|manage_task`）：脱敏追加执行元数据至 `${PLUGIN_DATA}/events.jsonl`，持续提升进程归属置信度。
  - `Stop`：严格四重熔断守卫（`continuationActive` → `terminationReason` → `fullyIdle` → 持久化幂等锁），**绝不强行续跑引发死循环**。
  - `PreInvocation` / `PostInvocation`：经 `metadata.user_markdown`（配合 `systemMessage: ""`）向用户渲染带 5 分钟去重冷却的内联异常/静默完成提醒，**零 Token 污染模型上下文**。
- **内置 `rules/AGENTS.md`（`< 3 KB`）与 `skills/vitals-triage/SKILL.md`**：固化 Windows 后台命令卫生铁律与按需排障手册。

### 3. 五道安全护栏一键救援、唤醒与脱敏诊断报告

- **Human-in-the-Loop 整树安全终止（`vitals_rescue_kill_tree`，严格 `app`-only）**：
  - 仅在 `SUSPECTED_DEADLOCK` / `ZOMBIE_STALE` + `high`/`medium` 置信度 + 存在可终止 PID 时显露，点击在卡片下方原位展开 `KillConfirmBar`（展示目标 PID、脱敏命令行、波及子进程数与端口）。
  - 服务端严格依次执行五道护栏：(1) 自身/祖先链/Windows 核心系统与宿主进程黑名单（含 `/T` 波及子树校验并豁免 `conhost.exe`）；(2) 权威快照资格与置信度校验；(3) 杀前单次轻量 CIM `CreationDate` 逐 PID TOCTOU 防复用核验；(4) `execFile("taskkill.exe", ["/PID", pid, "/T", "/F"])` 严格按数值退出码分支（`0` 成功、`128` 幂等已退出，不受中文 GBK 乱码影响）；(5) 脱敏轮转落盘 `${PLUGIN_DATA}/rescue-audit.jsonl`。
- **侧栏直开原日志与内嵌 ANSI 抽屉**：在 `aux_pane` 调用 `com.google.antigravity/toggle-aux-pane`（服务端 `pathToFileURL()`），遇 `-32601` 或拒绝自动无感降级展开按字节偏移分页的 16 色 ANSI 日志抽屉（单次 `< 64 KB`）。
- **一键唤醒与脱敏报告**：在 `aux_pane` 经 `app.sendMessage()` 发送 `< 600` 字符全脱敏英文结构化续跑指令（`global` 自动降级为一键复制）；全表面支持一键复制脱敏 Markdown / JSON 诊断报告（默认附带末尾 40 行 / 8 KB 去 ANSI 日志，内置 `document.execCommand("copy")` 沙盒降级与任务内可关闭预览框）。

### 4. 模型只读诊断工具与可配置 Auto-Escalate 主动唤醒

- **`vitals_get_diagnostics`（`visibility: ["model", "app"]`）**：面向模型返回 `< 50 KB` 渐进裁剪的全脱敏只读诊断并自动附带渲染紧凑 `inline` 卡片，与全部 10 个 `app`-only 工具彻底隔离。
- **可开关、可配置熔断的 Auto-Escalate to Model（默认关闭）**：通过 `${PLUGIN_DATA}/ui-prefs.json` 与 `${PLUGIN_DATA}/escalate-state.json` 持久化状态。开启后在 `aux_pane` 对确诊死锁/僵尸（`30s` 宽限）或静默终结未唤醒（`20s` 宽限，**绝不针对 `NEEDS_APPROVAL` 触发**）展示 **5 秒可撤回倒计时条**（`Cancel Escalation` / `Send Escalation Now`），归零自动通过 `app.sendMessage()` 唤醒会话；设置面板开放 **单任务冷却**、**单会话冷却**、**单会话上限** 三项自定义数值（填 `0` 表示无冷却/无上限，内置 `incidentFingerprint` 防轮询连发）及一键 **Reset Circuit Breaker**。

---

## 系统架构

```mermaid
flowchart TD
  subgraph Host["Google Antigravity 2.0 宿主"]
    LLM["主代理 / 子代理"]
    AuxUI["Session 侧边面板 (aux_pane)"]
    GlobalUI["Global 全局看板 (global)"]
    InlineUI["Inline 对话快照卡片 (inline)"]
    Hooks["同步 Lifecycle Hooks (entry.cjs < 20 KB)"]
    LS["ConversationService (Connect HTTP+JSON)"]
  end

  subgraph Server["AGY Vitals MCP Server (dist/server/index.mjs — Stdio)"]
    ModelTools["4 个模型可见只读工具 (含 vitals_get_diagnostics < 50 KB)"]
    AppTools["10 个 App-Only 工具 (含 vitals_rescue_kill_tree 与熔断写入)"]
    TelSvc["TelemetryService + Chokidar 窄监听 + Byte-Offset 增量日志器"]
    Diag["Win32ProcessProbe (按需 CIM) + 六态 HealthStateMachine"]
    Killer["Win32ProcessKiller (五道护栏 + TOCTOU + taskkill /T /F)"]
    EscMgr["EscalationManager (宽限期 + 指纹去重 + 持久化熔断)"]
  end

  subgraph Storage["本地磁盘与 Windows OS"]
    Brain[".system_generated/ (tasks, transcript, subagents, undelivered)"]
    Data["${PLUGIN_DATA} (events.jsonl, health-snap.json, ui-prefs.json, escalate-state.json, rescue-audit.jsonl)"]
    WinOS["Windows PowerShell 5.1 CIM / NetTCP / taskkill.exe"]
  end

  LLM -->|"只读查询"| ModelTools
  ModelTools -.->|"ui:// 自动渲染"| InlineUI
  AuxUI -->|"4 车道 ToolScheduler (<= 4 并发)"| AppTools
  GlobalUI -->|"4 车道 ToolScheduler (<= 4 并发)"| AppTools
  AuxUI -->|"toggle-aux-pane / app.sendMessage()"| Host

  Hooks -->|"追加 events.jsonl / 读取 health-snap.json"| Data
  TelSvc <-->|"LS 不可达时自动降级 FS-Only"| LS
  TelSvc -->|"窄范围监听 (严禁扫描 steps/)"| Brain
  TelSvc --> Diag --> WinOS
  TelSvc <--> Data
  AppTools --> Killer --> WinOS
  Killer --> Data
  TelSvc --> EscMgr <--> Data
```

### MCP 工具权限隔离清单（共 14 个工具）

| 可见性                         | 工具清单                                                                                                                                                                                                                                                 | 职责边界                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **`["model", "app"]`（4 个）** | `vitals_open_session`、`vitals_open_global`、`vitals_show_snapshot`、`vitals_get_diagnostics`                                                                                                                                                            | 安全只读 UI 入口与 `< 50 KB` 脱敏模型诊断查询                                         |
| **`["app"]` 独占（10 个）**    | `vitals_list_tasks`、`vitals_read_log_tail`、`vitals_retry_conversation`、`vitals_get_host_diagnostics`、`vitals_ping_lane`、`vitals_get_prefs`、`vitals_update_prefs`、`vitals_rescue_kill_tree`、`vitals_record_escalation`、`vitals_reset_escalation` | 仅限 MCP App 面板调用的遥测分页、持久化、整树终止与熔断状态管理——**对模型完全不可见** |

---

## 快速开始

### 环境要求

- **Google Antigravity 2.0**
- **Node.js `>= 22.22.0`**（推荐 Node 24 LTS）
- **Windows 10/11**（完整支持 Windows 进程树探针与五道护栏终止；Linux/macOS 自动运行于优雅降级模式）

### 方式一：从 GitHub Release 直接安装（零 `node_modules`）

1. 前往 [GitHub Releases](https://github.com/Kazaorus/AGY_Vitals/releases) 下载最新版 `agy-vitals-v*.zip`（例如 `agy-vitals-v1.0.2.zip`）。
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

## 开发与验证命令

```bash
npm run typecheck   # TypeScript 7.0 严格类型检查
npm run lint        # Biome 2 静态检查与格式化核验
npm test            # Vitest 5 全量测试（44 个测试文件 / 365 项测试覆盖 shared/server/hooks/scripts/ui）
npm run build       # 构建 ESM Server、< 20 KB CJS Hook、单文件 UI HTML 并校验 dist-plugin/ 门禁
```

---

## 开源协议

本项目基于 [Apache License 2.0](LICENSE) 开源发布。Copyright 2026 Kazaorus.
