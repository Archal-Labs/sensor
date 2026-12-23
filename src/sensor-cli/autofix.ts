/**
 * Autonomous local and CI autofix loop for `sensor`: validates target paths,
 * parses structured fix suggestions, applies verified non-overlapping patches
 * with byte-exact snapshots and atomic rollback, loops until clean within a
 * hard round cap with SHA-256 stall/oscillation detection, optionally commits
 * and safely pushes on non-default branches, and renders a runner-scoped
 * GitHub Actions workflow.
 */

import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	type Stats,
	unlinkSync,
	writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { LocalFinding, LocalReview, Severity } from "./api.ts";
import type { FailOn } from "./args.ts";
import type { GitResult, RunGit } from "./git.ts";
import { isSecretFile } from "./payload.ts";
import { type GithubAutofixWorkflowOptions, renderGithubAutofixWorkflow } from "./workflow.ts";

export { type GithubAutofixWorkflowOptions, renderGithubAutofixWorkflow };

/** Default maximum number of autofix patch rounds. */
export const DEFAULT_MAX_ROUNDS = 3;

/** Hard upper bound on autofix patch rounds regardless of caller input. */
export const HARD_MAX_ROUNDS = 5;

/** Default severity threshold for blocking findings during autofix. */
export const DEFAULT_FAIL_ON: FailOn = "medium";

/** Maximum number of lines a single parsed fix may span or replace. */
export const MAX_AUTOFIX_LINES = 50;

/** Maximum file size (2 MiB) read or written by the disk autofix IO layer. */
export const MAX_AUTOFIX_FILE_BYTES = 2 * 1024 * 1024;

/** Maximum allowed relative path length in characters. */
const MAX_PATH_LENGTH = 1024;

/** Maximum allowed git commit message length in characters. */
const MAX_COMMIT_MESSAGE_LENGTH = 500;

/** Default safe git commit message for autofix runs. */
const DEFAULT_COMMIT_MESSAGE = "fix: apply Sensor autofix suggestions";

/** Invisible, ignorable, line-separator, and BiDi Unicode characters forbidden in paths and patches. */
const INVISIBLE_UNICODE_PATTERN =
	/[\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060\u2066-\u2069\uFEFF]/;

/** Severity ranking used for blocking-threshold comparisons. */
const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
	low: 1,
	medium: 2,
	high: 3,
	critical: 4,
};

const VALID_FAIL_ON: readonly FailOn[] = ["low", "medium", "high", "critical", "never"];

/** Result of validating an autofix target repository-relative path. */
export type TargetPathValidation =
	| { readonly ok: true; readonly normalizedPath: string }
	| { readonly ok: false; readonly reason: string };

/** Discriminated union of structured fixes accepted from finding suggestions. */
export type ParsedSuggestedFix =
	| {
			readonly kind: "replace_range";
			readonly startLine: number;
			readonly endLine: number;
			readonly oldCode: string;
			readonly newCode: string;
	  }
	| {
			readonly kind: "replace_snippet";
			readonly oldCode: string;
			readonly newCode: string;
			readonly hintLine?: number | undefined;
	  }
	| {
			readonly kind: "replace_line";
			readonly newCode: string;
	  };

/** Result of reading a repository file through {@link AutofixFileIo}. */
export type AutofixReadResult =
	| { readonly kind: "file"; readonly text: string }
	| { readonly kind: "symlink" }
	| { readonly kind: "outside_repo" }
	| { readonly kind: "missing" }
	| { readonly kind: "not_a_file" };

/** Result of writing a repository file through {@link AutofixFileIo}. */
export type AutofixWriteResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: string };

/** Injectable file system interface used by autofix and rollback routines. */
export type AutofixFileIo = {
	readonly readFile: (rootDir: string, relativePath: string) => Promise<AutofixReadResult>;
	readonly writeFile: (
		rootDir: string,
		relativePath: string,
		text: string,
	) => Promise<AutofixWriteResult>;
};

/** Optional structured replacement attached directly to a finding. */
export type AutofixStructuredReplacement = {
	readonly start_line: number;
	readonly end_line: number;
	readonly old_code: string;
	readonly new_code: string;
};

/** Finding shape accepted by autofix (compatible with {@link LocalFinding}). */
export type AutofixFinding = Omit<LocalFinding, "replacement"> & {
	readonly replacement?: AutofixStructuredReplacement | null | undefined;
};

/** Optional hooks passed to {@link applyFindingSuggestions}. */
export type ApplySuggestionsOptions = {
	/**
	 * Invoked after hunks are resolved and verified against current files, right
	 * before any planned file is written to disk. Returning `{ ok: false }` aborts
	 * the batch with zero files modified.
	 */
	readonly beforeWrite?:
		| ((
				plannedPaths: readonly string[],
		  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>)
		| undefined;
};

/** One applied edit recorded during a patch batch. */
export type AppliedFindingEdit = {
	readonly findingId: string;
	readonly file: string;
	readonly startLine: number;
	readonly endLine: number;
};

/** One skipped finding recorded during a patch batch with its fail-closed reason. */
export type SkippedFindingEdit = {
	readonly findingId: string;
	readonly file: string;
	readonly reason: string;
};

/** Result of applying finding suggestions for one round. */
export type ApplySuggestionsResult = {
	readonly applied: readonly AppliedFindingEdit[];
	readonly skipped: readonly SkippedFindingEdit[];
	readonly modifiedFiles: readonly string[];
	readonly snapshots: ReadonlyMap<string, string>;
	readonly writeError?: string | undefined;
	readonly rolledBack?: boolean | undefined;
	readonly abortedBeforeWrite?: string | undefined;
};

/** Result of restoring pre-edit file snapshots via {@link rollbackSnapshots}. */
export type RollbackResult = {
	readonly ok: boolean;
	readonly restoredFiles: readonly string[];
	readonly failedFiles: readonly { readonly file: string; readonly reason: string }[];
};

/** Review callback return shape accepted by {@link runAutofixUntilClean}. */
export type AutofixReviewResult =
	| {
			readonly ok: true;
			readonly findings: readonly AutofixFinding[];
			readonly diffText?: string | undefined;
	  }
	| {
			readonly ok: false;
			readonly reason: string;
	  }
	| LocalReview;

/** Context passed to the verification check callback after applying a round of edits. */
export type AutofixCheckContext = {
	readonly round: number;
	readonly modifiedFiles: readonly string[];
	readonly command?: string | undefined;
};

/** Result returned by the verification check callback (lint, typecheck, or tests). */
export type AutofixCheckResult = {
	readonly ok: boolean;
	readonly exitCode: number;
	readonly output: string;
};

/** Options for {@link runAutofixUntilClean}. */
export type RunAutofixOptions = {
	readonly rootDir: string;
	readonly runReview: (ctx: {
		readonly round: number;
		readonly finalCheck: boolean;
	}) => Promise<AutofixReviewResult>;
	readonly fileIo: AutofixFileIo;
	readonly maxRounds?: number | undefined;
	readonly failOn?: FailOn | undefined;
	readonly getDiff?: (() => Promise<string>) | undefined;
	readonly runCheck?: ((ctx: AutofixCheckContext) => Promise<AutofixCheckResult>) | undefined;
	readonly checkCommand?: string | undefined;
	readonly runGit?: RunGit | undefined;
	readonly commit?: boolean | undefined;
	readonly push?: boolean | undefined;
	readonly branch?: string | undefined;
	readonly defaultBranch?: string | null | undefined;
	readonly remote?: string | undefined;
	readonly commitMessage?: string | undefined;
	readonly allowDefaultBranch?: boolean | undefined;
};

/** Terminal status of an autonomous autofix run. */
export type AutofixStatus =
	| "clean"
	| "no_fixable_findings"
	| "stalled"
	| "check_failed"
	| "max_rounds_reached"
	| "review_failed"
	| "write_failed"
	| "git_failed";

/** Per-round telemetry recorded during {@link runAutofixUntilClean}. */
export type AutofixRoundSummary = {
	readonly round: number;
	readonly finalCheck: boolean;
	readonly totalFindings: number;
	readonly blockingFindings: number;
	readonly appliedCount: number;
	readonly skippedCount: number;
	readonly modifiedFiles: readonly string[];
	readonly stateHash: string;
	readonly checkResult?: AutofixCheckResult | undefined;
	readonly rolledBack?: boolean | undefined;
};

/** Git commit/push outcome recorded when commit or push is requested. */
export type AutofixGitSummary = {
	readonly branch: string;
	readonly committed: boolean;
	readonly pushed: boolean;
	readonly remote?: string | undefined;
	readonly error?: string | undefined;
};

/** Complete result of {@link runAutofixUntilClean}. */
export type RunAutofixResult = {
	readonly status: AutofixStatus;
	/** Number of fix rounds executed (bounded to [1, maxRounds]; excludes finalCheck). */
	readonly roundsExecuted: number;
	readonly maxRounds: number;
	readonly failOn: FailOn;
	readonly modifiedFiles: readonly string[];
	readonly remainingBlockingFindings: readonly AutofixFinding[];
	readonly rounds: readonly AutofixRoundSummary[];
	readonly rolledBack: boolean;
	readonly reason?: string | undefined;
	readonly git?: AutofixGitSummary | undefined;
};

function hasControlChars(text: string): boolean {
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
			return true;
		}
	}
	return false;
}

/**
 * Checks patch/code text for disallowed control bytes: rejects all C0 controls
 * except tab (`\t`) and line feed (`\n`), DEL and C1 controls (`0x7f`-`0x9f`,
 * including ESC and CSI), and invisible/ignorable/BiDi/line-separator Unicode.
 */
