# 更新日志

本文件记录 `codex-plugin-agy` 的重要版本变更。推送 `vX.Y.Z` Tag 后，GitHub Actions 会自动校验版本号一致性并提取对应版本章节发布为 GitHub Release。

## [2.1.0] - 2026-12-25

### 简体中文

#### 新增
- 监控面板（`ui/monitor.html`）新增任务类型徽章（审查 / 对抗审查 / 委托）与「验证中（`verifying`）」执行阶段展示，并补充任务标题、默认摘要、取消原因与进度日志预览的简体中文文案本地化（保留用户自定义提示词与摘要原文）。

#### 修复
- 修复在 `codex-cli 0.180.0` 下执行标准 `review`（`review/start` 专用通路）时，内部子会话发出的嵌套 `turn/started` 通知覆盖主 `turnId`，导致后续所有 `item/*` 进度事件与 `turn/completed` 结束信号被过滤丢弃、任务永久挂起的问题（`scripts/lib/codex.mjs`）。
- 同步加固客户端与共享 Broker（`scripts/app-server-broker.mjs`）对嵌套 turn 及子代理多 turn 的生命周期管理：按主 `turnId` 精确控制流释放、隔离嵌套子 turn 的 `final_answer` 避免误触发 250ms 推断提前完成、过滤指向其他根任务的干扰通知，并按子代理 turn 粒度跟踪活跃状态；补充 4 项回归单元测试（`tests/runtime-fixes.test.mjs`）。

### English

#### Added
- Added task-kind badges (`Review`, `Adversarial Review`, `Rescue`), a `Verifying` phase indicator, and Simplified Chinese localization for system task titles, default summaries, cancellation reasons, and live progress previews in the monitor UI (`ui/monitor.html`), while preserving custom user prompts and summaries verbatim.

#### Fixed
- Fixed standard `review` (`review/start`) runs hanging indefinitely under `codex-cli 0.180.0`, where a nested `turn/started` notification from the internal reviewer session overwrote the tracked main `turnId` and caused all subsequent `item/*` progress events and the final `turn/completed` notification to be silently dropped (`scripts/lib/codex.mjs`).
- Hardened nested-turn and multi-turn lifecycle handling across both the client and shared broker (`scripts/app-server-broker.mjs`): release broker streams only when the main `turnId` completes, prevent nested `final_answer` items from triggering premature 250ms inferred completion, ignore foreign-root `turn/started` notifications, and track active subagent turns per turn ID, backed by 4 new regression tests (`tests/runtime-fixes.test.mjs`).

## [2.0.0] - 2026-12-20

### 简体中文

#### 新增
- 新增内置零依赖双入口可视化 MCP App 面板（`mcp_config.json`、`scripts/mcp-server.mjs`、`scripts/lib/monitor-data.mjs`、`ui/monitor.html`），自动跟随 Antigravity 深浅色主题，支持 **English / 简体中文** 即时切换（默认英文）：
  - **左侧导航全局面板（`codex_console`）**：集中提供配置管理（语言、全局默认模型/推理强度、自定义工作区一键重置与 Codex CLI 只读参考）、基于永久账本的跨工作区统计分析（KPI、时间范围与工作区筛选、模式对比表、双轴趋势图与工作区下钻），以及运行环境体检、认证/配额状态与共享 Broker 管控。
  - **右侧侧面板（`codex_tasks`）**：发起 `review`、`adversarial-review` 或 `task` 时自动弹出并在前端零 Token 自动刷新；严格按当前会话 `session_id` 隔离展示前/后台与 Stop Gate 任务、实时执行日志尾部与二次确认取消；支持结构化 Review Findings 勾选后一键发回对话修复，以及当前工作区配置覆盖与 Stop Gate 即时开关。
