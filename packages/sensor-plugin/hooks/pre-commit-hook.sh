#!/bin/sh
# Sensor PreToolUse hook for Claude Code.
# Reads the PreToolUse JSON event on stdin, inspects tool_input.command, and when
# a Bash tool call invokes `git commit`, reviews staged (or working tree for -a)
# changes with Sensor.
# Exits 0 when clean or not a git commit, and exits 2 with findings on stderr to
# block commits that introduce High or Critical bugs.

set -eu

exec node -e '
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const MAX_COMMAND_CHARS = 32768;
const MAX_DEOBFUSCATE_CHARS = 2 * 1024 * 1024;
const SINGLE_QUOTE = "\x27";

function isWordChar(code) {
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 95
	);
}

function hasStandaloneWord(text, word) {
	let pos = text.indexOf(word);
	while (pos !== -1) {
		const beforeOk = pos === 0 || !isWordChar(text.charCodeAt(pos - 1));
		const end = pos + word.length;
		const afterOk = end === text.length || !isWordChar(text.charCodeAt(end));
		if (beforeOk && afterOk) {
			return true;
		}
		pos = text.indexOf(word, pos + 1);
	}
	return false;
}

function hasOversizedCommitReference(text) {
	if (hasStandaloneWord(text, "commit")) {
		return true;
	}
	if (text.length > MAX_DEOBFUSCATE_CHARS) {
		return hasStandaloneWord(text, "git");
	}
	let unquoted = "";
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (ch === "\\" && text[i + 1] === "\n") {
			i += 1;
			continue;
		}
		if (ch !== SINGLE_QUOTE && ch !== "\"" && ch !== "\\") {
			unquoted += ch;
		}
	}
	return hasStandaloneWord(unquoted, "commit");
}

function failOpenOrBlock(message) {
	process.stderr.write(message + "\n");
	if (process.env.SENSOR_HOOK_STRICT === "1") {
		process.exit(2);
	}
	process.exit(0);
}

function resolveSafeDir(candidate, fallback) {
	if (typeof candidate !== "string") {
		return fallback;
	}
	if (candidate.trim() === "" || candidate.includes("\0")) {
		return fallback;
	}
	try {
		const resolved = path.resolve(fallback, candidate);
		if (resolved.includes("\0")) {
			return fallback;
		}
		if (fs.statSync(resolved).isDirectory()) {
			return resolved;
		}
	} catch {
		return fallback;
	}
	return fallback;
}

// Linear O(N) shell tokenizer with zero regex backtracking.
// Splits shell pipelines and lists (;, &&, ||, |, \n, subshells) while
// handling single quotes, double quotes, and backslash escapes in one pass.
function tokenizeShellCommands(input) {
	const text = input;
	const commands = [];
	let currentCmd = [];
	let currentTok = "";
	let hasTok = false;
	let quote = null;

	function flushTok() {
		if (hasTok) {
			currentCmd.push(currentTok);
			currentTok = "";
			hasTok = false;
		}
	}

	function flushCmd() {
		flushTok();
		if (currentCmd.length > 0) {
			commands.push(currentCmd);
			currentCmd = [];
		}
	}

	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];

		if (quote === SINGLE_QUOTE) {
			if (ch === SINGLE_QUOTE) {
				quote = null;
			} else {
				currentTok += ch;
			}
			continue;
		}

		if (quote === "\"") {
			if (ch === "\"") {
				quote = null;
			} else if (ch === "\\") {
				const next = text[i + 1];
				if (next === "\n") {
					i += 1;
				} else if (next === "\"" || next === "\\" || next === "$" || next === "`") {
					currentTok += next;
					i += 1;
				} else {
					currentTok += ch;
				}
			} else {
				currentTok += ch;
			}
			continue;
		}

		if (ch === "#" && !hasTok) {
			while (i + 1 < text.length && text[i + 1] !== "\n") {
				i += 1;
			}
			continue;
		}

		if (ch === SINGLE_QUOTE || ch === "\"") {
			quote = ch;
			hasTok = true;
			continue;
		}

		if (ch === "\\") {
			const next = text[i + 1];
			if (next === "\n") {
				i += 1;
			} else if (next !== undefined) {
				currentTok += next;
				hasTok = true;
				i += 1;
			} else {
				currentTok += ch;
				hasTok = true;
			}
			continue;
		}

		if (ch === " " || ch === "\t" || ch === "\r") {
			flushTok();
			continue;
		}

		if ((ch === ">" || ch === "<") && text[i + 1] === "&") {
			currentTok += ch + "&";
			hasTok = true;
			i += 1;
			continue;
		}

		if (ch === "$" && text[i + 1] === "(") {
			flushCmd();
			i += 1;
			continue;
		}

		if (
			ch === "\n" ||
			ch === ";" ||
			ch === "|" ||
			ch === "&" ||
			ch === "(" ||
			ch === ")" ||
			ch === "`"
		) {
			flushCmd();
			continue;
		}

		currentTok += ch;
		hasTok = true;
	}

	flushCmd();
	return commands;
}

