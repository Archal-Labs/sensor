/**
 * What `sensor` prints and the exit code a finished review gives. Pure. The
 * texts it is given were already cleaned of control bytes in `api.ts`.
 */

import type {
	LocalFinding,
	LocalFindingReplacement,
	LocalReview,
	PullFinding,
	Severity,
} from "./api.ts";
import type { FailOn, ReviewScope } from "./args.ts";
import type { RunAutofixResult } from "./autofix.ts";

export const VERSION = "0.2.0";

export const HELP = `sensor review     Review your branch's changes before you push.
sensor fix        Review, apply verified fixes, and loop until clean.
sensor findings   Show Sensor's findings on a pull request.
sensor login      Sign in with a token from Sensor's API page.
sensor logout     Forget the saved token.
sensor whoami     Show who you are signed in as.

sensor review [options]
  --staged                   Review only what is staged.
  --committed                Review only what is committed.
  -c, --commit <ref>         Review one specific commit.
  --base <ref>               Compare against this branch or commit.
  --untracked                Include new files git does not track yet.
  -p, --prompt <text>        Focus instructions for this review (at most 500 characters).
  --output-format <format>   Output format: text, json, or stream-json. Default text.
  --json                     Alias for --output-format json.
  --fail-on <level>          Exit 1 when a finding is this severe or more. Default high.
  --timeout <seconds>        Stop waiting after this many seconds.
  --repo <owner/name>        Name the GitHub repository.
  --auto-fix                 Apply verified fixes and re-review until clean (working tree only).

sensor fix [options] (alias: sensor autofix)
  --base <ref>               Compare against this branch or commit.
  --untracked                Include new files git does not track yet.
  -p, --prompt <text>        Focus instructions for each review round (at most 500 characters).
  --output-format <format>   Output format: text or json. Default text.
  --json                     Alias for --output-format json.
  --fail-on <level>          Stop blocking below this severity. Default medium.
  --timeout <seconds>        Stop waiting after this many seconds.
  --repo <owner/name>        Name the GitHub repository.
  --max-rounds <n>           Maximum patch rounds (1 to 5). Default 3.
  --check <command>          Verification command run after each patch round.
  --commit                   Stage modified files and commit when clean.
  --push                     Push the commit to the current non-default branch.
  --allow-default-branch     Allow committing or pushing on the default branch.
  --print-workflow           Print a GitHub Actions autofix workflow and exit.

sensor findings <number or link> [options]
  --all                      Include findings already handled.
  --json                     Print JSON.
  --repo <owner/name>        Name the GitHub repository.

sensor login [--token-stdin]
  --token-stdin              Read the token from standard input.
`;

/**
 * Exit codes: 0 clean, 1 a finding at or above `--fail-on`, 2 Sensor would not review, 3 it failed,
 * 130 stopped with Ctrl-C at the token prompt (128 and the interrupt signal's number, as shells give).
 */
export const EXIT = { clean: 0, found: 1, refused: 2, failed: 3, stopped: 130 } as const;

const RANK: Readonly<Record<Severity, number>> = { low: 1, medium: 2, high: 3, critical: 4 };

/** Whether a finished review's findings make it exit 1. */
export function exitFor(severities: readonly Severity[], failOn: FailOn): number {
	if (failOn === "never") {
		return EXIT.clean;
	}
	const bar = RANK[failOn];
	return severities.some((severity) => RANK[severity] >= bar) ? EXIT.found : EXIT.clean;
}

const INDENT = "        ";
const WIDTH = 100;

/** Wraps one paragraph's words at 100 columns, each line indented 8. */
function wrapped(text: string): string[] {
	const out: string[] = [];
	for (const line of text.split("\n")) {
		if (line.trim() === "") {
			out.push("");
			continue;
		}
		let current = "";
		for (const word of line.split(" ")) {
			if (current === "") {
				current = word;
			} else if (INDENT.length + current.length + 1 + word.length <= WIDTH) {
				current = `${current} ${word}`;
			} else {
				out.push(INDENT + current);
				current = word;
			}
		}
		out.push(INDENT + current);
	}
	return out;
}

/** One finding as text: severity and place, then title and words, each indented 8. */
function block(severity: Severity, place: string, title: string, body: string): string {
	const head = `${severity.padEnd(INDENT.length - 1)} ${place}`;
	const lines = [head, ...wrapped(title), ...(body.trim() === "" ? [] : wrapped(body))];
	return lines.join("\n");
}

function inOrder<T extends { readonly severity: Severity }>(findings: readonly T[]): T[] {
	return [...findings].sort((a, b) => RANK[b.severity] - RANK[a.severity]);
}

function countLine(count: number): string {
	if (count === 0) {
		return "No findings.";
	}
	return count === 1 ? "1 finding." : `${count} findings.`;
}

function files(count: number): string {
	return count === 1 ? "1 file" : `${count} files`;
}

