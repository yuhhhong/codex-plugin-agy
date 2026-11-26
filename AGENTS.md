# 仓库维护与发版说明

本文件仅面向维护 `codex-plugin-agy` 本仓库的 Agent。插件安装后注入给用户的运行时规则位于 `rules/AGENTS.md`，不要将仓库开发或发版流程写入 `rules/AGENTS.md`。

## 发版流程

本仓库通过 `.github/workflows/release.yml` 自动发布 GitHub Release（由推送 `v*` Tag 触发），CI 不读取 commit 历史，直接从 `CHANGELOG.md` 提取对应版本章节。

当用户要求发版时，按以下顺序执行：

1. 查看上一版本 Tag 到当前 `HEAD` 的提交记录（如 `git log <last-tag>..HEAD --oneline`，首个版本查看全量提交），提炼面向用户的变更内容。
2. 同步更新 `plugin.json` 和 `package.json` 中的 `version` 字段（语义化版本号，不含 `v` 前缀）。
3. 在 `CHANGELOG.md` 顶部按以下标题格式新增对应版本章节，并使用**中英双语**编写更新日志（版本章节正文内仅使用 `###` / `####` 标题，**不要使用 `##` 二级标题**，避免被 CI 误判为下一版本边界）：
   ```markdown
   ## [X.Y.Z] - YYYY-MM-DD

   ### 简体中文

   #### 新增
   - ...

   ### English

   #### Added
   - ...
   ```
   中文与英文部分按实际变更选用对应小节（`新增 / Added`、`变更 / Changed`、`修复 / Fixed` 等），保持简洁准确、内容一致。
4. 提交版本变更并推送到 `main`，然后创建并推送对应的 `vX.Y.Z` Tag：
   ```bash
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```
5. 推送 Tag 后，GitHub Actions 会自动校验 `Tag`、`plugin.json`、`package.json` 三处版本号一致，并截取 `CHANGELOG.md` 对应章节创建 GitHub Release（含 `-` 后缀如 `v1.1.0-beta.1` 会自动标记为 Pre-release）。