- 新增四级配置继承体系（`CLI 参数 > 工作区覆盖 > 插件全局默认 > Codex config.toml`），并为 `review` / `adversarial-review` 补齐 `--model` 与 `--effort` 参数支持。
- 新增跨工作区永久统计账本与 Turn 级 Token、Stop Review Gate 全流程埋点采集，在保留 50 条活跃历史裁剪机制的同时长期留存聚合指标。
- 新增 Codex 运行态探测引擎（`scripts/lib/codex-runtime.mjs`），自动识别 ChatGPT 订阅账号（含 `5h / 7d` 剩余配额与重置倒计时）、API Key 模式及自定义 Provider，支持共享 Broker 繁忙时直连回退与按 `cwd` / `CODEX_HOME` 隔离缓存。
- 新增 Windows 常驻宿主启动器（`scripts/lib/host-launcher.mjs`），由长期存活的 MCP Server 托管派生后台 worker 与共享 broker，避免 Windows 命令退出时连带终止后台子进程；新增 29 项监控、启动器与回归单元测试（`tests/monitor.test.mjs`、`tests/host-launcher-win.test.mjs`）。

#### 变更
- `scripts/install.mjs` 将 `mcp_config.json` 与 `ui/` 纳入复制安装清单；更新 `rules/AGENTS.md` 与各技能引导（补充启动任务自动呼出右侧面板规范）及中英文 README（补充可视化面板图文与截图 `docs/images/`）。
- 优化 MCP 面板冷启动路径，采用非阻塞延迟探测并由前端自动水合运行态信息，显著降低首次打开延迟。

#### 修复
- 加固任务取消与异常恢复链路：持久化 `turnId` 规避取消竞态、支持活跃 turn 不匹配重试与中断超时上限，新增僵死任务自动对账（`reconcileDeadJobs`）并在进程意外退出时冻结任务耗时。
- 强化跨平台进程与 Broker 生命周期安全：引入跨平台 PID 归属校验避免误杀复用 PID，适配 Windows 本地化 `taskkill` 与禁用 `SHELL` 干扰的批量 PowerShell 探测，完善 Broker 空闲超时、不确定关闭恢复与异常降级回退。
- 修复监控面板会话切换残留旧详情、乱序初始化覆盖、跨仓 `codex_tasks` 任务定位、配额错误污染缓存、失败的 Stop Gate 开关未回滚以及 30 天趋势图标签重叠等问题。

### English

#### Added
- Added a built-in zero-dependency dual-entry MCP App UI (`mcp_config.json`, `scripts/mcp-server.mjs`, `scripts/lib/monitor-data.mjs`, `ui/monitor.html`) with automatic light/dark theme adaptation and instant **English / 简体中文** switching (English by default):
  - **Left Sidebar Global View (`codex_console`)**: Centralized configuration (language, global default model/reasoning effort, customized workspace reset, and read-only Codex CLI reference), persistent cross-workspace analytics (KPIs, range/workspace filters, mode breakdown, combined token/job trend chart, and sortable per-workspace table), plus environment diagnostics, auth/quota inspection, and shared broker control.
  - **Right Side Pane (`codex_tasks`)**: Auto-opens whenever a `review`, `adversarial-review`, or `task` starts and auto-refreshes in the UI at zero LLM token cost; strictly isolated by `session_id` across foreground, background, and Stop Gate jobs with live log tails, two-step cancellation, interactive structured Review Findings with one-click send-to-chat fix dispatch, and per-workspace config/Stop Gate controls.
- Added four-tier configuration precedence (`CLI > Workspace > Plugin Global > Codex config.toml`) and wired `--model` and `--effort` options into `review` and `adversarial-review`.
- Added a persistent cross-workspace analytics ledger with turn-level token usage and full Stop Review Gate telemetry that survives the 50-job history pruning limit.
- Added a Codex runtime probe (`scripts/lib/codex-runtime.mjs`) detecting ChatGPT subscription accounts (with `5h / 7d` quota windows and reset countdowns), API Key mode, and custom providers, with direct app-server fallback when the shared broker is busy and cache isolation by `cwd` and `CODEX_HOME`.
- Added a resident Windows host launcher (`scripts/lib/host-launcher.mjs`) hosted inside the long-lived MCP server to spawn background workers and shared brokers without being terminated when shell commands exit, backed by 29 new monitor, launcher, and regression tests (`tests/monitor.test.mjs`, `tests/host-launcher-win.test.mjs`).

#### Changed
- Included `mcp_config.json` and `ui/` in `scripts/install.mjs` copy installs; updated `rules/AGENTS.md`, skills (auto-opening the right side pane on task launch), and both English and Chinese READMEs with visual panel documentation and screenshots (`docs/images/`).
- Optimized MCP panel cold startup with a non-blocking fast path that defers runtime probing and auto-hydrates pending runtime data in the UI.

