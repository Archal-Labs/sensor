/**
 * Reads the command line of `sensor` into one exact shape per command. Pure:
 * no environment, no files, no network.
 */

import { DEFAULT_FAIL_ON, DEFAULT_MAX_ROUNDS, HARD_MAX_ROUNDS } from "./autofix.ts";

/** How severe a finding must be to make `sensor review` exit 1, or never. */
export type FailOn = "low" | "medium" | "high" | "critical" | "never";

/** Which changes `sensor review` sends. */
export type ReviewScope = "all" | "staged" | "committed" | "commit";

/** How `sensor review` writes results to standard output. */
export type OutputFormat = "text" | "json" | "stream-json";

/** Maximum length in characters for `--prompt` / `-p`. */
export const MAX_PROMPT_CHARS = 500;

/** Shared options for `sensor review` and `sensor fix`. */
export type ReviewBaseCommand = {
	readonly scope: ReviewScope;
	readonly base: string | null;
	readonly commitRef: string | null;
	readonly untracked: boolean;
	readonly json: boolean;
	readonly outputFormat: OutputFormat;
	readonly prompt: string | null;
	readonly failOn: FailOn;
	readonly timeoutS: number;
	readonly repo: string | null;
};

/** Options controlling autonomous autofix runs (`sensor fix` or `sensor review --auto-fix`). */
export type AutofixCommandOptions = {
	readonly maxRounds: number;
	readonly check: string | null;
	readonly commit: boolean;
	readonly push: boolean;
	readonly allowDefaultBranch: boolean;
	readonly printWorkflow: boolean;
};

/** What the command line asks for. */
export type Command =
	| { readonly kind: "login"; readonly tokenFromStdin: boolean }
	| { readonly kind: "logout" }
	| { readonly kind: "whoami" }
	| ({
			readonly kind: "review";
			readonly autoFix: boolean;
	  } & ReviewBaseCommand &
			AutofixCommandOptions)
	| ({
			readonly kind: "fix";
	  } & ReviewBaseCommand &
			AutofixCommandOptions)
	| {
			readonly kind: "findings";
			readonly pr: PullRequestAsked;
			readonly json: boolean;
			readonly all: boolean;
			readonly repo: string | null;
	  }
	| { readonly kind: "help" }
	| { readonly kind: "version" }
	| { readonly kind: "usage error"; readonly message: string };

/** A pull request named by its number, or by its link, which also names its repository. */
export type PullRequestAsked =
	| { readonly kind: "number"; readonly number: number }
	| { readonly kind: "link"; readonly repository: string; readonly number: number };

export const DEFAULT_TIMEOUT_S = 600;
const MAX_TIMEOUT_S = 86_400;
const MAX_COMMIT_REF_CHARS = 256;
const FAIL_ON: readonly FailOn[] = ["low", "medium", "high", "critical", "never"];
const OUTPUT_FORMATS: readonly OutputFormat[] = ["text", "json", "stream-json"];
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PULL_REQUEST_LINK =
	/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/;

/**
 * Validates a single commit reference passed to `--commit` / `-c`.
 * Rejects empty values, leading `-` (git option injection), `..` range abuse,
 * `:` rev/path syntax, `@{` reflog syntax, backslashes, whitespace, and
 * ASCII/C1 control characters.
 */
export function isValidCommitRef(ref: string): boolean {
	if (ref === "" || ref.length > MAX_COMMIT_REF_CHARS || ref.startsWith("-")) {
		return false;
	}
	if (ref.includes("..") || ref.includes(":") || ref.includes("\\") || ref.includes("@{")) {
		return false;
	}
	for (const char of ref) {
		const code = char.codePointAt(0) ?? 0;
		if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
			return false;
		}
	}
	return !/\s/.test(ref);
}

function usage(message: string): Command {
	return { kind: "usage error", message };
}

/** One option as written: its name, and its value when written as `--name=value`. */
type Written = { readonly name: string; readonly inline: string | null };

function splitOption(word: string): Written {
	const equals = word.indexOf("=");
	return equals === -1
		? { name: word, inline: null }
		: { name: word.slice(0, equals), inline: word.slice(equals + 1) };
}

