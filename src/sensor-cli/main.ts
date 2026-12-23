/**
 * `sensor`, the command-line tool: reviews a developer's changes before they
 * push, and shows Sensor's findings on a pull request. This file is the edge:
 * it reads the command line, the environment and the saved token, runs git,
 * calls Sensor's API, writes to the terminal and gives the exit code.
 * Everything outside the process goes through `CliIo`, so tests pass fakes;
 * the real one is at the bottom.
 *
 * The token is never printed: every line written passes through `redact`,
 * which hides the token in use and anything shaped like one.
 */

import { spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	type Stats,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type Answer,
	type FetchLike,
	getLocalReview,
	getMe,
	type LocalReview,
	listFindings,
	type Me,
	startLocalReview,
} from "./api.ts";
import {
	type AutofixCommandOptions,
	type Command,
	parseArgs,
	type ReviewBaseCommand,
	type ReviewScope,
} from "./args.ts";
import {
	type AutofixCheckContext,
	type AutofixCheckResult,
	type AutofixFileIo,
	type AutofixReviewResult,
	createDiskAutofixIo,
	renderGithubAutofixWorkflow,
	runAutofixUntilClean,
} from "./autofix.ts";
import {
	configPath,
	type Env,
	envAddress,
	isTokenShaped,
	readSaved,
	resolveAddress,
	resolveSignIn,
	type Saved,
	savedText,
} from "./config.ts";
import {
	blobText,
	commitBlobText,
	commitDiff,
	commitParent,
	currentBranch,
	defaultBase,
	findRepo,
	GitCommandError,
	mergeBase,
	originUrl,
	type Repo,
	type RunGit,
	repositoryFromRemote,
	resolveCommit,
	scopeDiff,
	untrackedDiff,
	untrackedFiles,
} from "./git.ts";
import {
	bodyWithinLimit,
	buildBody,
	chooseEntries,
	contentSources,
	contentsLimit,
	type DiffEntry,
	DiffEntryError,
	diffLimit,
	type FileSent,
	isSecretFile,
	LIMITS,
	type LineStats,
	lineStatsOf,
	type Size,
	sizeOf,
	sizeWithinLimits,
	splitDiff,
} from "./payload.ts";
import {
	EXIT,
	exitCodeForAutofix,
	exitFor,
	findingsJson,
	findingsText,
	formatAutofixResult,
	HELP,
	reviewDoneSummary,
	reviewJson,
	reviewText,
	streamFindingLine,
	streamModeFor,
	streamResultLine,
	streamStartLine,
	streamStatusLine,
	VERSION,
} from "./print.ts";

/**
 * A file in the working tree as `sensor review` finds it, read without ever
 * following a symlink: a symlink gives the path it points to, never the text
 * of the file there. A folder, or a file whose real place is outside the
 * repository, is never read.
 */
export type WorkingFile =
	| { readonly kind: "file"; readonly text: string }
	| { readonly kind: "symlink"; readonly target: string }
	| { readonly kind: "missing" }
	| { readonly kind: "not a file" }
	| { readonly kind: "outside the repository" };

/** What the hidden token prompt read: a line, or Ctrl-C. */
export type SecretLine =
	| { readonly kind: "line"; readonly text: string }
	| { readonly kind: "stopped" };

/** Everything `sensor` needs from outside the process. */
export type CliIo = {
	readonly runGit: RunGit;
	/** A file's text, or null when there is no such file. Only for sensor's own saved token. */
	readonly readFile: (path: string) => Promise<string | null>;
	/** A file of the repository at `root`, by its path from the root, as `WorkingFile` says. */
	readonly readWorkingFile: (root: string, path: string) => Promise<WorkingFile>;
	/** Writes a file with this mode, making its folder (mode 0700) when needed. */
	readonly writeFile: (path: string, text: string, mode: number) => Promise<void>;
	/** Deletes a file. False when there was none. */
	readonly deleteFile: (path: string) => Promise<boolean>;
	readonly env: Env;
	readonly fetch: FetchLike;
	readonly sleep: (ms: number) => Promise<void>;
	readonly nowMs: () => number;
	readonly stdout: (text: string) => void;
	readonly stderr: (text: string) => void;
	/** Whether standard error is a terminal. */
	readonly isTty: boolean;
	/** Asks on standard error and reads one line without showing it, or "stopped" on Ctrl-C. */
	readonly readSecretLine: (prompt: string) => Promise<SecretLine>;
	/** All of standard input. */
	readonly readStdin: () => Promise<string>;
	readonly randomBytes: (count: number) => Uint8Array;
	/** File system IO for autofix patching and rollback; defaults to atomic disk IO. */
	readonly fileIo?: AutofixFileIo | undefined;
	/** Bounded timeout in milliseconds for `--check` subprocess execution (default 300000). */
	readonly checkTimeoutMs?: number | undefined;
	/** Runs `--check <command>` in `rootDir`; defaults to a shell subprocess. */
	readonly runCheck?:
		| ((rootDir: string, command: string, ctx: AutofixCheckContext) => Promise<AutofixCheckResult>)
		| undefined;
};