#### Fixed
- Hardened job cancellation and recovery: persisted turn metadata to eliminate cancel races, added active `turnId` mismatch retries and bounded interrupt timeouts, and introduced dead-job reconciliation (`reconcileDeadJobs`) with frozen duration for unexpectedly terminated jobs.
- Strengthened cross-platform process and broker safety: added PID ownership verification to avoid killing reused PIDs, handled localized Windows `taskkill` output and `SHELL`-isolated batched PowerShell inspection, and improved broker idle teardown recovery and fallback handling.
- Fixed stale detail views on session switch, out-of-order init snapshot overwrites, cross-repo job opening in `codex_tasks`, quota error caching, failed Stop Gate toggle rollback, and overlapping 30-day chart labels.

## [1.2.0] - 2026-12-12

### 简体中文

#### 新增
- 新增 Antigravity 原生 `hooks.json` 与按项目开关的 `Stop` 自动审查门禁（`scripts/stop-review-gate-hook.mjs`、`scripts/lib/stop-gate.mjs`、`prompts/stop-review-gate.md`）：默认关闭，可通过 `setup --enable-review-gate` / `--disable-review-gate`（或自然语言调用 `codex-setup`）即时开关；基于本轮 `transcript.jsonl` 写入识别自动跳过纯聊天、只读检查与手动审查，支持多仓库工作区逐仓审查与异常隔离、按会话独立状态文件、改动指纹去重与连续拦截上限。
- 为 `codex-companion.mjs` 新增全局 `--session-id <Conversation ID>` 参数，并在 `rules/AGENTS.md` 及各技能入口统一透传，实现同工作区多 Antigravity 对话窗口的零 Hook 会话隔离。
- 在中英文 README 顶部新增「功能一览 / Feature Overview」表格，清晰列出核心功能、自然语言触发方式与对应 CLI 命令，并补充 `tests/` 定向单元测试套件（20 项用例）。

#### 变更
- 将技能 `gpt-5-4-prompting` 去版本号重命名为通用的 `gpt-prompting`（GPT 提示词优化），同步更新全部参考文档、规则、技能及 README 引用。
- 状态根目录解析（`scripts/lib/state.mjs`）统一仅认 `CODEX_COMPANION_STATE_DIR` 或默认路径 `~/.gemini/config/plugin-data/codex-plugin-agy/state`，不再读取 Antigravity 宿主在不同进程间可能漂移的 `PLUGIN_DATA` 环境变量，确保终端 CLI、Agent 对话与 `Stop` Hook 始终共享同一份状态与开关配置。
- `scripts/install.mjs` 将 `hooks.json` 纳入复制安装清单；中英文 README 补充说明官方已回滚自定义 Agent 4× 配额倍率。

#### 修复
- 修复 `codex-companion.mjs` 对单参数提示词执行二次分词导致类似 `task "解释 --write 参数"` 意外开启写权限或吞掉 Windows 反斜杠的问题。
- 修复 `state.mjs` 并发更新可能覆盖配置或误删其他任务日志的问题：引入跨进程文件锁、临时文件原子替换，并确保 50 条任务裁剪上限始终保留所有 `queued` / `running` 活跃任务。
- 修复后台任务先 `spawn` 再写请求导致的启动竞态（改为先持久化请求再拉起 worker），并使 `status --wait` 首次命中后固定按完整 `jobId` 轮询。
- 修复 `status` / `result` / `cancel` 短前缀匹配跨会话越权问题（短前缀限定当前会话，仅完整 `jobId` 允许跨会话/跨仓查找），并使 `task-resume-candidate` 在当前会话存在活跃任务时不再返回误导性可续跑候选。
- 修复 `git.mjs` 从子目录启动自动审查遗漏其他目录未跟踪文件、未跟踪符号链接可能读取仓库外文件内容，以及默认 `core.quotePath` 下中文未跟踪文件名指纹失效的问题。
- 修复失败任务优先展示进度消息（commentary）遮盖真实报错、信号终止命令被误判为退出码 `0`，以及对 ephemeral 审查线程输出无效 `codex resume` 指令的问题。

### English

