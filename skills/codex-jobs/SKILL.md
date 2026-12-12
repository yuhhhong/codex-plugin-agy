---
name: codex-jobs
description: Show active and recent Codex jobs for this repository (status), fetch stored final output for a finished job (result), cancel an active background job (cancel), or stop the shared broker (stop-broker). Use when the user asks about Codex job progress, results, or cancellation.
---

# Codex Jobs

Manage background and completed Codex jobs through the shared companion runtime.

Companion script: `~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs` (fallback relative path: [codex-companion.mjs](../../scripts/codex-companion.mjs)).

When your system context provides a `Conversation ID`, pass `--session-id <Conversation ID>` before the subcommand (`status`, `result`, `cancel`) so job lists and default lookups stay scoped to the current conversation.

## `status`

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs status [job-id] [--cwd <dir>] [--wait] [--timeout-ms <ms>] [--all]
```

- Pass `--cwd <dir>` (or `-C <dir>`) when listing jobs for another repository or Git worktree. Explicit `<job-id>` lookups also locate jobs across tracked workspaces if not found in the current workspace.
- If no `job-id` was passed:
  - Render the command output as a single compact Markdown table for active and recent runs.
  - Do not include progress blocks or extra prose outside the table.
  - Preserve the actionable fields from the command output, including job ID, kind, status, phase, elapsed or duration, Codex session ID, summary, and follow-up commands.
- If a `job-id` was passed:
  - Present the full command output to the user.
  - Do not summarize or condense it.

## `result`

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs result [job-id] [--cwd <dir>]
```

- Pass `--cwd <dir>` (or `-C <dir>`) when fetching the latest finished job for another repository or worktree without specifying a `job-id`. Explicit `<job-id>` lookups also locate jobs across tracked workspaces.
- Present the full command output to the user. Do not summarize or condense it.
- Preserve all details including:
  - Job ID and status
  - The complete result payload (verdict, summary, findings, details, artifacts, and next steps)
  - File paths and line numbers exactly as reported
  - `codex resume <session-id>` commands when present
  - Any error messages or parse errors
- If the job is a code review (`review` / `adversarial-review`), stop after presenting the result and never auto-apply fixes.

## `cancel`

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs cancel [job-id] [--cwd <dir>]
```

- Interrupts the active Codex turn through the shared broker, terminates the worker process tree, and marks the job cancelled.
- If multiple jobs are active, pass the explicit `job-id`. Pass `--cwd <dir>` when cancelling without a `job-id` in another repository or worktree.

## `stop-broker`

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs stop-broker [--cwd <dir>]
```

- Explicitly shuts down the shared workspace broker process (by default the broker also exits automatically after 30 minutes of inactivity). Pass `--cwd <dir>` to stop the broker belonging to another repository or worktree.
