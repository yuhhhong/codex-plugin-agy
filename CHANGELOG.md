# 更新日志

本文件记录 `codex-plugin-agy` 的重要版本变更。推送 `vX.Y.Z` Tag 后，GitHub Actions 会自动校验版本号一致性并提取对应版本章节发布为 GitHub Release。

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
