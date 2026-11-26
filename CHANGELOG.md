# 更新日志

本文件记录 `codex-plugin-agy` 的重要版本变更。推送 `vX.Y.Z` Tag 后，GitHub Actions 会自动校验版本号一致性并提取对应版本章节发布为 GitHub Release。

## [1.0.0] - 2026-11-26

### 新增
- 完成 `openai/codex-plugin-cc` 到原生 Antigravity 插件的移植，内置 `codex-review`、`codex-adversarial-review`、`codex-rescue`、`codex-jobs`、`codex-setup`、`gpt-5-4-prompting` 技能及 `codex-rescue` 子代理。
- 提供共享 `codex app-server` broker（支持 30 分钟空闲自动退出与 `stop-broker` 命令）及独立后台评审/任务执行器（`review-worker` / `task-worker`）。
- 提供跨平台安装脚本（`install.sh`、`install.ps1`、`scripts/install.mjs`），支持复制安装、开发软链接与卸载。
- 统一将任务状态与 broker 元数据持久化到 `~/.gemini/config/plugin-data/codex-plugin-agy/state`（支持通过 `CODEX_COMPANION_STATE_DIR` 或 `PLUGIN_DATA` 覆盖）。