function isEnvAssignment(tok) {
	const eq = tok.indexOf("=");
	if (eq <= 0) {
		return false;
	}
	const c0 = tok.charCodeAt(0);
	const isAlpha0 = (c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122) || c0 === 95;
	if (!isAlpha0) {
		return false;
	}
	for (let i = 1; i < eq; i += 1) {
		const c = tok.charCodeAt(i);
		const ok =
			(c >= 65 && c <= 90) ||
			(c >= 97 && c <= 122) ||
			(c >= 48 && c <= 57) ||
			c === 95;
		if (!ok) {
			return false;
		}
	}
	return true;
}

function isGitBinary(tok) {
	return tok === "git" || tok.endsWith("/git");
}

const SHELL_PREFIX_WORDS = new Set(["if", "then", "else", "elif", "do", "!", "{", "time", "nohup"]);
const GIT_GLOBAL_OPTS_WITH_ARG = new Set([
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--config-env",
]);
const COMMIT_LONG_OPTS_WITH_ARG = new Set([
	"--message",
	"--file",
	"--reuse-message",
	"--reedit-message",
	"--fixup",
	"--squash",
	"--author",
	"--date",
	"--template",
	"--cleanup",
	"--pathspec-from-file",
	"--trailer",
]);
const COMMIT_SHORT_OPTS_WITH_ARG = new Set(["m", "F", "C", "c", "t"]);
const GIT_INDEX_MUTATING_SUBCOMMANDS = new Set([
	"add",
	"stage",
	"rm",
	"mv",
	"reset",
	"restore",
	"apply",
	"update-index",
	"read-tree",
	"checkout-index",
	"checkout",
	"switch",
	"merge",
	"cherry-pick",
	"revert",
	"stash",
	"am",
	"rebase",
]);

function parseGitInvocation(tokens) {
	let idx = 0;
	const cDirs = [];

	while (idx < tokens.length) {
		const tok = tokens[idx];
		if (SHELL_PREFIX_WORDS.has(tok) || isEnvAssignment(tok)) {
			idx += 1;
			continue;
		}
		if (tok === "command") {
			idx += 1;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const flag = tokens[idx];
				idx += 1;
				if (flag === "--") {
					break;
				}
			}
			continue;
		}
		if (tok === "env" || tok.endsWith("/env")) {
			idx += 1;
			while (idx < tokens.length) {
				const arg = tokens[idx];
				if (arg === "--") {
					idx += 1;
					break;
				}
				if (arg === "-C" || arg === "--chdir") {
					if (idx + 1 < tokens.length) {
						cDirs.push(tokens[idx + 1]);
					}
					idx += 2;
					continue;
				}
				if (arg.startsWith("--chdir=")) {
					cDirs.push(arg.slice("--chdir=".length));
					idx += 1;
					continue;
				}
				if (arg === "-u" || arg === "--unset" || arg === "-S" || arg === "--split-string") {
					idx += 2;
					continue;
				}
				if (arg.startsWith("-") && arg.length > 1) {
					idx += 1;
					continue;
				}
				if (isEnvAssignment(arg)) {
					idx += 1;
					continue;
				}
				break;
			}
			continue;
		}
		break;
	}

	if (idx >= tokens.length || !isGitBinary(tokens[idx])) {
		return null;
	}
	idx += 1;

	while (idx < tokens.length) {
		const tok = tokens[idx];
		if (tok === "--") {
			return null;
		}
		if (tok === "-C") {
			if (idx + 1 < tokens.length) {
				cDirs.push(tokens[idx + 1]);
				idx += 2;
			} else {
				return null;
			}
			continue;
		}
		if (tok.startsWith("-C") && tok.length > 2) {
			cDirs.push(tok.slice(2));
			idx += 1;
			continue;
		}
		if (GIT_GLOBAL_OPTS_WITH_ARG.has(tok)) {
			idx += 2;
			continue;
		}
		if (tok.startsWith("-") && tok.length > 1) {
			idx += 1;
			continue;
		}
		break;
	}

	if (idx >= tokens.length) {
		return null;
	}
	return {
		cDirs,
		subcommand: tokens[idx],
		args: tokens.slice(idx + 1),
	};
}

