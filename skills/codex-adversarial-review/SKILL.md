---
name: codex-adversarial-review
description: Run a steerable adversarial Codex review that challenges the implementation approach, design choices, tradeoffs, and failure modes (read-only). Use when the user wants a deeper challenge review, architecture/risk audit, or focused review instructions.
---

# Codex Adversarial Review

Run an adversarial Codex review through the shared plugin runtime.
Position it as a challenge review that questions the chosen implementation, design choices, tradeoffs, and assumptions.
It is not just a stricter pass over implementation defects.

## Core constraint

- This skill is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make changes.
- Your only job is to run the review and return Codex's output verbatim to the user.
- Keep the framing focused on whether the current approach is the right one, what assumptions it depends on, and where the design could fail under real-world conditions.

## Execution mode rules

- If the user explicitly requested `--wait` / foreground, do not ask. Run in the foreground.
- If the user explicitly requested `--background`, do not ask. Run in the background.
- Otherwise, estimate the review size before asking (when `--cwd <dir>` / `-C <dir>` is set, run all `git` inspection commands with `git -C <dir>`):
  - For working-tree review, start with `git status --short --untracked-files=all`.
  - For working-tree review, also inspect both `git diff --shortstat --cached` and `git diff --shortstat`.
  - For base-branch review (`--base <ref>`), use `git diff --shortstat <base>...HEAD`.
  - Treat untracked files or directories as reviewable work for auto or working-tree review even when `git diff --shortstat` is empty.
  - Only conclude there is nothing to review when the relevant scope is actually empty.
  - Recommend waiting only when the scoped review is clearly tiny, roughly 1-2 files total and no sign of a broader directory-sized change.
  - In every other case, including unclear size, recommend background.
  - When in doubt, run the review instead of declaring that there is nothing to review.
- Then use `ask_question` exactly once with two options, putting the recommended option first and suffixing its label with `(Recommended)`:
  - `Wait for results`
  - `Run in background`

## Argument handling

- Supported flags: `--cwd <dir>` (or `-C <dir>`), `--wait`, `--background`, `--base <ref>`, `--scope auto|working-tree|branch`, `--model <model>`, `--effort <none|minimal|low|medium|high|xhigh|max|ultra>`, followed by optional focus text.
- Do not weaken the adversarial framing or rewrite the user's focus text.
- It uses the same review target selection as `codex-review`, and does not support `--scope staged` or `--scope unstaged`.
- Unlike `codex-review`, it accepts extra focus text after the flags.

Companion script: `~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs` (fallback relative path: [codex-companion.mjs](../../scripts/codex-companion.mjs)). Pass `--session-id <Conversation ID>` before `adversarial-review` when `Conversation ID` is available in your system context.

## Foreground flow

Call `codex_tasks` once (passing `session_id: <Conversation ID>` and `workspace_root`) alongside starting the command so the right-side **Codex Plugin Agy** pane auto-opens for live progress, then run:

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs adversarial-review --wait [flags] [focus text]
```

- Return the command stdout verbatim, exactly as-is.
- Do not paraphrase, summarize, or add commentary before or after it.
- Do not fix any issues mentioned in the review output.

## Background flow

Run:

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs adversarial-review --background [flags] [focus text]
```

- The companion script detaches a background `review-worker` and immediately prints the `jobId`.
- Immediately call `codex_tasks` once with `session_id: <Conversation ID>`, `workspace_root`, and `job_id` so the right-side **Codex Plugin Agy** pane auto-opens to track this job (do not poll it afterwards).
- Do not wait for completion in this turn.
- Tell the user the returned `jobId` and that they can watch live progress in the **Codex Plugin Agy** side pane or check results with `codex-jobs` (`status` / `result`).
