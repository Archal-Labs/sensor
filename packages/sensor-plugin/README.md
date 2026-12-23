# @sensor-dev/plugin

Universal coding-agent skills, Claude Code plugin, slash commands, and `PreToolUse` pre-commit hook for [Sensor](https://sensor.dev) AI code review.

## Quick Start

Install Sensor skills for all supported coding agents in your current project:

```bash
npx @sensor-dev/plugin install
```

Install for a single agent or globally into your home directory:

```bash
# Project-scoped install for Claude Code, plus the PreToolUse pre-commit hook
npx @sensor-dev/plugin install --target claude --with-hook

# Global install for Codex and Cursor
npx @sensor-dev/plugin install --target codex --target cursor --global

# Preview every file that would be written without modifying disk
npx @sensor-dev/plugin install --dry-run

# List bundled skills, commands, targets, and hooks
npx @sensor-dev/plugin list
```

## Supported Coding Agents

| Target flag         | Agent        | Skills directory      | Extras                                                                     |
| ------------------- | ------------ | --------------------- | -------------------------------------------------------------------------- |
| `--target claude`   | Claude Code  | `.claude/skills/`     | `.claude/commands/sensor/` + optional `.claude/hooks/sensor-pre-commit.sh` |
| `--target codex`    | Codex        | `.codex/skills/`      | 4 bundled `SKILL.md` skills                                                |
| `--target cursor`   | Cursor       | `.cursor/skills/`     | 4 bundled `SKILL.md` skills                                                |
| `--target gemini`   | Gemini CLI   | `.gemini/skills/`     | 4 bundled `SKILL.md` skills                                                |
| `--target opencode` | OpenCode     | `.opencode/skills/`   | 4 bundled `SKILL.md` skills                                                |
| `--target all`      | All 5 agents | All directories above | Default target                                                             |

With `--project` (default), paths are created inside `--dir <path>` or the current working directory. With `--global`, paths are created inside your home directory (`~/`).

## Bundled Skills

1. **`sensor-review`**: Run local pre-push reviews with `sensor review` (`--json`, `--staged`, `--commit`, `--prompt`), verify findings against the source code, and fix real bugs without noise.
2. **`sensor-comments`**: Pull open pull request findings via Sensor MCP (`get_pull_request_findings`) or `sensor findings <pr>`, patch verified issues, and call `mark_finding_handled` with `resolve_github_thread: true`.
3. **`sensor-loop`**: Run an iterative fix-and-re-review loop (up to 5 rounds) with `sensor review --json --fail-on medium`, patching issues and running project tests until clean or blocked.
4. **`sensor-learnings`**: Read organization and repository conventions via Sensor MCP (`list_learnings` and `get_learning`) before editing code so generated code follows team rules on the first pass.

## Claude Code Marketplace Plugin & Slash Commands

This package includes `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, and `commands/` for direct installation as a Claude Code plugin:

- `/sensor:review`
- `/sensor:comments`
- `/sensor:loop`
- `/sensor:learnings`

## Claude Code `PreToolUse` Pre-Commit Hook

Pass `--with-hook` during install to copy `hooks/pre-commit-hook.sh` to `.claude/hooks/sensor-pre-commit.sh` (or `~/.claude/hooks/sensor-pre-commit.sh` with `--global`).

Add the printed snippet (also saved in `hooks/claude-settings.example.json`) to `.claude/settings.json`:

```json
{
	"hooks": {
		"PreToolUse": [
			{
				"matcher": "Bash",
				"hooks": [
					{
						"type": "command",
						"command": ".claude/hooks/sensor-pre-commit.sh"
					}
				]
			}
		]
	}
}
```

When Claude Code attempts a `Bash` command that runs `git commit`, the hook runs `sensor review --staged --json --fail-on high`. It exits `0` when the staged diff is clean, or exits `2` with concise structured findings on `stderr` so Claude Code can fix blocking bugs before committing. Set `SENSOR_HOOK_STRICT=1` if you also want the hook to block commits when `@sensor-dev/cli` is missing or unreachable.

## Prerequisites

- **Local reviews & pre-commit hook**: Install [`@sensor-dev/cli`](https://sensor.dev/docs/api-mcp-cli) (`npm install -g @sensor-dev/cli`) and authenticate with `sensor login` or `SENSOR_API_TOKEN`.
- **PR findings & team learnings**: Connect the Sensor Streamable HTTP MCP server at `https://app.sensor.dev/mcp` using your scoped `sns_live_` bearer token.

## License

MIT. See [LICENSE](./LICENSE).