/** Every sentence `sensor` writes that is not help text. */
export const WORDS = {
	signInFirst: "Sign in first: sensor login.",
	pasteToken: "Paste your token:",
	notAToken: "That is not a Sensor token.",
	badEnvToken: "SENSOR_API_TOKEN is not a Sensor token.",
	unreadable: (path: string) => `Could not read ${path}. Run sensor login again.`,
	noHome: "Set HOME or XDG_CONFIG_HOME so sensor can save your token.",
	badEnvAddress: "SENSOR_API_URL is not an address sensor can use.",
	signedIn: (account: string) => `Signed in to ${account}.`,
	token: (name: string) => `Token: ${name}`,
	scopes: (scopes: readonly string[]) => `Scopes: ${scopes.join(", ")}`,
	signedOut: "Signed out.",
	noSavedToken: "There was no saved token.",
	envTokenStillSet: "SENSOR_API_TOKEN is still set, so sensor still signs in with it.",
	notGitHub: "This folder's origin is not on GitHub. Use --repo owner/name.",
	notARepository: "This folder is not a git repository.",
	noBase: "Could not find the branch to compare against. Use --base <branch>.",
	noMergeBase: (base: string) => `Could not compare this branch with ${base}. Use --base <branch>.`,
	unknownCommit: (ref: string) => `Could not find commit ${ref}.`,
	gitFailed: "git stopped with an error. Try again.",
	diffUnreadable: "Could not read git's diff.",
	nothing: (base: string) => `Nothing to review against ${base}.`,
	nothingCommit: (sha: string) => `Nothing to review in commit ${sha.slice(0, 7)}.`,
	notSent: (paths: readonly string[]) => `Not sent: ${paths.join(", ")}`,
	reviewing: "Reviewing...",
	unreachable: "Could not reach Sensor. Try again.",
	/** The last sentence only when `SENSOR_API_URL` names the address in use. */
	redirected: (fromEnv: boolean) =>
		`Sensor's address sent sensor to another address, so it stopped.${fromEnv ? " Check SENSOR_API_URL." : ""}`,
	mergeConflict:
		"This branch is in the middle of a merge with conflicts. Finish the merge, then review again.",
	badAnswer: "Sensor could not answer. Try again.",
	tooLong: "The review took too long. Try again.",
	couldNotFinish: "The review could not finish. Try again.",
	unauthorized: "The token is missing, wrong, revoked or expired.",
	installationInactive: "Sensor is not active on this account.",
	rateLimited: "Too many requests. Try again in a minute.",
	notFound: "Not found.",
	notInstalled: (repository: string) =>
		`Sensor is not installed on ${repository}. Install it, then try again.`,
	baseNotPushed: (sha: string) =>
		`Your base commit ${sha.slice(0, 7)} is not on GitHub. Push it, or pick another base.`,
	tooLarge: (size: Size) =>
		`This change is too large to review here: ${size.files.toLocaleString("en-US")} files and ${size.lines.toLocaleString("en-US")} lines. The most is 100 files and 5,000 lines.`,
	tooManyFiles: (files: number) =>
		`This change is too large to review here: ${files.toLocaleString("en-US")} files. The most is 100 files and 5,000 lines.`,
	diffTooLarge: "This change is too large to review here: its diff is over 1 MB. The most is 1 MB.",
	fileTooLarge: (path: string) =>
		`This change is too large to review here: ${path} is over 256 KB. The most is 256 KB a file.`,
	contentsTooLarge:
		"This change is too large to review here: its files come to over 1.5 MB. The most is 1.5 MB in all.",
	bodyTooLarge:
		"This change is too large to review here: it comes to over 2 MB to send. The most is 2 MB.",
	notAFile: (path: string) => `${path} is not a file in this repository, so it was not sent.`,
	filesDoNotMatch: "The files sent do not match the diff.",
	badDiff: "The diff could not be read.",
	notAvailable: "Reviews from the command line are not turned on yet.",
	dayLimit: "Your team has used today's reviews from the command line. Try again tomorrow.",
	busy: "Two reviews are already running for your team. Try again in a minute.",
	needsPlan: "Reviews from the command line need a current Sensor plan.",
	planUsedUp: "Your team's plan has no reviews left this month.",
	reviewsOff: "Reviews are turned off for this repository.",
	githubUnavailable: "Sensor could not read this repository from GitHub.",
	unexpected: (name: string) => `sensor stopped on an error it did not expect (${name}).`,
} as const;

const POLL_MS = 3_000;
const TOKEN_LIKE = /sns_live_[0-9A-Za-z]*/g;

/** Secrets shorter than this are never printed anyway, and hiding them would garble other words. */
const SHORTEST_SECRET = 8;

/**
 * Hides a token in text: the one in use, its hex part alone, anything else
 * the user typed as a token, and anything shaped like one.
 */
export function redact(text: string, secrets: ReadonlySet<string>): string {
	let out = text;
	for (const secret of secrets) {
		const parts = secret.startsWith("sns_live_")
			? [secret, secret.slice("sns_live_".length)]
			: [secret];
		for (const part of parts) {
			if (part.length >= SHORTEST_SECRET) {
				out = out.split(part).join("[hidden]");
			}
		}
	}
	return out.replace(TOKEN_LIKE, "[hidden]");
}

/** The terminal as `sensor` writes to it: every line redacted. */
type Terminal = {
	readonly out: (text: string) => void;
	readonly err: (text: string) => void;
	readonly secrets: Set<string>;
};

/** Context for local-review error messages: the repository, base SHA, and diff size. */
type ReviewPlace = { readonly repository: string; readonly baseSha: string; readonly size: Size };