function hasUnsafeCodeChars(text: string): boolean {
	if (INVISIBLE_UNICODE_PATTERN.test(text)) {
		return true;
	}
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		const isDisallowedC0 = code < 0x20 && code !== 0x09 && code !== 0x0a;
		const isDelOrC1 = code >= 0x7f && code <= 0x9f;
		if (isDisallowedC0 || isDelOrC1) {
			return true;
		}
	}
	return false;
}

function normalizeCrlf(text: string): string {
	return text.replace(/\r\n/g, "\n");
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveLine(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function lineCount(text: string): number {
	return text === "" ? 0 : text.split("\n").length;
}

function withoutTrailingSpace(line: string): string {
	return line.replace(/[ \t]+$/, "");
}

function errorCode(error: unknown): unknown {
	return error instanceof Error ? Reflect.get(error, "code") : undefined;
}

function errorMessage(error: unknown, fallback: string): string {
	return error instanceof Error && error.message !== "" ? error.message : fallback;
}

function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Clamps a requested max round count into [1, HARD_MAX_ROUNDS]. */
export function clampMaxRounds(maxRounds?: number | undefined): number {
	if (maxRounds === undefined || !Number.isFinite(maxRounds)) {
		return DEFAULT_MAX_ROUNDS;
	}
	return Math.min(HARD_MAX_ROUNDS, Math.max(1, Math.trunc(maxRounds)));
}

/** Whether a finding's severity blocks under the active `failOn` policy. */
export function isBlockingSeverity(severity: Severity, failOn: FailOn): boolean {
	if (failOn === "never") {
		return false;
	}
	return SEVERITY_RANK[severity] >= SEVERITY_RANK[failOn];
}

const BLOCKED_GIT_OR_HOOK_SEGMENTS = new Set([
	".git",
	".gitmodules",
	".gitattributes",
	".gitconfig",
	".git-credentials",
	".husky",
	".githooks",
]);

const BLOCKED_SENSOR_CONFIG_DIRS = new Set([".sensor", ".swatter"]);

const BLOCKED_GOVERNANCE_AND_CONFIG_PATHS = new Set([
	"codeowners",
	".github/codeowners",
	"docs/codeowners",
	".github/dependabot.yml",
	".github/dependabot.yaml",
	"sensor.yaml",
	"sensor.yml",
	".sensor.yaml",
	".sensor.yml",
]);

const SECRET_DIRS = new Set([".ssh", ".aws", ".gnupg"]);

const SECRET_EXACT_NAMES = new Set([
	".env",
	".envrc",
	".npmrc",
	".pypirc",
	".netrc",
	".htpasswd",
	"authorized_keys",
	"known_hosts",
	"credentials.json",
]);

const SECRET_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx"] as const;

const SECRET_PREFIXES = ["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"] as const;

function isSensitiveSecretPath(segments: readonly string[], fullPath: string): boolean {
	if (isSecretFile(fullPath)) {
		return true;
	}
	for (const segment of segments) {
		const lower = segment.toLowerCase();
		if (SECRET_DIRS.has(lower)) {
			return true;
		}
	}
	const base = (segments[segments.length - 1] ?? "").toLowerCase();
	if (
		SECRET_EXACT_NAMES.has(base) ||
		base.startsWith(".env.") ||
		base.startsWith(".env-") ||
		base.startsWith(".env_") ||
		base.endsWith(".env")
	) {
		return true;
	}
	if (SECRET_EXTENSIONS.some((ext) => base.endsWith(ext))) {
		return true;
	}
	if (SECRET_PREFIXES.some((prefix) => base.startsWith(prefix))) {
		return true;
	}
	if (base.startsWith("credentials") && base.endsWith(".json")) {
		return true;
	}
	if (
		(base.startsWith("service-account") || base.startsWith("service_account")) &&
		base.endsWith(".json")
	) {
		return true;
	}
	return false;
}

/**
 * Strictly validates a repository-relative target path before any disk access
 * or modification. Fails closed on traversal, control/invisible bytes, Windows
 * paths/ADS/canonicalization tricks, git metadata/hooks, GitHub workflow/action
 * files, and secret files.
 */
export function validateAutofixTargetPath(path: string): TargetPathValidation {
	if (path === "") {
		return { ok: false, reason: "Path must not be empty." };
	}
	if (path.length > MAX_PATH_LENGTH) {
		return { ok: false, reason: "Path exceeds maximum allowed length." };
	}
	if (path.includes("\0")) {
		return { ok: false, reason: "Path contains a NUL byte." };
	}
	if (hasControlChars(path) || INVISIBLE_UNICODE_PATTERN.test(path)) {
		return { ok: false, reason: "Path contains disallowed control or invisible characters." };
	}
	if (path.includes("\\")) {
		return { ok: false, reason: "Path must not contain backslashes." };
	}
	if (path.includes(":")) {
		return { ok: false, reason: "Path must not contain colon characters." };
	}
	if (path.startsWith("/") || path.endsWith("/")) {
		return { ok: false, reason: "Path must be relative with no leading or trailing slash." };
	}
	if (path.startsWith("~")) {
		return { ok: false, reason: "Path must not reference a home directory." };
	}

	const segments = path.split("/");
	const lowerSegments: string[] = [];
	for (const segment of segments) {
		if (segment === "") {
			return { ok: false, reason: "Path contains an empty segment." };
		}
		if (segment === "." || segment === "..") {
			return { ok: false, reason: "Path traversal segments are forbidden." };
		}
		if (segment.endsWith(" ") || segment.endsWith(".")) {
			return { ok: false, reason: "Path segments must not end with a space or dot." };
		}
		const lower = segment.toLowerCase();
		if (lower === "[unsafe_path]") {
			return { ok: false, reason: "Path contains an unsafe segment." };
		}
		if (BLOCKED_GIT_OR_HOOK_SEGMENTS.has(lower)) {
			return { ok: false, reason: "Git internal and hook paths cannot be modified." };
		}
		if (BLOCKED_SENSOR_CONFIG_DIRS.has(lower)) {
			return { ok: false, reason: "Sensor configuration paths cannot be modified." };
		}
		lowerSegments.push(lower);
	}

	const normalizedLower = lowerSegments.join("/");
	if (BLOCKED_GOVERNANCE_AND_CONFIG_PATHS.has(normalizedLower)) {
		return {
			ok: false,
			reason: "Repository governance and Sensor configuration files cannot be modified.",
		};
	}

	for (let index = 0; index < lowerSegments.length - 1; index += 1) {
		if (
			lowerSegments[index] === ".github" &&
			(lowerSegments[index + 1] === "workflows" ||
				lowerSegments[index + 1] === "actions" ||
				lowerSegments[index + 1] === "codeowners" ||
				lowerSegments[index + 1] === "dependabot.yml" ||
				lowerSegments[index + 1] === "dependabot.yaml")
		) {
			return {
				ok: false,
				reason: "GitHub workflow, action, and governance paths cannot be modified.",
			};
		}
	}

	if (isSensitiveSecretPath(segments, path)) {
		return { ok: false, reason: "Sensitive secret files cannot be modified." };
	}

	return { ok: true, normalizedPath: segments.join("/") };
}

type FencedBlock = {
	readonly lang: string;
	readonly content: string;
};

type FenceScanResult =
	| {
			readonly ok: true;
			readonly blocks: readonly FencedBlock[];
			readonly outsideLines: readonly string[];
	  }
	| { readonly ok: false };

function scanFencedBlocks(normalized: string): FenceScanResult {
	const lines = normalized.split("\n");
	const blocks: FencedBlock[] = [];
	const outsideLines: string[] = [];
	let openChar: "`" | "~" | null = null;
	let openLen = 0;
	let openLang = "";
	let blockLines: string[] = [];

	for (const line of lines) {
		if (openChar === null) {
			const openMatch = /^(`{3,}|~{3,})([A-Za-z0-9_-]*)[ \t]*$/.exec(line);
			if (openMatch !== null) {
				const fence = openMatch[1] ?? "";
				openChar = fence.startsWith("~") ? "~" : "`";
				openLen = fence.length;
				openLang = (openMatch[2] ?? "").toLowerCase();
				blockLines = [];
				continue;
			}
			outsideLines.push(line);
			continue;
		}
		const trimmed = line.replace(/[ \t]+$/, "");
		if (
			trimmed.length >= openLen &&
			trimmed.startsWith(openChar.repeat(openLen)) &&
			trimmed.split("").every((char) => char === openChar)
		) {
			blocks.push({ lang: openLang, content: blockLines.join("\n") });
			openChar = null;
			openLen = 0;
			openLang = "";
			blockLines = [];
			continue;
		}
		blockLines.push(line);
	}

	if (openChar !== null) {
		return { ok: false };
	}
	return { ok: true, blocks, outsideLines };
}

function resolveAliasedField(
	record: Readonly<Record<string, unknown>>,
	snakeKey: string,
	camelKey: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
	const hasSnake = Object.hasOwn(record, snakeKey) && record[snakeKey] !== undefined;
	const hasCamel = Object.hasOwn(record, camelKey) && record[camelKey] !== undefined;
	if (hasSnake && hasCamel && record[snakeKey] !== record[camelKey]) {
		return { ok: false };
	}
	return { ok: true, value: hasSnake ? record[snakeKey] : record[camelKey] };
}

function parseRangeOrSnippetFields(
	record: Readonly<Record<string, unknown>>,
): ParsedSuggestedFix | null {
	const oldField = resolveAliasedField(record, "old_code", "old");
	const newField = resolveAliasedField(record, "new_code", "new");
	const startField = resolveAliasedField(record, "start_line", "startLine");
	const endField = resolveAliasedField(record, "end_line", "endLine");
	if (!oldField.ok || !newField.ok || !startField.ok || !endField.ok) {
		return null;
	}
	if (typeof oldField.value !== "string" || typeof newField.value !== "string") {
		return null;
	}
	const rawOld = normalizeCrlf(oldField.value);
	const rawNew = normalizeCrlf(newField.value);
	if (hasUnsafeCodeChars(rawOld) || hasUnsafeCodeChars(rawNew)) {
		return null;
	}

	const startRaw = startField.value;
	const endRaw = endField.value;
	const hasStart = startRaw !== undefined && startRaw !== null;
	const hasEnd = endRaw !== undefined && endRaw !== null;

	if (hasEnd && !hasStart) {
		return null;
	}

	if (hasStart && hasEnd) {
		if (!isPositiveLine(startRaw) || !isPositiveLine(endRaw)) {
			return null;
		}
		if (endRaw < startRaw) {
			return null;
		}
		const expectedSpan = endRaw - startRaw + 1;
		if (expectedSpan > MAX_AUTOFIX_LINES) {
			return null;
		}
		const oldHadTerminator =
			rawOld.endsWith("\n") && rawOld.split("\n").length === expectedSpan + 1;
		const oldCode = oldHadTerminator ? rawOld.slice(0, -1) : rawOld;
		const stripNewTerminator = rawNew.endsWith("\n") && (oldHadTerminator || rawNew === "\n");
		const newCode = stripNewTerminator ? rawNew.slice(0, -1) : rawNew;
		if (
			oldCode === "" ||
			oldCode === newCode ||
			lineCount(oldCode) > MAX_AUTOFIX_LINES ||
			lineCount(newCode) > MAX_AUTOFIX_LINES
		) {
			return null;
		}
		return {
			kind: "replace_range",
			startLine: startRaw,
			endLine: endRaw,
			oldCode,
			newCode,
		};
	}

	let hintLine: number | undefined;
	if (hasStart) {
		if (!isPositiveLine(startRaw)) {
			return null;
		}
		hintLine = startRaw;
	}

	const oldHadTerminator = rawOld.endsWith("\n");
	const oldCode = oldHadTerminator ? rawOld.slice(0, -1) : rawOld;
	const stripNewTerminator = rawNew.endsWith("\n") && (oldHadTerminator || rawNew === "\n");
	const newCode = stripNewTerminator ? rawNew.slice(0, -1) : rawNew;

	if (
		oldCode === "" ||
		oldCode === newCode ||
		lineCount(oldCode) > MAX_AUTOFIX_LINES ||
		lineCount(newCode) > MAX_AUTOFIX_LINES
	) {
		return null;
	}

	return hintLine === undefined
		? { kind: "replace_snippet", oldCode, newCode }
		: { kind: "replace_snippet", oldCode, newCode, hintLine };
}

function parseJsonSuggestedFix(rawJson: string): ParsedSuggestedFix | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch {
		return null;
	}
	if (!isPlainObject(parsed)) {
		return null;
	}
	return parseRangeOrSnippetFields(parsed);
}

const SEARCH_START = /^<<<<<<< (OLD|SEARCH)$/;
const SEARCH_DIVIDER = /^=======$/;
const SEARCH_END = /^>>>>>>> (NEW|REPLACE)$/;
const ANY_CONFLICT_MARKER = /^(?:<{7}(?: |$)|={7}$|>{7}(?: |$))/;

function parseSearchReplaceText(normalized: string): ParsedSuggestedFix | null {
	const lines = normalized.split("\n");
	let mode: "before" | "old" | "new" | "after" = "before";
	let openingKind: "OLD" | "SEARCH" | null = null;
	const oldLines: string[] = [];
	const newLines: string[] = [];

	for (const line of lines) {
		if (mode === "before") {
			const startMatch = SEARCH_START.exec(line);
			if (startMatch !== null) {
				openingKind = startMatch[1] === "OLD" ? "OLD" : "SEARCH";
				mode = "old";
				continue;
			}
			if (ANY_CONFLICT_MARKER.test(line)) {
				return null;
			}
			continue;
		}
		if (mode === "old") {
			if (SEARCH_DIVIDER.test(line)) {
				mode = "new";
				continue;
			}
			if (ANY_CONFLICT_MARKER.test(line)) {
				return null;
			}
			oldLines.push(line);
			continue;
		}
		if (mode === "new") {
			const endMatch = SEARCH_END.exec(line);
			if (endMatch !== null) {
				const closingKind = endMatch[1];
				const matchedPair =
					(openingKind === "OLD" && closingKind === "NEW") ||
					(openingKind === "SEARCH" && closingKind === "REPLACE");
				if (!matchedPair) {
					return null;
				}
				mode = "after";
				continue;
			}
			if (ANY_CONFLICT_MARKER.test(line)) {
				return null;
			}
			newLines.push(line);
			continue;
		}
		if (ANY_CONFLICT_MARKER.test(line)) {
			return null;
		}
	}

	if (mode !== "after") {
		return null;
	}
	const oldCode = oldLines.join("\n");
	const newCode = newLines.join("\n");
	if (
		oldCode === "" ||
		oldCode === newCode ||
		hasUnsafeCodeChars(oldCode) ||
		hasUnsafeCodeChars(newCode) ||
		lineCount(oldCode) > MAX_AUTOFIX_LINES ||
		lineCount(newCode) > MAX_AUTOFIX_LINES
	) {
		return null;
	}
	return { kind: "replace_snippet", oldCode, newCode };
}

/**
 * Parses a finding's `suggested_fix` text into a verified structured edit, or
 * returns `null` (fail-closed) for prose-only, ambiguous, no-op, oversized, or
 * unsafe inputs.
 */
export function parseSuggestedFixBlock(
	suggestedFix: string | null | undefined,
): ParsedSuggestedFix | null {
	if (suggestedFix === null || suggestedFix === undefined) {
		return null;
	}
	const normalized = normalizeCrlf(suggestedFix);
	if (hasUnsafeCodeChars(normalized)) {
		return null;
	}
	const trimmed = normalized.trim();
	if (trimmed === "") {
		return null;
	}

	if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
		return parseJsonSuggestedFix(trimmed);
	}

	const scanned = scanFencedBlocks(normalized);
	if (!scanned.ok) {
		return null;
	}

	const outsideHasMarkers = scanned.outsideLines.some((line) => ANY_CONFLICT_MARKER.test(line));
	if (outsideHasMarkers) {
		if (scanned.blocks.length > 0) {
			return null;
		}
		return parseSearchReplaceText(normalized);
	}

	if (scanned.blocks.length === 1) {
		const block = scanned.blocks[0];
		if (block === undefined) {
			return null;
		}
		if (block.lang === "json") {
			return parseJsonSuggestedFix(block.content.trim());
		}
		if (block.lang === "suggestion") {
			if (hasUnsafeCodeChars(block.content) || lineCount(block.content) > MAX_AUTOFIX_LINES) {
				return null;
			}
			return { kind: "replace_line", newCode: block.content };
		}
		if (block.content.split("\n").some((line) => SEARCH_START.test(line))) {
			return parseSearchReplaceText(block.content);
		}
		return null;
	}

	if (scanned.blocks.length === 2) {
		const first = scanned.blocks[0];
		const second = scanned.blocks[1];
		if (first === undefined || second === undefined) {
			return null;
		}
		if (first.lang === "old" && second.lang === "new") {
			const oldCode = first.content;
			const newCode = second.content;
			if (
				oldCode === "" ||
				oldCode === newCode ||
				hasUnsafeCodeChars(oldCode) ||
				hasUnsafeCodeChars(newCode) ||
				lineCount(oldCode) > MAX_AUTOFIX_LINES ||
				lineCount(newCode) > MAX_AUTOFIX_LINES
			) {
				return null;
			}
			return { kind: "replace_snippet", oldCode, newCode };
		}
		return null;
	}

	return null;
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
	const rel = relative(rootReal, candidateReal);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isRootOrInsideRoot(rootReal: string, candidateReal: string): boolean {
	return candidateReal === rootReal || isInsideRoot(rootReal, candidateReal);
}

type DiskTargetCheck =
	| {
			readonly ok: true;
			readonly rootReal: string;
			readonly parentDir: string;
			readonly fullPath: string;
			readonly stat: Stats;
	  }
	| {
			readonly ok: false;
			readonly kind: "symlink" | "outside_repo" | "missing" | "not_a_file";
			readonly reason: string;
	  };

function inspectDiskTarget(rootDir: string, relativePath: string): DiskTargetCheck {
	const validation = validateAutofixTargetPath(relativePath);
	if (!validation.ok) {
		return { ok: false, kind: "outside_repo", reason: validation.reason };
	}

	let rootReal: string;
	try {
		rootReal = realpathSync(rootDir);
	} catch {
		return { ok: false, kind: "outside_repo", reason: "Repository root does not exist." };
	}

	const segments = validation.normalizedPath.split("/");
	let current = rootReal;
	for (let index = 0; index < segments.length - 1; index += 1) {
		const segment = segments[index] ?? "";
		current = join(current, segment);
		let dirStat: Stats;
		try {
			dirStat = lstatSync(current);
		} catch (error) {
			const code = errorCode(error);
			if (code === "ENOENT" || code === "ENOTDIR") {
				return { ok: false, kind: "missing", reason: "Target directory does not exist." };
			}
			return { ok: false, kind: "not_a_file", reason: "Target directory cannot be accessed." };
		}
		if (dirStat.isSymbolicLink()) {
			try {
				const resolved = realpathSync(current);
				const inside = isInsideRoot(rootReal, resolved);
				return {
					ok: false,
					kind: inside ? "symlink" : "outside_repo",
					reason: inside
						? "Refusing to traverse symlinked directory."
						: "Target path resolves outside the repository.",
				};
			} catch {
				return {
					ok: false,
					kind: "outside_repo",
					reason: "Target path resolves outside the repository.",
				};
			}
		}
		if (!dirStat.isDirectory()) {
			return { ok: false, kind: "not_a_file", reason: "Target ancestor is not a directory." };
		}
	}

	const fullPath = join(rootReal, validation.normalizedPath);
	const parentDir = dirname(fullPath);
	let parentReal: string;
	try {
		parentReal = realpathSync(parentDir);
	} catch {
		return { ok: false, kind: "outside_repo", reason: "Target parent directory is inaccessible." };
	}
	if (!isRootOrInsideRoot(rootReal, parentReal)) {
		return {
			ok: false,
			kind: "outside_repo",
			reason: "Target parent directory resolves outside the repository.",
		};
	}

	let targetStat: Stats;
	try {
		targetStat = lstatSync(fullPath);
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "ENOTDIR") {
			return { ok: false, kind: "missing", reason: "Target file does not exist." };
		}
		return { ok: false, kind: "not_a_file", reason: "Target file cannot be accessed." };
	}
	if (targetStat.isSymbolicLink()) {
		return { ok: false, kind: "symlink", reason: "Refusing to access a symlink." };
	}
	if (
		targetStat.isSocket() ||
		targetStat.isFIFO() ||
		targetStat.isCharacterDevice() ||
		targetStat.isBlockDevice() ||
		!targetStat.isFile()
	) {
		return { ok: false, kind: "not_a_file", reason: "Target path is not a regular file." };
	}
	if (targetStat.nlink > 1) {
		return { ok: false, kind: "not_a_file", reason: "Refusing to access a hard-linked file." };
	}
	if (targetStat.size > MAX_AUTOFIX_FILE_BYTES) {
		return {
			ok: false,
			kind: "not_a_file",
			reason: "Target file exceeds maximum allowed size.",
		};
	}

	let targetReal: string;
	try {
		targetReal = realpathSync(fullPath);
	} catch {
		return {
			ok: false,
			kind: "outside_repo",
			reason: "Target path resolves outside the repository.",
		};
	}
	if (!isInsideRoot(rootReal, targetReal)) {
		return {
			ok: false,
			kind: "outside_repo",
			reason: "Target path resolves outside the repository.",
		};
	}

	return { ok: true, rootReal, parentDir: parentReal, fullPath, stat: targetStat };
}