/**
 * Walks the words after the command. `flags` are options with no value,
 * `valued` options that take one. Returns the options seen and the other
 * words, or the first mistake.
 */
function readOptions(
	words: readonly string[],
	flags: readonly string[],
	valued: readonly string[],
):
	| {
			readonly kind: "read";
			readonly flags: ReadonlySet<string>;
			readonly values: ReadonlyMap<string, string>;
			readonly positional: readonly string[];
	  }
	| { readonly kind: "usage error"; readonly message: string } {
	const seenFlags = new Set<string>();
	const values = new Map<string, string>();
	const positional: string[] = [];
	for (let index = 0; index < words.length; index += 1) {
		const word = words[index] ?? "";
		if (!word.startsWith("-") || word === "-") {
			positional.push(word);
			continue;
		}
		const { name, inline } = splitOption(word);
		if (flags.includes(name)) {
			if (inline !== null) {
				return { kind: "usage error", message: `${name} takes no value.` };
			}
			seenFlags.add(name);
			continue;
		}
		if (valued.includes(name)) {
			let value = inline;
			if (value === null) {
				const next = words[index + 1];
				if (next === undefined || next.startsWith("-")) {
					return { kind: "usage error", message: `${name} needs a value.` };
				}
				value = next;
				index += 1;
			}
			if (value === "") {
				return { kind: "usage error", message: `${name} needs a value.` };
			}
			values.set(name, value);
			continue;
		}
		return { kind: "usage error", message: `Unknown option: ${name}` };
	}
	return { kind: "read", flags: seenFlags, values, positional };
}

function readRepo(values: ReadonlyMap<string, string>): string | null | "bad" {
	const repo = values.get("--repo");
	if (repo === undefined) {
		return null;
	}
	return REPOSITORY.test(repo) ? repo : "bad";
}

const REVIEW_FLAGS = ["--staged", "--committed", "--untracked", "--json", "--help", "-h"] as const;
const REVIEW_VALUED = [
	"--base",
	"--fail-on",
	"--timeout",
	"--repo",
	"--output-format",
	"--prompt",
	"-p",
	"-c",
] as const;
const AUTOFIX_FLAGS = ["--commit", "--push", "--allow-default-branch", "--print-workflow"] as const;
const AUTOFIX_VALUED = ["--max-rounds", "--check"] as const;
const AUTOFIX_ONLY_OPTIONS = [...AUTOFIX_VALUED, ...AUTOFIX_FLAGS] as const;

type ReviewOptionsRead =
	| {
			readonly kind: "read";
			readonly flags: ReadonlySet<string>;
			readonly values: ReadonlyMap<string, string>;
			readonly positional: readonly string[];
			readonly bareCommitFlag: boolean;
			readonly commitRefFromLong: string | undefined;
			readonly commitRefFromShort: string | undefined;
			readonly promptFromLong: string | undefined;
			readonly promptFromShort: string | undefined;
	  }
	| { readonly kind: "usage error"; readonly message: string };