/** The words and exit code for an answer that was not ok. */
function failure(
	answer: Exclude<Answer<unknown>, { kind: "ok" }>,
	place: ReviewPlace | null,
	env: Env,
): { readonly code: number; readonly words: string } {
	switch (answer.kind) {
		case "unreachable":
			return { code: EXIT.failed, words: WORDS.unreachable };
		case "unreadable":
			return { code: EXIT.failed, words: WORDS.badAnswer };
		case "redirected":
			return { code: EXIT.failed, words: WORDS.redirected(envAddress(env) !== null) };
		case "refused":
			break;
	}
	const refused = (words: string) => ({ code: EXIT.refused, words });
	const fallback =
		answer.status >= 500
			? { code: EXIT.failed, words: WORDS.badAnswer }
			: refused(answer.message === "" ? WORDS.badAnswer : answer.message);
	switch (answer.code) {
		case null:
			return fallback;
		case "unauthorized":
			return refused(WORDS.unauthorized);
		case "installation_inactive":
			return refused(WORDS.installationInactive);
		case "rate_limited":
			return refused(WORDS.rateLimited);
		case "not_found":
			return refused(WORDS.notFound);
		case "forbidden_scope":
			// The server's own sentence names the scope that is missing, at the start and while waiting.
			return fallback;
		case "not_installed":
			return place === null ? fallback : refused(WORDS.notInstalled(place.repository));
		case "base_not_pushed":
			return place === null ? fallback : refused(WORDS.baseNotPushed(place.baseSha));
		case "too_large":
			// Our numbered words only when the files or lines are what is over; a
			// change over a limit in bytes gets the server's own words.
			return place === null || sizeWithinLimits(place.size)
				? fallback
				: refused(WORDS.tooLarge(place.size));
		case "files_do_not_match":
			return refused(WORDS.filesDoNotMatch);
		case "bad_diff":
			return refused(WORDS.badDiff);
		case "not_available":
			return refused(WORDS.notAvailable);
		case "day_limit":
			return refused(WORDS.dayLimit);
		case "busy":
			return refused(WORDS.busy);
		case "plan_does_not_allow":
			return refused(WORDS.needsPlan);
		case "plan_used_up":
			return refused(WORDS.planUsedUp);
		case "reviews_off":
			return refused(WORDS.reviewsOff);
		case "github_unavailable":
			return place === null ? fallback : { code: EXIT.failed, words: WORDS.githubUnavailable };
		case "not_queued":
			return { code: EXIT.failed, words: WORDS.couldNotFinish };
		case "invalid_request":
		case "method_not_allowed":
		case "pr_not_open":
		case "unsupported_media_type":
		case "not_set_up":
			return fallback;
	}
}

/**
 * The words for a review the server ended refused in its job, by the reason
 * code returned by the API: the same words as the request's own refusal for
 * that reason. A reason the tool does not know, or one with no words of its
 * own, says the review could not finish.
 */
function refusedWords(reason: string): string {
	switch (reason) {
		case "plan_used_up":
			return WORDS.planUsedUp;
		case "not_on_plan":
		case "plan_does_not_allow":
			return WORDS.needsPlan;
		case "day_limit":
			return WORDS.dayLimit;
		case "not_available":
			return WORDS.notAvailable;
		case "reviews_off":
			return WORDS.reviewsOff;
		default:
			return WORDS.couldNotFinish;
	}
}

function hex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The saved file, read through the edge. */
async function readSavedFile(io: CliIo, path: string | null): Promise<Saved> {
	return readSaved(path === null ? null : await io.readFile(path));
}

/** The token and address a signed-in command uses, or the words and exit code why not. */
async function signedIn(
	io: CliIo,
	term: Terminal,
): Promise<{ readonly token: string; readonly api: string } | number> {
	const path = configPath(io.env);
	const signIn = resolveSignIn(io.env, await readSavedFile(io, path));
	const stop = (words: string) => {
		term.err(`${words}\n`);
		return EXIT.refused;
	};
	switch (signIn.kind) {
		case "signed in":
			term.secrets.add(signIn.token);
			return { token: signIn.token, api: signIn.api };
		case "not signed in":
			return stop(WORDS.signInFirst);
		case "bad env token":
			return stop(WORDS.badEnvToken);
		case "unreadable":
			return stop(WORDS.unreadable(path ?? "the saved token"));
		case "bad env address":
			return stop(WORDS.badEnvAddress);
	}
}

function meLines(me: Me, withToken: boolean): string {
	const lines = [
		WORDS.signedIn(me.account),
		...(withToken ? [WORDS.token(me.tokenName)] : []),
		WORDS.scopes(me.scopes),
	];
	return `${lines.join("\n")}\n`;
}

async function login(io: CliIo, term: Terminal, fromStdin: boolean): Promise<number> {
	const path = configPath(io.env);
	if (path === null) {
		term.err(`${WORDS.noHome}\n`);
		return EXIT.refused;
	}
	let raw: string;
	if (fromStdin) {
		raw = (await io.readStdin()).split("\n")[0] ?? "";
	} else {
		const line = await io.readSecretLine(WORDS.pasteToken);
		switch (line.kind) {
			case "stopped":
				// Ctrl-C: the person chose to stop, so nothing more is said.
				return EXIT.stopped;
			case "line":
				raw = line.text;
				break;
		}
	}
	const token = raw.trim();
	term.secrets.add(token);
	if (!isTokenShaped(token)) {
		term.err(`${WORDS.notAToken}\n`);
		return EXIT.refused;
	}
	const address = resolveAddress(io.env, await readSavedFile(io, path));
	switch (address.kind) {
		case "address":
			break;
		case "bad env address":
			term.err(`${WORDS.badEnvAddress}\n`);
			return EXIT.refused;
	}
	const me = await getMe(io.fetch, address.api, token);
	if (me.kind !== "ok") {
		const { code, words } = failure(me, null, io.env);
		term.err(`${words}\n`);
		return code;
	}
	await io.writeFile(path, savedText(token, address.api), 0o600);
	term.out(meLines(me.value, false));
	return EXIT.clean;
}

async function logout(io: CliIo, term: Terminal): Promise<number> {
	const path = configPath(io.env);
	const deleted = path !== null && (await io.deleteFile(path));
	term.out(`${deleted ? WORDS.signedOut : WORDS.noSavedToken}\n`);
	const envToken = io.env["SENSOR_API_TOKEN"];
	if (envToken !== undefined && envToken !== "") {
		term.err(`${WORDS.envTokenStillSet}\n`);
	}
	return EXIT.clean;
}