function parseGitCommitArgs(gitInv) {
	const args = gitInv.args;
	let idx = 0;
	let includeAll = false;
	let hasPathspecs = false;

	while (idx < args.length) {
		const tok = args[idx];
		if (tok === "--") {
			if (idx + 1 < args.length) {
				hasPathspecs = true;
			}
			break;
		}
		if (tok === "--all") {
			includeAll = true;
			idx += 1;
			continue;
		}
		if (tok === "--pathspec-from-file" || tok.startsWith("--pathspec-from-file=")) {
			hasPathspecs = true;
			idx += tok === "--pathspec-from-file" ? 2 : 1;
			continue;
		}
		if (COMMIT_LONG_OPTS_WITH_ARG.has(tok)) {
			idx += 2;
			continue;
		}
		if (tok.startsWith("--")) {
			idx += 1;
			continue;
		}
		if (tok.startsWith("-") && tok.length > 1) {
			let consumesNext = false;
			for (let j = 1; j < tok.length; j += 1) {
				const flag = tok[j];
				if (flag === "a") {
					includeAll = true;
				}
				if (COMMIT_SHORT_OPTS_WITH_ARG.has(flag)) {
					if (j === tok.length - 1) {
						consumesNext = true;
					}
					break;
				}
			}
			idx += consumesNext ? 2 : 1;
			continue;
		}
		hasPathspecs = true;
		idx += 1;
	}

	return { cDirs: gitInv.cDirs, includeAll: includeAll || hasPathspecs };
}

let raw = "";
try {
	raw = fs.readFileSync(0, "utf8");
} catch {
	process.exit(0);
}

if (raw.trim() === "") {
	process.exit(0);
}

let payload;
try {
	payload = JSON.parse(raw);
} catch {
	process.exit(0);
}

const command =
	payload &&
	typeof payload === "object" &&
	payload.tool_input &&
	typeof payload.tool_input === "object" &&
	typeof payload.tool_input.command === "string"
		? payload.tool_input.command
		: "";

if (command.trim() === "") {
	process.exit(0);
}

if (command.length > MAX_COMMAND_CHARS) {
	if (hasOversizedCommitReference(command)) {
		process.stderr.write(
			`Sensor pre-commit hook blocked command: command exceeds ${MAX_COMMAND_CHARS}-character inspection limit and references commit. Split into smaller Bash commands before committing.\n`,
		);
		process.exit(2);
	}
	failOpenOrBlock(
		`Sensor pre-commit hook: command exceeds ${MAX_COMMAND_CHARS}-character inspection limit; split into smaller Bash commands.`,
	);
}

const parsedCommands = tokenizeShellCommands(command);
const gitInvocations = [];
const commitEntries = [];
for (let i = 0; i < parsedCommands.length; i += 1) {
	const gitInv = parseGitInvocation(parsedCommands[i]);
	gitInvocations.push(gitInv);
	if (gitInv !== null && gitInv.subcommand === "commit") {
		commitEntries.push({
			cmdIndex: i,
			invocation: parseGitCommitArgs(gitInv),
		});
	}
}

if (commitEntries.length === 0) {
	process.exit(0);
}

for (const entry of commitEntries) {
	for (let prevIdx = 0; prevIdx < entry.cmdIndex; prevIdx += 1) {
		const prevGit = gitInvocations[prevIdx];
		if (prevGit !== null && GIT_INDEX_MUTATING_SUBCOMMANDS.has(prevGit.subcommand)) {
			process.stderr.write(
				`Sensor pre-commit hook blocked git commit: staging or index changes (\`git ${prevGit.subcommand}\`) and \`git commit\` were combined in one Bash command, so Sensor cannot review the final staged diff before execution.\n` +
					"Run the staging command (for example `git add ...`) in its own Bash call first, then run `git commit` in a separate Bash call.\n",
			);
			process.exit(2);
		}
	}
}

const commitInvocations = commitEntries.map((entry) => entry.invocation);