function readReviewOptions(words: readonly string[], kind: "review" | "fix"): ReviewOptionsRead {
	const flags: readonly string[] =
		kind === "review"
			? [...REVIEW_FLAGS, "--auto-fix", ...AUTOFIX_FLAGS]
			: [...REVIEW_FLAGS, ...AUTOFIX_FLAGS];
	const valued: readonly string[] = [...REVIEW_VALUED, ...AUTOFIX_VALUED];
	const known = new Set<string>([...flags, ...valued]);
	const seenFlags = new Set<string>();
	const values = new Map<string, string>();
	const positional: string[] = [];
	let bareCommitFlag = false;
	let commitRefFromLong: string | undefined;
	let commitRefFromShort: string | undefined;
	let promptFromLong: string | undefined;
	let promptFromShort: string | undefined;

	for (let index = 0; index < words.length; index += 1) {
		const word = words[index] ?? "";
		if (!word.startsWith("-") || word === "-") {
			positional.push(word);
			continue;
		}
		const { name, inline } = splitOption(word);
		if (kind === "review" && name === "--commit") {
			if (inline !== null) {
				commitRefFromLong = inline;
				continue;
			}
			const next = words[index + 1];
			if (next === undefined || known.has(splitOption(next).name)) {
				bareCommitFlag = true;
				continue;
			}
			commitRefFromLong = next;
			index += 1;
			continue;
		}
		if (name === "-c") {
			if (inline !== null) {
				commitRefFromShort = inline;
				continue;
			}
			const next = words[index + 1];
			if (next === undefined || known.has(splitOption(next).name)) {
				return { kind: "usage error", message: "-c needs a commit reference." };
			}
			commitRefFromShort = next;
			index += 1;
			continue;
		}
		if (name === "--prompt" || name === "-p") {
			let value = inline;
			if (value === null) {
				const next = words[index + 1];
				if (next === undefined || known.has(splitOption(next).name)) {
					return { kind: "usage error", message: `${name} needs a value.` };
				}
				value = next;
				index += 1;
			}
			if (name === "--prompt") {
				promptFromLong = value;
			} else {
				promptFromShort = value;
			}
			continue;
		}
		if (flags.includes(name)) {
			if (inline !== null) {
				return { kind: "usage error", message: `${name} takes no value.` };
			}
			seenFlags.add(name);
			continue;
		}
		if (valued.includes(name)) {
			let value = inline;
			if (value === null) {
				const next = words[index + 1];
				if (next === undefined || next.startsWith("-")) {
					return { kind: "usage error", message: `${name} needs a value.` };
				}
				value = next;
				index += 1;
			}
			if (value === "") {
				return { kind: "usage error", message: `${name} needs a value.` };
			}
			values.set(name, value);
			continue;
		}
		return { kind: "usage error", message: `Unknown option: ${name}` };
	}
	return {
		kind: "read",
		flags: seenFlags,
		values,
		positional,
		bareCommitFlag,
		commitRefFromLong,
		commitRefFromShort,
		promptFromLong,
		promptFromShort,
	};
}