async function whoami(io: CliIo, term: Terminal): Promise<number> {
	const session = await signedIn(io, term);
	if (typeof session === "number") {
		return session;
	}
	const me = await getMe(io.fetch, session.api, session.token);
	if (me.kind !== "ok") {
		const { code, words } = failure(me, null, io.env);
		term.err(`${words}\n`);
		return code;
	}
	term.out(meLines(me.value, true));
	return EXIT.clean;
}

/** Stops a command with words on standard error. */
class Stop extends Error {
	readonly code: number;

	constructor(code: number, words: string) {
		super(words);
		this.name = "Stop";
		this.code = code;
	}
}

async function openRepo(io: CliIo): Promise<Repo> {
	const repo = await findRepo(io.runGit);
	if (repo === null) {
		throw new Stop(EXIT.refused, WORDS.notARepository);
	}
	return repo;
}

async function repositoryOf(repo: Repo, named: string | null): Promise<string> {
	if (named !== null) {
		return named;
	}
	const url = await originUrl(repo);
	const repository = url === null ? null : repositoryFromRemote(url);
	if (repository === null) {
		throw new Stop(EXIT.refused, WORDS.notGitHub);
	}
	return repository;
}

/** One file's text from the working tree, never through a symlink. */
async function workingText(io: CliIo, repo: Repo, path: string): Promise<string> {
	const found = await io.readWorkingFile(repo.root, path);
	switch (found.kind) {
		case "file":
			return found.text;
		case "symlink":
			return found.target;
		case "missing":
			throw new Stop(EXIT.refused, WORDS.diffUnreadable);
		case "not a file":
		case "outside the repository":
			throw new Stop(EXIT.refused, WORDS.notAFile(path));
	}
}

/**
 * Every file the review sends, in diff order. Symlinks and submodules take
 * their content from the diff; every other file is read in the scope's way.
 */
async function contentsOf(
	io: CliIo,
	repo: Repo,
	scope: ReviewScope,
	commitSha: string | null,
	entries: readonly DiffEntry[],
): Promise<FileSent[]> {
	const files: FileSent[] = [];
	for (const source of contentSources(entries)) {
		switch (source.kind) {
			case "from diff":
				files.push(source.file);
				break;
			case "read":
				files.push({
					path: source.path,
					content:
						scope === "commit" && commitSha !== null
							? await commitBlobText(repo, commitSha, source.path)
							: scope === "all"
								? await workingText(io, repo, source.path)
								: await blobText(repo, scope === "staged" ? "staged" : "committed", source.path),
				});
				break;
		}
	}
	return files;
}

type ReviewContext = {
	readonly session: { readonly token: string; readonly api: string };
	readonly repo: Repo;
	readonly repository: string;
	readonly branch: string | null;
	readonly base: string;
	readonly defaultBase: string | null;
	readonly baseSha: string;
	readonly commitSha: string | null;
	readonly commitParentSha: string | null;
};

async function openReviewContext(
	io: CliIo,
	term: Terminal,
	command: {
		readonly repo: string | null;
		readonly base: string | null;
		readonly commitRef?: string | null;
		readonly resolveDefaultBase?: boolean;
	},
): Promise<ReviewContext | number> {
	const session = await signedIn(io, term);
	if (typeof session === "number") {
		return session;
	}
	const repo = await openRepo(io);
	const repository = await repositoryOf(repo, command.repo);
	const branch = await currentBranch(repo);
	if (command.commitRef !== undefined && command.commitRef !== null) {
		const commitSha = await resolveCommit(repo, command.commitRef);
		if (commitSha === null) {
			throw new Stop(EXIT.refused, WORDS.unknownCommit(command.commitRef));
		}
		const commitParentSha = await commitParent(repo, commitSha);
		const baseSha = commitParentSha ?? commitSha;
		return {
			session,
			repo,
			repository,
			branch,
			base: baseSha,
			defaultBase: null,
			baseSha,
			commitSha,
			commitParentSha,
		};
	}
	const detectedDefaultBase =
		command.base === null || command.resolveDefaultBase === true ? await defaultBase(repo) : null;
	const base = command.base ?? detectedDefaultBase;
	if (base === null) {
		throw new Stop(EXIT.refused, WORDS.noBase);
	}
	if (base.startsWith("-")) {
		throw new Stop(EXIT.refused, WORDS.noMergeBase(base));
	}
	const baseSha = await mergeBase(repo, base);
	if (baseSha === null) {
		throw new Stop(EXIT.refused, WORDS.noMergeBase(base));
	}
	return {
		session,
		repo,
		repository,
		branch,
		base,
		defaultBase: detectedDefaultBase,
		baseSha,
		commitSha: null,
		commitParentSha: null,
	};
}

type GatheredReview =
	| { readonly kind: "nothing" }
	| {
			readonly kind: "ready";
			readonly body: ReturnType<typeof buildBody>;
			readonly place: ReviewPlace;
			readonly stats: LineStats;
	  };

