# Codex Plugin for Antigravity (`codex-plugin-agy`)

[English](./README.md) | 简体中文

将 OpenAI 官方 Claude Code 插件 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) 移植为原生 **Antigravity (AGY) Plugin**，并面向 Antigravity 与日常工程场景持续进行独立增强（而非纯 1:1 搬运），复用本机 `codex app-server`、共享 broker 与后台异步任务队列，将本机 Codex 作为独立的代码审查与任务执行引擎使用。

> [!NOTE]
> **架构与配额说明**：本插件采用纯 `rules` + `skills` 架构，**不注册任何自定义/插件 Agent（`agents/`）**，所有操作均在 Antigravity 默认主代理中直接调用本机 Codex CLI。一方面减少中间转发的额外 token 开销，另一方面始终按默认主代理标准费率运行（此前 `agy 1.5.17+` 对自定义/插件 Agent 施加的 4× 配额倍率虽已由官方回滚，见 [antigravity-cli#1890](https://github.com/google-antigravity/antigravity-cli/issues/1890)，但采用默认主代理仍可避免同类策略变动带来的影响）。从 `v1.1.0` 及更早版本升级时，`git pull` 或重新运行安装脚本会自动移除旧版 `agents/` 目录。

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

- **核心运行时（`scripts/`）**：复用上游 `app-server-broker.mjs`、`codex-companion.mjs` 及 `scripts/lib/` 全部协议与任务管理引擎；状态默认持久化至 `~/.gemini/config/plugin-data/codex-plugin-agy/state`（支持通过 `CODEX_COMPANION_STATE_DIR` 或 `PLUGIN_DATA` 覆盖）。
- **常驻规则（`rules/AGENTS.md`）**：定义 Codex 调度入口与结果处理铁律（包括审查结束后严禁自动改代码、保留精确路径与行号、不静默顶替失败任务）。
- **技能（`skills/`）**：
  - `codex-setup`：环境探活、安装引导与登录状态检查
  - `codex-review`：调用 Codex 内置 reviewer 执行标准只读审查（支持前台/后台）
  - `codex-adversarial-review`：对抗式设计与风险审查（支持自定义 focus、前台/后台）
  - `codex-rescue`：检查续跑候选并直接通过 `codex-companion.mjs task` 委派排障、修复与实现任务
  - `codex-jobs`：统一管理后台任务队列（`status` / `result` / `cancel` / `stop-broker`）
  - `gpt-5-4-prompting`：面向 Codex / GPT-5.4 的结构化提示词工程参考

## CLI 常用命令

```bash
# 环境探活
node scripts/codex-companion.mjs setup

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

1. **原生 Antigravity 插件结构**：采用根目录 `plugin.json`、`rules/AGENTS.md` 与 `skills/*/SKILL.md`（不注册自定义/插件 `agents/`），状态目录默认持久化至 `~/.gemini/config/plugin-data/codex-plugin-agy/state`，无 Claude 专属目录或环境变量依赖。
2. **运行时与任务管理改造**：支持审查与任务的统一后台 detached worker（`review-worker` / `task-worker`）、共享 broker 闲置自动回收（`stop-broker`）以及跨仓任务检索等运行时增强。
3. **持续面向实战场景扩展与裁剪**：按 Antigravity 生态能力裁剪 Claude 专属特性（如 `transfer` 与 Claude `hooks.json`），并独立补齐多仓库 / Git Worktree 协作等实用能力。

完整参数请以 `node scripts/codex-companion.mjs --help` 及各 `skills/*/SKILL.md` 为准；历次新增特性与变更记录请查看 [CHANGELOG.md](./CHANGELOG.md) 或 [GitHub Releases](https://github.com/yuhhhong/codex-plugin-agy/releases)。

## 开源协议与致谢

本项目基于 OpenAI 官方仓库 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) 移植，遵循 **Apache-2.0** 协议，完整保留上游 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)。