#### Added
- Added native Antigravity `hooks.json` integration with an opt-in per-workspace `Stop` review gate (`scripts/stop-review-gate-hook.mjs`, `scripts/lib/stop-gate.mjs`, `prompts/stop-review-gate.md`), toggled live via `setup --enable-review-gate` / `--disable-review-gate` (or `codex-setup`). It inspects the current turn's `transcript.jsonl` to skip pure chat, read-only checks, and manual reviews, supports multi-repository workspaces with per-repo error isolation, stores per-conversation gate state, deduplicates diffs by fingerprint, and caps consecutive blocks.
- Added global `--session-id <Conversation ID>` support to `codex-companion.mjs` and wired pass-through across `rules/AGENTS.md` and skills for zero-hook per-conversation isolation in concurrent Antigravity chats.
- Added a top-level Feature Overview table to both English and Chinese READMEs, and added a 20-test unit test suite under `tests/`.

#### Changed
- Renamed `gpt-5-4-prompting` to version-agnostic `gpt-prompting` across the skill directory, reference docs, rules, skills, and READMEs.
- Unified `resolveStateRoot()` in `scripts/lib/state.mjs` to use `CODEX_COMPANION_STATE_DIR` or the fixed default `~/.gemini/config/plugin-data/codex-plugin-agy/state` instead of `PLUGIN_DATA`, preventing state/config divergence across CLI shells, Agent commands, and plugin hooks.
- Included `hooks.json` in `scripts/install.mjs` copy installs and updated READMEs to note Google's rollback of the 4× custom-agent quota multiplier.

#### Fixed
- Removed single-argument re-tokenization in `codex-companion.mjs` so prompts mentioning flags like `--write` can no longer enable write mode or strip Windows backslashes.
- Added cross-process locking, atomic JSON writes, and active-job retention during 50-job pruning in `scripts/lib/state.mjs` to prevent concurrent updates from losing config or deleting active jobs/logs.
- Persisted background job requests before spawning detached workers to eliminate startup races, and pinned `status --wait` polling to the resolved full `jobId`.
- Restricted prefix matching in `status` / `result` / `cancel` to the current session (requiring exact full `jobId` for cross-session/cross-workspace lookups), and blocked `task-resume-candidate` when an active task exists in the same session.
- Fixed `git.mjs` subdir `auto` scope detection, prevented untracked symlinks from leaking external file contents into review context, and switched to NUL-delimited `-z` git listings for non-ASCII untracked filenames.
- Fixed failed tasks showing stale commentary instead of the real error, preserved `null` exit status and failure detection for signal-terminated commands, and stopped emitting non-working `codex resume` commands for ephemeral review threads.

## [1.1.1] - 2026-11-30

### 简体中文

#### 变更
- 移除插件自定义子代理 `agents/codex-rescue.md`，将全部转发与参数路由规则合并至 `skills/codex-rescue/SKILL.md`，由 Antigravity 默认主代理直接调用 `codex-companion.mjs task`，以规避 Antigravity 对自定义/插件 Agent 施加的高配额倍率（如 `agy 1.5.17+` 的 4× 配额消耗）并减少中间转发的额外 token 开销。
- 同步更新 `rules/AGENTS.md`、`scripts/install.mjs`（移出 `agents` 安装项）、`package.json` 及中英文 README，补充纯 `rules` + `skills` 架构配额说明与从 `v1.1.0` 及更早版本升级时的清理提示。

#### 修复
- 修复 `skills/codex-rescue/SKILL.md` 中确认框选择新建线程可能被续跑关键词推断覆盖的问题，明确显式 `--resume` / `--fresh` 与确认框选择始终优先。
- 修正 `skills/gpt-5-4-prompting/references/codex-prompt-recipes.md` 中的旧前缀 `codex:codex-rescue` 并与 `codex-rescue` 的只读诊断规则对齐。

### English

#### Changed
- Removed the custom plugin subagent `agents/codex-rescue.md` and merged all forwarding and argument routing rules into `skills/codex-rescue/SKILL.md`, so Antigravity's default main agent invokes `codex-companion.mjs task` directly — avoiding higher quota multipliers for custom/plugin agents (e.g., the 4× burn rate in `agy 1.5.17+`) and eliminating extra subagent forwarding token overhead.
- Updated `rules/AGENTS.md`, `scripts/install.mjs` (removing `agents` from install entries), `package.json`, `README.md`, and `README.zh-CN.md` with a quota notice for the pure `rules` + `skills` layout and upgrade guidance from `v1.1.0` or earlier.