function writeBufferAll(fd: number, data: Uint8Array): void {
	let written = 0;
	while (written < data.byteLength) {
		const chunk = writeSync(fd, data, written, data.byteLength - written, written);
		if (chunk <= 0) {
			throw new Error("Short write to file descriptor.");
		}
		written += chunk;
	}
}

/**
 * Creates a disk-backed {@link AutofixFileIo} that validates paths, walks
 * ancestors to refuse symlinks and repository escapes, refuses hard links
 * (`nlink > 1`), enforces a max file size, verifies `(dev, ino)` identity on
 * `O_NOFOLLOW` descriptors, and writes atomically via a same-directory temp
 * file + `fsyncSync` + re-verified `renameSync`.
 */
export function createDiskAutofixIo(): AutofixFileIo {
	return {
		readFile: async (rootDir: string, relativePath: string): Promise<AutofixReadResult> => {
			const check = inspectDiskTarget(rootDir, relativePath);
			if (!check.ok) {
				return { kind: check.kind };
			}
			let descriptor: number;
			try {
				descriptor = openSync(
					check.fullPath,
					constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
				);
			} catch (error) {
				const code = errorCode(error);
				if (code === "ELOOP") {
					return { kind: "symlink" };
				}
				if (code === "ENOENT" || code === "ENOTDIR") {
					return { kind: "missing" };
				}
				return { kind: "not_a_file" };
			}
			try {
				const fdStat = fstatSync(descriptor);
				if (
					!fdStat.isFile() ||
					fdStat.nlink > 1 ||
					fdStat.dev !== check.stat.dev ||
					fdStat.ino !== check.stat.ino ||
					fdStat.size > MAX_AUTOFIX_FILE_BYTES
				) {
					return { kind: "not_a_file" };
				}
				const text = readFileSync(descriptor, "utf8");
				if (Buffer.byteLength(text, "utf8") > MAX_AUTOFIX_FILE_BYTES) {
					return { kind: "not_a_file" };
				}
				return { kind: "file", text };
			} catch {
				return { kind: "not_a_file" };
			} finally {
				closeSync(descriptor);
			}
		},

		writeFile: async (
			rootDir: string,
			relativePath: string,
			text: string,
		): Promise<AutofixWriteResult> => {
			const validation = validateAutofixTargetPath(relativePath);
			if (!validation.ok) {
				return { ok: false, reason: validation.reason };
			}
			const payload = Buffer.from(text, "utf8");
			if (payload.byteLength > MAX_AUTOFIX_FILE_BYTES) {
				return { ok: false, reason: "Replacement content exceeds maximum allowed file size." };
			}

			const check = inspectDiskTarget(rootDir, validation.normalizedPath);
			if (!check.ok) {
				return { ok: false, reason: check.reason };
			}

			const mode = check.stat.mode & 0o777;
			const targetMode = mode === 0 ? 0o600 : mode;
			const tmpPath = join(
				check.parentDir,
				`.sensor-autofix-${process.pid}-${randomBytes(12).toString("hex")}.tmp`,
			);

			let descriptor: number | null = null;
			try {
				descriptor = openSync(
					tmpPath,
					constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
					0o600,
				);
				writeBufferAll(descriptor, payload);
				fchmodSync(descriptor, targetMode);
				fsyncSync(descriptor);
				closeSync(descriptor);
				descriptor = null;

				const recheck = inspectDiskTarget(rootDir, validation.normalizedPath);
				if (!recheck.ok) {
					throw new Error(recheck.reason);
				}
				if (
					recheck.stat.dev !== check.stat.dev ||
					recheck.stat.ino !== check.stat.ino ||
					recheck.stat.nlink > 1 ||
					recheck.parentDir !== check.parentDir ||
					!isRootOrInsideRoot(check.rootReal, recheck.parentDir)
				) {
					throw new Error("Target file identity changed before atomic rename.");
				}

				renameSync(tmpPath, recheck.fullPath);
				return { ok: true };
			} catch (error) {
				if (descriptor !== null) {
					try {
						closeSync(descriptor);
					} catch {
						// Ignore secondary close failure during cleanup.
					}
				}
				try {
					unlinkSync(tmpPath);
				} catch {
					// Ignore missing temp file cleanup error.
				}
				return {
					ok: false,
					reason: errorMessage(error, "Failed to atomically write target file."),
				};
			}
		},
	};
}

