# Sensor CLI & Coding-Agent Plugin

Open-source command-line interface and coding-agent plugin for [Sensor](https://sensor.dev) AI code review.

## Packages

| Package | Version | Directory | Description |
| --- | --- | --- | --- |
| [`@sensor-dev/cli`](src/sensor-cli/README.md) | `0.2.0` | `src/sensor-cli/` | Local branch and commit reviews, PR findings lookup, and verified autofix loops |
| [`@sensor-dev/plugin`](packages/sensor-plugin/README.md) | `0.1.0` | `packages/sensor-plugin/` | Coding-agent skills (Claude Code, Codex, Cursor, Gemini CLI, OpenCode), slash commands, and `PreToolUse` pre-commit hook |

## Quickstart

### `@sensor-dev/cli`

Requires Node.js 20+ and `git`.

```bash
# Run without installing
npx @sensor-dev/cli --help

# Or install globally
npm install -g @sensor-dev/cli

# Authenticate with a Sensor API token (sns_live_...) and run a local review
sensor login
sensor review
```

Common workflows:

```bash
# Review staged changes or a single commit
sensor review --staged
sensor review --commit HEAD~1

# Stream structured NDJSON progress and findings
sensor review --output-format stream-json --fail-on medium

# Inspect findings on a GitHub pull request
sensor findings 42

# Run verified autofix with a test check
sensor fix --check "npm test"
```

See [src/sensor-cli/README.md](src/sensor-cli/README.md) for all commands, options, exit codes, and CI workflow generation.

### `@sensor-dev/plugin`

Install Sensor skills for supported coding agents (Claude Code, Codex, Cursor, Gemini CLI, and OpenCode):

```bash
# Install for all supported agents in the current project
npx @sensor-dev/plugin install

# Preview planned files without writing to disk
npx @sensor-dev/plugin install --dry-run

# Install for Claude Code with the PreToolUse pre-commit hook
npx @sensor-dev/plugin install --target claude --with-hook

# List bundled skills, slash commands, targets, and hooks
npx @sensor-dev/plugin list
```

See [packages/sensor-plugin/README.md](packages/sensor-plugin/README.md) for target paths, global installation, and hook setup.

## Claude Code Plugin & Marketplace

This repository is a Claude Code plugin marketplace. Add the marketplace and install the `sensor` plugin directly in Claude Code:

```text
/plugin marketplace add Archal-Labs/sensor
/plugin install sensor@sensor-marketplace
```

Once installed, the following slash commands and matching skills are available:

- `/sensor:review` - review local changes before pushing and fix verified bugs
- `/sensor:comments` - inspect open pull request findings and mark handled items
- `/sensor:loop` - run an iterative review-and-fix loop until blocking findings are resolved
- `/sensor:learnings` - load organization and repository conventions before making edits

## Building and Testing from Source

Requires [Bun](https://bun.sh) and Node.js 20+. Both packages have zero runtime dependencies.

```bash
# Build both Node ESM distributions
bun run build

# Run the standalone CLI, autofix, and plugin test suites
bun test

# Verify built executables with Node
node src/sensor-cli/dist/main.js --help
node packages/sensor-plugin/dist/cli.js --help
```

Individual package build scripts are also available:

```bash
bun run cli:build
bun run plugin:build
```

## Issues

Report bugs or request features in [GitHub Issues](https://github.com/Archal-Labs/sensor/issues).

## Security

Please report security vulnerabilities responsibly as described in [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
