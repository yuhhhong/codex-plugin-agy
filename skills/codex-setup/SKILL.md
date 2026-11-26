---
name: codex-setup
description: Check whether the local Codex CLI, app-server runtime, and authentication are ready, and offer to install Codex if missing. Use when the user asks to check Codex setup, configure the Codex plugin, or troubleshoot Codex availability.
---

# Codex Setup

Run:

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs setup --json
```

(Fallback relative path if not symlinked globally: [codex-companion.mjs](../../scripts/codex-companion.mjs).)

If the result says Codex is unavailable (`codex.available === false`) and npm is available (`npm.available === true`):
- Use `ask_question` exactly once to ask whether to install Codex now.
- Put the install option first and suffix its label with `(Recommended)`:
  - `Install Codex (Recommended)`
  - `Skip for now`
- If the user chooses install, run:

```bash
npm install -g @openai/codex
```

- Then rerun:

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs setup --json
```

If Codex is already installed or npm is unavailable:
- Do not ask about installation.

## Output rules

- Present the final setup output clearly to the user.
- If installation was skipped, present the original setup output.
- If Codex is installed but not authenticated, preserve the guidance to run `codex login` (or `codex login --device-auth` / `codex login --with-api-key` if browser login is blocked).