/**
 * Restores pre-edit snapshots recorded during an autofix round, re-validating
 * every target path before writing and continuing across all remaining files
 * even if an individual write fails or throws.
 */
export async function rollbackSnapshots(
	rootDir: string,
	snapshots: ReadonlyMap<string, string>,
	io: AutofixFileIo,
): Promise<RollbackResult> {
	const restoredFiles: string[] = [];
	const failedFiles: { readonly file: string; readonly reason: string }[] = [];

	for (const [filePath, originalText] of snapshots) {
		const validation = validateAutofixTargetPath(filePath);
		if (!validation.ok) {
			failedFiles.push({ file: filePath, reason: validation.reason });
			continue;
		}
		let written: AutofixWriteResult;
		try {
			written = await io.writeFile(rootDir, validation.normalizedPath, originalText);
		} catch (error) {
			written = {
				ok: false,
				reason: errorMessage(error, "Rollback write threw an error."),
			};
		}
		if (written.ok) {
			restoredFiles.push(validation.normalizedPath);
		} else {
			failedFiles.push({ file: validation.normalizedPath, reason: written.reason });
		}
	}

	return {
		ok: failedFiles.length === 0,
		restoredFiles,
		failedFiles,
	};
}

function parseFindingFix(finding: AutofixFinding): ParsedSuggestedFix | null {
	if (finding.replacement !== undefined && finding.replacement !== null) {
		const structured = parseRangeOrSnippetFields(finding.replacement);
		if (structured !== null) {
			return structured;
		}
	}
	return parseSuggestedFixBlock(finding.suggested_fix);
}

type ResolvedHunk = {
	readonly findingId: string;
	readonly file: string;
	readonly startLine: number;
	readonly endLine: number;
	readonly newLines: readonly string[];
};

function linesMatchTrimmed(
	fileLines: readonly string[],
	startZeroBased: number,
	expectedLines: readonly string[],
): boolean {
	if (startZeroBased < 0 || startZeroBased + expectedLines.length > fileLines.length) {
		return false;
	}
	for (let offset = 0; offset < expectedLines.length; offset += 1) {
		const actual = fileLines[startZeroBased + offset] ?? "";
		const expected = expectedLines[offset] ?? "";
		if (withoutTrailingSpace(actual) !== withoutTrailingSpace(expected)) {
			return false;
		}
	}
	return true;
}

