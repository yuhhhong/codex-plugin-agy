# Codex Plugin for Antigravity

This plugin integrates the local `codex app-server` and a shared broker into Antigravity so you can run read-only Codex reviews or delegate tasks to Codex.

## Runtime Entrypoint

Always invoke Codex through the bundled companion CLI instead of hand-rolling raw `codex exec` calls or custom broker IPC:

```bash
# macOS / Linux
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs [--session-id <Conversation ID>] <subcommand> ...

# Windows (PowerShell)
node "$env:USERPROFILE\.gemini\config\plugins\codex-plugin-agy\scripts\codex-companion.mjs" [--session-id <Conversation ID>] <subcommand> ...
```

When your system context provides a `Conversation ID`, always pass `--session-id <Conversation ID>` to `codex-companion.mjs` (for `task`, `task-resume-candidate`, `review`, `adversarial-review`, `status`, `result`, `cancel`, etc.) so concurrent conversations in the same workspace keep their resume candidates and job queries isolated.

Use the bundled skills (`codex-setup`, `codex-review`, `codex-adversarial-review`, `codex-rescue`, `codex-jobs`, and `gpt-prompting`) according to the user's request. Run them directly from the main agent rather than spawning a custom plugin subagent.

### Visual Panels (Bundled `monitor` MCP Server)

This plugin ships two dedicated MCP App views under the `codex-plugin-agy_monitor` MCP server:

- **Left sidebar global view (`codex_console`)**: Shown as **Codex Plugin Agy** in the left sidebar. Call when the user wants to configure plugin defaults/language, view analytics/Stop Gate stats, or check auth/quota/API status and brokers.
- **Right side pane (`codex_tasks`)**: Shown under **Side Pane → Plugins → Codex Plugin Agy**. Shows only the current conversation's Codex tasks, logs, workspace overrides, and interactive Review Findings.
- **Auto-open on task start**: Whenever you launch a Codex job (`review`, `adversarial-review`, or `task` — foreground or `--background`), call `codex_tasks` once with `session_id: <Conversation ID>` (and `workspace_root` / `job_id` when available) so Antigravity automatically pops open the right-side **Codex Plugin Agy** pane scoped to this conversation:
  - For `--background` runs: launch `codex-companion.mjs` first to get `jobId`, then immediately call `codex_tasks(session_id=..., workspace_root=..., job_id=...)`.
  - For foreground runs: call `codex_tasks(session_id=..., workspace_root=...)` in parallel with (or right before) the `run_command` call so the user can watch live progress in the side pane.
- Never call `codex_tasks` or `codex_console` in a polling loop — the open pane auto-refreshes at zero LLM tokens.

## Codex Result Handling

When the companion helper returns Codex output:

- Preserve the helper's verdict, summary, findings, and next steps structure.
- For review output, present findings first and keep them ordered by severity.
- Use the file paths and line numbers exactly as the helper reports them.
- Preserve evidence boundaries. If Codex marked something as an inference, uncertainty, or follow-up question, keep that distinction.
- Preserve output sections when the prompt asked for them, such as observed facts, inferences, open questions, touched files, or next steps.
- If there are no findings, say that explicitly and keep the residual-risk note brief.
- If Codex made edits, say so explicitly and list the touched files when the helper provides them.
- For `codex-rescue`, do not turn a failed or incomplete Codex run into a main-agent implementation attempt. Report the failure and stop.
- For `codex-rescue`, if Codex was never successfully invoked, do not generate a substitute answer at all.
- CRITICAL: After presenting review findings from an explicit `codex-review` or `codex-adversarial-review` run, STOP. Do not make any code changes. Do not fix any issues. You MUST explicitly ask the user which issues, if any, they want fixed before touching a single file. Auto-applying fixes from an explicit review is strictly forbidden, even if the fix is obvious.
- Exception for Stop Review Gate: If the workspace's opt-in `Stop` review gate hook blocks turn completion (`Codex Stop Review Gate blocked completion...`), address the valid findings it reports before completing the turn (or briefly explain to the user if a finding is a false positive).
- If the helper reports malformed output or a failed Codex run, include the most actionable stderr lines and stop there instead of guessing.
- If the helper reports that setup or authentication is required, direct the user to run `codex-setup` or `codex login` and do not improvise alternate auth flows.
