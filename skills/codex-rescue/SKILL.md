---
name: codex-rescue
description: Delegate investigation, root-cause diagnosis, explicit fix requests, or follow-up coding work directly to the local Codex CLI via codex-companion.mjs task (foreground or background). Use when the user asks Codex to debug, implement, or continue a previous Codex thread, or when Antigravity is stuck and wants a second implementation or diagnosis pass from Codex.
---

# Codex Rescue

Run Codex directly from the main agent via `run_command` and `codex-companion.mjs task` (do not invoke a custom subagent).

Treat this workflow as a thin forwarding wrapper around the Codex companion task runtime. Do not grab simple asks that the main thread can finish quickly on its own, and when delegating to Codex, do not inspect extra files or do follow-up implementation work yourself before forwarding.

## Companion entrypoint

- macOS / Linux: `node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs --session-id <Conversation ID> task [flags]`
- Windows (PowerShell): `node "$env:USERPROFILE\.gemini\config\plugins\codex-plugin-agy\scripts\codex-companion.mjs" --session-id <Conversation ID> task [flags]`
- Fallback relative path: [codex-companion.mjs](../../scripts/codex-companion.mjs)
- Always pass `--session-id <Conversation ID>` (from your system context when available) to both `task-resume-candidate` and `task` so concurrent conversations in the same workspace do not mix up resume candidates or jobs.

Only use `task-resume-candidate` (for the resume check below) and `task` in this skill. Do not call `setup`, `review`, `adversarial-review`, `status`, `result`, `cancel`, or `stop-broker` here; route those to their dedicated skills.

## Resume check

- If the user did not supply a request, ask what Codex should investigate or fix.
- If the request already includes `--resume` or `--fresh`, do not ask whether to continue. The user already chose.
- Otherwise, before starting Codex, check for a resumable rescue thread in the target repository (passing `--cwd <dir>` whenever the task targets another directory) by running:

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs --session-id <Conversation ID> task-resume-candidate [--cwd <dir>] --json
```

- If that helper reports `available: true`, use `ask_question` exactly once to ask whether to continue the current Codex thread or start a new one:
  - `Continue current Codex thread`
  - `Start a new Codex thread`
  - If the user is clearly giving a follow-up instruction such as "continue", "keep going", "resume", "apply the top fix", or "dig deeper", put `Continue current Codex thread (Recommended)` first.
  - Otherwise put `Start a new Codex thread (Recommended)` first.
  - If the user chooses continue, treat it as an explicit `--resume` decision and pass `--resume-last` to `task`.
  - If the user chooses a new thread, treat it as an explicit `--fresh` decision and omit `--resume-last` (do not override it with follow-up keyword inference below).
- If the helper reports `available: false`, do not ask. Route normally.

## Argument handling & routing

- Foreground vs background:
  - If the request includes `--background`, pass `--background` to `task` (it detaches immediately and prints a `jobId`).
  - If the request includes `--wait`, strip `--wait` (`task` does not accept `--wait`) and run in the foreground.
  - If neither was explicitly requested, prefer foreground for a small, clearly bounded rescue request, and prefer `--background` when the task looks complicated, open-ended, multi-step, or likely to keep Codex running for a long time.
- Write access:
  - Default to a write-capable Codex run by adding `--write` unless the user explicitly asks for read-only behavior or only wants review, diagnosis, or research without edits.
- Multi-repository / Git worktree routing:
  - Pass `--cwd <dir>` when the request includes `--cwd <dir>` or `-C <dir>`, or when a task should run strictly inside another repository or Git worktree with its own isolated state and thread history.
  - Pass every `--add-dir <dir>` through to `task` (requires `--write`) when a single coordinated task needs write access across additional sibling repositories or separate Git worktrees alongside the primary workspace.
- Model and reasoning effort:
  - Leave `--effort` unset unless the user explicitly requests a specific reasoning effort (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`).
  - Leave `--model` unset by default. Only add `--model` when the user explicitly asks for a specific model.
  - If the user asks for `spark`, map that to `--model gpt-5.3-codex-spark`.
  - If the user asks for a concrete model name (such as `gpt-5-codex` or another supported model id), pass it through with `--model`.
- Resume flags (explicit flags and `ask_question` choices always take precedence):
  - `--resume` (or choosing `Continue current Codex thread`) maps to `--resume-last`.
  - `--fresh` (or choosing `Start a new Codex thread`) omits `--resume-last`.
  - Only when neither `--fresh` nor a `Start a new Codex thread` choice applies: if the user is clearly asking to continue prior Codex work (such as "continue", "keep going", "resume", "apply the top fix", or "dig deeper"), add `--resume-last`.
- Prompt forwarding:
  - Treat `--background`, `--wait`, `--write`, `--resume`, `--fresh`, `--effort <value>`, `--model <value>`, `--cwd <dir>`, `-C <dir>`, and `--add-dir <dir>` as runtime controls and do not include them in the task text.
  - You may optionally consult `gpt-prompting` to tighten a complex task description before forwarding, while preserving user intent and all runtime controls.
  - For multi-line prompts, pipe via heredoc stdin (`node ... task [flags] <<'EOF'`).

## Output & failure handling

- Auto-open side pane: when launching a foreground `task`, call `codex_tasks` once (with `session_id: <Conversation ID>` and `workspace_root`) alongside `run_command` so the right-side **Codex Plugin Agy** pane opens for live progress. When launching a `--background` task, call `codex_tasks` once right after getting `jobId` (with `session_id`, `workspace_root`, and `job_id`). Never poll `codex_tasks` afterwards.
- Foreground run: return the `codex-companion` stdout verbatim to the user without paraphrasing or adding unnecessary commentary before or after it.
- Background run: do not wait for completion in this turn; tell the user the returned `jobId` and that they can watch live progress in the **Codex Plugin Agy** side pane or fetch results with `codex-jobs` (`status` / `result`).
- If the helper reports that Codex is missing or unauthenticated, stop and tell the user to run `codex-setup`.
- If `run_command` fails or Codex cannot be invoked, report the error output and stop immediately without attempting a substitute answer or main-agent implementation.