function resolveFixHunk(
	finding: AutofixFinding,
	normalizedPath: string,
	fix: ParsedSuggestedFix,
	fileLines: readonly string[],
):
	| { readonly ok: true; readonly hunk: ResolvedHunk }
	| { readonly ok: false; readonly reason: string } {
	if (fix.kind === "replace_range") {
		if (fix.startLine < 1 || fix.endLine > fileLines.length) {
			return { ok: false, reason: "Replacement line range is out of bounds." };
		}
		const quotedLines = fix.oldCode.split("\n");
		const targetSpan = fix.endLine - fix.startLine + 1;
		if (quotedLines.length !== targetSpan) {
			return { ok: false, reason: "Replacement old_code line count does not match range." };
		}
		if (!linesMatchTrimmed(fileLines, fix.startLine - 1, quotedLines)) {
			return { ok: false, reason: "Target file lines do not match old_code." };
		}
		const newLines = fix.newCode === "" ? [] : fix.newCode.split("\n");
		const actualSlice = fileLines.slice(fix.startLine - 1, fix.endLine);
		if (
			newLines.length === actualSlice.length &&
			newLines.every((line, index) => line === actualSlice[index])
		) {
			return { ok: false, reason: "Replacement produces no change." };
		}
		return {
			ok: true,
			hunk: {
				findingId: finding.id,
				file: normalizedPath,
				startLine: fix.startLine,
				endLine: fix.endLine,
				newLines,
			},
		};
	}

	if (fix.kind === "replace_snippet") {
		const oldLines = fix.oldCode.split("\n");
		const span = oldLines.length;
		const matches: number[] = [];
		for (let start = 1; start <= fileLines.length - span + 1; start += 1) {
			if (linesMatchTrimmed(fileLines, start - 1, oldLines)) {
				matches.push(start);
			}
		}
		if (matches.length === 0) {
			return { ok: false, reason: "Snippet old_code does not match target file." };
		}

		let chosenStart: number | undefined;
		if (fix.hintLine !== undefined) {
			const exact = matches.find((start) => start === fix.hintLine);
			if (exact !== undefined) {
				chosenStart = exact;
			} else {
				const containing = matches.filter(
					(start) =>
						fix.hintLine !== undefined && start <= fix.hintLine && fix.hintLine <= start + span - 1,
				);
				if (containing.length === 1) {
					chosenStart = containing[0];
				}
			}
			if (chosenStart === undefined) {
				return { ok: false, reason: "Snippet old_code does not match at hint line." };
			}
		} else {
			if (matches.length !== 1) {
				return { ok: false, reason: "Snippet old_code matched multiple locations." };
			}
			chosenStart = matches[0];
		}

		if (chosenStart === undefined) {
			return { ok: false, reason: "Snippet old_code could not be anchored." };
		}
		const endLine = chosenStart + span - 1;
		const newLines = fix.newCode === "" ? [] : fix.newCode.split("\n");
		const actualSlice = fileLines.slice(chosenStart - 1, endLine);
		if (
			newLines.length === actualSlice.length &&
			newLines.every((line, index) => line === actualSlice[index])
		) {
			return { ok: false, reason: "Snippet replacement produces no change." };
		}
		return {
			ok: true,
			hunk: {
				findingId: finding.id,
				file: normalizedPath,
				startLine: chosenStart,
				endLine,
				newLines,
			},
		};
	}

	const targetLine = finding.line;
	if (
		targetLine === null ||
		!Number.isSafeInteger(targetLine) ||
		targetLine < 1 ||
		targetLine > fileLines.length
	) {
		return { ok: false, reason: "Suggestion block requires a valid target line." };
	}
	const existing = fileLines[targetLine - 1] ?? "";
	const newLines = fix.newCode === "" ? [] : fix.newCode.split("\n");
	if (newLines.length === 1 && newLines[0] === existing) {
		return { ok: false, reason: "Suggestion replacement produces no change." };
	}
	return {
		ok: true,
		hunk: {
			findingId: finding.id,
			file: normalizedPath,
			startLine: targetLine,
			endLine: targetLine,
			newLines,
		},
	};
}

function splitNonOverlappingHunks(hunks: readonly ResolvedHunk[]): {
	readonly nonOverlapping: readonly ResolvedHunk[];
	readonly overlapping: readonly ResolvedHunk[];
} {
	const overlappingIndices = new Set<number>();
	for (let left = 0; left < hunks.length; left += 1) {
		const hunkA = hunks[left];
		if (hunkA === undefined) {
			continue;
		}
		for (let right = left + 1; right < hunks.length; right += 1) {
			const hunkB = hunks[right];
			if (hunkB === undefined) {
				continue;
			}
			if (hunkA.startLine <= hunkB.endLine && hunkB.startLine <= hunkA.endLine) {
				overlappingIndices.add(left);
				overlappingIndices.add(right);
			}
		}
	}
	const nonOverlapping: ResolvedHunk[] = [];
	const overlapping: ResolvedHunk[] = [];
	for (let index = 0; index < hunks.length; index += 1) {
		const hunk = hunks[index];
		if (hunk === undefined) {
			continue;
		}
		if (overlappingIndices.has(index)) {
			overlapping.push(hunk);
		} else {
			nonOverlapping.push(hunk);
		}
	}
	return { nonOverlapping, overlapping };
}

function readFailureReason(kind: Exclude<AutofixReadResult["kind"], "file">): string {
	switch (kind) {
		case "symlink":
			return "Refusing to edit a symlink.";
		case "outside_repo":
			return "Target path resolves outside the repository.";
		case "missing":
			return "Target file does not exist.";
		case "not_a_file":
			return "Target path is not a regular file.";
	}
}

type PlannedFileWrite = {
	readonly path: string;
	readonly originalText: string;
	readonly nextText: string;
	readonly applied: readonly AppliedFindingEdit[];
};

/**
 * Validates paths, verifies patch context, rejects overlapping line edits,
 * preserves line endings and trailing newlines, records exact pre-edit
 * snapshots, and atomically rolls back if any write fails or throws midway.
 */
export async function applyFindingSuggestions(
	rootDir: string,
	findings: readonly AutofixFinding[],
	io: AutofixFileIo,
	applyOptions?: ApplySuggestionsOptions,
): Promise<ApplySuggestionsResult> {
	const skipped: SkippedFindingEdit[] = [];
	const byFile = new Map<
		string,
		{ readonly finding: AutofixFinding; readonly fix: ParsedSuggestedFix }[]
	>();

	for (const finding of findings) {
		const pathCheck = validateAutofixTargetPath(finding.file);
		if (!pathCheck.ok) {
			skipped.push({ findingId: finding.id, file: finding.file, reason: pathCheck.reason });
			continue;
		}
		const fix = parseFindingFix(finding);
		if (fix === null) {
			skipped.push({
				findingId: finding.id,
				file: pathCheck.normalizedPath,
				reason: "No valid structured fix found.",
			});
			continue;
		}
		const bucket = byFile.get(pathCheck.normalizedPath);
		if (bucket === undefined) {
			byFile.set(pathCheck.normalizedPath, [{ finding, fix }]);
		} else {
			bucket.push({ finding, fix });
		}
	}

	const plannedWrites: PlannedFileWrite[] = [];
	const sortedPaths = Array.from(byFile.keys()).sort();

	for (const normalizedPath of sortedPaths) {
		const entries = byFile.get(normalizedPath) ?? [];
		let readResult: AutofixReadResult;
		try {
			readResult = await io.readFile(rootDir, normalizedPath);
		} catch (error) {
			const reason = errorMessage(error, "Failed to read target file.");
			for (const entry of entries) {
				skipped.push({ findingId: entry.finding.id, file: normalizedPath, reason });
			}
			continue;
		}
		if (readResult.kind !== "file") {
			const reason = readFailureReason(readResult.kind);
			for (const entry of entries) {
				skipped.push({ findingId: entry.finding.id, file: normalizedPath, reason });
			}
			continue;
		}

		const originalText = readResult.text;
		const lineEnding = originalText.includes("\r\n") ? "\r\n" : "\n";
		const normalizedText = normalizeCrlf(originalText);
		if (normalizedText.includes("\r") || normalizedText.includes("\0")) {
			for (const entry of entries) {
				skipped.push({
					findingId: entry.finding.id,
					file: normalizedPath,
					reason: "Target file contains unsupported control or binary bytes.",
				});
			}
			continue;
		}

		const hadTrailingNewline = normalizedText.endsWith("\n");
		const fileLines =
			normalizedText === ""
				? []
				: hadTrailingNewline
					? normalizedText.slice(0, -1).split("\n")
					: normalizedText.split("\n");

		const resolved: ResolvedHunk[] = [];
		for (const entry of entries) {
			const resolvedResult = resolveFixHunk(entry.finding, normalizedPath, entry.fix, fileLines);
			if (!resolvedResult.ok) {
				skipped.push({
					findingId: entry.finding.id,
					file: normalizedPath,
					reason: resolvedResult.reason,
				});
				continue;
			}
			resolved.push(resolvedResult.hunk);
		}

		const { nonOverlapping, overlapping } = splitNonOverlappingHunks(resolved);
		for (const conflict of overlapping) {
			skipped.push({
				findingId: conflict.findingId,
				file: normalizedPath,
				reason: "Overlapping line edits on the same file.",
			});
		}
		if (nonOverlapping.length === 0) {
			continue;
		}

		const descending = [...nonOverlapping].sort((a, b) => b.startLine - a.startLine);
		const updatedLines = [...fileLines];
		for (const hunk of descending) {
			updatedLines.splice(hunk.startLine - 1, hunk.endLine - hunk.startLine + 1, ...hunk.newLines);
		}

		const nextText =
			updatedLines.length === 0
				? ""
				: `${updatedLines.join(lineEnding)}${hadTrailingNewline ? lineEnding : ""}`;

		if (nextText === originalText) {
			for (const hunk of nonOverlapping) {
				skipped.push({
					findingId: hunk.findingId,
					file: normalizedPath,
					reason: "Patch produced no file change.",
				});
			}
			continue;
		}

		const ascending = [...nonOverlapping].sort((a, b) => a.startLine - b.startLine);
		plannedWrites.push({
			path: normalizedPath,
			originalText,
			nextText,
			applied: ascending.map((hunk) => ({
				findingId: hunk.findingId,
				file: normalizedPath,
				startLine: hunk.startLine,
				endLine: hunk.endLine,
			})),
		});
	}

	if (plannedWrites.length > 0 && applyOptions?.beforeWrite !== undefined) {
		const plannedPaths = plannedWrites.map((plan) => plan.path);
		let gate: { readonly ok: true } | { readonly ok: false; readonly reason: string };
		try {
			gate = await applyOptions.beforeWrite(plannedPaths);
		} catch (error) {
			gate = {
				ok: false,
				reason: errorMessage(error, "Pre-write check threw an error."),
			};
		}
		if (!gate.ok) {
			return {
				applied: [],
				skipped,
				modifiedFiles: [],
				snapshots: new Map(),
				abortedBeforeWrite: gate.reason,
			};
		}
	}

	const snapshots = new Map<string, string>();
	const applied: AppliedFindingEdit[] = [];
	const modifiedFiles: string[] = [];

	for (const plan of plannedWrites) {
		let writeResult: AutofixWriteResult;
		try {
			writeResult = await io.writeFile(rootDir, plan.path, plan.nextText);
		} catch (error) {
			writeResult = {
				ok: false,
				reason: errorMessage(error, "Write callback threw an error."),
			};
		}
		if (!writeResult.ok) {
			const rollback = await rollbackSnapshots(rootDir, snapshots, io);
			return {
				applied: [],
				skipped,
				modifiedFiles: [],
				snapshots: new Map(),
				writeError: writeResult.reason,
				rolledBack: rollback.ok,
			};
		}
		snapshots.set(plan.path, plan.originalText);
		modifiedFiles.push(plan.path);
		applied.push(...plan.applied);
	}

	return {
		applied,
		skipped,
		modifiedFiles,
		snapshots,
	};
}