#### Fixed
- Fixed resume routing precedence in `skills/codex-rescue/SKILL.md` so choosing `Start a new Codex thread` in the confirmation prompt acts as an explicit `--fresh` decision and cannot be overridden by follow-up keyword inference.
- Updated `skills/gpt-5-4-prompting/references/codex-prompt-recipes.md` to replace the legacy `codex:codex-rescue` prefix and align pure diagnosis/research recipes with the read-only default in `codex-rescue`.

## [1.1.0] - 2026-11-26

### 简体中文

#### 新增
- `task` 命令新增可重复的 `--add-dir <dir>` 参数（配合 `--write` 使用），通过 `turn/start` 的 `sandboxPolicy.workspaceWrite.writableRoots` 在单次 Codex 会话内联动写入多个兄弟仓库与独立 Git Worktree，并继承 `~/.codex/config.toml` 中已有的 `sandbox_workspace_write` 配置，同时支持持久化到后台 `task-worker`。
- 为 `status`、`result`、`cancel` 增加按完整 `jobId` 跨工作区回退定位能力，并在跨仓后台任务启动提示中附带目标工作区路径。

#### 变更
- 全面补齐 `codex-rescue` 子代理及 `codex-rescue`、`codex-jobs`、`codex-review`、`codex-adversarial-review` 技能对 `--cwd` / `-C`（含 `task-resume-candidate --cwd` 与 `git -C`）及 `--add-dir` 的透传规范。
- 精简中英文 README 的上游差异定位说明，将后续版本变更统一引流至 `CHANGELOG.md` 与 GitHub Releases。

#### 修复
- 修复 `parseArgs` 解析内联 `--option=value` 参数时在第二个 `=` 处截断值的问题（如含 `=` 的目录路径）。
- 修复跨工作区取消任务时可能因前缀匹配误取消其他仓库运行中任务的问题，确保本地终态任务直接报错且跨仓回退仅接受精确完整 `jobId`。

### English

#### Added
- Added repeatable `--add-dir <dir>` support to `task` (requires `--write`), extending `turn/start` `sandboxPolicy.workspaceWrite.writableRoots` so a single Codex session can edit sibling repositories and separate Git worktrees while inheriting existing `sandbox_workspace_write` settings from `~/.codex/config.toml` and persisting across background `task-worker` runs.
- Added exact full-`jobId` cross-workspace lookup for `status`, `result`, and `cancel`, along with workspace path hints when launching background jobs in another workspace.

#### Changed
- Documented and wired `--cwd` / `-C` (including `task-resume-candidate --cwd` and `git -C`) and repeatable `--add-dir` pass-through across the `codex-rescue` subagent and the `codex-rescue`, `codex-jobs`, `codex-review`, and `codex-adversarial-review` skills.
- Updated `README.md` and `README.zh-CN.md` to clarify ongoing enhancements beyond the initial upstream port and point version history to `CHANGELOG.md` and GitHub Releases.

#### Fixed
- Fixed inline `--option=value` argument parsing truncating values containing additional `=` characters (such as paths with `=`).
- Fixed cross-workspace job cancellation so local terminal-state matches fail directly instead of redirecting prefix matches to running jobs in other repositories, restricting cross-workspace fallback to exact full `jobId` lookups.

## [1.0.0] - 2026-11-26

### 新增
- 完成 `openai/codex-plugin-cc` 到原生 Antigravity 插件的移植，内置 `codex-review`、`codex-adversarial-review`、`codex-rescue`、`codex-jobs`、`codex-setup`、`gpt-5-4-prompting` 技能及 `codex-rescue` 子代理。
- 提供共享 `codex app-server` broker（支持 30 分钟空闲自动退出与 `stop-broker` 命令）及独立后台评审/任务执行器（`review-worker` / `task-worker`）。
- 提供跨平台安装脚本（`install.sh`、`install.ps1`、`scripts/install.mjs`），支持复制安装、开发软链接与卸载。
- 统一将任务状态与 broker 元数据持久化到 `~/.gemini/config/plugin-data/codex-plugin-agy/state`（支持通过 `CODEX_COMPANION_STATE_DIR` 或 `PLUGIN_DATA` 覆盖）。