async function gatherReviewPayload(
	io: CliIo,
	ctx: ReviewContext,
	options: {
		readonly scope: ReviewScope;
		readonly untracked: boolean;
		readonly prompt: string | null;
	},
	onNotSent: (paths: readonly string[]) => void,
): Promise<GatheredReview> {
	const scoped =
		options.scope === "commit" && ctx.commitSha !== null
			? await commitDiff(ctx.repo, ctx.commitSha, ctx.commitParentSha)
			: await scopeDiff(
					ctx.repo,
					options.scope === "commit" ? "committed" : options.scope,
					ctx.baseSha,
				);
	// During a merge with conflicts git writes "* Unmerged path <path>" in the diff, and the file has
	// no one text to send.
	if (/^\* Unmerged path /m.test(scoped)) {
		throw new Stop(EXIT.refused, WORDS.mergeConflict);
	}
	let entries: DiffEntry[] = splitDiff(scoped);
	const notSentUntracked: string[] = [];
	if (options.untracked) {
		const untracked = await untrackedFiles(ctx.repo);
		const toDiff = untracked.filter((path) => !isSecretFile(path));
		notSentUntracked.push(...untracked.filter(isSecretFile));
		// Counted before any is diffed: thousands of untracked files would
		// otherwise run thousands of git commands only to be refused.
		const files = chooseEntries(entries).entries.length + toDiff.length;
		if (files > LIMITS.files) {
			throw new Stop(EXIT.refused, WORDS.tooManyFiles(files));
		}
		for (const path of toDiff) {
			const untrackedEntry = await untrackedDiff(ctx.repo, path);
			switch (untrackedEntry.kind) {
				case "diff":
					entries = [...entries, ...splitDiff(untrackedEntry.text)];
					break;
				case "not read":
					notSentUntracked.push(path);
					break;
			}
		}
	}
	const chosen = chooseEntries(entries);
	const notSent = [...chosen.notSent, ...notSentUntracked];
	if (notSent.length > 0) {
		onNotSent(notSent);
	}
	if (chosen.entries.length === 0) {
		return { kind: "nothing" };
	}
	const checked = diffLimit(chosen.entries);
	switch (checked.kind) {
		case "within":
			break;
		case "files or lines":
			throw new Stop(EXIT.refused, WORDS.tooLarge(checked.size));
		case "diff bytes":
			throw new Stop(EXIT.refused, WORDS.diffTooLarge);
	}
	const size = sizeOf(chosen.entries);
	const stats = lineStatsOf(chosen.entries);
	const files = await contentsOf(io, ctx.repo, options.scope, ctx.commitSha, chosen.entries);
	const contents = contentsLimit(files);
	switch (contents.kind) {
		case "within":
			break;
		case "file bytes":
			throw new Stop(EXIT.refused, WORDS.fileTooLarge(contents.path));
		case "content bytes":
			throw new Stop(EXIT.refused, WORDS.contentsTooLarge);
	}
	const body = buildBody({
		repository: ctx.repository,
		baseSha: ctx.baseSha,
		branch: ctx.branch,
		entries: chosen.entries,
		files,
		prompt: options.prompt,
	});
	if (!bodyWithinLimit(body)) {
		throw new Stop(EXIT.refused, WORDS.bodyTooLarge);
	}
	return {
		kind: "ready",
		body,
		place: { repository: ctx.repository, baseSha: ctx.baseSha, size },
		stats,
	};
}

type SubmitAndWaitOptions = {
	readonly suppressTtyStatus?: boolean;
	readonly onReviewId?: (reviewId: string) => void;
	readonly onStatus?: (reviewId: string, status: "queued" | "running") => void;
};

async function submitAndWaitReview(
	io: CliIo,
	term: Terminal,
	ctx: ReviewContext,
	body: ReturnType<typeof buildBody>,
	place: ReviewPlace,
	timeoutS: number,
	options?: SubmitAndWaitOptions,
): Promise<Extract<LocalReview, { status: "done" }>> {
	const started = await startLocalReview(
		io.fetch,
		ctx.session.api,
		ctx.session.token,
		hex(io.randomBytes(16)),
		body,
	);
	if (started.kind !== "ok") {
		const { code, words } = failure(started, place, io.env);
		throw new Stop(code, words);
	}
	const reviewId = started.value.id;
	options?.onReviewId?.(reviewId);
	let lastStatus: "queued" | "running" | null = null;
	if (started.value.status === "queued" || started.value.status === "running") {
		lastStatus = started.value.status;
		options?.onStatus?.(reviewId, started.value.status);
	}
	if (io.isTty && options?.suppressTtyStatus !== true) {
		term.err(`${WORDS.reviewing}\n`);
	}
	const deadline = io.nowMs() + timeoutS * 1000;
	let lastUnreachable = false;
	for (;;) {
		const answer: Answer<LocalReview> = await getLocalReview(
			io.fetch,
			ctx.session.api,
			ctx.session.token,
			reviewId,
		);
		lastUnreachable = answer.kind === "unreachable";
		if (answer.kind === "ok") {
			const result = answer.value;
			switch (result.status) {
				case "done":
					return result;
				case "refused":
					throw new Stop(EXIT.refused, refusedWords(result.reason));
				case "failed":
					throw new Stop(EXIT.failed, WORDS.couldNotFinish);
				case "queued":
				case "running":
					if (result.status !== lastStatus) {
						lastStatus = result.status;
						options?.onStatus?.(reviewId, result.status);
					}
					break;
			}
		} else if (answer.kind !== "unreachable") {
			const { code, words } = failure(answer, place, io.env);
			throw new Stop(code, words);
		}
		const left = deadline - io.nowMs();
		if (left <= 0) {
			throw new Stop(EXIT.failed, lastUnreachable ? WORDS.unreachable : WORDS.tooLong);
		}
		await io.sleep(Math.min(POLL_MS, left));
	}
}