type NormalizedReviewOutcome =
	| {
			readonly ok: true;
			readonly findings: readonly AutofixFinding[];
			readonly diffText?: string | undefined;
	  }
	| {
			readonly ok: false;
			readonly reason: string;
	  };

function normalizeReviewResult(result: AutofixReviewResult): NormalizedReviewOutcome {
	if ("ok" in result) {
		return result;
	}
	switch (result.status) {
		case "done":
			return { ok: true, findings: result.findings };
		case "failed":
		case "refused":
			return { ok: false, reason: result.reason };
		case "queued":
		case "running":
			return { ok: false, reason: `Review did not finish (status: ${result.status}).` };
	}
}

async function safeInvokeReview(
	runReview: RunAutofixOptions["runReview"],
	ctx: { readonly round: number; readonly finalCheck: boolean },
): Promise<NormalizedReviewOutcome> {
	try {
		return normalizeReviewResult(await runReview(ctx));
	} catch (error) {
		return {
			ok: false,
			reason: errorMessage(error, "Review callback threw an error."),
		};
	}
}

type StateHashOutcome =
	| { readonly ok: true; readonly hash: string }
	| { readonly ok: false; readonly reason: string };

async function computeStateHash(
	options: RunAutofixOptions,
	reviewDiffText: string | undefined,
	blockingFindings: readonly AutofixFinding[],
	trackedFiles: ReadonlySet<string>,
): Promise<StateHashOutcome> {
	if (options.getDiff !== undefined) {
		try {
			const diff = await options.getDiff();
			return { ok: true, hash: sha256Hex(`diff:${diff}`) };
		} catch (error) {
			return { ok: false, reason: errorMessage(error, "Diff provider threw an error.") };
		}
	}
	if (reviewDiffText !== undefined) {
		return { ok: true, hash: sha256Hex(`diff:${reviewDiffText}`) };
	}

	const paths = new Set<string>(trackedFiles);
	for (const finding of blockingFindings) {
		const check = validateAutofixTargetPath(finding.file);
		if (check.ok) {
			paths.add(check.normalizedPath);
		}
	}
	const sortedPaths = Array.from(paths).sort();
	const fileStates: { readonly path: string; readonly kind: string; readonly text?: string }[] = [];
	for (const filePath of sortedPaths) {
		let read: AutofixReadResult;
		try {
			read = await options.fileIo.readFile(options.rootDir, filePath);
		} catch {
			read = { kind: "not_a_file" };
		}
		if (read.kind === "file") {
			fileStates.push({ path: filePath, kind: read.kind, text: read.text });
		} else {
			fileStates.push({ path: filePath, kind: read.kind });
		}
	}
	if (fileStates.length > 0) {
		return { ok: true, hash: sha256Hex(`files:${JSON.stringify(fileStates)}`) };
	}
	const findingSignatures = blockingFindings.map((finding) => ({
		file: finding.file,
		line: finding.line,
		severity: finding.severity,
		title: finding.title,
		suggested_fix: finding.suggested_fix,
		...(finding.replacement !== undefined ? { replacement: finding.replacement } : {}),
	}));
	return { ok: true, hash: sha256Hex(`findings:${JSON.stringify(findingSignatures)}`) };
}

function normalizeDefaultBranch(
	defaultBranch: string | null | undefined,
	remote = "origin",
): string | null {
	if (defaultBranch === undefined || defaultBranch === null) {
		return null;
	}
	let name = defaultBranch.trim();
	if (name === "") {
		return null;
	}
	if (name.startsWith("refs/remotes/")) {
		const rest = name.slice("refs/remotes/".length);
		const slash = rest.indexOf("/");
		name = slash === -1 ? "" : rest.slice(slash + 1);
	} else if (name.startsWith("refs/heads/")) {
		name = name.slice("refs/heads/".length);
	} else if (name.startsWith(`${remote}/`)) {
		name = name.slice(remote.length + 1);
	} else if (remote !== "origin" && name.startsWith("origin/")) {
		name = name.slice("origin/".length);
	}
	return name === "" ? null : name.toLowerCase();
}

