# Codex Plugin for Antigravity (`codex-plugin-agy`)

English | [简体中文](./README.zh-CN.md)

Use your local Codex CLI from inside **Antigravity (AGY)** for code reviews, adversarial design reviews, or delegated coding tasks — originally ported from OpenAI's official [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) and continuously enhanced beyond a 1:1 port for Antigravity and real-world engineering workflows.

> [!NOTE]
> **Architecture & Quota Notice**: This plugin uses a `rules` + `skills` + `hooks.json` + `mcp_config.json` layout and **registers no custom/plugin agents (`agents/`)**. Everything runs directly in Antigravity's default main agent via local Codex CLI (plus a zero-dependency local MCP App server for visual panels), avoiding extra subagent forwarding token overhead and always staying on the default main-agent rate (while Google has since reverted the 4× custom/plugin agent quota multiplier introduced in `agy 1.5.17+` — see [antigravity-cli#1890](https://github.com/google-antigravity/antigravity-cli/issues/1890) — running in the default main agent keeps the plugin insulated from similar policy changes). When upgrading from `v1.1.0` or earlier, `git pull` or re-running the installer automatically removes the legacy `agents/` directory.

## Feature Overview

| Feature | What it does | How to trigger in chat (Skill) | CLI command / Activation |
| :--- | :--- | :--- | :--- |
| **Standard Code Review** | Read-only review of uncommitted changes or a branch diff; reports findings without auto-editing | "Run a Codex review on my changes / against main" (`codex-review`) | `review --wait` / `review --background --base main` |
| **Adversarial Review** | Challenge review questioning design choices, concurrency, rollback safety, and failure modes with custom focus | "Run an adversarial Codex review on concurrency and rollback" (`codex-adversarial-review`) | `adversarial-review --wait "<focus>"` |
| **Stop Review Gate** | Automatically runs a read-only Codex check before Antigravity finishes a code-editing turn and loops back on material defects (skips pure chat & manual reviews) | "Enable / disable the Codex stop review gate for this repo" (`codex-setup`) | `setup --enable-review-gate` / `setup --disable-review-gate` (opt-in per workspace) |
| **Task Delegation & Resume** | Delegate debugging, root-cause diagnosis, fixes, or implementation directly to Codex (foreground, background, resume, or cross-repo) | "Ask Codex to investigate/fix…" / "Continue the last Codex task" (`codex-rescue`) | `task --write "<prompt>"` / `--background` / `--resume-last` |
| **Background Jobs & Broker** | Track progress, wait for completion, fetch full reports, cancel jobs, or shut down the shared `app-server` broker | "Check Codex job status / get result / cancel job / stop broker" (`codex-jobs`) | `status` / `result [id]` / `cancel [id]` / `stop-broker` |
| **Visual Panels (MCP App)** | Built-in zero-dep dual-entry UI for live session jobs, interactive review findings, configuration, analytics, auth/quota, and broker control (see [Visual Panels](#visual-panels-mcp-app)) | "Open Codex global panel" (`codex_console`) / "Open Codex side pane" (`codex_tasks`) | Left sidebar → **Codex Plugin Agy**; Side Pane → Plugins → **Codex Plugin Agy** |
| **Environment Setup** | Checks Node, Codex CLI, `app-server`, and login status; offers installation when missing | "Check my Codex setup" (`codex-setup`) | `setup` |

> **Built-in capabilities (automatic)**: Four-tier config precedence (`CLI > Workspace > Plugin Global > Codex config.toml`), persistent analytics ledger & turn-level token tracking, multi-repo / Git worktree support (`--add-dir` / `--cwd`), per-conversation session isolation across parallel chats (`--session-id`), built-in `gpt-prompting` reference, shared `codex app-server` broker (30-minute idle shutdown), and a resident host launcher that keeps detached background workers/brokers alive on Windows.

## Visual Panels (MCP App)

`codex-plugin-agy` ships a zero-dependency local MCP App server (`mcp_config.json` + `scripts/mcp-server.mjs` + `ui/monitor.html`) that adapts automatically to light/dark themes and supports instant **English / 简体中文** switching (English by default).

### Left Sidebar Global View (`codex_console`)
Open via **Left Sidebar → Codex Plugin Agy** (or ask Antigravity to open the Codex global panel):
- **Configuration**: Switch panel language, set plugin-wide default model & reasoning effort (dropdown or custom model ID), inspect customized workspaces with one-click reset, and view read-only Codex CLI defaults (`~/.codex/config.toml`).
- **Analytics**: Persistent ledger across workspaces with KPI cards (jobs, tokens, cache hit rate, average duration, success rate, Stop Gate block rate), `7D / 30D / 90D / All` time range & workspace filters, mode comparison (Rescue / Review / Stop Gate), combined token & job trend chart, and sortable per-workspace breakdown.
- **Environment & Auth**: Live diagnostics for Node, Codex CLI, and `app-server`; detects ChatGPT subscription accounts (with `5h / 7d` quota windows and reset countdown), API Key mode, and custom providers; lists active/stale shared brokers with one-click stop or cleanup.

![Codex Global Console — Analytics](./docs/images/panel-console-analytics.png)

<details>
<summary>More global console views (Configuration & Environment / Broker control)</summary>

<br>

**Configuration (Language, Global Defaults, Workspace Overrides & Codex Reference)**

![Codex Global Console — Configuration](./docs/images/panel-console-config.png)

**Environment & Auth Diagnostics + Shared Broker Control**

![Codex Global Console — Environment & Brokers](./docs/images/panel-console-runtime.png)

</details>

### Right Side Pane (`codex_tasks`)
Open via **Side Pane → Plugins → Codex Plugin Agy** — and **auto-opens automatically** whenever you launch a `review`, `adversarial-review`, or `task` run (auto-refreshes in the UI at zero LLM token cost):
- **Current Session Tasks**: Strictly isolated to the active conversation (`session_id`), unified across foreground, background, and Stop Review Gate jobs with status/mode filters, keyword search, live phase & log tail preview, and two-step cancellation.
- **Interactive Review Findings**: Inspect structured **Findings**, **Final Output**, **Prompt**, and **Execution Logs** tabs (including parsed findings from native standard reviews). Select one or more findings and click **Send Selected to Chat** to send a structured fix request directly back to Antigravity (or copy as a prompt when unbound).
- **Workspace Overrides**: View the effective configuration chain (`CLI > Workspace > Plugin Global > Codex`) and toggle Stop Review Gate or override default model & reasoning effort for the current workspace only.

<table>
  <tr>
    <td width="67%" valign="top">
      <img src="./docs/images/panel-tasks-overview.png" alt="Side pane live session tasks alongside Antigravity chat" />
      <br><sub>Current-session live tasks alongside Antigravity chat</sub>
    </td>
    <td width="33%" valign="top">
      <img src="./docs/images/panel-tasks-findings.png" alt="Interactive review findings with one-click send to chat" />
      <br><sub>Select review findings &amp; send back to chat</sub>
    </td>
  </tr>
</table>

## Requirements

- **ChatGPT subscription (incl. Free) or OpenAI API key** configured in local Codex CLI (`codex login`)
- **Codex CLI** with `codex app-server` support (`npm install -g @openai/codex`)
- **Node.js 18.18 or later** (macOS, Linux, WSL2, and Windows supported)

## Install & Uninstall

No `npm install`, build step, or manual edits to `~/.gemini/config/config.json` are required. Antigravity automatically discovers the plugin on the next turn once it is placed in `~/.gemini/config/plugins/codex-plugin-agy`.

### Option 1: Ask Antigravity to install it (Recommended)

Paste this prompt directly into Antigravity:

> Install the `codex-plugin-agy` plugin from `https://github.com/yuhhhong/codex-plugin-agy` into `~/.gemini/config/plugins/codex-plugin-agy` (keep existing plugins and do not hand-edit `config.json`). After installing, run its `setup --json` check to verify Node, Codex CLI, and login status, then report the result.

### Option 2: Direct `git clone` (One command, easy updates)

**macOS / Linux / WSL2:**

```bash
git clone https://github.com/yuhhhong/codex-plugin-agy.git ~/.gemini/config/plugins/codex-plugin-agy
```

**Windows (PowerShell):**

```powershell
git clone https://github.com/yuhhhong/codex-plugin-agy.git "$env:USERPROFILE\.gemini\config\plugins\codex-plugin-agy"
```

To update later, pull inside the plugin directory:

```bash
git -C ~/.gemini/config/plugins/codex-plugin-agy pull
```

### Option 3: Installer script (ZIP download or local development)

If you downloaded a ZIP archive or cloned the repo elsewhere, run the cross-platform installer (copies plugin files by default, so deleting the source folder later will not break the plugin):

**macOS / Linux / WSL2:**

```sh
sh ./install.sh              # copy install (default)
sh ./install.sh --link       # symlink install for local development
sh ./install.sh --uninstall  # uninstall
```

**Windows (PowerShell):**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1              # copy install (default)
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Link        # junction install for local development
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall   # uninstall
```

### Option 4: Antigravity CLI (`agy`)

If you use the `agy` CLI:

```bash
agy plugin validate --strict .
agy plugin install .
```

### Uninstall

Run the uninstall flag above, or simply remove `~/.gemini/config/plugins/codex-plugin-agy` (`%USERPROFILE%\.gemini\config\plugins\codex-plugin-agy` on Windows).

## Usage

Once enabled, you can trigger the plugin naturally in Antigravity (or run the companion CLI directly):

### Check setup

Ask Antigravity to check Codex setup (triggers `codex-setup`), or run:

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs setup
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs setup --enable-review-gate
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs setup --disable-review-gate
```

If Codex is installed but not logged in yet, run `codex login` in your terminal.

### Standard review (`codex-review`)

Runs Codex's built-in reviewer (read-only) against uncommitted working-tree changes or a branch diff (`--base <ref>`). Supports `--wait`, `--background`, `--model <model>`, and `--effort <none|minimal|low|medium|high|xhigh|max|ultra>`.

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs review --wait
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs review --background --base main
```

### Adversarial review (`codex-adversarial-review`)

Runs a steerable challenge review that pressure-tests assumptions, tradeoffs, race conditions, rollback safety, and failure modes. Supports `--model` and `--effort`, and accepts optional focus text after flags.

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs adversarial-review --wait "challenge the caching and retry design"
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs adversarial-review --background --base main "audit concurrency and data consistency"
```

### Delegate tasks (`codex-rescue`)

Hands debugging, investigation, or implementation tasks directly to Codex via the `codex-rescue` skill. Supports `--write`, repeatable `--add-dir <dir>` (for multi-repo or Git worktree edits in one session), `--cwd <dir>` / `-C <dir>`, `--background`, `--resume-last`, `--model <model|spark>`, and `--effort <none|minimal|low|medium|high|xhigh|max|ultra>`.

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs task --write "fix the failing unit test with the smallest safe patch"
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs task --write --add-dir ../sibling-repo --add-dir ../worktree-dir "update the shared API contract across repos"
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs task --cwd ../sibling-repo --write "fix validation only inside the target repo"
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs task --background --write "investigate and fix the flaky integration test"
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs task --resume-last --write "apply the top fix from the last run"
```

> **Note:** `--model spark` maps to `gpt-5.3-codex-spark`. Leave `--model` and `--effort` unset to inherit from your workspace/global plugin settings (configured in the Visual Panels) or fall back to `~/.codex/config.toml` / `.codex/config.toml` (`CLI > Workspace > Plugin Global > Codex`).

### Manage background jobs (`codex-jobs`)

```bash
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs status
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs status <job-id> --wait
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs result <job-id>
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs cancel <job-id>
node ~/.gemini/config/plugins/codex-plugin-agy/scripts/codex-companion.mjs stop-broker
```

Completed tasks also print `codex resume <session-id>` so you can continue the thread directly in the Codex CLI or App.

## Relationship to Upstream `openai/codex-plugin-cc`

This project started as a port of `openai/codex-plugin-cc` and evolves independently for Antigravity and practical development workflows:

1. **Native Antigravity Plugin Layout**: Uses root `plugin.json`, `hooks.json`, `mcp_config.json`, `rules/AGENTS.md`, `skills/*/SKILL.md`, and `ui/monitor.html` (with no custom/plugin `agents/`), persisting state under `~/.gemini/config/plugin-data/codex-plugin-agy/state` with no Claude-specific paths or env vars.
2. **Runtime & Job Management Enhancements**: Adds unified detached background workers for both tasks and reviews (`task-worker` / `review-worker`), automatic idle broker shutdown with `stop-broker`, cross-platform PID ownership verification, a resident MCP host launcher so detached background jobs survive Windows command-exit cleanup, and cross-workspace job tracking.
3. **Ongoing Workflow Extensions & Trimming**: Uses rule/skill-level `--session-id <Conversation ID>` pass-through for zero-hook session isolation, native Antigravity `hooks.json` for an opt-in per-workspace `Stop` review gate, omits Claude-specific features (`transfer`), and adds Antigravity-focused improvements such as multi-repository and Git worktree support.
4. **Built-in Visual Panels & Observability**: Adds a zero-dependency dual-entry MCP App (`codex_console` global view + `codex_tasks` auto-opening side pane), interactive Review Findings one-click send-to-chat fix, four-tier configuration precedence, ChatGPT quota & API/custom-provider diagnostics, and a persistent analytics ledger with turn-level token & Stop Gate tracking.

For complete flags, refer to `node scripts/codex-companion.mjs --help` and `skills/*/SKILL.md`. For version-by-version additions and fixes, see [CHANGELOG.md](./CHANGELOG.md) or [GitHub Releases](https://github.com/yuhhhong/codex-plugin-agy/releases).

## License & Attribution

Ported from [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) under the **Apache License 2.0**. Original [LICENSE](./LICENSE) and [NOTICE](./NOTICE) files are preserved.