async function review(
	io: CliIo,
	term: Terminal,
	command: Extract<Command, { kind: "review" }>,
): Promise<number> {
	const ctx = await openReviewContext(io, term, command);
	if (typeof ctx === "number") {
		return ctx;
	}
	const gathered = await gatherReviewPayload(io, ctx, command, (notSent) => {
		term.err(`${WORDS.notSent(notSent)}\n`);
	});
	const isStreamJson = command.outputFormat === "stream-json";
	const streamMode = streamModeFor(command.scope);
	if (gathered.kind === "nothing") {
		const nothingSentence =
			ctx.commitSha !== null ? WORDS.nothingCommit(ctx.commitSha) : WORDS.nothing(ctx.base);
		if (isStreamJson) {
			term.out(
				streamStartLine({
					mode: streamMode,
					...(ctx.commitSha !== null ? { commit: ctx.commitSha } : {}),
					files: 0,
					addedLines: 0,
					removedLines: 0,
				}),
			);
			term.out(
				streamResultLine({
					reviewId: "",
					status: "done",
					summary: nothingSentence,
					findingsCount: 0,
					exitCode: EXIT.clean,
				}),
			);
			return EXIT.clean;
		}
		const words = `${nothingSentence}\n`;
		if (command.json) {
			term.err(words);
		} else {
			term.out(words);
		}
		return EXIT.clean;
	}
	if (isStreamJson) {
		term.out(
			streamStartLine({
				mode: streamMode,
				...(ctx.commitSha !== null ? { commit: ctx.commitSha } : {}),
				files: gathered.stats.files,
				addedLines: gathered.stats.addedLines,
				removedLines: gathered.stats.removedLines,
			}),
		);
		let reviewId = "";
		try {
			const done = await submitAndWaitReview(
				io,
				term,
				ctx,
				gathered.body,
				gathered.place,
				command.timeoutS,
				{
					suppressTtyStatus: true,
					onReviewId: (id) => {
						reviewId = id;
					},
					onStatus: (id, status) => {
						term.out(streamStatusLine(id, status));
					},
				},
			);
			for (const finding of done.findings) {
				term.out(streamFindingLine(done.id, finding));
			}
			const exitCode = exitFor(
				done.findings.map((finding) => finding.severity),
				command.failOn,
			);
			term.out(
				streamResultLine({
					reviewId: done.id,
					status: "done",
					summary: reviewDoneSummary(done),
					findingsCount: done.findings.length,
					exitCode,
				}),
			);
			return exitCode;
		} catch (error) {
			if (error instanceof Stop) {
				term.out(
					streamResultLine({
						reviewId,
						status: error.code === EXIT.refused ? "refused" : "failed",
						summary: error.message,
						findingsCount: 0,
						exitCode: error.code,
					}),
				);
				term.err(`${error.message}\n`);
				return error.code;
			}
			const summary = WORDS.unexpected(error instanceof Error ? error.name : typeof error);
			term.out(
				streamResultLine({
					reviewId,
					status: "failed",
					summary,
					findingsCount: 0,
					exitCode: EXIT.failed,
				}),
			);
			term.err(`${summary}\n`);
			return EXIT.failed;
		}
	}
	const done = await submitAndWaitReview(
		io,
		term,
		ctx,
		gathered.body,
		gathered.place,
		command.timeoutS,
	);
	term.out(
		command.json
			? reviewJson(done)
			: reviewText(done, {
					branch: ctx.branch ?? "HEAD",
					base: ctx.base,
					baseSha: ctx.baseSha,
					...(ctx.commitSha !== null ? { commitSha: ctx.commitSha } : {}),
				}),
	);
	return exitFor(
		done.findings.map((finding) => finding.severity),
		command.failOn,
	);
}

async function readCurrentDiff(
	repo: Repo,
	scope: Exclude<ReviewScope, "commit">,
	baseSha: string,
	includeUntracked: boolean,
): Promise<string> {
	const scoped = await scopeDiff(repo, scope, baseSha);
	if (!includeUntracked) {
		return scoped;
	}
	const parts: string[] = [scoped];
	const untracked = await untrackedFiles(repo);
	for (const path of untracked) {
		if (isSecretFile(path)) {
			continue;
		}
		const entry = await untrackedDiff(repo, path);
		if (entry.kind === "diff") {
			parts.push(entry.text);
		}
	}
	return parts.join("");
}

/** Default bounded timeout in milliseconds for `--check` verification commands (5 minutes). */
export const DEFAULT_CHECK_TIMEOUT_MS = 300_000;

function resolveCheckTimeoutMs(checkTimeoutMs?: number | undefined): number {
	if (checkTimeoutMs === undefined || !Number.isFinite(checkTimeoutMs) || checkTimeoutMs <= 0) {
		return DEFAULT_CHECK_TIMEOUT_MS;
	}
	return Math.max(1, Math.trunc(checkTimeoutMs));
}

/** Runs `--check <command>` in `rootDir` with a bounded timeout. */
export async function defaultRunCheck(
	rootDir: string,
	command: string,
	checkTimeoutMs: number = DEFAULT_CHECK_TIMEOUT_MS,
): Promise<AutofixCheckResult> {
	const timeoutMs = resolveCheckTimeoutMs(checkTimeoutMs);
	const result = spawnSync(command, {
		cwd: rootDir,
		shell: true,
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
		timeout: timeoutMs,
	});
	const stdout = result.stdout ?? "";
	const stderr = result.stderr ?? "";
	const combined = `${stdout}${stderr}`;
	if (result.error !== undefined) {
		const isTimeout = errorCode(result.error) === "ETIMEDOUT";
		const detail = isTimeout
			? `Verification check timed out after ${timeoutMs}ms.`
			: result.error.message;
		return {
			ok: false,
			exitCode: isTimeout ? 124 : 1,
			output: combined === "" ? detail : `${combined}\n${detail}`,
		};
	}
	const exitCode = result.status ?? 1;
	const signalNote =
		result.status === null && result.signal !== null
			? `Process terminated by signal ${result.signal}.`
			: "";
	const output =
		signalNote === "" ? combined : combined === "" ? signalNote : `${combined}\n${signalNote}`;
	return {
		ok: exitCode === 0,
		exitCode,
		output,
	};
}

type FixCommandInput = ReviewBaseCommand & AutofixCommandOptions;

