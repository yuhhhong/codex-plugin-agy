---
name: codex-rescue
description: Delegate investigation, an explicit fix request, or follow-up rescue work to the local Codex rescue subagent (foreground or background). Use when the user asks Codex to debug, implement, or continue a previous Codex thread.
---

# Codex Rescue

Invoke the `codex-rescue` subagent via `invoke_subagent` (`TypeName: "codex-rescue"`, `Role: "Codex Task Forwarder"`), forwarding the user's request and routing flags as the prompt.

The final user-visible response should preserve Codex's output verbatim.

## Execution mode & resume check

- If the user did not supply a request, ask what Codex should investigate or fix.
- Preserve `--background`, `--wait`, `--cwd <dir>` (or `-C <dir>`), repeatable `--add-dir <dir>`, `--model <model|spark>`, and `--effort <none|minimal|low|medium|high|xhigh>` in the prompt forwarded to the `codex-rescue` subagent so it applies those controls cleanly.
- Multi-repository / Git worktree routing:
  - When a single coordinated task needs write access across additional sibling repositories or separate Git worktrees alongside the primary workspace, pass repeatable `--add-dir <dir>` flags (with `--write`).
  - When a task should run strictly inside another repository or Git worktree with its own isolated state and thread history, pass `--cwd <dir>` (or `-C <dir>`).
- If the request includes `--resume` or `--fresh`, do not ask whether to continue. The user already chose.
- Otherwise, before starting Codex, check for a resumable rescue thread in the target repository (passing `--cwd <dir>` whenever the task targets another directory) by running:

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs task-resume-candidate [--cwd <dir>] --json
```

(Fallback relative path: [codex-companion.mjs](../../scripts/codex-companion.mjs).)

- If that helper reports `available: true`, use `ask_question` exactly once to ask whether to continue the current Codex thread or start a new one.
  - The two choices must be:
    - `Continue current Codex thread`
    - `Start a new Codex thread`
  - If the user is clearly giving a follow-up instruction such as "continue", "keep going", "resume", "apply the top fix", or "dig deeper", put `Continue current Codex thread (Recommended)` first.
  - Otherwise put `Start a new Codex thread (Recommended)` first.
  - If the user chooses continue, add `--resume` before forwarding to the subagent.
  - If the user chooses a new thread, add `--fresh` before forwarding to the subagent.
- If the helper reports `available: false`, do not ask. Route normally.

## Operating rules

- You may optionally consult `gpt-5-4-prompting` to tighten a complex task description before forwarding, while preserving all user flags (`--background`, `--wait`, `--cwd`, `-C`, `--add-dir`, `--resume`, `--fresh`, `--model`, `--effort`, and any read-only constraint).
- The `codex-rescue` subagent is a thin forwarder only. Do not ask it to inspect files, monitor progress, poll status, fetch results, cancel jobs, summarize output, or do follow-up work of its own.
- Leave `--effort` unset unless the user explicitly asks for a specific reasoning effort.
- Leave `--model` unset unless the user explicitly asks for one. If they ask for `spark`, map it to `gpt-5.3-codex-spark`.
- Return the Codex companion stdout verbatim to the user without paraphrasing or adding unnecessary commentary.
- If the helper reports that Codex is missing or unauthenticated, stop and tell the user to run `codex-setup`.
- If Codex fails or cannot be invoked, report the error and stop without attempting a substitute implementation yourself.
