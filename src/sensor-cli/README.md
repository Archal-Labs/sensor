# @sensor-dev/cli

Command-line interface for [Sensor](https://sensor.dev): review local branch changes before you push, inspect findings on GitHub pull requests, and run verified autofix loops locally or in CI.

## Requirements

- Node.js 20 or newer
- `git` installed and available on `PATH`

## Install and Quick Start

Run directly with `npx`:

```bash
npx @sensor-dev/cli --help
```

Or install globally:

```bash
npm install -g @sensor-dev/cli
sensor --help
```

Sign in and run your first local review:

```bash
sensor login
sensor review
```

## Authentication

Sensor accepts a scoped API token (`sns_live_...`) created on Sensor's API page:

1. **Interactive login:** Run `sensor login` and paste your token (input is hidden), or pipe it with `sensor login --token-stdin`.
   - Saved to `$XDG_CONFIG_HOME/sensor/config.json` (or `~/.config/sensor/config.json`) with file mode `0600`.
2. **Environment variable (recommended for CI):** Set `SENSOR_API_TOKEN`.
   - When `SENSOR_API_TOKEN` is set, it takes precedence over any saved token.
3. **Optional API address override:** Set `SENSOR_API_URL` if targeting a custom origin (defaults to `https://app.sensor.dev`).

Check or clear authentication:

```bash
sensor whoami
sensor logout
```

## Commands

### `sensor login [--token-stdin]`

Sign in with a Sensor API token and save it locally with mode `0600`.

- `--token-stdin`: Read the token from standard input instead of prompting interactively.

### `sensor whoami`

Show the signed-in account, token name, and scopes.

### `sensor logout`

Remove the saved token file. (If `SENSOR_API_TOKEN` is still set in your environment, `sensor` warns that it remains active.)

### `sensor review [options]`

Review your current branch's changes against its base branch before pushing, or review one specific commit.

```bash
sensor review
sensor review --staged
sensor review --committed --base origin/main
sensor review --commit HEAD~1
sensor review -c abc1234 --prompt "Focus on auth and race conditions"
sensor review --untracked --fail-on medium --output-format stream-json
```

Options:

- `--staged`: Review only staged changes.
- `--committed`: Review only committed changes.
- `-c, --commit <ref>`: Review one specific commit (supports regular and root commits; mutually exclusive with `--staged`, `--committed`, `--base`, and `--untracked`).
- `--base <ref>`: Compare against a specific branch or commit.
- `--untracked`: Include untracked files that are not ignored by git.
- `-p, --prompt <text>`: Optional focus instructions for the review (at most 500 characters; treated as untrusted scope guidance and scrubbed after the review finishes or within 15 minutes).
- `--output-format <format>`: Output format: `text`, `json`, or `stream-json` (NDJSON progress and findings stream; default: `text`).
- `--json`: Alias for `--output-format json` (`schema_version: 1`).
- `--fail-on <level>`: Exit `1` when a finding meets or exceeds `low`, `medium`, `high`, `critical`, or `never` (default: `high`).
- `--timeout <seconds>`: Stop waiting after this many seconds (1 to 86400; default: `600`).
- `--repo <owner/name>`: Override the GitHub repository inferred from `origin`.
- `--auto-fix`: Apply verified fixes and re-review until clean (working tree only; equivalent to `sensor fix`).

#### Streaming NDJSON (`--output-format stream-json`)

In `stream-json` mode, `sensor review` emits one compact JSON object per line to standard output as the review progresses:

1. `{"type":"start","schema_version":1,"mode":"working|staged|committed|commit","commit":"<sha>","files":N,"added_lines":N,"removed_lines":N}` (`commit` is present only in `--commit` mode)
2. `{"type":"status","review_id":"lr_...","status":"queued|running"}` (emitted on submission and whenever status transitions)
3. `{"type":"finding","review_id":"lr_...","finding":{...}}` (one line per finding when finished)
4. `{"type":"result","schema_version":1,"review_id":"lr_...","status":"done|failed|refused","summary":"...","findings_count":N,"exit_code":0}`

### `sensor findings <number or link> [options]`

List Sensor's findings for a GitHub pull request by PR number (inferred from the current repository's `origin`) or full PR URL.

```bash
sensor findings 42
sensor findings https://github.com/acme/api/pull/42 --all --json
sensor findings 42 --repo acme/api
```

Options:

- `--all`: Include addressed and dismissed findings, not only open findings.
- `--json`: Print structured JSON output (`schema_version: 1`).
- `--repo <owner/name>`: Name the GitHub repository explicitly.

### `sensor fix [options]` (alias: `sensor autofix`)

Run an autonomous review, apply verified line-range fixes to working tree files with atomic rollback, optionally run a verification command after each round, and loop until blocking findings are clean.

```bash
sensor fix
sensor autofix --check "npm test" --max-rounds 3 --fail-on medium
sensor fix --check "npm test" --commit --push
```

Options:

- `--base <ref>`: Compare against a specific branch or commit.
- `--untracked`: Include untracked files that are not ignored by git.
- `-p, --prompt <text>`: Optional focus instructions for each review round (at most 500 characters).
- `--output-format <format>`: Output format: `text` or `json` (default: `text`).
- `--json`: Alias for `--output-format json`.
- `--fail-on <level>`: Stop blocking below `low`, `medium`, `high`, `critical`, or `never` (default: `medium`).
- `--timeout <seconds>`: Stop waiting on each review after this many seconds.
- `--repo <owner/name>`: Name the GitHub repository explicitly.
- `--max-rounds <n>`: Maximum patch rounds, from `1` to `5` (default: `3`).
- `--check <command>`: Verification command run after each patch round; edits roll back atomically if it fails or times out.
- `--commit`: Stage only autofix-modified files and commit once clean (refuses dirty target files and refuses the default branch unless `--allow-default-branch` is passed).
- `--push`: Push the commit to the current non-default branch (requires `--commit`).
- `--allow-default-branch`: Explicitly allow `--commit` or `--push` on the repository's default branch.
- `--print-workflow`: Print a runner-scoped `.github/workflows/sensor-autofix.yml` workflow and exit `0`.

### `sensor fix --print-workflow`

Generate a GitHub Actions workflow that runs `@sensor-dev/cli` inside your repository's own runner so write permissions stay scoped to GitHub Actions while Sensor's GitHub App stays read-only:

```bash
mkdir -p .github/workflows
sensor fix --print-workflow --check "npm test" > .github/workflows/sensor-autofix.yml
```

Add `SENSOR_API_TOKEN` as a repository secret in GitHub Actions settings.

## Exit Codes

- `0`: Clean review, command succeeded, or autofix converged with no remaining blocking findings.
- `1`: Findings met or exceeded `--fail-on`, or autofix stopped with remaining blocking findings / failed `--check`.
- `2`: Usage error, not signed in, or request refused by policy or limits.
- `3`: Network, git, write, or unexpected failure.
- `130`: Interrupted with Ctrl-C at the interactive token prompt.

## Security and Privacy

- Secret-named files (`.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`, `id_ed25519*`, `.npmrc`, `.pypirc`, `credentials*.json`) are excluded automatically and never sent.
- Tokens are redacted from terminal output and sent only in the `Authorization` header.
- HTTP redirects are never followed so credentials cannot be forwarded to another host.

## License

MIT. See [LICENSE](./LICENSE).