function readReviewOrFix(words: readonly string[], kind: "review" | "fix"): Command {
	const read = readReviewOptions(words, kind);
	if (read.kind === "usage error") {
		return read;
	}
	if (read.flags.has("--help") || read.flags.has("-h")) {
		return { kind: "help" };
	}
	const extra = read.positional[0];
	if (extra !== undefined) {
		return usage(`Unexpected argument: ${extra}`);
	}
	const autoFix = kind === "fix" || read.flags.has("--auto-fix");
	if (read.commitRefFromLong !== undefined && read.commitRefFromShort !== undefined) {
		return usage("Use --commit or -c once, not both.");
	}
	const rawCommitRef = read.commitRefFromLong ?? read.commitRefFromShort ?? null;
	if (autoFix) {
		if (rawCommitRef !== null) {
			const flag = read.commitRefFromShort !== undefined ? "-c" : "--commit <ref>";
			return usage(
				`${flag} cannot be used with autofix because patches are applied to working tree files.`,
			);
		}
	} else {
		if (read.bareCommitFlag) {
			return usage(
				"--commit needs a commit reference (or pass --auto-fix to commit autofix changes).",
			);
		}
		for (const option of AUTOFIX_ONLY_OPTIONS) {
			if (option === "--commit") {
				continue;
			}
			if (read.flags.has(option) || read.values.has(option)) {
				return usage(`${option} requires --auto-fix (or use sensor fix).`);
			}
		}
		if (rawCommitRef !== null && !isValidCommitRef(rawCommitRef)) {
			return usage("Invalid commit reference.");
		}
	}
	const staged = read.flags.has("--staged");
	const committed = read.flags.has("--committed");
	const untracked = read.flags.has("--untracked");
	const base = read.values.get("--base") ?? null;
	if (autoFix && (staged || committed)) {
		const flag =
			staged && committed ? "--staged and --committed" : staged ? "--staged" : "--committed";
		return usage(
			`${flag} cannot be used with autofix because patches are applied to working tree files.`,
		);
	}
	if (rawCommitRef !== null && (staged || committed || base !== null || untracked)) {
		return usage("--commit cannot be combined with --staged, --committed, --base, or --untracked.");
	}
	if (staged && committed) {
		return usage("Use --staged or --committed, not both.");
	}
	if (untracked && (staged || committed)) {
		return usage("--untracked works only without --staged or --committed.");
	}
	if (read.promptFromLong !== undefined && read.promptFromShort !== undefined) {
		return usage("Use --prompt or -p once, not both.");
	}
	const rawPrompt = read.promptFromLong ?? read.promptFromShort;
	let prompt: string | null = null;
	if (rawPrompt !== undefined) {
		const trimmed = rawPrompt.trim();
		if (trimmed === "") {
			return usage("--prompt needs a non-empty value.");
		}
		if (trimmed.length > MAX_PROMPT_CHARS) {
			return usage(`--prompt must be at most ${MAX_PROMPT_CHARS} characters.`);
		}
		prompt = trimmed;
	}
	const rawOutputFormat = read.values.get("--output-format");
	let parsedOutputFormat: OutputFormat | undefined;
	if (rawOutputFormat !== undefined) {
		parsedOutputFormat = OUTPUT_FORMATS.find((format) => format === rawOutputFormat);
		if (parsedOutputFormat === undefined) {
			return usage("--output-format takes text, json or stream-json.");
		}
	}
	const hasJsonFlag = read.flags.has("--json");
	if (hasJsonFlag && parsedOutputFormat !== undefined && parsedOutputFormat !== "json") {
		return usage(`--json cannot be combined with --output-format ${parsedOutputFormat}.`);
	}
	const outputFormat: OutputFormat = parsedOutputFormat ?? (hasJsonFlag ? "json" : "text");
	if (autoFix && outputFormat === "stream-json") {
		return usage("--output-format stream-json cannot be used with autofix; use text or json.");
	}
	const defaultFailOn: FailOn = autoFix ? DEFAULT_FAIL_ON : "high";
	const failOnText = read.values.get("--fail-on") ?? defaultFailOn;
	const failOn = FAIL_ON.find((level) => level === failOnText);
	if (failOn === undefined) {
		return usage("--fail-on takes low, medium, high, critical or never.");
	}
	const timeoutText = read.values.get("--timeout");
	let timeoutS = DEFAULT_TIMEOUT_S;
	if (timeoutText !== undefined) {
		const parsed = /^\d+$/.test(timeoutText) ? Number(timeoutText) : Number.NaN;
		if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_TIMEOUT_S) {
			return usage("--timeout takes a whole number of seconds, from 1 to 86400.");
		}
		timeoutS = parsed;
	}
	const maxRoundsText = read.values.get("--max-rounds");
	let maxRounds = DEFAULT_MAX_ROUNDS;
	if (maxRoundsText !== undefined) {
		const parsed = /^\d+$/.test(maxRoundsText) ? Number(maxRoundsText) : Number.NaN;
		if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > HARD_MAX_ROUNDS) {
			return usage(`--max-rounds takes a whole number from 1 to ${HARD_MAX_ROUNDS}.`);
		}
		maxRounds = parsed;
	}
	const rawCheck = read.values.get("--check");
	if (rawCheck !== undefined && rawCheck.trim() === "") {
		return usage("--check needs a non-empty command.");
	}
	const check = rawCheck === undefined ? null : rawCheck.trim();
	const commit = kind === "fix" ? read.flags.has("--commit") : autoFix && read.bareCommitFlag;
	const push = read.flags.has("--push");
	if (push && !commit) {
		return usage("--push requires --commit.");
	}
	const allowDefaultBranch = read.flags.has("--allow-default-branch");
	const printWorkflow = read.flags.has("--print-workflow");
	const repo = readRepo(read.values);
	if (repo === "bad") {
		return usage("--repo takes owner/name.");
	}
	const scope: ReviewScope =
		rawCommitRef !== null ? "commit" : staged ? "staged" : committed ? "committed" : "all";
	const shared: ReviewBaseCommand & AutofixCommandOptions = {
		scope,
		base,
		commitRef: rawCommitRef,
		untracked,
		json: outputFormat === "json",
		outputFormat,
		prompt,
		failOn,
		timeoutS,
		repo,
		maxRounds,
		check,
		commit,
		push,
		allowDefaultBranch,
		printWorkflow,
	};
	return kind === "fix" ? { kind: "fix", ...shared } : { kind: "review", autoFix, ...shared };
}