/** Validates a git branch name for safe autofix commit and push operations. */
export function validateGitBranchName(
	branch: string,
	allowDefaultBranch: boolean,
	defaultBranch?: string | null | undefined,
	remote = "origin",
):
	| { readonly ok: true; readonly branch: string }
	| { readonly ok: false; readonly reason: string } {
	if (branch === "" || branch.length > 255) {
		return { ok: false, reason: "Branch name is empty or too long." };
	}
	const lower = branch.toLowerCase();
	if (lower === "head") {
		return { ok: false, reason: "Refusing to commit or push in detached HEAD state." };
	}
	if (branch === "@") {
		return { ok: false, reason: "Branch name '@' is not allowed." };
	}
	if (lower.startsWith("refs/")) {
		return { ok: false, reason: "Branch name must not start with 'refs/'." };
	}
	if (hasControlChars(branch) || INVISIBLE_UNICODE_PATTERN.test(branch) || /\s/.test(branch)) {
		return { ok: false, reason: "Branch name contains whitespace or control characters." };
	}
	if (
		branch.startsWith("-") ||
		branch.startsWith("/") ||
		branch.endsWith("/") ||
		branch.startsWith(".") ||
		branch.endsWith(".") ||
		branch.endsWith(".lock") ||
		branch.includes("..") ||
		branch.includes("//") ||
		branch.includes("@{") ||
		/[~^:?*[\\\x7f+]/.test(branch) ||
		branch.split("/").some((part) => part === "" || part.startsWith(".") || part.endsWith(".lock"))
	) {
		return { ok: false, reason: "Branch name contains unsafe git ref characters." };
	}
	const normalizedDefault = normalizeDefaultBranch(defaultBranch, remote);
	if (
		!allowDefaultBranch &&
		(lower === "main" ||
			lower === "master" ||
			(normalizedDefault !== null && lower === normalizedDefault))
	) {
		return {
			ok: false,
			reason: `Refusing to commit or push directly to default branch "${branch}".`,
		};
	}
	return { ok: true, branch };
}

/** Validates a git remote name for safe push operations. */
export function validateGitRemoteName(
	remote: string,
):
	| { readonly ok: true; readonly remote: string }
	| { readonly ok: false; readonly reason: string } {
	if (remote === "" || remote.length > 128) {
		return { ok: false, reason: "Remote name is empty or too long." };
	}
	if (remote.startsWith("-") || remote === "." || remote === ".." || remote.includes("..")) {
		return { ok: false, reason: "Remote name is not valid." };
	}
	if (!/^[A-Za-z0-9._-]+$/.test(remote)) {
		return { ok: false, reason: "Remote name contains disallowed characters." };
	}
	return { ok: true, remote };
}

async function safeRunGit(runGit: RunGit, args: readonly string[]): Promise<GitResult> {
	try {
		return await runGit(args);
	} catch (error) {
		return {
			code: 1,
			stdout: "",
			stderr: errorMessage(error, "git command threw an error."),
		};
	}
}

function parsePorcelainDirtyPaths(stdout: string): string[] {
	if (stdout === "") {
		return [];
	}
	const nulDelimited = stdout.includes("\0");
	const tokens = nulDelimited
		? stdout.split("\0")
		: stdout.split("\n").map((line) => line.replace(/\r$/, ""));
	const dirty: string[] = [];
	const seen = new Set<string>();
	for (let index = 0; index < tokens.length; index += 1) {
		const entry = tokens[index] ?? "";
		if (entry === "" || entry.length < 4 || entry[2] !== " ") {
			continue;
		}
		const x = entry[0] ?? " ";
		const y = entry[1] ?? " ";
		const path = entry.slice(3);
		if (path !== "" && !seen.has(path)) {
			seen.add(path);
			dirty.push(path);
		}
		if (nulDelimited && (x === "R" || x === "C" || y === "R" || y === "C")) {
			index += 1;
		}
	}
	return dirty;
}

type ValidatedGitCommitPlan = {
	readonly runGit: RunGit;
	readonly shouldCommit: boolean;
	readonly shouldPush: boolean;
	readonly targetBranch: string;
	readonly remoteName: string | undefined;
	readonly commitMessage: string | undefined;
};

async function validateGitCommitPlan(
	options: RunAutofixOptions,
): Promise<
	| { readonly ok: true; readonly plan: ValidatedGitCommitPlan }
	| { readonly ok: false; readonly reason: string }
> {
	const runGit = options.runGit;
	if (runGit === undefined) {
		return { ok: false, reason: "runGit callback is required when commit or push is enabled." };
	}

	const shouldCommit = options.commit === true;
	const shouldPush = options.push === true;
	if (shouldPush && !shouldCommit) {
		return { ok: false, reason: "Refusing to push without committing autofix edits." };
	}

	let remoteName: string | undefined;
	if (shouldPush) {
		const remoteCheck = validateGitRemoteName(options.remote ?? "origin");
		if (!remoteCheck.ok) {
			return { ok: false, reason: remoteCheck.reason };
		}
		remoteName = remoteCheck.remote;
	}

	let commitMessage: string | undefined;
	if (shouldCommit) {
		const message = (options.commitMessage ?? DEFAULT_COMMIT_MESSAGE).trim();
		if (
			message === "" ||
			message.length > MAX_COMMIT_MESSAGE_LENGTH ||
			hasControlChars(message) ||
			INVISIBLE_UNICODE_PATTERN.test(message)
		) {
			return { ok: false, reason: "Commit message is empty, too long, or contains unsafe chars." };
		}
		commitMessage = message;
	}

	const allowDefaultBranch = options.allowDefaultBranch === true;
	const remoteForDefault = remoteName ?? options.remote ?? "origin";
	const branchResult = await safeRunGit(runGit, ["rev-parse", "--abbrev-ref", "HEAD"]);
	if (branchResult.code !== 0) {
		return {
			ok: false,
			reason: `Failed to determine current branch: ${branchResult.stderr.trim() || "git error"}`,
		};
	}
	const checkedOutBranch = branchResult.stdout.trim();
	const checkedOutCheck = validateGitBranchName(
		checkedOutBranch,
		allowDefaultBranch,
		options.defaultBranch,
		remoteForDefault,
	);
	if (!checkedOutCheck.ok) {
		return { ok: false, reason: checkedOutCheck.reason };
	}

	let targetBranch = checkedOutCheck.branch;
	if (options.branch !== undefined) {
		const explicitCheck = validateGitBranchName(
			options.branch,
			allowDefaultBranch,
			options.defaultBranch,
			remoteForDefault,
		);
		if (!explicitCheck.ok) {
			return { ok: false, reason: explicitCheck.reason };
		}
		targetBranch = explicitCheck.branch;
	}

	return {
		ok: true,
		plan: {
			runGit,
			shouldCommit,
			shouldPush,
			targetBranch,
			remoteName,
			commitMessage,
		},
	};
}

async function verifyCleanTargetsBeforeWrite(
	options: RunAutofixOptions,
	plannedPaths: readonly string[],
	alreadyModifiedByAutofix: ReadonlySet<string>,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
	const planCheck = await validateGitCommitPlan(options);
	if (!planCheck.ok) {
		return planCheck;
	}
	const uncheckedPaths: string[] = [];
	for (const filePath of plannedPaths) {
		const pathCheck = validateAutofixTargetPath(filePath);
		if (!pathCheck.ok) {
			return { ok: false, reason: `Refusing to stage unsafe path: ${pathCheck.reason}` };
		}
		if (!alreadyModifiedByAutofix.has(pathCheck.normalizedPath)) {
			uncheckedPaths.push(pathCheck.normalizedPath);
		}
	}
	if (uncheckedPaths.length === 0) {
		return { ok: true };
	}
	uncheckedPaths.sort();
	const statusResult = await safeRunGit(planCheck.plan.runGit, [
		"status",
		"--porcelain=v1",
		"-z",
		"--",
		...uncheckedPaths,
	]);
	if (statusResult.code !== 0) {
		return {
			ok: false,
			reason: `git status failed: ${statusResult.stderr.trim() || `exit ${statusResult.code}`}`,
		};
	}
	if (statusResult.stdout !== "") {
		const dirtyPaths = parsePorcelainDirtyPaths(statusResult.stdout);
		const listed = dirtyPaths.length > 0 ? dirtyPaths : uncheckedPaths;
		return {
			ok: false,
			reason: `Refusing to modify and commit files with pre-existing staged or unstaged changes: ${listed.join(", ")}. Commit or stash those edits first, or run without --commit.`,
		};
	}
	return { ok: true };
}

async function runGitCommitAndPush(
	options: RunAutofixOptions,
	modifiedFiles: readonly string[],
): Promise<
	| { readonly ok: true; readonly summary: AutofixGitSummary }
	| {
			readonly ok: false;
			readonly reason: string;
			readonly summary?: AutofixGitSummary | undefined;
	  }
> {
	const validatedFiles: string[] = [];
	for (const filePath of modifiedFiles) {
		const check = validateAutofixTargetPath(filePath);
		if (!check.ok) {
			return { ok: false, reason: `Refusing to stage unsafe path: ${check.reason}` };
		}
		validatedFiles.push(check.normalizedPath);
	}
	validatedFiles.sort();

	const planCheck = await validateGitCommitPlan(options);
	if (!planCheck.ok) {
		return { ok: false, reason: planCheck.reason };
	}
	const { runGit, shouldCommit, shouldPush, targetBranch, remoteName, commitMessage } =
		planCheck.plan;

	let committed = false;
	if (shouldCommit && commitMessage !== undefined) {
		const stagedResult = await safeRunGit(runGit, [
			"diff",
			"--cached",
			"--name-only",
			"-z",
			"--",
			...validatedFiles,
		]);
		if (stagedResult.code !== 0) {
			return {
				ok: false,
				reason: `git diff --cached failed: ${stagedResult.stderr.trim() || `exit ${stagedResult.code}`}`,
				summary: { branch: targetBranch, committed: false, pushed: false },
			};
		}
		if (stagedResult.stdout !== "") {
			const stagedPaths = stagedResult.stdout
				.split("\0")
				.map((entry) => entry.trim())
				.filter((entry) => entry !== "");
			const listed = stagedPaths.length > 0 ? stagedPaths : validatedFiles;
			return {
				ok: false,
				reason: `Refusing to commit files with pre-existing staged changes: ${listed.join(", ")}.`,
				summary: { branch: targetBranch, committed: false, pushed: false },
			};
		}
		const addResult = await safeRunGit(runGit, ["add", "--", ...validatedFiles]);
		if (addResult.code !== 0) {
			return {
				ok: false,
				reason: `git add failed: ${addResult.stderr.trim() || `exit ${addResult.code}`}`,
				summary: { branch: targetBranch, committed: false, pushed: false },
			};
		}
		const commitResult = await safeRunGit(runGit, [
			"commit",
			"--only",
			"-m",
			commitMessage,
			"--",
			...validatedFiles,
		]);
		if (commitResult.code !== 0) {
			const resetResult = await safeRunGit(runGit, ["reset", "HEAD", "--", ...validatedFiles]);
			const commitErr = commitResult.stderr.trim() || `exit ${commitResult.code}`;
			const resetNote =
				resetResult.code === 0
					? ""
					: ` (also failed to unstage files: ${resetResult.stderr.trim() || `exit ${resetResult.code}`})`;
			return {
				ok: false,
				reason: `git commit failed: ${commitErr}${resetNote}`,
				summary: {
					branch: targetBranch,
					committed: false,
					pushed: false,
					error: `${commitErr}${resetNote}`,
				},
			};
		}
		committed = true;
	}

	let pushed = false;
	if (shouldPush && remoteName !== undefined) {
		const refspec = `HEAD:refs/heads/${targetBranch}`;
		const pushResult = await safeRunGit(runGit, ["push", remoteName, refspec]);
		if (pushResult.code !== 0) {
			return {
				ok: false,
				reason: `git push failed: ${pushResult.stderr.trim() || `exit ${pushResult.code}`}`,
				summary: {
					branch: targetBranch,
					committed,
					pushed: false,
					remote: remoteName,
					error: pushResult.stderr.trim() || `exit ${pushResult.code}`,
				},
			};
		}
		pushed = true;
	}

	return {
		ok: true,
		summary:
			remoteName === undefined
				? { branch: targetBranch, committed, pushed }
				: { branch: targetBranch, committed, pushed, remote: remoteName },
	};
}

/**
 * Runs the bounded review -> patch -> verify -> re-review autofix loop until
 * zero blocking findings remain, no fixable findings remain, a state hash
 * repeats (stall/oscillation), a check fails (triggering atomic rollback), or
 * `maxRounds` is reached.
 */
export async function runAutofixUntilClean(options: RunAutofixOptions): Promise<RunAutofixResult> {
	const failOn = options.failOn ?? DEFAULT_FAIL_ON;
	if (!VALID_FAIL_ON.includes(failOn)) {
		throw new RangeError(`Invalid failOn threshold: ${String(failOn)}.`);
	}
	const maxRounds = clampMaxRounds(options.maxRounds);
	const seenStateHashes = new Set<string>();
	const allModifiedFiles = new Set<string>();
	const rounds: AutofixRoundSummary[] = [];
	let roundsExecuted = 0;
	let remainingBlocking: readonly AutofixFinding[] = [];
	let status: AutofixStatus = "max_rounds_reached";
	let reason: string | undefined;
	let rolledBack = false;

	const finalizeClean = async (): Promise<RunAutofixResult> => {
		const modifiedList = Array.from(allModifiedFiles).sort();
		if ((options.commit === true || options.push === true) && modifiedList.length > 0) {
			const gitOutcome = await runGitCommitAndPush(options, modifiedList);
			if (!gitOutcome.ok) {
				return {
					status: "git_failed",
					roundsExecuted,
					maxRounds,
					failOn,
					modifiedFiles: modifiedList,
					remainingBlockingFindings: [],
					rounds,
					rolledBack: false,
					reason: gitOutcome.reason,
					git: gitOutcome.summary,
				};
			}
			return {
				status: "clean",
				roundsExecuted,
				maxRounds,
				failOn,
				modifiedFiles: modifiedList,
				remainingBlockingFindings: [],
				rounds,
				rolledBack: false,
				git: gitOutcome.summary,
			};
		}
		return {
			status: "clean",
			roundsExecuted,
			maxRounds,
			failOn,
			modifiedFiles: modifiedList,
			remainingBlockingFindings: [],
			rounds,
			rolledBack: false,
		};
	};

	let appliedInFinalAllowedRound = false;

	for (let round = 1; round <= maxRounds; round += 1) {
		roundsExecuted = round;
		const reviewOutcome = await safeInvokeReview(options.runReview, { round, finalCheck: false });
		if (!reviewOutcome.ok) {
			remainingBlocking = [];
			status = "review_failed";
			reason = reviewOutcome.reason;
			break;
		}

		const blocking = reviewOutcome.findings.filter((finding) =>
			isBlockingSeverity(finding.severity, failOn),
		);
		remainingBlocking = blocking;

		if (blocking.length === 0) {
			const cleanHashOutcome = await computeStateHash(
				options,
				reviewOutcome.diffText,
				blocking,
				allModifiedFiles,
			);
			if (!cleanHashOutcome.ok) {
				remainingBlocking = [];
				status = "review_failed";
				reason = cleanHashOutcome.reason;
				break;
			}
			rounds.push({
				round,
				finalCheck: false,
				totalFindings: reviewOutcome.findings.length,
				blockingFindings: 0,
				appliedCount: 0,
				skippedCount: 0,
				modifiedFiles: [],
				stateHash: cleanHashOutcome.hash,
			});
			return await finalizeClean();
		}

		const hashOutcome = await computeStateHash(
			options,
			reviewOutcome.diffText,
			blocking,
			allModifiedFiles,
		);
		if (!hashOutcome.ok) {
			remainingBlocking = [];
			status = "review_failed";
			reason = hashOutcome.reason;
			break;
		}
		const stateHash = hashOutcome.hash;
		if (seenStateHashes.has(stateHash)) {
			rounds.push({
				round,
				finalCheck: false,
				totalFindings: reviewOutcome.findings.length,
				blockingFindings: blocking.length,
				appliedCount: 0,
				skippedCount: blocking.length,
				modifiedFiles: [],
				stateHash,
			});
			status = "stalled";
			reason = "Repeated repository diff or state hash detected across rounds.";
			break;
		}
		seenStateHashes.add(stateHash);

		const applyResult = await applyFindingSuggestions(
			options.rootDir,
			blocking,
			options.fileIo,
			options.commit === true || options.push === true
				? {
						beforeWrite: (plannedPaths) =>
							verifyCleanTargetsBeforeWrite(options, plannedPaths, allModifiedFiles),
					}
				: undefined,
		);
		if (applyResult.abortedBeforeWrite !== undefined) {
			rounds.push({
				round,
				finalCheck: false,
				totalFindings: reviewOutcome.findings.length,
				blockingFindings: blocking.length,
				appliedCount: 0,
				skippedCount: applyResult.skipped.length,
				modifiedFiles: [],
				stateHash,
			});
			status = "git_failed";
			reason = applyResult.abortedBeforeWrite;
			break;
		}
		if (applyResult.writeError !== undefined) {
			rounds.push({
				round,
				finalCheck: false,
				totalFindings: reviewOutcome.findings.length,
				blockingFindings: blocking.length,
				appliedCount: 0,
				skippedCount: applyResult.skipped.length,
				modifiedFiles: [],
				stateHash,
				rolledBack: applyResult.rolledBack === true,
			});
			status = "write_failed";
			reason = applyResult.writeError;
			rolledBack = applyResult.rolledBack === true;
			break;
		}

		if (applyResult.applied.length === 0) {
			rounds.push({
				round,
				finalCheck: false,
				totalFindings: reviewOutcome.findings.length,
				blockingFindings: blocking.length,
				appliedCount: 0,
				skippedCount: applyResult.skipped.length,
				modifiedFiles: [],
				stateHash,
			});
			status = "no_fixable_findings";
			reason = "No remaining blocking findings had a verifiable patch.";
			break;
		}

		if (options.runCheck !== undefined) {
			let checkResult: AutofixCheckResult;
			try {
				checkResult = await options.runCheck({
					round,
					modifiedFiles: applyResult.modifiedFiles,
					command: options.checkCommand,
				});
			} catch (error) {
				checkResult = {
					ok: false,
					exitCode: 1,
					output: error instanceof Error ? error.message : String(error),
				};
			}
			if (!checkResult.ok) {
				const rollback = await rollbackSnapshots(
					options.rootDir,
					applyResult.snapshots,
					options.fileIo,
				);
				rounds.push({
					round,
					finalCheck: false,
					totalFindings: reviewOutcome.findings.length,
					blockingFindings: blocking.length,
					appliedCount: applyResult.applied.length,
					skippedCount: applyResult.skipped.length,
					modifiedFiles: applyResult.modifiedFiles,
					stateHash,
					checkResult,
					rolledBack: rollback.ok,
				});
				status = "check_failed";
				rolledBack = rollback.ok;
				reason = rollback.ok
					? `Verification check failed with exit code ${checkResult.exitCode}; round edits were rolled back.`
					: `Verification check failed with exit code ${checkResult.exitCode}; rollback had errors.`;
				break;
			}
			rounds.push({
				round,
				finalCheck: false,
				totalFindings: reviewOutcome.findings.length,
				blockingFindings: blocking.length,
				appliedCount: applyResult.applied.length,
				skippedCount: applyResult.skipped.length,
				modifiedFiles: applyResult.modifiedFiles,
				stateHash,
				checkResult,
			});
		} else {
			rounds.push({
				round,
				finalCheck: false,
				totalFindings: reviewOutcome.findings.length,
				blockingFindings: blocking.length,
				appliedCount: applyResult.applied.length,
				skippedCount: applyResult.skipped.length,
				modifiedFiles: applyResult.modifiedFiles,
				stateHash,
			});
		}

		for (const modified of applyResult.modifiedFiles) {
			allModifiedFiles.add(modified);
		}
		if (round === maxRounds) {
			appliedInFinalAllowedRound = true;
		}
	}

	if (appliedInFinalAllowedRound) {
		const verifyOutcome = await safeInvokeReview(options.runReview, {
			round: maxRounds + 1,
			finalCheck: true,
		});
		if (!verifyOutcome.ok) {
			remainingBlocking = [];
			status = "review_failed";
			reason = verifyOutcome.reason;
		} else {
			const blocking = verifyOutcome.findings.filter((finding) =>
				isBlockingSeverity(finding.severity, failOn),
			);
			remainingBlocking = blocking;
			const finalHashOutcome = await computeStateHash(
				options,
				verifyOutcome.diffText,
				blocking,
				allModifiedFiles,
			);
			if (!finalHashOutcome.ok) {
				remainingBlocking = [];
				status = "review_failed";
				reason = finalHashOutcome.reason;
			} else {
				const finalHash = finalHashOutcome.hash;
				rounds.push({
					round: maxRounds + 1,
					finalCheck: true,
					totalFindings: verifyOutcome.findings.length,
					blockingFindings: blocking.length,
					appliedCount: 0,
					skippedCount: blocking.length,
					modifiedFiles: [],
					stateHash: finalHash,
				});
				if (blocking.length === 0) {
					return await finalizeClean();
				}
				if (seenStateHashes.has(finalHash)) {
					status = "stalled";
					reason = "Repeated repository diff or state hash detected during final verification.";
				} else {
					status = "max_rounds_reached";
					reason = `Blocking findings remain after ${maxRounds} autofix rounds.`;
				}
			}
		}
	}

	return {
		status,
		roundsExecuted,
		maxRounds,
		failOn,
		modifiedFiles: Array.from(allModifiedFiles).sort(),
		remainingBlockingFindings: remainingBlocking,
		rounds,
		rolledBack,
		reason,
	};
}