/** A finished local review as text. */
export function reviewText(
	review: Extract<LocalReview, { status: "done" }>,
	where: {
		readonly branch: string;
		readonly base: string;
		readonly baseSha: string;
		readonly commitSha?: string;
	},
): string {
	const head =
		where.commitSha !== undefined
			? where.commitSha === where.baseSha
				? `Sensor reviewed ${files(review.files_reviewed)} in commit ${where.commitSha.slice(0, 7)}.`
				: `Sensor reviewed ${files(review.files_reviewed)} in commit ${where.commitSha.slice(0, 7)} against ${where.baseSha.slice(0, 7)}.`
			: `Sensor reviewed ${files(review.files_reviewed)} on ${where.branch} against ${where.base} (${where.baseSha.slice(0, 7)}).`;
	const blocks = inOrder(review.findings).map((finding) =>
		block(
			finding.severity,
			finding.line === null ? finding.file : `${finding.file}:${finding.line}`,
			finding.title,
			finding.body,
		),
	);
	const notRead =
		review.files_not_read.length === 0 ? "" : ` Not read: ${review.files_not_read.join(", ")}`;
	return `${[head, ...blocks, countLine(review.findings.length) + notRead].join("\n\n")}\n`;
}

/** One-line summary of a completed local review, used in `stream-json` result events. */
export function reviewDoneSummary(review: Extract<LocalReview, { status: "done" }>): string {
	return `Sensor reviewed ${files(review.files_reviewed)}. ${countLine(review.findings.length)}`;
}

/** Public mode label emitted on `stream-json` start events. */
export type StreamMode = "working" | "staged" | "committed" | "commit";

export function streamModeFor(scope: ReviewScope): StreamMode {
	return scope === "all" ? "working" : scope;
}

export type StreamStartEvent = {
	readonly type: "start";
	readonly schema_version: 1;
	readonly mode: StreamMode;
	readonly commit?: string;
	readonly files: number;
	readonly added_lines: number;
	readonly removed_lines: number;
};

export type StreamStatusEvent = {
	readonly type: "status";
	readonly review_id: string;
	readonly status: "queued" | "running";
};

export type StreamFindingEvent = {
	readonly type: "finding";
	readonly review_id: string;
	readonly finding: {
		readonly id: string;
		readonly severity: Severity;
		readonly file: string;
		readonly line: number | null;
		readonly title: string;
		readonly body: string;
		readonly suggested_fix: string | null;
		readonly replacement?: LocalFindingReplacement;
	};
};

export type StreamResultEvent = {
	readonly type: "result";
	readonly schema_version: 1;
	readonly review_id: string;
	readonly status: "done" | "failed" | "refused";
	readonly summary: string;
	readonly findings_count: number;
	readonly exit_code: number;
};

export type StreamEvent =
	| StreamStartEvent
	| StreamStatusEvent
	| StreamFindingEvent
	| StreamResultEvent;

function serializeLocalFinding(finding: LocalFinding): StreamFindingEvent["finding"] {
	return {
		id: finding.id,
		severity: finding.severity,
		file: finding.file,
		line: finding.line,
		title: finding.title,
		body: finding.body,
		suggested_fix: finding.suggested_fix,
		...(finding.replacement !== undefined ? { replacement: finding.replacement } : {}),
	};
}

/** Formats one NDJSON line for `--output-format stream-json`. */
export function formatStreamEvent(event: StreamEvent): string {
	return `${JSON.stringify(event)}\n`;
}

export function streamStartLine(input: {
	readonly mode: StreamMode;
	readonly commit?: string;
	readonly files: number;
	readonly addedLines: number;
	readonly removedLines: number;
}): string {
	return formatStreamEvent({
		type: "start",
		schema_version: 1,
		mode: input.mode,
		...(input.commit !== undefined ? { commit: input.commit } : {}),
		files: input.files,
		added_lines: input.addedLines,
		removed_lines: input.removedLines,
	});
}

export function streamStatusLine(reviewId: string, status: "queued" | "running"): string {
	return formatStreamEvent({
		type: "status",
		review_id: reviewId,
		status,
	});
}

export function streamFindingLine(reviewId: string, finding: LocalFinding): string {
	return formatStreamEvent({
		type: "finding",
		review_id: reviewId,
		finding: serializeLocalFinding(finding),
	});
}

export function streamResultLine(input: {
	readonly reviewId: string;
	readonly status: "done" | "failed" | "refused";
	readonly summary: string;
	readonly findingsCount: number;
	readonly exitCode: number;
}): string {
	return formatStreamEvent({
		type: "result",
		schema_version: 1,
		review_id: input.reviewId,
		status: input.status,
		summary: input.summary,
		findings_count: input.findingsCount,
		exit_code: input.exitCode,
	});
}

/** A finished local review as the one JSON object `--json` prints. */
export function reviewJson(review: Extract<LocalReview, { status: "done" }>): string {
	return `${JSON.stringify(
		{
			schema_version: 1,
			id: review.id,
			repository: review.repository,
			branch: review.branch,
			base_sha: review.base_sha,
			mode: review.mode,
			files_reviewed: review.files_reviewed,
			files_not_read: review.files_not_read,
			findings: review.findings.map(serializeLocalFinding),
		},
		null,
		2,
	)}\n`;
}