const hookCwd = resolveSafeDir(
	payload && typeof payload === "object" ? payload.cwd : null,
	process.cwd(),
);

for (const invocation of commitInvocations) {
	let targetCwd = hookCwd;
	let invalidDir = false;
	for (const dir of invocation.cDirs) {
		if (typeof dir !== "string" || dir === "" || dir.includes("\0")) {
			invalidDir = true;
			break;
		}
		const candidate = path.resolve(targetCwd, dir);
		try {
			if (!fs.statSync(candidate).isDirectory()) {
				invalidDir = true;
				break;
			}
			targetCwd = candidate;
		} catch {
			invalidDir = true;
			break;
		}
	}
	if (invalidDir) {
		continue;
	}

	if (invocation.includeAll) {
		const statusCheck = spawnSync("git", ["status", "--porcelain"], {
			cwd: targetCwd,
			encoding: "utf8",
		});
		if (statusCheck.error) {
			continue;
		}
		if (statusCheck.status === 0) {
			const hasTrackedChanges = (statusCheck.stdout || "")
				.split("\n")
				.some((line) => line.length >= 2 && !line.startsWith("??") && !line.startsWith("!!"));
			if (!hasTrackedChanges) {
				continue;
			}
		}
	} else {
		const stagedCheck = spawnSync("git", ["diff", "--cached", "--quiet"], {
			cwd: targetCwd,
			stdio: "ignore",
		});
		if (stagedCheck.status === 0) {
			continue;
		}
	}

	const reviewArgs = invocation.includeAll
		? ["review", "--json", "--fail-on", "high"]
		: ["review", "--staged", "--json", "--fail-on", "high"];

	const result = spawnSync("sensor", reviewArgs, {
		cwd: targetCwd,
		encoding: "utf8",
		maxBuffer: 10 * 1024 * 1024,
	});

	if (result.error) {
		if (result.error.code === "ENOENT") {
			failOpenOrBlock(
				"Sensor pre-commit hook: Sensor CLI (`sensor`) was not found on PATH. Run `npm install -g @sensor-dev/cli && sensor login` to enable pre-commit review.",
			);
		}
		failOpenOrBlock(
			`Sensor pre-commit hook skipped (failed to run sensor: ${result.error.code || result.error.message}).`,
		);
	}

	if (result.status === 0) {
		continue;
	}

	if (result.status === 1) {
		let parsed = null;
		try {
			parsed = JSON.parse(result.stdout || "");
		} catch {
			parsed = null;
		}

		const isValidReviewJson =
			parsed !== null &&
			typeof parsed === "object" &&
			parsed.schema_version === 1 &&
			Array.isArray(parsed.findings);

		if (!isValidReviewJson) {
			const errText = (result.stderr || result.stdout || "").trim();
			failOpenOrBlock(
				`Sensor pre-commit hook skipped (sensor exited 1 without valid Sensor review JSON): ${errText || "check sensor login and network connectivity"}`,
			);
		}

		const findings = parsed.findings;
		if (findings.length > 0) {
			process.stderr.write(
				`Sensor pre-commit hook blocked git commit: ${findings.length} finding(s) reported (threshold: high).\n`,
			);
			for (const item of findings) {
				if (!item || typeof item !== "object") {
					continue;
				}
				const sev = typeof item.severity === "string" ? item.severity.toUpperCase() : "UNKNOWN";
				const file = typeof item.file === "string" ? item.file : "<unknown>";
				const line = typeof item.line === "number" ? `:${item.line}` : "";
				const title = typeof item.title === "string" ? item.title : "Finding";
				const body = typeof item.body === "string" ? item.body.trim().split("\n")[0] : "";
				process.stderr.write(`- [${sev}] ${file}${line}: ${title}\n`);
				if (body) {
					process.stderr.write(`  ${body}\n`);
				}
			}
			process.stderr.write("Fix the blocking issues, re-stage your changes, and retry git commit.\n");
		} else {
			process.stderr.write(
				"Sensor pre-commit hook blocked git commit (Sensor reported blocking review status).\n",
			);
		}
		process.exit(2);
	}

	const errText = (result.stderr || result.stdout || "").trim();
	failOpenOrBlock(
		`Sensor pre-commit hook skipped (sensor exited ${result.status ?? "unknown"}): ${errText || "check sensor login and network connectivity"}`,
	);
}

process.exit(0);
'