async function fix(io: CliIo, term: Terminal, command: FixCommandInput): Promise<number> {
	if (command.printWorkflow) {
		try {
			const workflow = renderGithubAutofixWorkflow({
				maxRounds: command.maxRounds,
				failOn: command.failOn,
				...(command.check !== null ? { checkCommand: command.check } : {}),
			});
			term.out(workflow);
			return EXIT.clean;
		} catch (error) {
			throw new Stop(
				EXIT.refused,
				error instanceof Error ? error.message : "Could not render workflow.",
			);
		}
	}

	const ctx = await openReviewContext(io, term, {
		repo: command.repo,
		base: command.base,
		resolveDefaultBase: command.commit || command.push,
	});
	if (typeof ctx === "number") {
		return ctx;
	}

	const fileIo = io.fileIo ?? createDiskAutofixIo();
	const checkCommand = command.check;
	const protectedDefaultBranch =
		ctx.defaultBase ?? (ctx.base.startsWith("origin/") ? ctx.base : null);
	let lastNotSentKey = "";

	const result = await runAutofixUntilClean({
		rootDir: ctx.repo.root,
		fileIo,
		maxRounds: command.maxRounds,
		failOn: command.failOn,
		runGit: ctx.repo.run,
		commit: command.commit,
		push: command.push,
		defaultBranch: protectedDefaultBranch,
		allowDefaultBranch: command.allowDefaultBranch,
		getDiff: () =>
			readCurrentDiff(
				ctx.repo,
				command.scope === "commit" ? "all" : command.scope,
				ctx.baseSha,
				command.untracked,
			),
		...(checkCommand !== null
			? {
					checkCommand,
					runCheck: async (checkCtx: AutofixCheckContext) => {
						if (io.runCheck !== undefined) {
							return await io.runCheck(ctx.repo.root, checkCommand, checkCtx);
						}
						return await defaultRunCheck(ctx.repo.root, checkCommand, io.checkTimeoutMs);
					},
				}
			: {}),
		runReview: async (): Promise<AutofixReviewResult> => {
			try {
				const gathered = await gatherReviewPayload(io, ctx, command, (notSent) => {
					const key = notSent.join("\0");
					if (key !== lastNotSentKey) {
						lastNotSentKey = key;
						term.err(`${WORDS.notSent(notSent)}\n`);
					}
				});
				if (gathered.kind === "nothing") {
					return { ok: true, findings: [], diffText: "" };
				}
				const done = await submitAndWaitReview(
					io,
					term,
					ctx,
					gathered.body,
					gathered.place,
					command.timeoutS,
				);
				return {
					ok: true,
					findings: done.findings,
					diffText: gathered.body.diff,
				};
			} catch (error) {
				if (error instanceof Stop) {
					return { ok: false, reason: error.message };
				}
				if (error instanceof GitCommandError) {
					return {
						ok: false,
						reason: `${WORDS.gitFailed} ${error.result.stderr.trim()}`.trim(),
					};
				}
				if (error instanceof DiffEntryError) {
					return { ok: false, reason: WORDS.diffUnreadable };
				}
				return {
					ok: false,
					reason:
						error instanceof Error && error.message !== "" ? error.message : WORDS.couldNotFinish,
				};
			}
		},
	});

	term.out(command.json ? `${JSON.stringify(result, null, 2)}\n` : formatAutofixResult(result));
	return exitCodeForAutofix(result);
}

async function findings(
	io: CliIo,
	term: Terminal,
	command: Extract<Command, { kind: "findings" }>,
): Promise<number> {
	const session = await signedIn(io, term);
	if (typeof session === "number") {
		return session;
	}
	const repository =
		command.pr.kind === "link"
			? command.pr.repository
			: (command.repo ?? (await repositoryOf(await openRepo(io), null)));
	const pr = command.pr.number;
	const answer = await listFindings(io.fetch, session.api, session.token, {
		repository,
		pr,
		state: command.all ? "all" : "open",
	});
	if (answer.kind !== "ok") {
		const { code, words } = failure(answer, null, io.env);
		throw new Stop(code, words);
	}
	term.out(command.json ? findingsJson(repository, pr, answer.value) : findingsText(answer.value));
	return EXIT.clean;
}

async function run(io: CliIo, term: Terminal, command: Command): Promise<number> {
	switch (command.kind) {
		case "help":
			term.out(HELP);
			return EXIT.clean;
		case "version":
			term.out(`${VERSION}\n`);
			return EXIT.clean;
		case "usage error":
			term.err(`${command.message}\n`);
			return EXIT.refused;
		case "login":
			return await login(io, term, command.tokenFromStdin);
		case "logout":
			return await logout(io, term);
		case "whoami":
			return await whoami(io, term);
		case "review":
			return command.autoFix ? await fix(io, term, command) : await review(io, term, command);
		case "fix":
			return await fix(io, term, command);
		case "findings":
			return await findings(io, term, command);
	}
}

/** Runs `sensor` with `argv`, the words after its name, and returns the exit code. */
export async function main(argv: readonly string[], io: CliIo): Promise<number> {
	const secrets = new Set<string>();
	const term: Terminal = {
		out: (text) => io.stdout(redact(text, secrets)),
		err: (text) => io.stderr(redact(text, secrets)),
		secrets,
	};
	try {
		return await run(io, term, parseArgs(argv));
	} catch (error) {
		if (error instanceof Stop) {
			term.err(`${error.message}\n`);
			return error.code;
		}
		if (error instanceof GitCommandError) {
			term.err(`${WORDS.gitFailed}\n${error.result.stderr}`);
			return EXIT.failed;
		}
		if (error instanceof DiffEntryError) {
			term.err(`${WORDS.diffUnreadable}\n`);
			return EXIT.failed;
		}
		term.err(`${WORDS.unexpected(error instanceof Error ? error.name : typeof error)}\n`);
		return EXIT.failed;
	}
}