function readPullRequest(word: string): PullRequestAsked | null {
	if (/^\d+$/.test(word)) {
		const number = Number(word);
		return Number.isSafeInteger(number) && number > 0 ? { kind: "number", number } : null;
	}
	const link = PULL_REQUEST_LINK.exec(word);
	if (link === null) {
		return null;
	}
	const number = Number(link[3]);
	if (!Number.isSafeInteger(number) || number < 1) {
		return null;
	}
	return { kind: "link", repository: `${link[1]}/${link[2]}`, number };
}

function readFindings(words: readonly string[]): Command {
	const read = readOptions(words, ["--all", "--json", "--help", "-h"], ["--repo"]);
	if (read.kind === "usage error") {
		return read;
	}
	if (read.flags.has("--help") || read.flags.has("-h")) {
		return { kind: "help" };
	}
	const [first, second] = read.positional;
	if (first === undefined) {
		return usage("Name a pull request: sensor findings <number or link>.");
	}
	if (second !== undefined) {
		return usage(`Unexpected argument: ${second}`);
	}
	const pr = readPullRequest(first);
	if (pr === null) {
		return usage("Name a pull request: sensor findings <number or link>.");
	}
	const repo = readRepo(read.values);
	if (repo === "bad") {
		return usage("--repo takes owner/name.");
	}
	if (pr.kind === "link" && repo !== null && repo !== pr.repository) {
		return usage("The link and --repo name different repositories.");
	}
	return {
		kind: "findings",
		pr,
		json: read.flags.has("--json"),
		all: read.flags.has("--all"),
		repo,
	};
}

function readBare(words: readonly string[], command: Command): Command {
	const read = readOptions(words, [], []);
	if (read.kind === "usage error") {
		return read;
	}
	const extra = read.positional[0];
	return extra === undefined ? command : usage(`Unexpected argument: ${extra}`);
}

/** Reads `argv`, the words after `sensor`, into the command it asks for. */
export function parseArgs(argv: readonly string[]): Command {
	const [first, ...rest] = argv;
	switch (first) {
		case undefined:
		case "help":
		case "--help":
		case "-h":
			return readBare(rest, { kind: "help" });
		case "--version":
			return readBare(rest, { kind: "version" });
		case "review":
			return readReviewOrFix(rest, "review");
		case "fix":
		case "autofix":
			return readReviewOrFix(rest, "fix");
		case "findings":
			return readFindings(rest);
		case "login": {
			const read = readOptions(rest, ["--token-stdin", "--help", "-h"], []);
			if (read.kind === "usage error") {
				return read;
			}
			if (read.flags.has("--help") || read.flags.has("-h")) {
				return { kind: "help" };
			}
			const extra = read.positional[0];
			return extra === undefined
				? { kind: "login", tokenFromStdin: read.flags.has("--token-stdin") }
				: usage(`Unexpected argument: ${extra}`);
		}
		case "logout": {
			const read = readOptions(rest, ["--help", "-h"], []);
			if (read.kind === "usage error") {
				return read;
			}
			if (read.flags.has("--help") || read.flags.has("-h")) {
				return { kind: "help" };
			}
			const extra = read.positional[0];
			return extra === undefined ? { kind: "logout" } : usage(`Unexpected argument: ${extra}`);
		}
		case "whoami": {
			const read = readOptions(rest, ["--help", "-h"], []);
			if (read.kind === "usage error") {
				return read;
			}
			if (read.flags.has("--help") || read.flags.has("-h")) {
				return { kind: "help" };
			}
			const extra = read.positional[0];
			return extra === undefined ? { kind: "whoami" } : usage(`Unexpected argument: ${extra}`);
		}
		default:
			return first.startsWith("-")
				? usage(`Unknown option: ${splitOption(first).name}`)
				: usage(`Unknown command: ${first}`);
	}
}
