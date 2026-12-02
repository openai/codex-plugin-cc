---
name: codex-plugin-workflows
description: Install, configure, and run the openai/codex-plugin-cc companion — Codex setup, code review, adversarial review, task delegation, job control, and troubleshooting via the local Codex CLI and app server.
---

# Codex plugin workflows

Teach an agent how to use this repository's Codex companion. The plugin's primary
host is Claude Code (slash commands, hooks, rescue subagent). The same companion
CLI works anywhere Node can run `plugins/codex/scripts/codex-companion.mjs` with
a local `codex` binary.

Call the plugin root `<plugin>` below (`plugins/codex` in this repo, or
`$CLAUDE_PLUGIN_ROOT` when Claude Code loaded the plugin).

## Requirements

- Node.js 18.18 or later
- Local Codex CLI (`npm install -g @openai/codex`) signed in with ChatGPT or an
  API key (`codex login`)
- Usage counts against Codex limits
  ([pricing](https://developers.openai.com/codex/pricing))

## Install the marketplace

Agent-agnostic (`.agents/plugins`):

```sh
# add openai/codex-plugin-cc (or this fork) as a marketplace, then install
# codex@openai-codex
```

Claude Code:

```sh
/plugin marketplace add openai/codex-plugin-cc
/plugin install codex@openai-codex
/reload-plugins
/codex:setup
```

Codex:

```sh
codex plugin marketplace add openai/codex-plugin-cc
codex plugin add codex@openai-codex
```

## Companion CLI

From a checkout (or with `CLAUDE_PLUGIN_ROOT` set):

```sh
node "<plugin>/scripts/codex-companion.mjs" <command> [options]
```

| Command | Purpose |
| --- | --- |
| `setup` | Check Codex install/auth; optional `--enable-review-gate` / `--disable-review-gate` |
| `review` | Read-only review of working tree or `--base <ref>` branch diff |
| `adversarial-review` | Steerable challenge review; optional focus text after flags |
| `task` | Delegate diagnosis/implementation; default write-capable with `--write` |
| `transfer` | Import a Claude Code session JSONL into a Codex thread |
| `status` | List or inspect jobs (`--all`, optional job id) |
| `result` | Show stored output for a finished job |
| `cancel` | Cancel an active background job |

Shared flags:

- `--json` on setup/status/result/cancel/transfer for machine-readable output
- `--background` on `task` queues a detached worker; check it with `status` / `result`
- `review` and `adversarial-review` accept `--wait` / `--background` but always run
  in the foreground; to run them in the background, detach the command with the
  host's own background shell (for example Claude Code's
  `Bash(..., run_in_background: true)`), then use `status` / `result` / `cancel`
- `task` also accepts `--resume-last` / `--resume` / `--fresh`,
  `--model <name|spark>`, `--effort <none|minimal|low|medium|high|xhigh>`
- Map spoken `spark` to `--model gpt-5.3-codex-spark`

Examples:

```sh
node "<plugin>/scripts/codex-companion.mjs" setup --json
node "<plugin>/scripts/codex-companion.mjs" review --base main
node "<plugin>/scripts/codex-companion.mjs" adversarial-review --base main challenge the caching design
node "<plugin>/scripts/codex-companion.mjs" task --write --background investigate the flaky CI test
node "<plugin>/scripts/codex-companion.mjs" status
node "<plugin>/scripts/codex-companion.mjs" result
```

## Claude Code slash commands

When the Claude Code plugin is installed, prefer the slash commands (they wrap
the companion):

- `/codex:setup`, `/codex:review`, `/codex:adversarial-review`
- `/codex:rescue`, `/codex:transfer`, `/codex:status`, `/codex:result`, `/codex:cancel`

The `codex:codex-rescue` subagent forwards one `task` call. Use the packaged
`codex-cli-runtime`, `gpt-5-4-prompting`, and `codex-result-handling` skills only
inside that Claude Code rescue path — they are not general Codex tutorials.

## Config

The companion uses the same Codex install and config as the CLI:

- `~/.codex/config.toml`
- project `.codex/config.toml` when the project is trusted

Example project defaults:

```toml
model = "gpt-5.4-mini"
model_reasoning_effort = "high"
```

Docs: [config basic](https://developers.openai.com/codex/config-basic),
[app server](https://developers.openai.com/codex/app-server).

## Troubleshooting

- **Codex missing:** `npm install -g @openai/codex`, then rerun `setup`.
- **Not authenticated:** run `codex login` (or `!codex login` inside Claude Code).
- **Long reviews/tasks:** use `task --background`, or run reviews through the host's
  background shell, then `status` / `result` / `cancel`.
- **Malformed helper output:** surface the companion stderr; do not invent findings.
- **Review findings:** present them; do not auto-apply fixes unless the user asks.
- **Rescue failure in Claude Code:** report the failure and stop; do not implement a
  Claude-side substitute for a failed Codex run.
- **Transfer needs** a Claude transcript under `~/.claude/projects` and a Codex
  build that supports external-agent session import.

## Safety defaults

- `review` and `adversarial-review` are read-only.
- `task` / rescue defaults to write-capable (`--write`) unless the user asks for
  read-only diagnosis or research.
- Optional review gate (`setup --enable-review-gate`) can loop Claude and Codex
  and burn usage — enable only when the user will monitor the session.
