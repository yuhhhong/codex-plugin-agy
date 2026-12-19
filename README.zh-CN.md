# Codex Plugin for Antigravity (`codex-plugin-agy`)

[English](./README.md) | 简体中文

将 OpenAI 官方 Claude Code 插件 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) 移植为原生 **Antigravity (AGY) Plugin**，并面向 Antigravity 与日常工程场景持续进行独立增强（而非纯 1:1 搬运），复用本机 `codex app-server`、共享 broker 与后台异步任务队列，将本机 Codex 作为独立的代码审查与任务执行引擎使用。

> [!NOTE]
> **架构与配额说明**：本插件采用 `rules` + `skills` + `hooks.json` + `mcp_config.json` 架构，**不注册任何自定义/插件 Agent（`agents/`）**，所有操作均在 Antigravity 默认主代理中直接调用本机 Codex CLI（并内置零依赖本地 MCP App 提供可视化面板）。一方面减少中间转发的额外 token 开销，另一方面始终按默认主代理标准费率运行（此前 `agy 1.5.17+` 对自定义/插件 Agent 施加的 4× 配额倍率虽已由官方回滚，见 [antigravity-cli#1890](https://github.com/google-antigravity/antigravity-cli/issues/1890)，但采用默认主代理仍可避免同类策略变动带来的影响）。从 `v1.1.0` 及更早版本升级时，`git pull` 或重新运行安装脚本会自动移除旧版 `agents/` 目录。

## 功能一览

| 功能 | 做什么用 | 对话中怎么触发（技能） | 对应 CLI 命令 / 启用方式 |
| :--- | :--- | :--- | :--- |
| **标准代码审查** | 只读审查当前未提交改动或分支 diff，只输出问题不自动改代码 | “用 Codex 审查当前改动 / 对比 main 分支做 review”（`codex-review`） | `review --wait` / `review --background --base main` |
| **对抗式审查** | 专门挑战设计假设、并发竞态、回滚安全与边界失效，支持自定义关注点 | “用 Codex 对抗式审查并发与回滚路径”（`codex-adversarial-review`） | `adversarial-review --wait "<关注点>"` |
| **Stop 自动审查门禁** | Antigravity 实际修改仓库代码准备结束时自动跑只读 Codex 验收，有实质缺陷则打回自动修复（自动跳过纯聊天与手动审查） | “在这个项目开启 / 关闭 Codex 自动审查门禁”（`codex-setup`） | `setup --enable-review-gate` / `setup --disable-review-gate`（按项目默认关闭） |
| **任务委派与续跑** | 把排障、根因分析、修 Bug 或实现直接交给 Codex，支持前台/后台、续跑与跨仓联动 | “交给 Codex 排查/修复…” / “让 Codex 接着上次继续”（`codex-rescue`） | `task --write "<任务>"` / `--background` / `--resume-last` |
| **后台任务与 Broker 管理** | 查进度、等待完成、取完整报告、取消任务、手动释放共享 `app-server` | “查 Codex 任务状态 / 获取结果 / 取消任务 / 停止 broker”（`codex-jobs`） | `status` / `result [id]` / `cancel [id]` / `stop-broker` |
| **可视化面板（MCP App）** | 内置零依赖双入口原生界面，提供会话任务监控、Findings 一键发回对话修复、配置管理、统计分析与环境/配额/Broker 管控（详见[可视化面板](#可视化面板内置-mcp-app)） | “打开 Codex 全局面板” / “打开 Codex 任务面板”（`codex_console` / `codex_tasks`） | 左侧导航 → **Codex Plugin Agy**；侧面板 → 插件 → **Codex Plugin Agy** |
| **环境检查与安装引导** | 检查 Node、Codex CLI、`app-server` 与登录状态，缺失时引导安装 | “检查 Codex 环境配置”（`codex-setup`） | `setup` |

> **内置特性（无需手动触发）**：支持四级配置继承（`CLI > 工作区 > 插件全局 > Codex config.toml`）、永久统计账本与 Turn 级 Token 采集、多仓库 / Git Worktree 联动（`--add-dir` / `--cwd`）、同工作区多对话窗口自动会话隔离（透传 `--session-id`）、内置 `gpt-prompting` 提示词参考、共享 `codex app-server` broker（30 分钟空闲自动退出），以及保障 Windows 后台任务/Broker 不被命令退出误杀的常驻宿主启动器。

## 可视化面板（内置 MCP App）

本插件内置零依赖本地 MCP App（`mcp_config.json` + `scripts/mcp-server.mjs` + `ui/monitor.html`），自动跟随 Antigravity 深浅色主题，支持 **English / 简体中文** 即时切换（默认英文）。

### 左侧导航全局面板（`codex_console`）
从 **左侧导航 → Codex Plugin Agy** 打开（或在对话中让 Antigravity 打开 Codex 全局面板）：
- **配置管理**：切换面板语言、设置插件全局默认模型与推理强度（支持下拉选择或自定义模型 ID）、集中查看所有已自定义的工作区覆盖并一键恢复默认，以及只读查看 Codex CLI 当前配置参考（`~/.codex/config.toml`）。
- **统计分析**：基于跨工作区永久账本呈现 KPI 卡片（累计任务数、总 Token、缓存命中率、平均耗时、成功率、门禁拦截率），支持 `近 7 天 / 近 30 天 / 近 90 天 / 全部` 与工作区筛选、按模式（委派 / 审查 / 门禁）对比表、Token 与任务数双轴组合趋势图，以及可排序下钻的按工作区对比表。
- **环境与登录**：实时体检 Node、Codex CLI 与 `app-server`；自动识别 ChatGPT 订阅账号（显示 `5h / 7d` 剩余配额与重置倒计时）、API Key 模式及自定义 Provider；查看所有活跃或过期的共享 Broker，支持一键停止或清理记录。

![Codex 全局面板 — 统计分析](./docs/images/panel-console-analytics.png)

<details>
<summary>查看更多全局面板截图（配置管理 / 环境体检与 Broker 管控）</summary>

<br>

**配置管理（语言切换、全局默认、自定义工作区总览与 Codex 只读参考）**

![Codex 全局面板 — 配置管理](./docs/images/panel-console-config.png)

**运行环境体检、认证模式与共享 Broker 管控**

![Codex 全局面板 — 环境与 Broker](./docs/images/panel-console-runtime.png)

</details>

### 右侧侧面板（`codex_tasks`）
从 **侧面板 → 插件 → Codex Plugin Agy** 打开，并在发起 `review`、`adversarial-review` 或 `task` 时**自动弹出**（打开后由前端自动轮询刷新，不额外消耗 LLM Token）：
- **当前任务**：严格按当前会话 `session_id` 隔离，统一展示前台、后台与 Stop Gate 任务；支持状态/模式筛选、关键词搜索、实时阶段与执行日志尾部预览，以及二次确认取消任务。
- **Review Findings 交互闭环**：任务详情页提供「问题列表 / 最终输出 / 任务指令 / 执行日志」四标签（含原生标准审查结果的结构化解析）。勾选任意多条问题后点击**发送选中项到对话修复**，即可一键将修复指令发回当前 Antigravity 对话（无绑定对话时自动降级为复制提示词）。
- **工作区配置**：直观展示当前工作区的实际生效配置及来源链（`CLI > 工作区 > 插件全局 > Codex`），支持按当前工作区独立开关 Stop Review Gate，或覆盖默认模型与推理强度。

<table>
  <tr>
    <td width="67%" valign="top">
      <img src="./docs/images/panel-tasks-overview.png" alt="Antigravity 对话与右侧 Codex 任务面板联动" />
      <br><sub>对话中自动呼出右侧任务面板，实时查看当前会话前/后台任务</sub>
    </td>
    <td width="33%" valign="top">
      <img src="./docs/images/panel-tasks-findings.png" alt="Review Findings 结构化问题列表与一键发送修复" />
      <br><sub>结构化问题列表，勾选后一键发回当前对话修复</sub>
    </td>
  </tr>
</table>

## 前置条件

- Node.js `>= 18.18.0`（支持 macOS、Linux、WSL2 与 Windows）
- 已安装本机 Codex CLI（支持 `codex app-server`）并完成登录（`codex login`）

## 安装与卸载

零外部依赖，无需 `npm install`、无需编译、也无需手动修改 `~/.gemini/config/config.json`。将插件放到 `~/.gemini/config/plugins/codex-plugin-agy` 后，Antigravity 会在下一轮对话自动加载生效。

### 方式一：发给 Antigravity 自动安装（推荐）

直接把下面这段话发给 Antigravity：

> 请帮我从 `https://github.com/yuhhhong/codex-plugin-agy` 安装 `codex-plugin-agy` 插件到 `~/.gemini/config/plugins/codex-plugin-agy`（保留已有其他插件，不要手动修改 `config.json`）。安装完成后执行一次它的 `setup --json` 检查本机 Node、Codex CLI 和登录状态并向我汇报结果。

### 方式二：一行 `git clone` 直装（全平台通用，更新方便）

**macOS / Linux / WSL2：**

```bash
git clone https://github.com/yuhhhong/codex-plugin-agy.git ~/.gemini/config/plugins/codex-plugin-agy
```

**Windows (PowerShell)：**

```powershell
git clone https://github.com/yuhhhong/codex-plugin-agy.git "$env:USERPROFILE\.gemini\config\plugins\codex-plugin-agy"
```

后续更新只需拉取最新代码：

```bash
git -C ~/.gemini/config/plugins/codex-plugin-agy pull
```

### 方式三：使用跨平台安装脚本（ZIP 解压或本地开发）

如果从压缩包解压或在自定义目录克隆，可运行统一安装脚本（默认**复制安装**，删除源目录也不影响使用；开发者可加 `--link` / `-Link` 建立软链/目录联接）：

**macOS / Linux / WSL2：**

```sh
sh ./install.sh              # 默认复制安装
sh ./install.sh --link       # 软链安装（本地开发实时生效）
sh ./install.sh --uninstall  # 卸载
```

**Windows (PowerShell)：**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1              # 默认复制安装
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Link        # 目录联接安装（本地开发）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall   # 卸载
```

### 方式四：Antigravity CLI（`agy`）

如本机已安装 `agy` CLI：

```bash
agy plugin validate --strict .
agy plugin install .
```

### 卸载

执行上方卸载命令，或直接删除 `~/.gemini/config/plugins/codex-plugin-agy`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\codex-plugin-agy`）。

## 插件组成

- **内置可视化 MCP App（`mcp_config.json`、`scripts/mcp-server.mjs`、`ui/monitor.html`）**：零外部依赖的本地 stdio MCP Server，提供左侧全局面板（`codex_console`）与右侧会话面板（`codex_tasks`）双入口，同时作为常驻宿主启动器托管后台 worker 与共享 broker。
- **生命周期 Hooks（`hooks.json`）**：
  - **`Stop`（自动审查门禁，按项目默认关闭）**：通过 `setup --enable-review-gate` 或可视化面板为指定项目开启后，在 Antigravity 实际修改仓库代码并准备结束本轮时自动调用只读 Codex 审查未提交改动；发现实质缺陷则拦住并交由 Antigravity 自动修复。内置当前轮次 transcript 过滤（跳过纯聊天、只读检查与手动 `codex-review`）、改动指纹去重、连续拦截上限及全流程任务与统计埋点。
- **核心运行时（`scripts/`）**：复用并增强上游 `app-server-broker.mjs`、`codex-companion.mjs` 及 `scripts/lib/` 协议与任务管理引擎；通过规则与技能透传 `--session-id <Conversation ID>` 实现同工作区多对话任务隔离；支持四级配置继承与永久统计账本；状态默认持久化至 `~/.gemini/config/plugin-data/codex-plugin-agy/state`（支持通过 `CODEX_COMPANION_STATE_DIR` 覆盖）。
- **常驻规则（`rules/AGENTS.md`）**：定义 Codex 调度入口、多对话 `--session-id` 透传规范、启动任务自动呼出右侧面板以及结果处理铁律（包括手动审查结束后严禁自动改代码、保留精确路径与行号、不静默顶替失败任务，以及 `Stop` 自动审查门禁的修复流程豁免）。
- **技能目录（`skills/`）**：提供 `codex-setup`、`codex-review`、`codex-adversarial-review`、`codex-rescue`、`codex-jobs` 与 `gpt-prompting` 6 个按需加载技能（用法详见上方「功能一览」）。

## CLI 常用命令

```bash
# 环境探活与按项目开关 Stop 自动审查门禁
node scripts/codex-companion.mjs setup
node scripts/codex-companion.mjs setup --enable-review-gate
node scripts/codex-companion.mjs setup --disable-review-gate

# 标准只读审查（前台 / 后台，支持 --model 与 --effort）
node scripts/codex-companion.mjs review --wait
node scripts/codex-companion.mjs review --background --base main

# 对抗式审查（支持 --model 与 --effort）
node scripts/codex-companion.mjs adversarial-review --wait "重点检查并发与回滚路径"

# 委派任务（写权限 / 跨仓联动 / 指定目录 / 后台 / 续跑）
node scripts/codex-companion.mjs task --write "修复单测中的竞态问题"
node scripts/codex-companion.mjs task --write --add-dir ../sibling-repo --add-dir ../worktree-dir "联动更新主仓与关联仓库的接口定义"
node scripts/codex-companion.mjs task --cwd ../sibling-repo --write "仅在目标仓库内修复接口校验"
node scripts/codex-companion.mjs task --background --write "实现缓存失效逻辑并补齐测试"
node scripts/codex-companion.mjs task --resume-last --write "继续应用上一轮定位的修复"

# 任务管理与释放 broker
node scripts/codex-companion.mjs status
node scripts/codex-companion.mjs result <job-id>
node scripts/codex-companion.mjs cancel <job-id>
node scripts/codex-companion.mjs stop-broker
```

> **模型与推理强度说明**：`--model spark` 映射为 `gpt-5.3-codex-spark`，`--effort` 支持 `none | minimal | low | medium | high | xhigh | max | ultra`。不传时按 `CLI 参数 > 工作区覆盖 > 插件全局默认 > Codex config.toml` 自动继承。

## 与上游 `openai/codex-plugin-cc` 的关系与定位

本项目源于 `openai/codex-plugin-cc` 移植，但会围绕 Antigravity 与实际开发工作流持续独立演进，主要差异方向包括：

1. **原生 Antigravity 插件结构**：采用根目录 `plugin.json`、`hooks.json`、`mcp_config.json`、`rules/AGENTS.md`、`skills/*/SKILL.md` 与 `ui/monitor.html`（不注册自定义/插件 `agents/`），状态目录默认持久化至 `~/.gemini/config/plugin-data/codex-plugin-agy/state`，无 Claude 专属目录或环境变量依赖。
2. **运行时与任务管理改造**：支持审查与任务的统一后台 detached worker（`review-worker` / `task-worker`）、共享 broker 闲置自动回收（`stop-broker`）、跨平台 PID 归属校验、Windows 常驻宿主启动器保活，以及跨仓任务检索等运行时增强。
3. **持续面向实战场景扩展与裁剪**：通过规则/技能透传 `--session-id <Conversation ID>` 实现零 Hook 干扰的多对话会话隔离，基于 Antigravity 原生 `hooks.json` 提供按项目开关的 `Stop` 自动审查门禁，裁剪 Claude 专属特性（如 `transfer`），并独立补齐多仓库 / Git Worktree 协作等实用能力。
4. **内置可视化面板与可观测性**：提供零依赖双入口 MCP App（左侧全局面板 `codex_console` + 右侧自动弹出任务面板 `codex_tasks`）、Review Findings 勾选一键发回对话修复、四级配置继承体系、ChatGPT 配额与 API/自定义 Provider 识别，以及涵盖 Turn 级 Token 与 Stop Gate 的永久统计账本。

完整参数请以 `node scripts/codex-companion.mjs --help` 及各 `skills/*/SKILL.md` 为准；历次新增特性与变更记录请查看 [CHANGELOG.md](./CHANGELOG.md) 或 [GitHub Releases](https://github.com/yuhhhong/codex-plugin-agy/releases)。

## 开源协议与致谢

本项目基于 OpenAI 官方仓库 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) 移植，遵循 **Apache-2.0** 协议，完整保留上游 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)。