/** A pull request's findings as text, handled ones marked with their state. */
export function findingsText(findings: readonly PullFinding[]): string {
	const blocks = inOrder(findings).map((finding) => {
		const place = finding.line === null ? finding.path : `${finding.path}:${finding.line}`;
		const marked = finding.state === "open" ? place : `${place} (${finding.state})`;
		return block(finding.severity, marked, finding.title, finding.summary);
	});
	return `${[...blocks, countLine(findings.length)].join("\n\n")}\n`;
}

/** A pull request's findings as one JSON object. */
export function findingsJson(
	repository: string,
	pr: number,
	findings: readonly PullFinding[],
): string {
	return `${JSON.stringify(
		{
			schema_version: 1,
			repository,
			pr,
			findings: findings.map((finding) => ({
				id: finding.id,
				severity: finding.severity,
				state: finding.state,
				file: finding.path,
				line: finding.line,
				title: finding.title,
				body: finding.summary,
			})),
		},
		null,
		2,
	)}\n`;
}

/** Exit code for a completed `sensor fix` or `sensor review --auto-fix` run. */
export function exitCodeForAutofix(result: RunAutofixResult): number {
	switch (result.status) {
		case "clean":
			return EXIT.clean;
		case "no_fixable_findings":
		case "stalled":
		case "check_failed":
		case "max_rounds_reached":
			return EXIT.found;
		case "review_failed":
		case "write_failed":
		case "git_failed":
			return EXIT.failed;
	}
}

function roundsText(count: number): string {
	return count === 1 ? "1 round" : `${count} rounds`;
}

function autofixHeadline(result: RunAutofixResult): string {
	switch (result.status) {
		case "clean":
			return result.modifiedFiles.length === 0
				? `Sensor autofix is clean after ${roundsText(result.roundsExecuted)} (no changes needed).`
				: `Sensor autofix is clean after ${roundsText(result.roundsExecuted)} (${files(result.modifiedFiles.length)} updated).`;
		case "no_fixable_findings":
			return `Sensor autofix stopped after ${roundsText(result.roundsExecuted)}: remaining blocking findings have no verifiable patch.`;
		case "stalled":
			return `Sensor autofix stopped after ${roundsText(result.roundsExecuted)}: repeated repository state detected.`;
		case "check_failed":
			return result.rolledBack
				? `Sensor autofix stopped after ${roundsText(result.roundsExecuted)}: verification check failed and edits were rolled back.`
				: `Sensor autofix stopped after ${roundsText(result.roundsExecuted)}: verification check failed.`;
		case "max_rounds_reached":
			return `Sensor autofix reached the maximum of ${roundsText(result.maxRounds)} with blocking findings remaining.`;
		case "review_failed":
			return `Sensor autofix failed during review after ${roundsText(result.roundsExecuted)}.`;
		case "write_failed":
			return result.rolledBack
				? "Sensor autofix failed while writing patched files (edits were rolled back)."
				: "Sensor autofix failed while writing patched files.";
		case "git_failed":
			return result.modifiedFiles.length === 0
				? "Sensor autofix stopped before patching: git commit or push failed validation."
				: "Sensor autofix finished patching, but git commit or push failed.";
	}
}

/** A finished autofix run formatted as plain text for terminal or CI output. */
export function formatAutofixResult(result: RunAutofixResult): string {
	const sections: string[] = [autofixHeadline(result)];
	const details: string[] = [];

	if (result.modifiedFiles.length > 0) {
		details.push(`Modified files: ${result.modifiedFiles.join(", ")}`);
	}
	if (result.git !== undefined) {
		if (result.git.committed && result.git.pushed) {
			details.push(
				`Git: committed and pushed to ${result.git.remote ?? "origin"}/${result.git.branch}.`,
			);
		} else if (result.git.committed) {
			details.push(`Git: committed on ${result.git.branch}.`);
		} else if (result.git.error !== undefined && result.git.error !== "") {
			details.push(`Git error: ${result.git.error}`);
		}
	}
	if (result.reason !== undefined && result.reason.trim() !== "") {
		details.push(`Reason: ${result.reason.trim()}`);
	}
	if (result.status === "check_failed") {
		const lastRound = result.rounds[result.rounds.length - 1];
		const output = lastRound?.checkResult?.output.trim() ?? "";
		if (output !== "") {
			details.push(`Check output:\n${output}`);
		}
	}
	if (details.length > 0) {
		sections.push(details.join("\n"));
	}

	if (result.remainingBlockingFindings.length > 0) {
		const blocks = inOrder(result.remainingBlockingFindings).map((finding) =>
			block(
				finding.severity,
				finding.line === null ? finding.file : `${finding.file}:${finding.line}`,
				finding.title,
				finding.body,
			),
		);
		sections.push(...blocks);
		sections.push(
			`Remaining blocking findings (${result.failOn} and above): ${result.remainingBlockingFindings.length}.`,
		);
	}

	return `${sections.join("\n\n")}\n`;
}