function errorCode(error: unknown): unknown {
	return error instanceof Error ? Reflect.get(error, "code") : undefined;
}

/**
 * Reads a file of the repository at `root` from disk without following a
 * symlink. The last part of the path is checked with lstat, then opened with
 * O_NOFOLLOW where the system has it; a file whose real path is outside the
 * repository (reached through a linked folder) is refused, and so is anything
 * that is not a plain file once opened.
 */
export function readWorkingFileFromDisk(root: string, path: string): WorkingFile {
	const full = join(root, path);
	let stats: Stats;
	try {
		stats = lstatSync(full);
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "ENOTDIR") {
			return { kind: "missing" };
		}
		throw error;
	}
	if (stats.isSymbolicLink()) {
		return { kind: "symlink", target: readlinkSync(full, "utf8") };
	}
	// A socket, a named pipe or a device is never opened: opening a socket fails, and a device can
	// block or never end.
	if (stats.isSocket() || stats.isFIFO() || stats.isCharacterDevice() || stats.isBlockDevice()) {
		return { kind: "not a file" };
	}
	const inside = relative(realpathSync(root), realpathSync(full));
	if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
		return { kind: "outside the repository" };
	}
	// O_NONBLOCK so a named pipe opens at once instead of waiting for a
	// writer; the check after opening then refuses it, a folder or a device,
	// and it holds for whatever is at the path when it is opened.
	let descriptor: number;
	try {
		descriptor = openSync(
			full,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		);
	} catch (error) {
		// A socket put at the path after it was looked at cannot be opened.
		const code = errorCode(error);
		if (code === "ENXIO" || code === "EOPNOTSUPP") {
			return { kind: "not a file" };
		}
		throw error;
	}
	try {
		if (!fstatSync(descriptor).isFile()) {
			return { kind: "not a file" };
		}
		return { kind: "file", text: readFileSync(descriptor, "utf8") };
	} finally {
		closeSync(descriptor);
	}
}

/**
 * Whether this module is the program node or bun was started with. Node 20
 * has no `import.meta.main`, so the started path is compared with this
 * module's own, both with links resolved (npm starts a `bin` through a link).
 * `realpath` gives null for a path that does not exist.
 */
export function isProgram(
	started: string | undefined,
	moduleUrl: string,
	realpath: (path: string) => string | null,
): boolean {
	if (started === undefined) {
		return false;
	}
	const startedReal = realpath(started);
	return startedReal !== null && startedReal === realpath(fileURLToPath(moduleUrl));
}

function realpathOrNull(path: string): string | null {
	try {
		return realpathSync(path);
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return null;
		}
		throw error;
	}
}

/** The real outside world, on Node 20 or bun. */
function realIo(): CliIo {
	return {
		runGit: async (args) => {
			const result = spawnSync("git", [...args], {
				encoding: "utf8",
				maxBuffer: 256 * 1024 * 1024,
			});
			if (result.error !== undefined) {
				throw result.error;
			}
			return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
		},
		readFile: async (path) => {
			try {
				return readFileSync(path, "utf8");
			} catch (error) {
				if (errorCode(error) === "ENOENT") {
					return null;
				}
				throw error;
			}
		},
		readWorkingFile: async (root, path) => readWorkingFileFromDisk(root, path),
		writeFile: async (path, text, mode) => {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			writeFileSync(path, text, { mode });
			chmodSync(path, mode);
		},
		deleteFile: async (path) => {
			try {
				unlinkSync(path);
				return true;
			} catch (error) {
				if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") {
					return false;
				}
				throw error;
			}
		},
		env: process.env,
		// Never follow a redirect: the token must reach only the address named.
		fetch: (url, init) => fetch(url, { ...init, redirect: "manual" }),
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		nowMs: () => Date.now(),
		stdout: (text) => {
			process.stdout.write(text);
		},
		stderr: (text) => {
			process.stderr.write(text);
		},
		isTty: process.stderr.isTTY === true,
		readSecretLine: (prompt) => readHiddenLine(prompt),
		readStdin: async () => {
			let text = "";
			for await (const chunk of process.stdin) {
				text += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
			}
			return text;
		},
		randomBytes: (count) => crypto.getRandomValues(new Uint8Array(count)),
		fileIo: createDiskAutofixIo(),
		checkTimeoutMs: DEFAULT_CHECK_TIMEOUT_MS,
		runCheck: (rootDir, command) => defaultRunCheck(rootDir, command, DEFAULT_CHECK_TIMEOUT_MS),
	};
}

/** Reads one line from a terminal without showing it; from a pipe, reads its first line. */
function readHiddenLine(prompt: string): Promise<SecretLine> {
	process.stderr.write(`${prompt} `);
	const stdin = process.stdin;
	if (stdin.isTTY !== true) {
		return realIo()
			.readStdin()
			.then((text): SecretLine => ({ kind: "line", text: text.split("\n")[0] ?? "" }));
	}
	return new Promise((resolve) => {
		let line = "";
		stdin.setRawMode(true);
		stdin.resume();
		stdin.setEncoding("utf8");
		const done = (finish: () => void) => {
			stdin.setRawMode(false);
			stdin.pause();
			stdin.removeListener("data", onData);
			process.stderr.write("\n");
			finish();
		};
		const onData = (chunk: string) => {
			for (const char of chunk) {
				if (char === "\r" || char === "\n") {
					done(() => resolve({ kind: "line", text: line }));
					return;
				}
				if (char === "\u0003") {
					done(() => resolve({ kind: "stopped" }));
					return;
				}
				line = char === "\u007f" || char === "\b" ? line.slice(0, -1) : line + char;
			}
		};
		stdin.on("data", onData);
	});
}

if (isProgram(process.argv[1], import.meta.url, realpathOrNull)) {
	process.exitCode = await main(process.argv.slice(2), realIo());
}
