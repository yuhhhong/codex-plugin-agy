---
name: codex-review
description: Run a standard read-only Codex code review against local working-tree or branch git changes using Codex's built-in reviewer. Use when the user asks Codex to review code, diff, or branch changes.
---

# Codex Review

Run a Codex review through the shared built-in reviewer.

## Core constraint

- This skill is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make changes.
- Your only job is to run the review and return Codex's output verbatim to the user.

## Execution mode rules

- If the user explicitly requested `--wait` / foreground, do not ask. Run the review in the foreground.
- If the user explicitly requested `--background`, do not ask. Run the review in the background.
- Otherwise, estimate the review size before asking (when `--cwd <dir>` / `-C <dir>` is set, run all `git` inspection commands with `git -C <dir>`):
  - For working-tree review, start with `git status --short --untracked-files=all`.
  - For working-tree review, also inspect both `git diff --shortstat --cached` and `git diff --shortstat`.
  - For base-branch review (`--base <ref>`), use `git diff --shortstat <base>...HEAD`.
  - Treat untracked files or directories as reviewable work even when `git diff --shortstat` is empty.
  - Only conclude there is nothing to review when the relevant working-tree status is empty or the explicit branch diff is empty.
  - Recommend waiting only when the review is clearly tiny, roughly 1-2 files total and no sign of a broader directory-sized change.
  - In every other case, including unclear size, recommend background.
  - When in doubt, run the review instead of declaring that there is nothing to review.
- Then use `ask_question` exactly once with two options, putting the recommended option first and suffixing its label with `(Recommended)`:
  - `Wait for results`
  - `Run in background`

## Argument handling

- Supported flags: `--cwd <dir>` (or `-C <dir>`), `--wait`, `--background`, `--base <ref>`, `--scope auto|working-tree|branch`, `--model <model>`, `--effort <none|minimal|low|medium|high|xhigh|max|ultra>`.
- Preserve the user's flags and intent without adding extra review instructions.
- `codex-review` is native-review only. It does not support staged-only review, unstaged-only review, or extra focus text.
- If the user needs custom review instructions or adversarial framing, use `codex-adversarial-review`.

Companion script: `~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs` (fallback relative path: [codex-companion.mjs](../../scripts/codex-companion.mjs)). Pass `--session-id <Conversation ID>` before `review` when `Conversation ID` is available in your system context.

## Foreground flow

Call `codex_tasks` once (passing `session_id: <Conversation ID>` and `workspace_root`) alongside starting the command so the right-side **Codex Plugin Agy** pane auto-opens for live progress, then run:

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs review --wait [flags]
```

- Return the command stdout verbatim, exactly as-is.
- Do not paraphrase, summarize, or add commentary before or after it.
- Do not fix any issues mentioned in the review output.

## Background flow

Run:

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs review --background [flags]
```

- The companion script detaches a background `review-worker` and immediately prints the `jobId`.
- Immediately call `codex_tasks` once with `session_id: <Conversation ID>`, `workspace_root`, and `job_id` so the right-side **Codex Plugin Agy** pane auto-opens to track this job (do not poll it afterwards).
- Do not wait for completion in this turn.
- Tell the user the returned `jobId` and that they can watch live progress in the **Codex Plugin Agy** side pane or check results with `codex-jobs` (`status` / `result`).
