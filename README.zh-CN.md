# Codex Plugin for Antigravity (`codex-plugin-agy`)

[English](./README.md) | 简体中文

将 OpenAI 官方 Claude Code 插件 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) 移植为原生 **Antigravity (AGY) Plugin**，并面向 Antigravity 与日常工程场景持续进行独立增强（而非纯 1:1 搬运），复用本机 `codex app-server`、共享 broker 与后台异步任务队列，将本机 Codex 作为独立的代码审查与任务执行引擎使用。

> [!NOTE]
> **架构与配额说明**：本插件采用 `rules` + `skills` + `hooks.json` 架构，**不注册任何自定义/插件 Agent（`agents/`）**，所有操作均在 Antigravity 默认主代理中直接调用本机 Codex CLI。一方面减少中间转发的额外 token 开销，另一方面始终按默认主代理标准费率运行（此前 `agy 1.5.17+` 对自定义/插件 Agent 施加的 4× 配额倍率虽已由官方回滚，见 [antigravity-cli#1890](https://github.com/google-antigravity/antigravity-cli/issues/1890)，但采用默认主代理仍可避免同类策略变动带来的影响）。从 `v1.1.0` 及更早版本升级时，`git pull` 或重新运行安装脚本会自动移除旧版 `agents/` 目录。

## 功能一览

| 功能 | 做什么用 | 对话中怎么触发（技能） | 对应 CLI 命令 / 启用方式 |
| :--- | :--- | :--- | :--- |
| **标准代码审查** | 只读审查当前未提交改动或分支 diff，只输出问题不自动改代码 | “用 Codex 审查当前改动 / 对比 main 分支做 review”（`codex-review`） | `review --wait` / `review --background --base main` |
| **对抗式审查** | 专门挑战设计假设、并发竞态、回滚安全与边界失效，支持自定义关注点 | “用 Codex 对抗式审查并发与回滚路径”（`codex-adversarial-review`） | `adversarial-review --wait "<关注点>"` |
| **Stop 自动审查门禁** | Antigravity 实际修改仓库代码准备结束时自动跑只读 Codex 验收，有实质缺陷则打回自动修复（自动跳过纯聊天与手动审查） | “在这个项目开启 / 关闭 Codex 自动审查门禁”（`codex-setup`） | `setup --enable-review-gate` / `setup --disable-review-gate`（按项目默认关闭） |
| **任务委派与续跑** | 把排障、根因分析、修 Bug 或实现直接交给 Codex，支持前台/后台、续跑与跨仓联动 | “交给 Codex 排查/修复…” / “让 Codex 接着上次继续”（`codex-rescue`） | `task --write "<任务>"` / `--background` / `--resume-last` |
| **后台任务与 Broker 管理** | 查进度、等待完成、取完整报告、取消任务、手动释放共享 `app-server` | “查 Codex 任务状态 / 获取结果 / 取消任务 / 停止 broker”（`codex-jobs`） | `status` / `result [id]` / `cancel [id]` / `stop-broker` |
| **双入口可视化面板** | 内置零依赖 MCP App，左右入口统一显示为 **Codex Plugin Agy**：左侧导航（配置管理 + 默认英文/中文切换 + 统计分析 + 环境/配额/API 模式与 Broker），右侧侧面板（仅当前会话前/后台/门禁任务状态、工作区配置与 Findings 一键发回对话修复，启动 Codex 任务时自动弹出） | “打开 Codex 全局面板” / “打开 Codex 任务面板”（`codex_console` / `codex_tasks`） | 左侧导航 → **Codex Plugin Agy**；侧面板 → 插件 → **Codex Plugin Agy** |
| **环境检查与安装引导** | 检查 Node、Codex CLI、`app-server` 与登录状态，缺失时引导安装 | “检查 Codex 环境配置”（`codex-setup`） | `setup` |

> **内置特性（无需手动触发）**：支持多仓库 / Git Worktree 联动（`--add-dir` / `--cwd`）、同工作区多对话窗口自动会话隔离（透传 `--session-id`）、内置 `gpt-prompting` 提示词参考，以及共享 `codex app-server` broker（30 分钟空闲自动退出）与后台 detached worker。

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

- **生命周期 Hooks（`hooks.json`）**：
  - **`Stop`（自动审查门禁，按项目默认关闭）**：通过 `setup --enable-review-gate` 为指定项目开启后，在 Antigravity 实际修改仓库代码并准备结束本轮时自动调用只读 Codex 审查未提交改动；发现实质缺陷则拦住并交由 Antigravity 自动修复。内置当前轮次 transcript 过滤（跳过纯聊天、只读检查与手动 `codex-review`）、改动指纹去重与连续拦截上限。
- **核心运行时（`scripts/`）**：复用上游 `app-server-broker.mjs`、`codex-companion.mjs` 及 `scripts/lib/` 全部协议与任务管理引擎；通过规则与技能透传 `--session-id <Conversation ID>` 实现同工作区多对话任务隔离；状态默认持久化至 `~/.gemini/config/plugin-data/codex-plugin-agy/state`（支持通过 `CODEX_COMPANION_STATE_DIR` 覆盖）。
- **常驻规则（`rules/AGENTS.md`）**：定义 Codex 调度入口、多对话 `--session-id` 透传规范与结果处理铁律（包括手动审查结束后严禁自动改代码、保留精确路径与行号、不静默顶替失败任务，以及 `Stop` 自动审查门禁的修复流程豁免）。
- **技能目录（`skills/`）**：提供 `codex-setup`、`codex-review`、`codex-adversarial-review`、`codex-rescue`、`codex-jobs` 与 `gpt-prompting` 6 个按需加载技能（用法详见上方「功能一览」）。

## CLI 常用命令

```bash
# 环境探活与按项目开关 Stop 自动审查门禁
node scripts/codex-companion.mjs setup
node scripts/codex-companion.mjs setup --enable-review-gate
node scripts/codex-companion.mjs setup --disable-review-gate

# 标准只读审查（前台 / 后台）
node scripts/codex-companion.mjs review --wait
node scripts/codex-companion.mjs review --background --base main

# 对抗式审查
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

## 与上游 `openai/codex-plugin-cc` 的关系与定位

本项目源于 `openai/codex-plugin-cc` 移植，但会围绕 Antigravity 与实际开发工作流持续独立演进，主要差异方向包括：

1. **原生 Antigravity 插件结构**：采用根目录 `plugin.json`、`hooks.json`、`rules/AGENTS.md` 与 `skills/*/SKILL.md`（不注册自定义/插件 `agents/`），状态目录默认持久化至 `~/.gemini/config/plugin-data/codex-plugin-agy/state`，无 Claude 专属目录或环境变量依赖。
2. **运行时与任务管理改造**：支持审查与任务的统一后台 detached worker（`review-worker` / `task-worker`）、共享 broker 闲置自动回收（`stop-broker`）以及跨仓任务检索等运行时增强。
3. **持续面向实战场景扩展与裁剪**：通过规则/技能透传 `--session-id <Conversation ID>` 实现零 Hook 干扰的多对话会话隔离，基于 Antigravity 原生 `hooks.json` 提供按项目开关的 `Stop` 自动审查门禁，裁剪 Claude 专属特性（如 `transfer`），并独立补齐多仓库 / Git Worktree 协作等实用能力。

完整参数请以 `node scripts/codex-companion.mjs --help` 及各 `skills/*/SKILL.md` 为准；历次新增特性与变更记录请查看 [CHANGELOG.md](./CHANGELOG.md) 或 [GitHub Releases](https://github.com/yuhhhong/codex-plugin-agy/releases)。

## 开源协议与致谢

本项目基于 OpenAI 官方仓库 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) 移植，遵循 **Apache-2.0** 协议，完整保留上游 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)。
