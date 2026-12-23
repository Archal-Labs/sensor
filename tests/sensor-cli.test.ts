/**
 * Tests for `sensor`, the command-line tool in `src/sensor-cli/`, through
 * `main()` with a fake outside world: a fake git that answers only the
 * commands recorded from real git in `tests/fixtures/sensor-cli-*.json`, a
 * fake Sensor API matching the Sensor v1 API schema, a fake clock, files
 * and terminal. Nothing here runs git or reaches the network: the fakes throw
 * on anything they were not taught, and every test ends by checking nothing
 * unknown was asked and the token was never printed.
 */

import { describe, expect, onTestFinished, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FetchLike, getLocalReview } from "../src/sensor-cli/api.ts";
import { parseArgs } from "../src/sensor-cli/args.ts";
import {
	type AutofixCheckResult,
	type RunAutofixResult,
	renderGithubAutofixWorkflow,
} from "../src/sensor-cli/autofix.ts";
import {
	type CliIo,
	DEFAULT_CHECK_TIMEOUT_MS,
	defaultRunCheck,
	isProgram,
	main,
	readWorkingFileFromDisk,
} from "../src/sensor-cli/main.ts";
import { buildBody } from "../src/sensor-cli/payload.ts";
import { exitCodeForAutofix, formatAutofixResult } from "../src/sensor-cli/print.ts";

// ---------------------------------------------------------------------------
// Sensor v1 API response shapes used by the fake API in unit tests.
// ---------------------------------------------------------------------------

type JsonValue =
	| null
	| boolean
	| number
	| string
	| readonly JsonValue[]
	| { readonly [key: string]: JsonValue };
type Answer = { readonly status: number; readonly body: JsonValue } | "network error";

const SHAPES = {
	/** `GET /api/v1/me` response shape. */
	me: (login: string, scopes: readonly string[]): Answer => ({
		status: 200,
		body: {
			account: { login, id: 77 },
			installation_id: 4100,
			token: { id: "tok_1", name: "laptop", scopes, expires_at: "2027-03-01T00:00:00Z" },
		},
	}),
	/** Sensor API error envelope shape. */
	error: (status: number, code: string, message: string): Answer => ({
		status,
		body: { error: { code, message } },
	}),
	/** `POST /api/v1/local-reviews` queued response shape. */
	queued: (id: string): Answer => ({ status: 202, body: { id, status: "queued" } }),
	/** `GET /api/v1/local-reviews/{id}` while a review is queued or running. */
	pending: (id: string, status: "queued" | "running"): Answer => ({
		status: 200,
		body: {
			id,
			status,
			reason: null,
			repository: "acme/api",
			base_sha: ONE_FILE_BASE,
			branch: "feature-x",
			mode: "standard",
			files_reviewed: 0,
			files_not_read: [],
			findings: [],
		},
	}),
	/** `GET /api/v1/local-reviews/{id}` when a review ended refused or failed. */
	ended: (id: string, status: "failed" | "refused", reason: string): Answer => ({
		status: 200,
		body: {
			id,
			status,
			reason,
			repository: "acme/api",
			base_sha: ONE_FILE_BASE,
			branch: "feature-x",
			mode: "standard",
			files_reviewed: 0,
			files_not_read: [],
			findings: [],
		},
	}),
	/** `GET /api/v1/local-reviews/{id}` for a finished local review. */
	done: (
		id: string,
		findings: readonly JsonValue[],
		filesNotRead: readonly string[] = [],
		filesReviewed = 1,
	): Answer => ({
		status: 200,
		body: {
			id,
			status: "done",
			reason: null,
			repository: "acme/api",
			base_sha: ONE_FILE_BASE,
			branch: "feature-x",
			mode: "standard",
			files_reviewed: filesReviewed,
			files_not_read: filesNotRead,
			findings,
		},
	}),
	/** One finding returned by a local review. */
	localFinding: (
		severity: string,
		file: string,
		line: number,
		title: string,
		body: string,
		suggestedFix: string | null = null,
	): JsonValue => ({
		id: `f_${line}`,
		severity,
		file,
		line,
		title,
		body,
		suggested_fix: suggestedFix,
	}),
	/** Paginated `GET /api/v1/findings` response shape. */
	findingsPage: (data: readonly JsonValue[], nextCursor: string | null): Answer => ({
		status: 200,
		body: { data, next_cursor: nextCursor },
	}),
	/** One pull request finding returned by `GET /api/v1/findings`. */
	pullFinding: (
		id: number,
		severity: string,
		state: string,
		path: string,
		line: number | null,
		title: string,
		summary: string,
	): JsonValue => ({
		id,
		repository: "acme/api",
		pr: 12,
		severity,
		state,
		path,
		line,
		title,
		summary,
		pr_url: "https://github.com/acme/api/pull/12",
		created_at: "2026-12-01T09:00:00Z",
		updated_at: "2026-12-01T09:05:00Z",
	}),
} as const;

// ---------------------------------------------------------------------------
// The fakes.
// ---------------------------------------------------------------------------

const API = "https://sensor.test";
const TOKEN = `sns_live_${"ab".repeat(32)}`;
const ENV_TOKEN = `sns_live_${"cd".repeat(32)}`;
const HOME = "/home/ada";
/** What `sensor` says when Sensor's address answers with a redirect. */
const REDIRECTED =
	"Sensor's address sent sensor to another address, so it stopped. Check SENSOR_API_URL.";
const CONFIG = `${HOME}/.config/sensor/config.json`;
const ROOT = "/work/api";
const ONE_FILE_BASE = "8e15558d94915686097f127927d230a6c19eca88";
const THREE_STATES_BASE = "d1fe3e8972bc263341a266b089b20739139bbe5b";
/** What the fake gives for 16 random bytes: 0x00 to 0x0f. */
const IDEMPOTENCY_KEY = "000102030405060708090a0b0c0d0e0f";

type GitCall = { readonly code: number; readonly stdout: string; readonly stderr: string };
type Fixture = {
	readonly git: ReadonlyMap<string, GitCall>;
	readonly files: ReadonlyMap<string, string>;
	/** Symlinks the tool found in the working tree, by full path, with the path each points to. */
	readonly links: ReadonlyMap<string, string>;
};

function field(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function asString(value: unknown, where: string): string {
	if (typeof value !== "string") {
		throw new Error(`${where} is not a string`);
	}
	return value;
}

/** A fixture recorded from real git: each command's argv, exit code and output, and files read from disk. */
async function fixture(name: string): Promise<Fixture> {
	const json: unknown = await Bun.file(
		join(import.meta.dir, "fixtures", `sensor-cli-${name}.json`),
	).json();
	const git = new Map<string, GitCall>();
	const calls = field(json, "git");
	if (!Array.isArray(calls)) {
		throw new Error(`${name}: git is not a list`);
	}
	for (const call of calls) {
		const args = field(call, "args");
		const code = field(call, "code");
		if (!Array.isArray(args) || typeof code !== "number") {
			throw new Error(`${name}: a git call is not readable`);
		}
		git.set(JSON.stringify(args.map((arg) => asString(arg, "arg"))), {
			code,
			stdout: asString(field(call, "stdout"), "stdout"),
			stderr: asString(field(call, "stderr"), "stderr"),
		});
	}
	const files = new Map<string, string>();
	const recorded = field(json, "files");
	if (typeof recorded !== "object" || recorded === null) {
		throw new Error(`${name}: files is not an object`);
	}
	for (const [path, text] of Object.entries(recorded)) {
		files.set(path, asString(text, path));
	}
	const links = new Map<string, string>();
	const recordedLinks = field(json, "links") ?? {};
	if (typeof recordedLinks !== "object" || recordedLinks === null) {
		throw new Error(`${name}: links is not an object`);
	}
	for (const [path, target] of Object.entries(recordedLinks)) {
		links.set(path, asString(target, path));
	}
	return { git, files, links };
}

function gitOutput(found: Fixture, args: readonly string[]): string {
	const call = found.git.get(JSON.stringify(args));
	if (call === undefined) {
		throw new Error(`the fixture has no git ${args.join(" ")}`);
	}
	return call.stdout;
}

const DIFF = [
	"--no-color",
	"--no-ext-diff",
	"--no-textconv",
	"--no-relative",
	"--src-prefix=a/",
	"--dst-prefix=b/",
];

type Sent = {
	readonly method: string;
	readonly url: string;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: unknown;
};

/** The fake world one run of `sensor` sees. */
class World {
	readonly gitCalls: string[][] = [];
	readonly requests: Sent[] = [];
	readonly unknown: string[] = [];
	readonly out: string[] = [];
	readonly err: string[] = [];
	readonly sleeps: number[] = [];
	readonly writes: { path: string; text: string; mode: number }[] = [];
	readonly deletes: string[] = [];
	readonly disk = new Map<string, string>();
	readonly answers = new Map<string, Answer[]>();
	readonly extraGit = new Map<string, GitCall | (() => GitCall)>();
	checkRunner: CliIo["runCheck"];
	env: Record<string, string | undefined> = { HOME, SENSOR_API_URL: API, SENSOR_API_TOKEN: TOKEN };
	isTty = false;
	stdin = "";
	secretLine = "";
	/** Whether the person presses Ctrl-C at the hidden token prompt. */
	secretStopped = false;
	now = 1_000_000;
	git: Fixture;

	constructor(git: Fixture) {
		this.git = git;
		for (const [path, text] of git.files) {
			this.disk.set(path, text);
		}
	}

	/** Answers for one method and address, given in turn; the last is given again. */
	answer(method: string, path: string, ...answers: Answer[]): void {
		this.answerAt(API, method, path, ...answers);
	}

	/** As `answer`, at another origin. */
	answerAt(origin: string, method: string, path: string, ...answers: Answer[]): void {
		this.answers.set(`${method} ${origin}${path}`, answers);
	}

	stdout(): string {
		return this.out.join("");
	}

	stderr(): string {
		return this.err.join("");
	}

	posts(): Sent[] {
		return this.requests.filter((request) => request.method === "POST");
	}

	io(): CliIo {
		return {
			runGit: async (args) => {
				this.gitCalls.push([...args]);
				const key = JSON.stringify(args);
				const extra = this.extraGit.get(key);
				if (extra !== undefined) {
					return typeof extra === "function" ? extra() : extra;
				}
				const call = this.git.git.get(key);
				if (call === undefined) {
					this.unknown.push(`git ${args.join(" ")}`);
					throw new Error(`the fake git has no answer for git ${args.join(" ")}`);
				}
				return call;
			},
			readFile: async (path) => this.disk.get(path) ?? null,
			readWorkingFile: async (root, path) => {
				const full = join(root, path);
				const target = this.git.links.get(full);
				if (target !== undefined) {
					return { kind: "symlink", target };
				}
				const text = this.disk.get(full);
				return text === undefined ? { kind: "missing" } : { kind: "file", text };
			},
			writeFile: async (path, text, mode) => {
				this.writes.push({ path, text, mode });
				this.disk.set(path, text);
			},
			deleteFile: async (path) => {
				this.deletes.push(path);
				return this.disk.delete(path);
			},
			env: this.env,
			fetch: async (url, init) => {
				const method = init.method ?? "GET";
				const headers: Record<string, string> = {};
				new Headers(init.headers).forEach((value, key) => {
					headers[key] = value;
				});
				const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
				this.requests.push({ method, url, headers, body });
				const queue = this.answers.get(`${method} ${url}`);
				const next = queue?.length === 1 ? queue[0] : queue?.shift();
				if (next === undefined) {
					this.unknown.push(`${method} ${url}`);
					throw new Error(`the fake API has no answer for ${method} ${url}`);
				}
				if (next === "network error") {
					throw new TypeError("fetch failed");
				}
				return new Response(JSON.stringify(next.body), {
					status: next.status,
					headers: { "content-type": "application/json" },
				});
			},
			sleep: async (ms) => {
				this.sleeps.push(ms);
				this.now += ms;
			},
			nowMs: () => this.now,
			stdout: (text) => {
				this.out.push(text);
			},
			stderr: (text) => {
				this.err.push(text);
			},
			isTty: this.isTty,
			readSecretLine: async () =>
				this.secretStopped ? { kind: "stopped" } : { kind: "line", text: this.secretLine },
			readStdin: async () => this.stdin,
			randomBytes: (count) => Uint8Array.from({ length: count }, (_, index) => index),
			fileIo: {
				readFile: async (root, path) => {
					const full = join(root, path);
					if (this.git.links.has(full)) {
						return { kind: "symlink" };
					}
					const text = this.disk.get(full);
					return text === undefined ? { kind: "missing" } : { kind: "file", text };
				},
				writeFile: async (root, path, text) => {
					const full = join(root, path);
					if (!this.disk.has(full)) {
						return { ok: false, reason: "Target file does not exist." };
					}
					this.disk.set(full, text);
					return { ok: true };
				},
			},
			...(this.checkRunner !== undefined ? { runCheck: this.checkRunner } : {}),
		};
	}

	/** Runs `sensor` and checks what every test must hold: nothing unknown asked, no token printed. */
	async run(...argv: string[]): Promise<number> {
		const code = await main(argv, this.io());
		expect(this.unknown).toEqual([]);
		for (const secret of [TOKEN, ENV_TOKEN, TOKEN.slice(9), ENV_TOKEN.slice(9)]) {
			expect(this.stdout().includes(secret)).toBe(false);
			expect(this.stderr().includes(secret)).toBe(false);
		}
		return code;
	}
}

async function world(name: string): Promise<World> {
	return new World(await fixture(name));
}

/** The first git command of each run, after `-C <root>`: what kind of command it is. */
function subcommand(args: readonly string[]): string {
	return (args[0] === "-C" ? args[2] : args[0]) ?? "";
}

const HIGH = SHAPES.localFinding(
	"high",
	"src/billing.ts",
	1,
	"Refund can run twice when the webhook is sent again",
	"The guard that stopped a second refund is gone, so a webhook that is sent again while the first call is still running will call sendRefund a second time for the same order.",
);

const HIGH_TEXT = `Sensor reviewed 1 file on feature-x against origin/main (8e15558).

high    src/billing.ts:1
        Refund can run twice when the webhook is sent again
        The guard that stopped a second refund is gone, so a webhook that is sent again while the
        first call is still running will call sendRefund a second time for the same order.

1 finding.
`;

const MEDIUM = SHAPES.localFinding(
	"medium",
	"src/billing.ts",
	5,
	"The refund is sent before the order is marked",
	"Mark the order first.",
);

const MEDIUM_TEXT = `Sensor reviewed 1 file on feature-x against origin/main (8e15558).

medium  src/billing.ts:5
        The refund is sent before the order is marked
        Mark the order first.

1 finding.
`;

/** A world on the one-file fixture whose review is queued, runs once, then ends with `findings`. */
async function oneFileReview(findings: readonly JsonValue[]): Promise<World> {
	const found = await world("one-file");
	found.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_0123"));
	found.answer(
		"GET",
		"/api/v1/local-reviews/lr_0123",
		SHAPES.pending("lr_0123", "running"),
		SHAPES.done("lr_0123", findings),
	);
	return found;
}

/** The body the one-file fixture sends: its diff and the file as it is on disk. */
async function oneFileBody(): Promise<JsonValue> {
	const found = await fixture("one-file");
	return {
		repository: "acme/api",
		base_sha: ONE_FILE_BASE,
		branch: "feature-x",
		mode: "standard",
		diff: gitOutput(found, ["-C", ROOT, "diff", ...DIFF, "-M", ONE_FILE_BASE]),
		files: [
			{ path: "src/billing.ts", content: found.files.get(`${ROOT}/src/billing.ts`) ?? "missing" },
		],
	};
}

/** The three-states fixture's billing.ts entry of a diff, cut out of the whole diff. */
function entryOf(diff: string, path: string): string {
	const start = diff.indexOf(`diff --git a/${path} b/${path}\n`);
	if (start === -1) {
		throw new Error(`no entry for ${path}`);
	}
	const next = diff.indexOf("\ndiff --git ", start + 1);
	return next === -1 ? diff.slice(start) : diff.slice(start, next + 1);
}

// ---------------------------------------------------------------------------
// Core CLI behavior tests (`sensor review`, auth, findings, and read-only git).
// ---------------------------------------------------------------------------

describe("sensor review", () => {
	test("prints the finding in the review format, exits 1 for a high finding and 0 for a medium one", async () => {
		const high = await oneFileReview([HIGH]);
		expect(await high.run("review")).toBe(1);
		expect(high.stdout()).toBe(HIGH_TEXT);
		expect(high.stderr()).toBe("");
		expect(high.posts()).toEqual([
			{
				method: "POST",
				url: `${API}/api/v1/local-reviews`,
				headers: {
					accept: "application/json",
					authorization: `Bearer ${TOKEN}`,
					"content-type": "application/json",
					"idempotency-key": IDEMPOTENCY_KEY,
				},
				body: await oneFileBody(),
			},
		]);
		expect(high.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
			`POST ${API}/api/v1/local-reviews`,
			`GET ${API}/api/v1/local-reviews/lr_0123`,
			`GET ${API}/api/v1/local-reviews/lr_0123`,
		]);
		expect(high.sleeps).toEqual([3000]);

		const medium = await oneFileReview([MEDIUM]);
		expect(await medium.run("review")).toBe(0);
		expect(medium.stdout()).toBe(MEDIUM_TEXT);
		expect(medium.stderr()).toBe("");
	});

	test("--fail-on never exits 0 with a high finding; --fail-on medium exits 1 with a medium one", async () => {
		const never = await oneFileReview([HIGH]);
		expect(await never.run("review", "--fail-on", "never")).toBe(0);
		expect(never.stdout()).toBe(HIGH_TEXT);

		const medium = await oneFileReview([MEDIUM]);
		expect(await medium.run("review", "--fail-on=medium")).toBe(1);
		expect(medium.stdout()).toBe(MEDIUM_TEXT);

		const clean = await oneFileReview([]);
		expect(await clean.run("review", "--fail-on", "low")).toBe(0);
		expect(clean.stdout()).toBe(
			"Sensor reviewed 1 file on feature-x against origin/main (8e15558).\n\nNo findings.\n",
		);
	});

	test("--json prints one object with schema_version 1 and the finding's file, line and severity, and nothing else", async () => {
		const found = await oneFileReview([HIGH]);
		expect(await found.run("review", "--json")).toBe(1);
		const expected = {
			schema_version: 1,
			id: "lr_0123",
			repository: "acme/api",
			branch: "feature-x",
			base_sha: ONE_FILE_BASE,
			mode: "standard",
			files_reviewed: 1,
			files_not_read: [],
			findings: [
				{
					id: "f_1",
					severity: "high",
					file: "src/billing.ts",
					line: 1,
					title: "Refund can run twice when the webhook is sent again",
					body: "The guard that stopped a second refund is gone, so a webhook that is sent again while the first call is still running will call sendRefund a second time for the same order.",
					suggested_fix: null,
				},
			],
		};
		expect(found.stdout()).toBe(`${JSON.stringify(expected, null, 2)}\n`);
		expect(JSON.parse(found.stdout())).toEqual(expected);
		expect(found.stderr()).toBe("");
	});

	test("--committed leaves out edits made after the last commit; --staged sends the staged version", async () => {
		const recorded = await fixture("three-states");
		const committedDiff = gitOutput(recorded, [
			"-C",
			ROOT,
			"diff",
			...DIFF,
			"-M",
			THREE_STATES_BASE,
			"HEAD",
		]);
		const stagedDiff = gitOutput(recorded, [
			"-C",
			ROOT,
			"diff",
			"--cached",
			...DIFF,
			"-M",
			THREE_STATES_BASE,
		]);

		const committed = await world("three-states");
		committed.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_c"));
		committed.answer(
			"GET",
			"/api/v1/local-reviews/lr_c",
			SHAPES.done("lr_c", [], ["assets/logo.png"]),
		);
		expect(await committed.run("review", "--committed")).toBe(0);
		expect(committed.posts().map((post) => post.body)).toEqual([
			{
				repository: "acme/api",
				base_sha: THREE_STATES_BASE,
				branch: "feature-x",
				mode: "standard",
				diff: committedDiff,
				files: [
					{
						path: "src/billing.ts",
						content: gitOutput(recorded, ["-C", ROOT, "show", "HEAD:src/billing.ts"]),
					},
				],
			},
		]);
		// The committed edit is there; the staged and unstaged edits are not.
		expect(entryOf(committedDiff, "src/billing.ts")).toBe(
			'diff --git a/src/billing.ts b/src/billing.ts\nindex 3a7b9c7..8bfdc51 100644\n--- a/src/billing.ts\n+++ b/src/billing.ts\n@@ -2,7 +2,7 @@ export function refund(order: Order): void {\n \tif (order.refunded) {\n \t\treturn;\n \t}\n-\tsendRefund(order.id, order.total);\n+\tsendRefund(order.id, order.total, "committed");\n \torder.refunded = true;\n }\n \n',
		);
		expect(committed.stdout()).toBe(
			"Sensor reviewed 1 file on feature-x against origin/main (d1fe3e8).\n\nNo findings. Not read: assets/logo.png\n",
		);
		expect(committed.stderr()).toBe("");

		const staged = await world("three-states");
		staged.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_s"));
		staged.answer("GET", "/api/v1/local-reviews/lr_s", SHAPES.done("lr_s", []));
		expect(await staged.run("review", "--staged")).toBe(0);
		const stagedContent = gitOutput(recorded, ["-C", ROOT, "show", ":0:src/billing.ts"]);
		expect(staged.posts().map((post) => post.body)).toEqual([
			{
				repository: "acme/api",
				base_sha: THREE_STATES_BASE,
				branch: "feature-x",
				mode: "standard",
				diff: stagedDiff,
				files: [{ path: "src/billing.ts", content: stagedContent }],
			},
		]);
		// The staged version, not the working copy, which also holds an unstaged edit.
		expect(stagedContent).toBe(
			'export function refund(order: Order): void {\n\tif (order.refunded) {\n\t\treturn;\n\t}\n\tsendRefund(order.id, order.total, "committed");\n\torder.refunded = "staged";\n}\n\nexport function total(order: Order): number {\n\treturn order.lines.reduce((sum, line) => sum + line.price, 0);\n}\n',
		);
		expect(recorded.files.get(`${ROOT}/src/billing.ts`)).toBe(
			'export function refund(order: Order): void {\n\tif (order.refunded) {\n\t\treturn;\n\t}\n\tsendRefund(order.id, order.total, "committed");\n\torder.refunded = "staged";\n}\n\nexport function total(order: Order): number {\n\treturn /* unstaged */ order.lines.reduce((sum, line) => sum + line.price, 0);\n}\n',
		);
	});

	test("an untracked notes.ts is not sent by default, and is sent with --untracked", async () => {
		const recorded = await fixture("three-states");
		const allDiff = gitOutput(recorded, ["-C", ROOT, "diff", ...DIFF, "-M", THREE_STATES_BASE]);
		const notesDiff = gitOutput(recorded, [
			"-C",
			ROOT,
			"diff",
			...DIFF,
			"--no-index",
			"--",
			"/dev/null",
			"notes.ts",
		]);
		const billing = recorded.files.get(`${ROOT}/src/billing.ts`) ?? "missing";
		const withoutSecret = `${entryOf(allDiff, "assets/logo.png")}${entryOf(allDiff, "src/billing.ts")}`;

		const plain = await world("three-states");
		plain.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_p"));
		plain.answer("GET", "/api/v1/local-reviews/lr_p", SHAPES.done("lr_p", []));
		expect(await plain.run("review")).toBe(0);
		expect(plain.posts().map((post) => post.body)).toEqual([
			{
				repository: "acme/api",
				base_sha: THREE_STATES_BASE,
				branch: "feature-x",
				mode: "standard",
				diff: withoutSecret,
				files: [{ path: "src/billing.ts", content: billing }],
			},
		]);
		expect(plain.gitCalls.some((args) => subcommand(args) === "ls-files")).toBe(false);

		const untracked = await world("three-states");
		untracked.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_u"));
		untracked.answer("GET", "/api/v1/local-reviews/lr_u", SHAPES.done("lr_u", []));
		expect(await untracked.run("review", "--untracked")).toBe(0);
		expect(notesDiff).toBe(
			'diff --git a/notes.ts b/notes.ts\nnew file mode 100644\nindex 0000000..ed17375\n--- /dev/null\n+++ b/notes.ts\n@@ -0,0 +1 @@\n+export const notes = "untracked";\n',
		);
		expect(untracked.posts().map((post) => post.body)).toEqual([
			{
				repository: "acme/api",
				base_sha: THREE_STATES_BASE,
				branch: "feature-x",
				mode: "standard",
				diff: `${withoutSecret}${notesDiff}`,
				files: [
					{ path: "src/billing.ts", content: billing },
					{ path: "notes.ts", content: 'export const notes = "untracked";\n' },
				],
			},
		]);
	});

	test("a changed .env.local is never sent, even with --untracked, and stderr names it", async () => {
		for (const argv of [["review"], ["review", "--untracked"]]) {
			const found = await world("three-states");
			found.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_e"));
			found.answer("GET", "/api/v1/local-reviews/lr_e", SHAPES.done("lr_e", []));
			expect(await found.run(...argv)).toBe(0);
			const [post] = found.posts();
			const sent = JSON.stringify(post?.body);
			expect(sent.includes(".env.local")).toBe(false);
			expect(sent.includes("API_KEY")).toBe(false);
			expect(sent.includes("id_rsa")).toBe(false);
			expect(found.stderr()).toBe(
				argv.length === 1 ? "Not sent: .env.local\n" : "Not sent: .env.local, deploy/id_rsa\n",
			);
			// The untracked key file is never even diffed.
			expect(found.gitCalls.filter((args) => args.includes("deploy/id_rsa"))).toEqual([]);
		}
	});

	test("no changes: exit 0, Nothing to review against origin/main., and no request", async () => {
		const found = await world("no-changes");
		expect(await found.run("review")).toBe(0);
		expect(found.stdout()).toBe("Nothing to review against origin/main.\n");
		expect(found.stderr()).toBe("");
		expect(found.requests).toEqual([]);
	});

	test("not signed in: exit 2, Sign in first: sensor login., and no request", async () => {
		const found = await world("one-file");
		found.env = { HOME, SENSOR_API_URL: API };
		expect(await found.run("review")).toBe(2);
		expect(found.stdout()).toBe("");
		expect(found.stderr()).toBe("Sign in first: sensor login.\n");
		expect(found.requests).toEqual([]);
		expect(found.gitCalls).toEqual([]);
	});

	test("with SENSOR_API_TOKEN set and a saved token present, requests carry the environment's token", async () => {
		const found = await oneFileReview([]);
		found.env = { HOME, SENSOR_API_TOKEN: ENV_TOKEN };
		found.disk.set(CONFIG, `${JSON.stringify({ token: TOKEN, api: API })}\n`);
		expect(await found.run("review")).toBe(0);
		expect(found.requests.map((request) => request.headers["authorization"])).toEqual([
			`Bearer ${ENV_TOKEN}`,
			`Bearer ${ENV_TOKEN}`,
			`Bearer ${ENV_TOKEN}`,
		]);
	});
});

describe("sensor login, logout and whoami", () => {
	test("login --token-stdin saves a valid token with mode 0600 and prints the account; abc is refused and nothing is written", async () => {
		const found = await world("one-file");
		found.env = { HOME, SENSOR_API_URL: API };
		found.stdin = `${TOKEN}\n`;
		found.answer("GET", "/api/v1/me", SHAPES.me("acme", ["read:reviews", "write:reviews"]));
		expect(await found.run("login", "--token-stdin")).toBe(0);
		expect(found.stdout()).toBe("Signed in to acme.\nScopes: read:reviews, write:reviews\n");
		expect(found.stderr()).toBe("");
		expect(found.writes).toEqual([
			{
				path: CONFIG,
				text: `{\n  "token": "${TOKEN}",\n  "api": "${API}"\n}\n`,
				mode: 0o600,
			},
		]);
		expect(found.requests).toEqual([
			{
				method: "GET",
				url: `${API}/api/v1/me`,
				headers: { accept: "application/json", authorization: `Bearer ${TOKEN}` },
				body: null,
			},
		]);

		const refused = await world("one-file");
		refused.env = { HOME, SENSOR_API_URL: API };
		refused.stdin = "abc\n";
		expect(await refused.run("login", "--token-stdin")).toBe(2);
		expect(refused.stdout()).toBe("");
		expect(refused.stderr()).toBe("That is not a Sensor token.\n");
		expect(refused.writes).toEqual([]);
		expect(refused.requests).toEqual([]);
	});

	test("logout deletes the saved token, and whoami afterwards exits 2", async () => {
		const found = await world("one-file");
		found.env = { HOME };
		found.disk.set(CONFIG, `${JSON.stringify({ token: TOKEN, api: API })}\n`);
		found.answer("GET", "/api/v1/me", SHAPES.me("acme", ["read:reviews"]));
		expect(await found.run("whoami")).toBe(0);
		expect(found.stdout()).toBe("Signed in to acme.\nToken: laptop\nScopes: read:reviews\n");

		const after = new World(found.git);
		after.env = { HOME };
		for (const [path, text] of found.disk) {
			after.disk.set(path, text);
		}
		expect(await after.run("logout")).toBe(0);
		expect(after.stdout()).toBe("Signed out.\n");
		expect(after.deletes).toEqual([CONFIG]);
		expect(after.disk.has(CONFIG)).toBe(false);

		const whoami = new World(found.git);
		whoami.env = { HOME };
		for (const [path, text] of after.disk) {
			whoami.disk.set(path, text);
		}
		expect(await whoami.run("whoami")).toBe(2);
		expect(whoami.stderr()).toBe("Sign in first: sensor login.\n");
		expect(whoami.requests).toEqual([]);
	});
});

describe("what sensor review refuses", () => {
	test("a remote on gitlab.com: exit 2 with the origin words", async () => {
		const found = await world("gitlab");
		expect(await found.run("review")).toBe(2);
		expect(found.stdout()).toBe("");
		expect(found.stderr()).toBe("This folder's origin is not on GitHub. Use --repo owner/name.\n");
		expect(found.requests).toEqual([]);
	});

	test("101 changed files: exit 2 with the too_large words, and no request", async () => {
		const found = await world("many-files");
		expect(await found.run("review")).toBe(2);
		expect(found.stdout()).toBe("");
		expect(found.stderr()).toBe(
			"This change is too large to review here: 101 files and 101 lines. The most is 100 files and 5,000 lines.\n",
		);
		expect(found.requests).toEqual([]);
	});

	test.each([
		["not_installed", 404, "Sensor is not installed on acme/api. Install it, then try again."],
		[
			"base_not_pushed",
			422,
			"Your base commit 8e15558 is not on GitHub. Push it, or pick another base.",
		],
		["plan_used_up", 403, "Your team's plan has no reviews left this month."],
		[
			"day_limit",
			429,
			"Your team has used today's reviews from the command line. Try again tomorrow.",
		],
	] as const)(
		"the server answering %s (%i): exit 2 with that code's words",
		async (code, status, words) => {
			// The server's message differs from the tool's words, so the test shows
			// the tool maps the code to its own words rather than echoing the server.
			const found = await world("one-file");
			found.answer(
				"POST",
				"/api/v1/local-reviews",
				SHAPES.error(status, code, `The server's own words for ${code}.`),
			);
			expect(await found.run("review")).toBe(2);
			expect(found.stdout()).toBe("");
			expect(found.stderr()).toBe(`${words}\n`);
			expect(found.posts().length).toBe(1);
		},
	);

	test("the server answering 500, or the poll passing --timeout 5: exit 3", async () => {
		const broken = await world("one-file");
		broken.answer("POST", "/api/v1/local-reviews", {
			status: 500,
			body: { error: { code: "internal", message: "" } },
		});
		expect(await broken.run("review")).toBe(3);
		expect(broken.stdout()).toBe("");
		expect(broken.stderr()).toBe("Sensor could not answer. Try again.\n");

		const slow = await world("one-file");
		slow.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_slow"));
		slow.answer("GET", "/api/v1/local-reviews/lr_slow", SHAPES.pending("lr_slow", "running"));
		expect(await slow.run("review", "--timeout", "5")).toBe(3);
		expect(slow.stdout()).toBe("");
		expect(slow.stderr()).toBe("The review took too long. Try again.\n");
		expect(slow.sleeps).toEqual([3000, 2000]);
		expect(slow.requests.filter((request) => request.method === "GET").length).toBe(3);
	});

	test("a POST that fails once on the network is sent again with the same Idempotency-Key, and one review runs", async () => {
		const found = await world("one-file");
		found.answer("POST", "/api/v1/local-reviews", "network error", SHAPES.queued("lr_again"));
		found.answer("GET", "/api/v1/local-reviews/lr_again", SHAPES.done("lr_again", [MEDIUM]));
		expect(await found.run("review")).toBe(0);
		const posts = found.posts();
		expect(posts.map((post) => post.headers["idempotency-key"])).toEqual([
			IDEMPOTENCY_KEY,
			IDEMPOTENCY_KEY,
		]);
		expect(posts[1]?.body).toEqual(posts[0]?.body ?? "missing");
		expect(found.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
			`POST ${API}/api/v1/local-reviews`,
			`POST ${API}/api/v1/local-reviews`,
			`GET ${API}/api/v1/local-reviews/lr_again`,
		]);
		expect(found.stdout()).toBe(MEDIUM_TEXT);
	});

	test("a finding's title holding an escape byte prints with the byte removed", async () => {
		const found = await oneFileReview([
			SHAPES.localFinding(
				"low",
				"src/billing.ts",
				2,
				"\u001b[31mRed\u001b[0m title",
				"Bell\u0007 and\ttab",
			),
		]);
		expect(await found.run("review")).toBe(0);
		expect(found.stdout()).toBe(
			"Sensor reviewed 1 file on feature-x against origin/main (8e15558).\n\nlow     src/billing.ts:2\n        [31mRed[0m title\n        Bell and\ttab\n\n1 finding.\n",
		);
		expect(found.stdout().includes("\u001b")).toBe(false);
		expect(found.stdout().includes("\u0007")).toBe(false);
	});
});

describe("sensor findings", () => {
	const FINDINGS_TEXT = `critical src/api.ts
        Tokens are compared with ===
        Use a constant-time comparison.

high    src/billing.ts:142
        Refund can run twice
        The webhook may be sent again.

2 findings.
`;

	function answerFindings(found: World): void {
		found.answer(
			"GET",
			"/api/v1/findings?repository=acme%2Fapi&pr=12&state=open&limit=100",
			SHAPES.findingsPage(
				[
					SHAPES.pullFinding(
						31,
						"high",
						"open",
						"src/billing.ts",
						142,
						"Refund can run twice",
						"The webhook may be sent again.",
					),
				],
				"page-2",
			),
		);
		found.answer(
			"GET",
			"/api/v1/findings?repository=acme%2Fapi&pr=12&state=open&limit=100&cursor=page-2",
			SHAPES.findingsPage(
				[
					SHAPES.pullFinding(
						32,
						"critical",
						"open",
						"src/api.ts",
						null,
						"Tokens are compared with ===",
						"Use a constant-time comparison.",
					),
				],
				null,
			),
		);
	}

	test("findings 12 --repo acme/api prints the findings endpoint's findings and exits 0; the link reads the same pull request", async () => {
		const byNumber = await world("one-file");
		answerFindings(byNumber);
		expect(await byNumber.run("findings", "12", "--repo", "acme/api")).toBe(0);
		expect(byNumber.stdout()).toBe(FINDINGS_TEXT);
		expect(byNumber.stderr()).toBe("");
		expect(byNumber.gitCalls).toEqual([]);

		const byLink = await world("one-file");
		answerFindings(byLink);
		expect(await byLink.run("findings", "https://github.com/acme/api/pull/12")).toBe(0);
		expect(byLink.stdout()).toBe(FINDINGS_TEXT);
		expect(byLink.requests.map((request) => request.url)).toEqual(
			byNumber.requests.map((request) => request.url),
		);
		expect(byLink.gitCalls).toEqual([]);
	});
});

describe("git and the command line", () => {
	test("every git command run is read-only", async () => {
		const runs: [string, string[], (found: World) => void][] = [
			[
				"one-file",
				["review"],
				(found) => {
					found.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_1"));
					found.answer("GET", "/api/v1/local-reviews/lr_1", SHAPES.done("lr_1", []));
				},
			],
			[
				"three-states",
				["review", "--untracked"],
				(found) => {
					found.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_1"));
					found.answer("GET", "/api/v1/local-reviews/lr_1", SHAPES.done("lr_1", []));
				},
			],
			[
				"three-states",
				["review", "--staged"],
				(found) => {
					found.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_1"));
					found.answer("GET", "/api/v1/local-reviews/lr_1", SHAPES.done("lr_1", []));
				},
			],
			[
				"three-states",
				["review", "--committed"],
				(found) => {
					found.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_1"));
					found.answer("GET", "/api/v1/local-reviews/lr_1", SHAPES.done("lr_1", []));
				},
			],
			[
				"no-origin-head",
				["review"],
				(found) => {
					found.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_1"));
					found.answer("GET", "/api/v1/local-reviews/lr_1", SHAPES.done("lr_1", []));
				},
			],
			[
				"one-file",
				["findings", "12"],
				(found) => {
					found.answer(
						"GET",
						"/api/v1/findings?repository=acme%2Fapi&pr=12&state=open&limit=100",
						SHAPES.findingsPage([], null),
					);
				},
			],
			["no-changes", ["review"], () => {}],
			["gitlab", ["review"], () => {}],
			["many-files", ["review"], () => {}],
			["not-a-repo", ["review"], () => {}],
		];
		const all: string[][] = [];
		for (const [name, argv, setUp] of runs) {
			const found = await world(name);
			setUp(found);
			await found.run(...argv);
			all.push(...found.gitCalls);
		}
		const kinds = new Set(all.map(subcommand));
		for (const writer of ["add", "stash", "checkout", "commit", "reset", "push"]) {
			expect(kinds.has(writer)).toBe(false);
		}
		expect([...kinds].sort()).toEqual([
			"diff",
			"ls-files",
			"merge-base",
			"remote",
			"rev-parse",
			"show",
			"symbolic-ref",
		]);
		// `remote` only reads the origin's address; `symbolic-ref` and `rev-parse` only read.
		expect(
			all.filter((args) => subcommand(args) === "remote").map((args) => args.slice(2).join(" ")),
		).toEqual([
			"remote get-url origin",
			"remote get-url origin",
			"remote get-url origin",
			"remote get-url origin",
			"remote get-url origin",
			"remote get-url origin",
			"remote get-url origin",
			"remote get-url origin",
			"remote get-url origin",
		]);
	});

	test("--version prints 0.2.0; no command prints the help and exits 0; an unknown flag exits 2 and names it", async () => {
		const version = await world("one-file");
		expect(await version.run("--version")).toBe(0);
		expect(version.stdout()).toBe("0.2.0\n");

		const help = await world("one-file");
		expect(await help.run()).toBe(0);
		expect(help.stdout()).toBe(`sensor review     Review your branch's changes before you push.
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
`);
		expect(help.stderr()).toBe("");

		const unknown = await world("one-file");
		expect(await unknown.run("review", "--stagd")).toBe(2);
		expect(unknown.stdout()).toBe("");
		expect(unknown.stderr()).toBe("Unknown option: --stagd\n");
		expect(unknown.requests).toEqual([]);
		expect(unknown.gitCalls).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Beyond the acceptance lines: the token is never printed, and git's other answers.
// ---------------------------------------------------------------------------

describe("the token is never printed", () => {
	test("a refused sign-in, a server that echoes the token, and a token of the wrong shape print none of it", async () => {
		const refused = await world("one-file");
		refused.env = { HOME, SENSOR_API_URL: API };
		refused.secretLine = TOKEN;
		refused.answer(
			"GET",
			"/api/v1/me",
			SHAPES.error(401, "unauthorized", "The token is missing, wrong, revoked or expired."),
		);
		expect(await refused.run("login")).toBe(2);
		expect(refused.stderr()).toBe("The token is missing, wrong, revoked or expired.\n");
		expect(refused.writes).toEqual([]);

		// A server that puts the token in an answer the tool prints: it is hidden.
		const echoed = await world("one-file");
		echoed.answer(
			"POST",
			"/api/v1/local-reviews",
			SHAPES.error(400, "invalid_request", `Bad token ${TOKEN}`),
		);
		expect(await echoed.run("review")).toBe(2);
		expect(echoed.stderr()).toBe("Bad token [hidden]\n");

		const echoedFinding = await oneFileReview([
			SHAPES.localFinding(
				"low",
				"src/billing.ts",
				3,
				`Leaked ${TOKEN}`,
				`and ${TOKEN.slice(9)} alone`,
			),
		]);
		expect(await echoedFinding.run("review")).toBe(0);
		expect(echoedFinding.stdout()).toBe(
			"Sensor reviewed 1 file on feature-x against origin/main (8e15558).\n\nlow     src/billing.ts:3\n        Leaked [hidden]\n        and [hidden] alone\n\n1 finding.\n",
		);

		// A token of the wrong shape, from the environment or pasted, is refused without being shown.
		const shaped = await world("one-file");
		shaped.env = { HOME, SENSOR_API_URL: API, SENSOR_API_TOKEN: "sns_live_short" };
		expect(await shaped.run("review")).toBe(2);
		expect(shaped.stderr()).toBe("SENSOR_API_TOKEN is not a Sensor token.\n");
		const pasted = await world("one-file");
		pasted.env = { HOME, SENSOR_API_URL: API };
		pasted.secretLine = "hunter2-not-a-token";
		expect(await pasted.run("login")).toBe(2);
		expect(pasted.stderr()).toBe("That is not a Sensor token.\n");
		expect(pasted.requests).toEqual([]);
	});
});

describe("git's other answers", () => {
	test("outside a git repository: exit 2, and no request", async () => {
		const found = await world("not-a-repo");
		expect(await found.run("review")).toBe(2);
		expect(found.stderr()).toBe("This folder is not a git repository.\n");
		expect(found.requests).toEqual([]);
	});

	test("with no origin/HEAD, origin/main is found by name", async () => {
		const found = await world("no-origin-head");
		found.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_n"));
		found.answer("GET", "/api/v1/local-reviews/lr_n", SHAPES.done("lr_n", []));
		expect(await found.run("review")).toBe(0);
		expect(found.stdout()).toBe(
			"Sensor reviewed 1 file on feature-x against origin/main (c7e5039).\n\nNo findings.\n",
		);
		expect(found.gitCalls.map((args) => args.slice(2).join(" ")).slice(3, 5)).toEqual([
			"symbolic-ref --quiet refs/remotes/origin/HEAD",
			"rev-parse --verify --quiet origin/main",
		]);
	});

	test("a review the server refused or could not finish: exit 2 or 3 with its words", async () => {
		const refused = await world("one-file");
		refused.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_r"));
		refused.answer(
			"GET",
			"/api/v1/local-reviews/lr_r",
			SHAPES.ended("lr_r", "refused", "not_on_plan"),
		);
		expect(await refused.run("review")).toBe(2);
		expect(refused.stderr()).toBe("Reviews from the command line need a current Sensor plan.\n");

		const failed = await world("one-file");
		failed.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_f"));
		failed.answer(
			"GET",
			"/api/v1/local-reviews/lr_f",
			SHAPES.ended("lr_f", "failed", "model_unavailable"),
		);
		expect(await failed.run("review")).toBe(3);
		expect(failed.stderr()).toBe("The review could not finish. Try again.\n");
	});
});

describe("files that are not plain files", () => {
	const SECRET = "TOPSECRET_PRIVATE_KEY";
	const OUTSIDE_BASE = "641b7ca3d343f67556a9ebe1e6d922943f4c789f";
	const LINKS_BASE = "d539db1386949eded7d5347bcdb45cde9f64b057";

	test("a committed symlink to a secret outside the repository sends only the link's own text, in every scope", async () => {
		const recorded = await fixture("outside-link");
		const diff = gitOutput(recorded, ["-C", ROOT, "diff", ...DIFF, "-M", OUTSIDE_BASE]);
		expect(diff).toBe(
			"diff --git a/notes.md b/notes.md\nnew file mode 120000\nindex 0000000..89f9dc8\n--- /dev/null\n+++ b/notes.md\n@@ -0,0 +1 @@\n+../outside-secret.txt\n\\ No newline at end of file\n",
		);
		for (const argv of [["review"], ["review", "--committed"], ["review", "--staged"]]) {
			const found = await world("outside-link");
			// What reading notes.md through the link gives: the secret file's text.
			// git cannot write this into a fixture; it is the file the link points to.
			found.disk.set(`${ROOT}/notes.md`, `${SECRET}\n`);
			found.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_l"));
			found.answer("GET", "/api/v1/local-reviews/lr_l", SHAPES.done("lr_l", []));
			expect(await found.run(...argv)).toBe(0);
			expect(found.posts().map((post) => post.body)).toEqual([
				{
					repository: "acme/api",
					base_sha: OUTSIDE_BASE,
					branch: "feature-x",
					mode: "standard",
					diff,
					files: [{ path: "notes.md", content: "../outside-secret.txt" }],
				},
			]);
			expect(JSON.stringify(found.requests).includes(SECRET)).toBe(false);
			expect(found.gitCalls.some((args) => subcommand(args) === "show")).toBe(false);
		}
	});

	test("a pointed-again symlink, a renamed one, one to a folder, a bumped submodule and untracked links are sent as git stores them", async () => {
		const recorded = await fixture("links");
		const diff = gitOutput(recorded, ["-C", ROOT, "diff", ...DIFF, "-M", LINKS_BASE]);
		const untrackedLink = gitOutput(recorded, [
			"-C",
			ROOT,
			"diff",
			...DIFF,
			"--no-index",
			"--",
			"/dev/null",
			"untracked-link",
		]);
		const files = [
			{ path: "a.ts", content: "export const a = 2;\n" },
			{ path: "dirlink", content: "docs" },
			{ path: "old-link", content: "../outside-secret.txt" },
			{ path: "renamed-link", content: "docs/x.md" },
			{ path: "sub", content: "Subproject commit 180a9a9e17c547d0e75bfb1c6aa7050dbcd118c1\n" },
		];
		const body = (sentDiff: string, sent: readonly JsonValue[]): JsonValue => ({
			repository: "acme/api",
			base_sha: LINKS_BASE,
			branch: "feature-x",
			mode: "standard",
			diff: sentDiff,
			files: sent,
		});
		const cases: readonly (readonly [readonly string[], JsonValue, string])[] = [
			[["review"], body(diff, files), ""],
			[
				["review", "--untracked"],
				body(`${diff}${untrackedLink}`, [
					...files,
					{ path: "untracked-link", content: "../outside-secret.txt" },
				]),
				// git prints no diff for an untracked link to a folder.
				"Not sent: untracked-dirlink\n",
			],
			[
				["review", "--committed"],
				body(gitOutput(recorded, ["-C", ROOT, "diff", ...DIFF, "-M", LINKS_BASE, "HEAD"]), files),
				"",
			],
		];
		for (const [argv, expected, stderr] of cases) {
			const found = await world("links");
			// Reading through the links would give these; the tool must not.
			found.disk.set(`${ROOT}/old-link`, `${SECRET}\n`);
			found.disk.set(`${ROOT}/untracked-link`, `${SECRET}\n`);
			found.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_k"));
			found.answer("GET", "/api/v1/local-reviews/lr_k", SHAPES.done("lr_k", [], [], 5));
			expect(await found.run(...argv)).toBe(0);
			expect(found.stderr()).toBe(stderr);
			expect(found.posts().map((post) => post.body)).toEqual([expected]);
			expect(JSON.stringify(found.requests).includes(SECRET)).toBe(false);
		}
	});

	test("on disk, a symlink gives the path it points to, and a folder or a file reached through a linked folder is not read", () => {
		const top = mkdtempSync(join(tmpdir(), "sensor-cli-links-"));
		onTestFinished(() => rmSync(top, { recursive: true, force: true }));
		const root = join(top, "api");
		mkdirSync(join(root, "docs"), { recursive: true });
		mkdirSync(join(top, "elsewhere"));
		writeFileSync(join(top, "outside-secret.txt"), `${SECRET}\n`);
		writeFileSync(join(top, "elsewhere", "id.txt"), `${SECRET}\n`);
		writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
		symlinkSync("../outside-secret.txt", join(root, "notes.md"));
		symlinkSync("docs", join(root, "dirlink"));
		symlinkSync(join(top, "elsewhere"), join(root, "linked"));
		expect(readWorkingFileFromDisk(root, "a.ts")).toEqual({
			kind: "file",
			text: "export const a = 1;\n",
		});
		expect(readWorkingFileFromDisk(root, "notes.md")).toEqual({
			kind: "symlink",
			target: "../outside-secret.txt",
		});
		expect(readWorkingFileFromDisk(root, "dirlink")).toEqual({ kind: "symlink", target: "docs" });
		expect(readWorkingFileFromDisk(root, "docs")).toEqual({ kind: "not a file" });
		expect(readWorkingFileFromDisk(root, "linked/id.txt")).toEqual({
			kind: "outside the repository",
		});
		expect(readWorkingFileFromDisk(root, "gone.ts")).toEqual({ kind: "missing" });
		expect(readWorkingFileFromDisk(root, "a.ts/under-a-file")).toEqual({ kind: "missing" });
	});

	test("a changed file that is a folder on disk stops the review with its name, nothing is sent, and the token is printed nowhere", async () => {
		const found = await world("one-file");
		const io = found.io();
		const code = await main(["review"], {
			...io,
			readWorkingFile: async () => ({ kind: "not a file" }),
		});
		expect(code).toBe(2);
		expect(found.stderr()).toBe(
			"src/billing.ts is not a file in this repository, so it was not sent.\n",
		);
		expect(found.requests).toEqual([]);
		expect(found.unknown).toEqual([]);
		// This test calls main() directly, so it checks here what World.run checks.
		for (const secret of [TOKEN, TOKEN.slice(9)]) {
			expect(found.stdout().includes(secret)).toBe(false);
			expect(found.stderr().includes(secret)).toBe(false);
		}
	});
});

describe("what sensor review checks before running git many times", () => {
	test("101 untracked files are refused with the size words before any is diffed, and nothing is sent", async () => {
		const found = await world("many-untracked");
		expect(await found.run("review", "--untracked")).toBe(2);
		expect(found.stdout()).toBe("");
		expect(found.stderr()).toBe(
			"This change is too large to review here: 102 files. The most is 100 files and 5,000 lines.\n",
		);
		expect(found.gitCalls.filter((args) => args.includes("--no-index"))).toEqual([]);
		expect(found.requests).toEqual([]);
	});
});

describe("sensor logout, said plainly", () => {
	test("with SENSOR_API_TOKEN set, logout says the environment's token still signs in", async () => {
		const found = await world("one-file");
		found.env = { HOME, SENSOR_API_TOKEN: ENV_TOKEN };
		found.disk.set(CONFIG, `${JSON.stringify({ token: TOKEN, api: API })}\n`);
		expect(await found.run("logout")).toBe(0);
		expect(found.stdout()).toBe("Signed out.\n");
		expect(found.stderr()).toBe(
			"SENSOR_API_TOKEN is still set, so sensor still signs in with it.\n",
		);
		expect(found.deletes).toEqual([CONFIG]);
	});

	test("with no saved token, logout says there was none", async () => {
		const found = await world("one-file");
		found.env = { HOME };
		expect(await found.run("logout")).toBe(0);
		expect(found.stdout()).toBe("There was no saved token.\n");
		expect(found.stderr()).toBe("");
		expect(found.deletes).toEqual([CONFIG]);
	});
});

describe("the request body's branch", () => {
	test("a branch name longer than the server keeps (255) is left out; one of 255 is sent", () => {
		const input = { repository: "acme/api", baseSha: ONE_FILE_BASE, entries: [], files: [] };
		expect(buildBody({ ...input, branch: "b".repeat(256) })).toEqual({
			repository: "acme/api",
			base_sha: ONE_FILE_BASE,
			mode: "standard",
			diff: "",
			files: [],
		});
		expect(buildBody({ ...input, branch: "b".repeat(255) })).toEqual({
			repository: "acme/api",
			base_sha: ONE_FILE_BASE,
			branch: "b".repeat(255),
			mode: "standard",
			diff: "",
			files: [],
		});
	});
});

describe("starting the program", () => {
	test("the module runs only when it is the program started, also through npm's link and on Node 20", () => {
		const links = new Map([
			["/usr/local/bin/sensor", "/usr/local/lib/node_modules/@sensor-dev/cli/dist/main.js"],
			[
				"/usr/local/lib/node_modules/@sensor-dev/cli/dist/main.js",
				"/usr/local/lib/node_modules/@sensor-dev/cli/dist/main.js",
			],
			["/work/other.js", "/work/other.js"],
		]);
		const realpath = (path: string) => links.get(path) ?? null;
		const url = "file:///usr/local/lib/node_modules/@sensor-dev/cli/dist/main.js";
		expect(isProgram("/usr/local/bin/sensor", url, realpath)).toBe(true);
		expect(
			isProgram("/usr/local/lib/node_modules/@sensor-dev/cli/dist/main.js", url, realpath),
		).toBe(true);
		expect(isProgram("/work/other.js", url, realpath)).toBe(false);
		expect(isProgram("test", url, realpath)).toBe(false);
		expect(isProgram(undefined, url, realpath)).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Additional edge-case and hardening tests for the CLI.
// ---------------------------------------------------------------------------

/** Sensor's own app, the address the tool uses when nothing else names one. */
const APP = "https://app.sensor.dev";

/** A copy of a recorded fixture with one git command's output changed. */
function withGitOutput(found: Fixture, args: readonly string[], stdout: string): Fixture {
	const call = found.git.get(JSON.stringify(args));
	if (call === undefined) {
		throw new Error(`the fixture has no git ${args.join(" ")}`);
	}
	const git = new Map(found.git);
	git.set(JSON.stringify(args), { ...call, stdout });
	return { ...found, git };
}

describe("CLI hardening and edge cases", () => {
	test("the built-in address is https://app.sensor.dev; SENSOR_API_URL and the saved file still win over it", async () => {
		// Nothing names an address: whoami asks Sensor's own app.
		const plain = await world("one-file");
		plain.env = { HOME, SENSOR_API_TOKEN: TOKEN };
		plain.answerAt(APP, "GET", "/api/v1/me", SHAPES.me("acme", ["read:reviews"]));
		expect(await plain.run("whoami")).toBe(0);
		expect(plain.stdout()).toBe("Signed in to acme.\nToken: laptop\nScopes: read:reviews\n");
		expect(plain.stderr()).toBe("");
		expect(plain.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
			`GET ${APP}/api/v1/me`,
		]);

		// Signing in with nothing naming an address saves the built-in one.
		const login = await world("one-file");
		login.env = { HOME };
		login.stdin = `${TOKEN}\n`;
		login.answerAt(APP, "GET", "/api/v1/me", SHAPES.me("acme", ["read:reviews"]));
		expect(await login.run("login", "--token-stdin")).toBe(0);
		expect(login.stdout()).toBe("Signed in to acme.\nScopes: read:reviews\n");
		expect(login.writes).toEqual([
			{ path: CONFIG, text: `{\n  "token": "${TOKEN}",\n  "api": "${APP}"\n}\n`, mode: 0o600 },
		]);
		expect(login.requests.map((request) => request.url)).toEqual([`${APP}/api/v1/me`]);

		// A saved address wins over the built-in one.
		const saved = await world("one-file");
		saved.env = { HOME };
		saved.disk.set(CONFIG, `${JSON.stringify({ token: TOKEN, api: API })}\n`);
		saved.answer("GET", "/api/v1/me", SHAPES.me("acme", ["read:reviews"]));
		expect(await saved.run("whoami")).toBe(0);
		expect(saved.requests.map((request) => request.url)).toEqual([`${API}/api/v1/me`]);

		// SENSOR_API_URL wins over the saved address and the built-in one.
		const fromEnv = await world("one-file");
		fromEnv.env = { HOME, SENSOR_API_URL: API };
		fromEnv.disk.set(CONFIG, `${JSON.stringify({ token: TOKEN, api: "https://saved.test" })}\n`);
		fromEnv.answer("GET", "/api/v1/me", SHAPES.me("acme", ["read:reviews"]));
		expect(await fromEnv.run("whoami")).toBe(0);
		expect(fromEnv.requests.map((request) => request.url)).toEqual([`${API}/api/v1/me`]);
	});

	test("a change over a limit in bytes is refused with that limit's own words, never the files and lines words, and nothing is sent", async () => {
		// One file over 256 KB. The fixture's diff is real; the long tail is as if
		// the base already held it, so git's diff of the change stays small.
		const oneLarge = await world("one-file");
		const billing = oneLarge.disk.get(`${ROOT}/src/billing.ts`) ?? "missing";
		oneLarge.disk.set(`${ROOT}/src/billing.ts`, `${billing}// ${"x".repeat(256 * 1024)}\n`);
		expect(await oneLarge.run("review")).toBe(2);
		expect(oneLarge.stdout()).toBe("");
		expect(oneLarge.stderr()).toBe(
			"This change is too large to review here: src/billing.ts is over 256 KB. The most is 256 KB a file.\n",
		);
		expect(oneLarge.requests).toEqual([]);

		// Seven files of 230 KB each: each under 256 KB, over 1.5 MB in all.
		const seven = await world("seven-files");
		for (let index = 1; index <= 7; index += 1) {
			const path = `${ROOT}/src/part-${index}.ts`;
			const text = seven.disk.get(path) ?? "missing";
			seven.disk.set(path, `${text}// ${"x".repeat(230 * 1024)}\n`);
		}
		expect(await seven.run("review")).toBe(2);
		expect(seven.stdout()).toBe("");
		expect(seven.stderr()).toBe(
			"This change is too large to review here: its files come to over 1.5 MB. The most is 1.5 MB in all.\n",
		);
		expect(seven.requests).toEqual([]);

		// A diff over 1 MB in one long line: still one file and a few lines. Git
		// prints such a line; the fixture's context line is lengthened here
		// rather than storing a 1 MB recording.
		const recorded = await fixture("one-file");
		const diffArgs = ["-C", ROOT, "diff", ...DIFF, "-M", ONE_FILE_BASE];
		const longDiff = gitOutput(recorded, diffArgs).replace(
			" \torder.refunded = true;\n",
			` \torder.refunded = true; // ${"x".repeat(1024 * 1024)}\n`,
		);
		const wide = new World(withGitOutput(recorded, diffArgs, longDiff));
		expect(await wide.run("review")).toBe(2);
		expect(wide.stdout()).toBe("");
		expect(wide.stderr()).toBe(
			"This change is too large to review here: its diff is over 1 MB. The most is 1 MB.\n",
		);
		expect(wide.requests).toEqual([]);

		// The server refusing a change within the files and lines limits as too
		// large: its own words, not ours with numbers that say it fits.
		const server = await world("one-file");
		server.answer(
			"POST",
			"/api/v1/local-reviews",
			SHAPES.error(413, "too_large", "The server's own words for too_large."),
		);
		expect(await server.run("review")).toBe(2);
		expect(server.stderr()).toBe("The server's own words for too_large.\n");
	});

	test("with --untracked, an untracked symlink to a folder is named on the Not sent line", async () => {
		const found = await world("links");
		found.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_k"));
		found.answer("GET", "/api/v1/local-reviews/lr_k", SHAPES.done("lr_k", [], [], 5));
		expect(await found.run("review", "--untracked")).toBe(0);
		// What git answers for it: exit 1, an error, and no diff.
		expect(
			found.git.git.get(
				JSON.stringify([
					"-C",
					ROOT,
					"diff",
					...DIFF,
					"--no-index",
					"--",
					"/dev/null",
					"untracked-dirlink",
				]),
			),
		).toEqual({
			code: 1,
			stdout: "",
			stderr: "error: Could not access 'untracked-dirlink/null'\n",
		});
		expect(found.stderr()).toBe("Not sent: untracked-dirlink\n");
		const [post] = found.posts();
		expect(JSON.stringify(post?.body).includes("untracked-dirlink")).toBe(false);
	});

	test("a staged review during a merge with conflicts stops with plain words, reads no file and sends nothing", async () => {
		const recorded = await fixture("stage-name");
		const base = "1b935b9f08f28766a2c9c1c7b3025410c102fdfe";
		// The staged diff git wrote during the merge holds the unmerged path's line.
		expect(gitOutput(recorded, ["-C", ROOT, "diff", "--cached", ...DIFF, "-M", base])).toContain(
			"\n* Unmerged path foo\n",
		);
		const found = new World(recorded);
		expect(await found.run("review", "--staged")).toBe(2);
		expect(found.stderr()).toBe(
			"This branch is in the middle of a merge with conflicts. Finish the merge, then review again.\n",
		);
		expect(found.stdout()).toBe("");
		expect(found.requests).toEqual([]);
		expect(found.gitCalls.filter((args) => subcommand(args) === "show")).toEqual([]);
	});

	test("a redirect from Sensor's address ends the command at once with plain words, is never followed and is tried nowhere again", async () => {
		const ELSEWHERE = "https://elsewhere.test/collect";
		type Seen = { readonly url: string; readonly redirect: string };
		/**
		 * A fetch that answers 302 to `target` as a real fetch would: with
		 * redirect "error" it rejects, with "manual" it hands back the 302, and
		 * otherwise it follows, sending the request again to the new address.
		 */
		function redirecting(
			found: World,
			target: string,
			seen: Seen[],
			followed: string[],
		): FetchLike {
			const base = found.io().fetch;
			return async (url, init) => {
				seen.push({ url, redirect: init.redirect ?? "follow" });
				if (`${init.method ?? "GET"} ${url}` !== target) {
					return await base(url, init);
				}
				switch (init.redirect ?? "follow") {
					case "error":
						throw new TypeError("fetch failed: redirect refused");
					case "manual":
						return new Response(null, { status: 302, headers: { location: ELSEWHERE } });
					default:
						followed.push(`${ELSEWHERE} ${new Headers(init.headers).get("authorization") ?? ""}`);
						return new Response("{}", { status: 200 });
				}
			};
		}
		const sites: readonly {
			readonly target: string;
			readonly argv: readonly string[];
			readonly code: number;
			readonly stderr: string;
			readonly prepare: (found: World) => void;
			readonly toTarget: number;
		}[] = [
			{
				target: `GET ${API}/api/v1/me`,
				argv: ["whoami"],
				code: 3,
				stderr: `${REDIRECTED}\n`,
				prepare: () => {},
				toTarget: 1,
			},
			{
				// Not sent again, as a network failure's POST is: a redirect is an answer.
				target: `POST ${API}/api/v1/local-reviews`,
				argv: ["review"],
				code: 3,
				stderr: `${REDIRECTED}\n`,
				prepare: () => {},
				toTarget: 1,
			},
			{
				// A redirected poll ends the wait at once, long before --timeout.
				target: `GET ${API}/api/v1/local-reviews/lr_r`,
				argv: ["review", "--timeout", "600"],
				code: 3,
				stderr: `${REDIRECTED}\n`,
				prepare: (found) => found.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_r")),
				toTarget: 1,
			},
			{
				target: `GET ${API}/api/v1/findings?repository=acme%2Fapi&pr=12&state=open&limit=100`,
				argv: ["findings", "12", "--repo", "acme/api"],
				code: 3,
				stderr: `${REDIRECTED}\n`,
				prepare: () => {},
				toTarget: 1,
			},
		];
		for (const site of sites) {
			const found = await world("one-file");
			site.prepare(found);
			const seen: Seen[] = [];
			const followed: string[] = [];
			const code = await main([...site.argv], {
				...found.io(),
				fetch: redirecting(found, site.target, seen, followed),
			});
			expect({ site: site.target, code, stderr: found.stderr() }).toEqual({
				site: site.target,
				code: site.code,
				stderr: site.stderr,
			});
			expect(followed).toEqual([]);
			expect(seen.filter((call) => call.url.startsWith("https://elsewhere.test"))).toEqual([]);
			expect(seen.every((call) => call.redirect === "manual")).toBe(true);
			expect(found.sleeps).toEqual([]);
			expect(seen.filter((call) => site.target.endsWith(` ${call.url}`)).length).toBe(
				site.toTarget,
			);
			expect(found.unknown).toEqual([]);
			for (const secret of [TOKEN, TOKEN.slice(9)]) {
				expect(found.stdout().includes(secret)).toBe(false);
				expect(found.stderr().includes(secret)).toBe(false);
			}
		}
	});

	test("when stderr is a terminal, Reviewing... is said once on stderr and stdout holds only the result", async () => {
		const found = await oneFileReview([HIGH]);
		found.isTty = true;
		expect(await found.run("review")).toBe(1);
		expect(found.stderr()).toBe("Reviewing...\n");
		expect(found.stdout()).toBe(HIGH_TEXT);
	});

	test("Ctrl-C at the hidden token prompt ends with exit code 130 and prints nothing", async () => {
		const found = await world("one-file");
		found.env = { HOME, SENSOR_API_URL: API };
		found.secretStopped = true;
		expect(await found.run("login")).toBe(130);
		expect(found.stdout()).toBe("");
		expect(found.stderr()).toBe("");
		expect(found.writes).toEqual([]);
		expect(found.requests).toEqual([]);
	});

	test("on disk, a folder at a changed file's path is refused by the check made after opening it", () => {
		const top = mkdtempSync(join(tmpdir(), "sensor-cli-folder-"));
		onTestFinished(() => rmSync(top, { recursive: true, force: true }));
		mkdirSync(join(top, "src", "billing.ts"), { recursive: true });
		writeFileSync(join(top, "src", "billing.ts", "inside.txt"), "not read\n");
		expect(readWorkingFileFromDisk(top, "src/billing.ts")).toEqual({ kind: "not a file" });
	});

	test("a socket or a device at a changed file's path is not a file: exit 2 with its name, nothing sent", async () => {
		// A device on disk.
		expect(readWorkingFileFromDisk("/dev", "null")).toEqual({ kind: "not a file" });
		// A socket at the changed file's path in a temporary folder, while something holds it open (a
		// socket file, no port).
		const top = mkdtempSync(join(tmpdir(), "sensor-cli-socket-"));
		onTestFinished(() => rmSync(top, { recursive: true, force: true }));
		mkdirSync(join(top, "src"));
		const server = createServer();
		await new Promise<void>((listening) =>
			server.listen(join(top, "src", "billing.ts"), listening),
		);
		try {
			expect(readWorkingFileFromDisk(top, "src/billing.ts")).toEqual({ kind: "not a file" });
			const found = await world("one-file");
			const code = await main(["review"], {
				...found.io(),
				readWorkingFile: async (_root, path) => readWorkingFileFromDisk(top, path),
			});
			expect({ code, stderr: found.stderr() }).toEqual({
				code: 2,
				stderr: "src/billing.ts is not a file in this repository, so it was not sent.\n",
			});
			expect(found.posts()).toEqual([]);
		} finally {
			await new Promise<void>((closed) => server.close(() => closed()));
		}
	});

	test("a request over 2 MB to send is refused before it is sent, with the server's own words for it", async () => {
		const found = await world("seven-files");
		// Seven files of 200 KiB, within each limit in bytes (1.4 MiB in all), whose quotes JSON doubles.
		for (const path of [...found.disk.keys()].filter((one) => one.startsWith(`${ROOT}/src/`))) {
			found.disk.set(path, '"'.repeat(200 * 1024));
		}
		expect(await found.run("review")).toBe(2);
		expect(found.stderr()).toBe(
			"This change is too large to review here: it comes to over 2 MB to send. The most is 2 MB.\n",
		);
		expect(found.requests).toEqual([]);
	});
});

describe("w11-fix (1): a review stopped because reviews are turned off", () => {
	test("w11-fix (1) the server answering reviews_off (403) at the request, or a review it ended refused reviews_off in its job: exit 2 with the sentence the Sensor check gives", async () => {
		const asked = await world("one-file");
		asked.answer(
			"POST",
			"/api/v1/local-reviews",
			SHAPES.error(403, "reviews_off", "The server's own words for reviews_off."),
		);
		expect(await asked.run("review")).toBe(2);
		expect(asked.stdout()).toBe("");
		expect(asked.stderr()).toBe("Reviews are turned off for this repository.\n");

		const ended = await world("one-file");
		ended.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_off"));
		ended.answer(
			"GET",
			"/api/v1/local-reviews/lr_off",
			SHAPES.ended("lr_off", "refused", "reviews_off"),
		);
		expect(await ended.run("review")).toBe(2);
		expect(ended.stdout()).toBe("");
		expect(ended.stderr()).toBe("Reviews are turned off for this repository.\n");
	});
});

describe("w11-fix (2): a local review's failures say what happened", () => {
	test("w11-fix (2) the server answering 502 github_unavailable or 503 not_queued: exit 3 with each one's sentence; a review it ended refused not_available or plan_does_not_allow in its job: exit 2 with the request's own sentence for it", async () => {
		const github = await world("one-file");
		github.answer(
			"POST",
			"/api/v1/local-reviews",
			SHAPES.error(502, "github_unavailable", "The server's own words for github_unavailable."),
		);
		expect(await github.run("review")).toBe(3);
		expect(github.stderr()).toBe("Sensor could not read this repository from GitHub.\n");

		const queue = await world("one-file");
		queue.answer(
			"POST",
			"/api/v1/local-reviews",
			SHAPES.error(503, "not_queued", "The server's own words for not_queued."),
		);
		expect(await queue.run("review")).toBe(3);
		expect(queue.stderr()).toBe("The review could not finish. Try again.\n");

		for (const [reason, words] of [
			[
				"day_limit",
				"Your team has used today's reviews from the command line. Try again tomorrow.\n",
			],
			["not_available", "Reviews from the command line are not turned on yet.\n"],
			["plan_does_not_allow", "Reviews from the command line need a current Sensor plan.\n"],
		] as const) {
			const ended = await world("one-file");
			ended.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_s"));
			ended.answer("GET", "/api/v1/local-reviews/lr_s", SHAPES.ended("lr_s", "refused", reason));
			expect(await ended.run("review")).toBe(2);
			expect(ended.stdout()).toBe("");
			expect(ended.stderr()).toBe(words);
		}
	});
});

describe("true-words (4): a scope refusal names the scope that is missing", () => {
	test("true-words (4) the server refusing for a scope at the request, or while the tool waits: exit 2 with the server's own sentence, naming the scope missing", async () => {
		for (const scope of ["write:reviews", "read:reviews"] as const) {
			const asked = await world("one-file");
			asked.answer(
				"POST",
				"/api/v1/local-reviews",
				SHAPES.error(403, "forbidden_scope", `This token needs the ${scope} scope.`),
			);
			expect(await asked.run("review")).toBe(2);
			expect(asked.stdout()).toBe("");
			expect(asked.stderr()).toBe(`This token needs the ${scope} scope.\n`);
		}

		const waiting = await world("one-file");
		waiting.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_scope"));
		waiting.answer(
			"GET",
			"/api/v1/local-reviews/lr_scope",
			SHAPES.error(403, "forbidden_scope", "This token needs the read:reviews scope."),
		);
		expect(await waiting.run("review")).toBe(2);
		expect(waiting.stdout()).toBe("");
		expect(waiting.stderr()).toBe("This token needs the read:reviews scope.\n");
		expect(waiting.stderr().includes("write:reviews")).toBe(false);
	});
});

describe("true-words (8): a redirect names SENSOR_API_URL only when it is set", () => {
	/** `found`'s fetch, but every request to `site` answered 302 to another address, as a manual redirect hands it back. */
	function redirectingAt(found: World, site: string): FetchLike {
		const base = found.io().fetch;
		return async (url, init) =>
			url.startsWith(site)
				? new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } })
				: await base(url, init);
	}
	const STOPPED = "Sensor's address sent sensor to another address, so it stopped.";

	test("true-words (8) the address from the saved file or the built-in one: the redirect's line ends before Check SENSOR_API_URL", async () => {
		const saved = await world("one-file");
		saved.env = { HOME };
		saved.disk.set(CONFIG, `${JSON.stringify({ token: TOKEN, api: API })}\n`);
		expect(await main(["whoami"], { ...saved.io(), fetch: redirectingAt(saved, API) })).toBe(3);
		expect(saved.stderr()).toBe(`${STOPPED}\n`);

		const builtIn = await world("one-file");
		builtIn.env = { HOME, SENSOR_API_TOKEN: TOKEN };
		expect(await main(["whoami"], { ...builtIn.io(), fetch: redirectingAt(builtIn, APP) })).toBe(3);
		expect(builtIn.stderr()).toBe(`${STOPPED}\n`);

		const review = await world("one-file");
		review.env = { HOME };
		review.disk.set(CONFIG, `${JSON.stringify({ token: TOKEN, api: API })}\n`);
		expect(await main(["review"], { ...review.io(), fetch: redirectingAt(review, API) })).toBe(3);
		expect(review.stderr()).toBe(`${STOPPED}\n`);
	});

	test("true-words (8) (regression) with SENSOR_API_URL set, the redirect's line still ends Check SENSOR_API_URL.", async () => {
		const set = await world("one-file");
		expect(await main(["whoami"], { ...set.io(), fetch: redirectingAt(set, API) })).toBe(3);
		expect(set.stderr()).toBe(`${STOPPED} Check SENSOR_API_URL.\n`);
	});
});

// ---------------------------------------------------------------------------
// Autonomous autofix CLI & CI wiring (`sensor fix`, `sensor autofix`,
// `sensor review --auto-fix`).
// ---------------------------------------------------------------------------

describe("parseArgs for sensor fix, sensor autofix, and sensor review --auto-fix", () => {
	test("parses sensor fix and sensor autofix identically with autofix defaults", () => {
		const expected = {
			kind: "fix",
			scope: "all",
			base: null,
			commitRef: null,
			untracked: false,
			json: false,
			outputFormat: "text",
			prompt: null,
			failOn: "medium",
			timeoutS: 600,
			repo: null,
			maxRounds: 3,
			check: null,
			commit: false,
			push: false,
			allowDefaultBranch: false,
			printWorkflow: false,
		} as const;
		expect(parseArgs(["fix"])).toEqual(expected);
		expect(parseArgs(["autofix"])).toEqual(expected);
	});

	test("parses the exact workflow CLI invocation emitted by renderGithubAutofixWorkflow", () => {
		expect(
			parseArgs([
				"autofix",
				"--base",
				"origin/main",
				"--max-rounds",
				"4",
				"--fail-on",
				"high",
				"--check",
				"bun test",
				"--commit",
				"--push",
			]),
		).toEqual({
			kind: "fix",
			scope: "all",
			base: "origin/main",
			commitRef: null,
			untracked: false,
			json: false,
			outputFormat: "text",
			prompt: null,
			failOn: "high",
			timeoutS: 600,
			repo: null,
			maxRounds: 4,
			check: "bun test",
			commit: true,
			push: true,
			allowDefaultBranch: false,
			printWorkflow: false,
		});
	});

	test("parses all review + autofix options on sensor review --auto-fix and preserves high default on plain review", () => {
		expect(parseArgs(["review"])).toEqual({
			kind: "review",
			autoFix: false,
			scope: "all",
			base: null,
			commitRef: null,
			untracked: false,
			json: false,
			outputFormat: "text",
			prompt: null,
			failOn: "high",
			timeoutS: 600,
			repo: null,
			maxRounds: 3,
			check: null,
			commit: false,
			push: false,
			allowDefaultBranch: false,
			printWorkflow: false,
		});

		expect(
			parseArgs([
				"review",
				"--auto-fix",
				"--untracked",
				"--json",
				"--max-rounds=5",
				"--check=bun run check",
				"--commit",
				"--push",
				"--allow-default-branch",
				"--repo",
				"acme/api",
				"--timeout",
				"120",
			]),
		).toEqual({
			kind: "review",
			autoFix: true,
			scope: "all",
			base: null,
			commitRef: null,
			untracked: true,
			json: true,
			outputFormat: "json",
			prompt: null,
			failOn: "medium",
			timeoutS: 120,
			repo: "acme/api",
			maxRounds: 5,
			check: "bun run check",
			commit: true,
			push: true,
			allowDefaultBranch: true,
			printWorkflow: false,
		});

		expect(parseArgs(["review", "--auto-fix", "--print-workflow"])).toMatchObject({
			kind: "review",
			autoFix: true,
			printWorkflow: true,
		});
		expect(parseArgs(["fix", "--print-workflow", "--max-rounds", "1"])).toMatchObject({
			kind: "fix",
			maxRounds: 1,
			printWorkflow: true,
		});
	});

	test("rejects invalid --max-rounds, --push without --commit, blank --check, and autofix flags on plain review", () => {
		for (const badRounds of [
			["fix", "--max-rounds", "0"],
			["fix", "--max-rounds", "6"],
			["fix", "--max-rounds", "-1"],
			["fix", "--max-rounds=-1"],
			["fix", "--max-rounds", "2.5"],
			["fix", "--max-rounds", "abc"],
			["fix", "--max-rounds="],
			["autofix", "--max-rounds", "99"],
			["review", "--auto-fix", "--max-rounds", "0"],
		]) {
			const parsed = parseArgs(badRounds);
			expect(parsed.kind).toBe("usage error");
		}

		for (const pushWithoutCommit of [
			["fix", "--push"],
			["autofix", "--push"],
			["review", "--auto-fix", "--push"],
		]) {
			expect(parseArgs(pushWithoutCommit)).toEqual({
				kind: "usage error",
				message: "--push requires --commit.",
			});
		}

		expect(parseArgs(["fix", "--check", "   "])).toEqual({
			kind: "usage error",
			message: "--check needs a non-empty command.",
		});

		for (const plainReviewWithAutofixFlag of [
			["review", "--max-rounds", "2"],
			["review", "--check", "bun test"],
			["review", "--commit"],
			["review", "--push"],
			["review", "--allow-default-branch"],
			["review", "--print-workflow"],
		]) {
			const parsed = parseArgs(plainReviewWithAutofixFlag);
			expect(parsed.kind).toBe("usage error");
			if (parsed.kind === "usage error") {
				expect(parsed.message).toContain("--auto-fix");
			}
		}
	});

	test("rejects --staged and --committed when autoFix is true, while keeping them valid on plain review", async () => {
		for (const badScope of [
			["fix", "--staged"],
			["fix", "--committed"],
			["fix", "--staged", "--committed"],
			["autofix", "--staged"],
			["autofix", "--committed"],
			["review", "--auto-fix", "--staged"],
			["review", "--auto-fix", "--committed"],
		]) {
			const parsed = parseArgs(badScope);
			expect(parsed.kind).toBe("usage error");
			if (parsed.kind === "usage error") {
				expect(parsed.message).toContain("working tree");
				expect(parsed.message).not.toMatch(/[–—]/);
			}
		}

		expect(parseArgs(["review", "--staged"])).toMatchObject({
			kind: "review",
			autoFix: false,
			scope: "staged",
		});
		expect(parseArgs(["review", "--committed"])).toMatchObject({
			kind: "review",
			autoFix: false,
			scope: "committed",
		});

		const cliRun = await world("three-states");
		expect(await cliRun.run("fix", "--staged")).toBe(2);
		expect(cliRun.stdout()).toBe("");
		expect(cliRun.stderr()).toBe(
			"--staged cannot be used with autofix because patches are applied to working tree files.\n",
		);
		expect(cliRun.gitCalls).toEqual([]);
		expect(cliRun.requests).toEqual([]);
	});
});

describe("formatAutofixResult and exitCodeForAutofix", () => {
	function sampleResult(overrides: Partial<RunAutofixResult>): RunAutofixResult {
		return {
			status: "clean",
			roundsExecuted: 1,
			maxRounds: 3,
			failOn: "medium",
			modifiedFiles: [],
			remainingBlockingFindings: [],
			rounds: [],
			rolledBack: false,
			...overrides,
		};
	}

	test("maps every autofix status to the expected exit code", () => {
		expect(exitCodeForAutofix(sampleResult({ status: "clean" }))).toBe(0);
		expect(exitCodeForAutofix(sampleResult({ status: "no_fixable_findings" }))).toBe(1);
		expect(exitCodeForAutofix(sampleResult({ status: "stalled" }))).toBe(1);
		expect(exitCodeForAutofix(sampleResult({ status: "check_failed" }))).toBe(1);
		expect(exitCodeForAutofix(sampleResult({ status: "max_rounds_reached" }))).toBe(1);
		expect(exitCodeForAutofix(sampleResult({ status: "review_failed" }))).toBe(3);
		expect(exitCodeForAutofix(sampleResult({ status: "write_failed" }))).toBe(3);
		expect(exitCodeForAutofix(sampleResult({ status: "git_failed" }))).toBe(3);
	});

	test("formats plain-language summaries without em/en dashes or model names", () => {
		const rendered = [
			formatAutofixResult(sampleResult({ status: "clean" })),
			formatAutofixResult(
				sampleResult({
					status: "clean",
					roundsExecuted: 2,
					modifiedFiles: ["src/billing.ts"],
					git: { branch: "feature-x", committed: true, pushed: true, remote: "origin" },
				}),
			),
			formatAutofixResult(
				sampleResult({
					status: "check_failed",
					roundsExecuted: 1,
					rolledBack: true,
					reason: "Verification check failed with exit code 1; round edits were rolled back.",
					rounds: [
						{
							round: 1,
							finalCheck: false,
							totalFindings: 1,
							blockingFindings: 1,
							appliedCount: 1,
							skippedCount: 0,
							modifiedFiles: ["src/billing.ts"],
							stateHash: "abc",
							checkResult: { ok: false, exitCode: 1, output: "FAIL src/billing.test.ts" },
							rolledBack: true,
						},
					],
				}),
			),
			formatAutofixResult(
				sampleResult({
					status: "max_rounds_reached",
					roundsExecuted: 3,
					maxRounds: 3,
					remainingBlockingFindings: [
						{
							id: "f1",
							severity: "high",
							file: "src/billing.ts",
							line: 2,
							title: "Refund guard missing",
							body: "Check refunded before sending.",
							suggested_fix: null,
						},
					],
				}),
			),
			formatAutofixResult(
				sampleResult({
					status: "git_failed",
					modifiedFiles: ["src/billing.ts"],
					reason: 'Refusing to commit or push directly to default branch "main".',
				}),
			),
		];
		const combined = rendered.join("\n");
		expect(combined).not.toMatch(/[–—]/);
		expect(combined).not.toMatch(/anthropic|claude|sonnet|\bopus\b|\bhaiku\b|openai|gpt-|gemini/i);
		expect(rendered[1]).toContain("Sensor autofix is clean after 2 rounds (1 file updated).");
		expect(rendered[1]).toContain("Git: committed and pushed to origin/feature-x.");
		expect(rendered[2]).toContain("edits were rolled back");
		expect(rendered[2]).toContain("FAIL src/billing.test.ts");
		expect(rendered[3]).toContain("Remaining blocking findings (medium and above): 1.");
	});
});

describe("sensor fix / autofix / review --auto-fix end-to-end", () => {
	const BILLING_FIX = [
		"<<<<<<< SEARCH",
		"\tsendRefund(order.id, order.total);",
		"=======",
		"\tif (order.refunded) return;",
		"\tsendRefund(order.id, order.total);",
		">>>>>>> REPLACE",
	].join("\n");

	const BILLING_ORIGINAL =
		"export function refund(order: Order): void {\n\tsendRefund(order.id, order.total);\n\torder.refunded = true;\n}\n\nexport function total(order: Order): number {\n\treturn order.lines.reduce((sum, line) => sum + line.price, 0);\n}\n";

	const BILLING_PATCHED =
		"export function refund(order: Order): void {\n\tif (order.refunded) return;\n\tsendRefund(order.id, order.total);\n\torder.refunded = true;\n}\n\nexport function total(order: Order): number {\n\treturn order.lines.reduce((sum, line) => sum + line.price, 0);\n}\n";

	const PATCHED_DIFF = [
		"diff --git a/src/billing.ts b/src/billing.ts",
		"index 3a7b9c7..9f1d2e3 100644",
		"--- a/src/billing.ts",
		"+++ b/src/billing.ts",
		"@@ -1,7 +1,5 @@",
		" export function refund(order: Order): void {",
		"-\tif (order.refunded) {",
		"-\t\treturn;",
		"-\t}",
		"+\tif (order.refunded) return;",
		" \tsendRefund(order.id, order.total);",
		" \torder.refunded = true;",
		" }",
		"",
	].join("\n");

	const FIXABLE_HIGH = SHAPES.localFinding(
		"high",
		"src/billing.ts",
		2,
		"Refund can run twice when the webhook is sent again",
		"Guard against duplicate refunds before calling sendRefund.",
		BILLING_FIX,
	);

	async function autofixWorld(): Promise<World> {
		const found = await world("one-file");
		const diffArgs = JSON.stringify(["-C", ROOT, "diff", ...DIFF, "-M", ONE_FILE_BASE]);
		const originalDiff = found.git.git.get(diffArgs)?.stdout ?? "";
		found.extraGit.set(diffArgs, () => ({
			code: 0,
			stdout:
				found.disk.get(`${ROOT}/src/billing.ts`) === BILLING_PATCHED ? PATCHED_DIFF : originalDiff,
			stderr: "",
		}));
		return found;
	}

	test("--print-workflow prints valid .github/workflows/sensor-autofix.yml and exits 0 with zero network or git calls", async () => {
		for (const argv of [
			["fix", "--print-workflow"],
			[
				"autofix",
				"--print-workflow",
				"--max-rounds",
				"2",
				"--fail-on",
				"high",
				"--check",
				"bun test",
			],
			["review", "--auto-fix", "--print-workflow", "--max-rounds", "4"],
		]) {
			const found = await world("not-a-repo");
			found.env = {};
			expect(await found.run(...argv)).toBe(0);
			expect(found.stderr()).toBe("");
			expect(found.requests).toEqual([]);
			expect(found.gitCalls).toEqual([]);
		}

		const custom = await world("not-a-repo");
		custom.env = {};
		expect(
			await custom.run(
				"fix",
				"--print-workflow",
				"--max-rounds",
				"2",
				"--fail-on",
				"high",
				"--check",
				"bun test",
			),
		).toBe(0);
		expect(custom.stdout()).toBe(
			renderGithubAutofixWorkflow({
				maxRounds: 2,
				failOn: "high",
				checkCommand: "bun test",
			}),
		);
		expect(custom.stdout()).toContain("npx --yes @sensor-dev/cli@0.2.0 autofix");
		expect(custom.stdout()).toContain('SENSOR_AUTOFIX_CHECK: "bun test"');
		expect(custom.requests).toEqual([]);
		expect(custom.gitCalls).toEqual([]);

		// Unsafe expression injection in --check is rejected cleanly with exit 2.
		const unsafe = await world("not-a-repo");
		unsafe.env = {};
		const injectedExpr = ["echo $", "{{ secrets.TOKEN }}"].join("");
		expect(await unsafe.run("fix", "--print-workflow", "--check", injectedExpr)).toBe(2);
		expect(unsafe.stdout()).toBe("");
		expect(unsafe.stderr()).toContain("workflow expressions are not allowed");
	});

	test("sensor fix, sensor autofix, and sensor review --auto-fix converge from blocking finding to clean (text and --json)", async () => {
		// Human-readable output via `sensor fix`
		const textRun = await autofixWorld();
		textRun.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_r1"), SHAPES.queued("lr_r2"));
		textRun.answer("GET", "/api/v1/local-reviews/lr_r1", SHAPES.done("lr_r1", [FIXABLE_HIGH]));
		textRun.answer("GET", "/api/v1/local-reviews/lr_r2", SHAPES.done("lr_r2", []));

		expect(await textRun.run("fix")).toBe(0);
		expect(textRun.disk.get(`${ROOT}/src/billing.ts`)).toBe(BILLING_PATCHED);
		expect(textRun.stderr()).toBe("");
		expect(textRun.stdout()).toContain("Sensor autofix is clean after 2 rounds (1 file updated).");
		expect(textRun.stdout()).toContain("Modified files: src/billing.ts");

		// Round 2 POST payload must carry the patched file content and updated diff.
		const posts = textRun.posts();
		expect(posts).toHaveLength(2);
		expect(posts[0]?.body).toMatchObject({
			files: [{ path: "src/billing.ts", content: BILLING_ORIGINAL }],
		});
		expect(posts[1]?.body).toMatchObject({
			diff: PATCHED_DIFF,
			files: [{ path: "src/billing.ts", content: BILLING_PATCHED }],
		});

		// JSON output via `sensor review --auto-fix --json`
		const jsonRun = await autofixWorld();
		jsonRun.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_j1"), SHAPES.queued("lr_j2"));
		jsonRun.answer("GET", "/api/v1/local-reviews/lr_j1", SHAPES.done("lr_j1", [FIXABLE_HIGH]));
		jsonRun.answer("GET", "/api/v1/local-reviews/lr_j2", SHAPES.done("lr_j2", []));

		expect(await jsonRun.run("review", "--auto-fix", "--json")).toBe(0);
		expect(jsonRun.disk.get(`${ROOT}/src/billing.ts`)).toBe(BILLING_PATCHED);
		expect(jsonRun.stderr()).toBe("");
		const parsedJson: unknown = JSON.parse(jsonRun.stdout());
		expect(parsedJson).toMatchObject({
			status: "clean",
			roundsExecuted: 2,
			maxRounds: 3,
			failOn: "medium",
			modifiedFiles: ["src/billing.ts"],
			remainingBlockingFindings: [],
			rolledBack: false,
		});

		// `sensor autofix` alias behaves identically to `sensor fix`
		const aliasRun = await autofixWorld();
		aliasRun.answer(
			"POST",
			"/api/v1/local-reviews",
			SHAPES.queued("lr_a1"),
			SHAPES.queued("lr_a2"),
		);
		aliasRun.answer("GET", "/api/v1/local-reviews/lr_a1", SHAPES.done("lr_a1", [FIXABLE_HIGH]));
		aliasRun.answer("GET", "/api/v1/local-reviews/lr_a2", SHAPES.done("lr_a2", []));
		expect(await aliasRun.run("autofix", "--max-rounds", "3", "--fail-on", "medium")).toBe(0);
		expect(aliasRun.disk.get(`${ROOT}/src/billing.ts`)).toBe(BILLING_PATCHED);
	});

	test("rolls back edits atomically and exits 1 when --check fails", async () => {
		const found = await autofixWorld();
		found.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_chk"));
		found.answer("GET", "/api/v1/local-reviews/lr_chk", SHAPES.done("lr_chk", [FIXABLE_HIGH]));

		const checkCalls: { rootDir: string; command: string; sawPatched: boolean }[] = [];
		found.checkRunner = async (rootDir, command): Promise<AutofixCheckResult> => {
			checkCalls.push({
				rootDir,
				command,
				sawPatched: found.disk.get(`${ROOT}/src/billing.ts`) === BILLING_PATCHED,
			});
			return { ok: false, exitCode: 1, output: "FAIL src/billing.test.ts: expected 1 got 2" };
		};

		expect(await found.run("fix", "--check", "bun test")).toBe(1);
		expect(checkCalls).toEqual([{ rootDir: ROOT, command: "bun test", sawPatched: true }]);
		// Original working tree file is byte-for-byte restored after check failure.
		expect(found.disk.get(`${ROOT}/src/billing.ts`)).toBe(BILLING_ORIGINAL);
		expect(found.stdout()).toContain("verification check failed and edits were rolled back");
		expect(found.stdout()).toContain("FAIL src/billing.test.ts: expected 1 got 2");
		expect(found.stderr()).toBe("");
		// Only one review round ran; stopped immediately after rollback.
		expect(found.posts()).toHaveLength(1);
	});

	test("--commit --push stages modified files, commits with --only, and pushes on a non-default branch", async () => {
		const found = await autofixWorld();
		found.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_gp1"), SHAPES.queued("lr_gp2"));
		found.answer("GET", "/api/v1/local-reviews/lr_gp1", SHAPES.done("lr_gp1", [FIXABLE_HIGH]));
		found.answer("GET", "/api/v1/local-reviews/lr_gp2", SHAPES.done("lr_gp2", []));

		found.extraGit.set(JSON.stringify(["-C", ROOT, "rev-parse", "--abbrev-ref", "HEAD"]), {
			code: 0,
			stdout: "feature-x\n",
			stderr: "",
		});
		found.extraGit.set(
			JSON.stringify(["-C", ROOT, "status", "--porcelain=v1", "-z", "--", "src/billing.ts"]),
			{ code: 0, stdout: "", stderr: "" },
		);
		found.extraGit.set(
			JSON.stringify(["-C", ROOT, "diff", "--cached", "--name-only", "-z", "--", "src/billing.ts"]),
			{ code: 0, stdout: "", stderr: "" },
		);
		found.extraGit.set(JSON.stringify(["-C", ROOT, "add", "--", "src/billing.ts"]), {
			code: 0,
			stdout: "",
			stderr: "",
		});
		found.extraGit.set(
			JSON.stringify([
				"-C",
				ROOT,
				"commit",
				"--only",
				"-m",
				"fix: apply Sensor autofix suggestions",
				"--",
				"src/billing.ts",
			]),
			{
				code: 0,
				stdout: "[feature-x 1234567] fix: apply Sensor autofix suggestions\n",
				stderr: "",
			},
		);
		found.extraGit.set(
			JSON.stringify(["-C", ROOT, "push", "origin", "HEAD:refs/heads/feature-x"]),
			{ code: 0, stdout: "", stderr: "" },
		);

		expect(await found.run("autofix", "--commit", "--push")).toBe(0);
		expect(found.stdout()).toContain("Sensor autofix is clean after 2 rounds (1 file updated).");
		expect(found.stdout()).toContain("Git: committed and pushed to origin/feature-x.");
		expect(found.gitCalls).toContainEqual(["-C", ROOT, "add", "--", "src/billing.ts"]);
		expect(found.gitCalls).toContainEqual([
			"-C",
			ROOT,
			"commit",
			"--only",
			"-m",
			"fix: apply Sensor autofix suggestions",
			"--",
			"src/billing.ts",
		]);
		expect(found.gitCalls).toContainEqual([
			"-C",
			ROOT,
			"push",
			"origin",
			"HEAD:refs/heads/feature-x",
		]);
	});

	test("--commit refuses default branch unless --allow-default-branch is passed", async () => {
		const refused = await autofixWorld();
		refused.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_m1"), SHAPES.queued("lr_m2"));
		refused.answer("GET", "/api/v1/local-reviews/lr_m1", SHAPES.done("lr_m1", [FIXABLE_HIGH]));
		refused.answer("GET", "/api/v1/local-reviews/lr_m2", SHAPES.done("lr_m2", []));
		refused.extraGit.set(JSON.stringify(["-C", ROOT, "rev-parse", "--abbrev-ref", "HEAD"]), {
			code: 0,
			stdout: "main\n",
			stderr: "",
		});

		expect(await refused.run("fix", "--commit")).toBe(3);
		expect(refused.stdout()).toContain("git commit or push failed");
		expect(refused.stdout()).toContain('default branch "main"');
		expect(refused.disk.get(`${ROOT}/src/billing.ts`)).toBe(BILLING_ORIGINAL);
		expect(refused.gitCalls.some((args) => subcommand(args) === "commit")).toBe(false);

		const allowed = await autofixWorld();
		allowed.answer(
			"POST",
			"/api/v1/local-reviews",
			SHAPES.queued("lr_ma1"),
			SHAPES.queued("lr_ma2"),
		);
		allowed.answer("GET", "/api/v1/local-reviews/lr_ma1", SHAPES.done("lr_ma1", [FIXABLE_HIGH]));
		allowed.answer("GET", "/api/v1/local-reviews/lr_ma2", SHAPES.done("lr_ma2", []));
		allowed.extraGit.set(JSON.stringify(["-C", ROOT, "rev-parse", "--abbrev-ref", "HEAD"]), {
			code: 0,
			stdout: "main\n",
			stderr: "",
		});
		allowed.extraGit.set(
			JSON.stringify(["-C", ROOT, "status", "--porcelain=v1", "-z", "--", "src/billing.ts"]),
			{ code: 0, stdout: "", stderr: "" },
		);
		allowed.extraGit.set(
			JSON.stringify(["-C", ROOT, "diff", "--cached", "--name-only", "-z", "--", "src/billing.ts"]),
			{ code: 0, stdout: "", stderr: "" },
		);
		allowed.extraGit.set(JSON.stringify(["-C", ROOT, "add", "--", "src/billing.ts"]), {
			code: 0,
			stdout: "",
			stderr: "",
		});
		allowed.extraGit.set(
			JSON.stringify([
				"-C",
				ROOT,
				"commit",
				"--only",
				"-m",
				"fix: apply Sensor autofix suggestions",
				"--",
				"src/billing.ts",
			]),
			{ code: 0, stdout: "", stderr: "" },
		);

		expect(await allowed.run("fix", "--commit", "--allow-default-branch")).toBe(0);
		expect(allowed.stdout()).toContain("Git: committed on main.");
	});

	test("api.ts strictly parses optional structured replacement and sensor fix applies it when suggested_fix is null", async () => {
		const validReplacement = {
			start_line: 2,
			end_line: 2,
			old_code: "\tsendRefund(order.id, order.total);",
			new_code: "\tif (order.refunded) return;\n\tsendRefund(order.id, order.total);",
		};
		const findingWithReplacement = {
			id: "f_rep",
			severity: "high",
			file: "src/billing.ts",
			line: 2,
			title: "Refund can run twice",
			body: "Guard before calling sendRefund.",
			suggested_fix: null,
			replacement: validReplacement,
		};

		// 1. sensor review --json preserves structured replacement when present.
		const reviewRun = await oneFileReview([findingWithReplacement]);
		expect(await reviewRun.run("review", "--json")).toBe(1);
		const reviewParsed: unknown = JSON.parse(reviewRun.stdout());
		expect(reviewParsed).toMatchObject({
			findings: [{ replacement: validReplacement }],
		});

		// 2. sensor fix applies structured replacement even when suggested_fix is null.
		const fixRun = await autofixWorld();
		fixRun.answer(
			"POST",
			"/api/v1/local-reviews",
			SHAPES.queued("lr_rep1"),
			SHAPES.queued("lr_rep2"),
		);
		fixRun.answer(
			"GET",
			"/api/v1/local-reviews/lr_rep1",
			SHAPES.done("lr_rep1", [findingWithReplacement]),
		);
		fixRun.answer("GET", "/api/v1/local-reviews/lr_rep2", SHAPES.done("lr_rep2", []));
		expect(await fixRun.run("fix")).toBe(0);
		expect(fixRun.disk.get(`${ROOT}/src/billing.ts`)).toBe(BILLING_PATCHED);

		// 3. Malformed replacement objects fail closed in getLocalReview as unreadable.
		const invalidReplacements: readonly unknown[] = [
			"not-an-object",
			{ start_line: 0, end_line: 1, old_code: "a", new_code: "b" },
			{ start_line: 3, end_line: 2, old_code: "a", new_code: "b" },
			{ start_line: 1, end_line: 1, old_code: "", new_code: "b" },
			{ start_line: 1, end_line: 1, old_code: "a", new_code: 42 },
			{ start_line: 1, end_line: 1, old_code: "a\u001b[31m", new_code: "b" },
			{ start_line: 1, end_line: 1, old_code: "a", new_code: "b\u0000c" },
			{ start_line: 1, end_line: 1, old_code: "a\rb", new_code: "c" },
		];
		for (const badReplacement of invalidReplacements) {
			const badFetch: FetchLike = async () =>
				new Response(
					JSON.stringify({
						id: "lr_bad",
						status: "done",
						reason: null,
						repository: "acme/api",
						base_sha: ONE_FILE_BASE,
						branch: "feature-x",
						mode: "standard",
						files_reviewed: 1,
						files_not_read: [],
						findings: [
							{
								id: "1",
								severity: "high",
								file: "src/billing.ts",
								line: 2,
								title: "Issue",
								body: "Details",
								suggested_fix: null,
								replacement: badReplacement,
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			expect(await getLocalReview(badFetch, API, TOKEN, "lr_bad")).toEqual({
				kind: "unreadable",
				status: 200,
			});
		}
	});

	test("main.ts passes custom repo defaultBase (origin/trunk) into branch guard unless --allow-default-branch is set", async () => {
		const trunkRefused = await autofixWorld();
		trunkRefused.extraGit.set(
			JSON.stringify(["-C", ROOT, "symbolic-ref", "--quiet", "--short", "HEAD"]),
			{ code: 0, stdout: "trunk\n", stderr: "" },
		);
		trunkRefused.extraGit.set(
			JSON.stringify(["-C", ROOT, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]),
			{ code: 0, stdout: "refs/remotes/origin/trunk\n", stderr: "" },
		);
		trunkRefused.extraGit.set(JSON.stringify(["-C", ROOT, "merge-base", "HEAD", "origin/trunk"]), {
			code: 0,
			stdout: `${ONE_FILE_BASE}\n`,
			stderr: "",
		});
		trunkRefused.extraGit.set(JSON.stringify(["-C", ROOT, "rev-parse", "--abbrev-ref", "HEAD"]), {
			code: 0,
			stdout: "trunk\n",
			stderr: "",
		});
		trunkRefused.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_t1"));
		trunkRefused.answer("GET", "/api/v1/local-reviews/lr_t1", SHAPES.done("lr_t1", [FIXABLE_HIGH]));

		expect(await trunkRefused.run("fix", "--commit")).toBe(3);
		expect(trunkRefused.stdout()).toContain('default branch "trunk"');
		expect(trunkRefused.disk.get(`${ROOT}/src/billing.ts`)).toBe(BILLING_ORIGINAL);
		expect(trunkRefused.gitCalls.some((args) => subcommand(args) === "commit")).toBe(false);
	});

	test("--check enforces bounded timeout (default 300000ms) and atomically rolls back edits on timeout", async () => {
		expect(DEFAULT_CHECK_TIMEOUT_MS).toBe(300_000);
		const tmpDir = mkdtempSync(join(tmpdir(), "sensor-cli-check-timeout-"));
		onTestFinished(() => {
			rmSync(tmpDir, { recursive: true, force: true });
		});

		const timedOut = await defaultRunCheck(tmpDir, "sleep 5", 100);
		expect(timedOut.ok).toBe(false);
		expect(timedOut.exitCode).toBe(124);
		expect(timedOut.output).toContain("timed out after 100ms");

		// End-to-end through main() with checkTimeoutMs injected and defaultRunCheck active.
		const found = await autofixWorld();
		found.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_to"));
		found.answer("GET", "/api/v1/local-reviews/lr_to", SHAPES.done("lr_to", [FIXABLE_HIGH]));
		found.extraGit.set(JSON.stringify(["rev-parse", "--show-toplevel"]), {
			code: 0,
			stdout: `${tmpDir}\n`,
			stderr: "",
		});
		// Mirror every recorded git call from ROOT onto tmpDir so defaultRunCheck has a real cwd.
		for (const [key, value] of found.git.git) {
			const parsed: unknown = JSON.parse(key);
			if (
				Array.isArray(parsed) &&
				parsed.every((item) => typeof item === "string") &&
				parsed[0] === "-C" &&
				parsed[1] === ROOT
			) {
				found.extraGit.set(JSON.stringify(["-C", tmpDir, ...parsed.slice(2)]), value);
			}
		}
		found.disk.set(join(tmpDir, "src/billing.ts"), BILLING_ORIGINAL);

		const io: CliIo = { ...found.io(), checkTimeoutMs: 100 };
		const code = await main(["fix", "--check", "sleep 5"], io);
		expect(code).toBe(1);
		expect(found.disk.get(join(tmpDir, "src/billing.ts"))).toBe(BILLING_ORIGINAL);
		expect(found.stdout()).toContain("verification check failed and edits were rolled back");
		expect(found.stdout()).toContain("timed out after 100ms");
	});

	test("exits 1 on no_fixable_findings and exits 3 with review_failed when the API fails", async () => {
		const unfixable = await autofixWorld();
		unfixable.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_nf"));
		unfixable.answer("GET", "/api/v1/local-reviews/lr_nf", SHAPES.done("lr_nf", [HIGH]));
		expect(await unfixable.run("fix")).toBe(1);
		expect(unfixable.stdout()).toContain("remaining blocking findings have no verifiable patch");
		expect(unfixable.stdout()).toContain("Remaining blocking findings (medium and above): 1.");

		const failed = await autofixWorld();
		failed.answer("POST", "/api/v1/local-reviews", {
			status: 500,
			body: { error: { code: "internal", message: "" } },
		});
		expect(await failed.run("fix", "--json")).toBe(3);
		expect(JSON.parse(failed.stdout())).toMatchObject({
			status: "review_failed",
			reason: "Sensor could not answer. Try again.",
		});
	});
});

describe("@sensor-dev/cli bundled Node distribution", () => {
	test("cli:build produces an executable Node ESM bundle free of Bun APIs, dashes, and model-provider names", () => {
		const repoRoot = join(import.meta.dir, "..");
		const buildResult = spawnSync(process.execPath, ["run", "cli:build"], {
			cwd: repoRoot,
			encoding: "utf8",
		});
		expect(buildResult.error).toBeUndefined();
		expect(buildResult.status).toBe(0);

		const bundlePath = join(repoRoot, "src", "sensor-cli", "dist", "main.js");
		expect(statSync(bundlePath).mode & 0o111).toBeGreaterThan(0);

		const bundle = readFileSync(bundlePath, "utf8");
		expect(bundle.startsWith("#!/usr/bin/env node\n")).toBe(true);
		expect(bundle).not.toMatch(/\bBun\./);
		expect(bundle).not.toMatch(/[–—]/);
		expect(bundle).not.toMatch(
			/anthropic|claude|sonnet|\bopus\b|\bhaiku\b|openai|gpt-|gemini|openrouter/i,
		);

		const nodeBin = Bun.which("node");
		expect(nodeBin).not.toBeNull();
		if (nodeBin === null) {
			return;
		}

		const helpRun = spawnSync(nodeBin, [bundlePath, "--help"], {
			cwd: repoRoot,
			encoding: "utf8",
		});
		expect(helpRun.error).toBeUndefined();
		expect(helpRun.status).toBe(0);
		expect(helpRun.stderr).toBe("");
		expect(helpRun.stdout).toContain("sensor review");
		expect(helpRun.stdout).toContain("sensor fix");

		const versionRun = spawnSync(nodeBin, [bundlePath, "--version"], {
			cwd: repoRoot,
			encoding: "utf8",
		});
		expect(versionRun.error).toBeUndefined();
		expect(versionRun.status).toBe(0);
		expect(versionRun.stderr).toBe("");
		expect(versionRun.stdout).toBe("0.2.0\n");

		const reviewHelpRun = spawnSync(nodeBin, [bundlePath, "review", "--help"], {
			cwd: repoRoot,
			encoding: "utf8",
		});
		expect(reviewHelpRun.error).toBeUndefined();
		expect(reviewHelpRun.status).toBe(0);
		expect(reviewHelpRun.stderr).toBe("");
		expect(reviewHelpRun.stdout).toContain("-c, --commit <ref>");
		expect(reviewHelpRun.stdout).toContain("-p, --prompt <text>");
		expect(reviewHelpRun.stdout).toContain("--output-format <format>");

		const workflowRun = spawnSync(nodeBin, [bundlePath, "fix", "--print-workflow"], {
			cwd: repoRoot,
			encoding: "utf8",
		});
		expect(workflowRun.error).toBeUndefined();
		expect(workflowRun.status).toBe(0);
		expect(workflowRun.stderr).toBe("");
		expect(workflowRun.stdout).toBe(renderGithubAutofixWorkflow());
	});
});

// ---------------------------------------------------------------------------
// @sensor-dev/cli v0.2.0 upgrades: --commit/-c, --prompt/-p, --output-format stream-json.
// ---------------------------------------------------------------------------

function makeRealGitRepo(setup: (dir: string, git: (...args: string[]) => string) => void): {
	readonly dir: string;
	readonly git: (...args: string[]) => string;
} {
	const dir = mkdtempSync(join(tmpdir(), "sensor-cli-commit-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const git = (...args: string[]): string => {
		const res = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
		if (res.status !== 0) {
			throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
		}
		return res.stdout;
	};
	git("init", "-q");
	git("config", "user.email", "ada@example.com");
	git("config", "user.name", "Ada");
	git("remote", "add", "origin", "https://github.com/acme/api.git");
	setup(dir, git);
	return { dir, git };
}

async function runCliInRealRepo(
	dir: string,
	argv: readonly string[],
	answers: ReadonlyMap<string, Answer[]>,
	options?: { readonly isTty?: boolean },
): Promise<{
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly requests: Sent[];
}> {
	const out: string[] = [];
	const err: string[] = [];
	const requests: Sent[] = [];
	const queues = new Map<string, Answer[]>([...answers.entries()].map(([k, v]) => [k, [...v]]));
	let now = 1_000_000;
	const io: CliIo = {
		runGit: async (args) => {
			const res = spawnSync("git", [...args], {
				cwd: dir,
				encoding: "utf8",
				maxBuffer: 16 * 1024 * 1024,
			});
			return { code: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
		},
		readFile: async () => null,
		readWorkingFile: async (root, path) => readWorkingFileFromDisk(root, path),
		writeFile: async () => {},
		deleteFile: async () => false,
		env: { HOME, SENSOR_API_URL: API, SENSOR_API_TOKEN: TOKEN },
		fetch: async (url, init) => {
			const method = init.method ?? "GET";
			const rawBody = typeof init.body === "string" ? init.body : undefined;
			requests.push({
				method,
				url,
				headers: Object.fromEntries(new Headers(init.headers).entries()),
				body: rawBody === undefined ? undefined : JSON.parse(rawBody),
			});
			const list = queues.get(`${method} ${url}`);
			const next =
				list === undefined || list.length === 0
					? undefined
					: list.length > 1
						? list.shift()
						: list[0];
			if (next === undefined) {
				throw new Error(`Unexpected request: ${method} ${url}`);
			}
			if (next === "network error") {
				throw new Error("network down");
			}
			return new Response(JSON.stringify(next.body), {
				status: next.status,
				headers: { "content-type": "application/json" },
			});
		},
		sleep: async (ms) => {
			now += ms;
		},
		nowMs: () => now,
		stdout: (chunk) => {
			out.push(chunk);
		},
		stderr: (chunk) => {
			err.push(chunk);
		},
		isTty: options?.isTty ?? false,
		readSecretLine: async () => ({ kind: "stopped" }),
		readStdin: async () => "",
		randomBytes: (count) => Uint8Array.from({ length: count }, (_, i) => i),
	};
	const code = await main(argv, io);
	expect(out.join("")).not.toContain(TOKEN);
	expect(err.join("")).not.toContain(TOKEN);
	return { code, stdout: out.join(""), stderr: err.join(""), requests };
}

describe("v0.2.0 CLI flags: --commit/-c, --prompt/-p, --output-format, subcommand --help", () => {
	test("parses --commit/-c, --prompt/-p, --output-format, and subcommand --help cleanly", () => {
		expect(parseArgs(["review", "--commit", "HEAD~1"])).toMatchObject({
			kind: "review",
			scope: "commit",
			commitRef: "HEAD~1",
			commit: false,
		});
		expect(parseArgs(["review", "-c", "abc1234"])).toMatchObject({
			kind: "review",
			scope: "commit",
			commitRef: "abc1234",
			commit: false,
		});
		expect(parseArgs(["review", "--commit=v0.2.0"])).toMatchObject({
			kind: "review",
			scope: "commit",
			commitRef: "v0.2.0",
		});
		expect(parseArgs(["review", "-c=HEAD^"])).toMatchObject({
			kind: "review",
			scope: "commit",
			commitRef: "HEAD^",
		});
		expect(parseArgs(["review", "--prompt", "  Focus on auth  "])).toMatchObject({
			kind: "review",
			prompt: "Focus on auth",
		});
		expect(parseArgs(["review", "-p", "Check races"])).toMatchObject({
			kind: "review",
			prompt: "Check races",
		});
		expect(parseArgs(["fix", "-p", "Focus on null checks"])).toMatchObject({
			kind: "fix",
			prompt: "Focus on null checks",
		});
		expect(parseArgs(["review", "--output-format", "stream-json"])).toMatchObject({
			kind: "review",
			outputFormat: "stream-json",
			json: false,
		});
		expect(parseArgs(["review", "--output-format=json", "--json"])).toMatchObject({
			kind: "review",
			outputFormat: "json",
			json: true,
		});
		expect(parseArgs(["review", "--help"])).toEqual({ kind: "help" });
		expect(parseArgs(["review", "-h"])).toEqual({ kind: "help" });
		expect(parseArgs(["fix", "--help"])).toEqual({ kind: "help" });
		expect(parseArgs(["findings", "--help"])).toEqual({ kind: "help" });
		expect(parseArgs(["login", "--help"])).toEqual({ kind: "help" });
		expect(parseArgs(["review", "--prompt", "--help"])).toEqual({
			kind: "usage error",
			message: "--prompt needs a value.",
		});
	});

	test("rejects dangerous --commit/-c refs, mutual exclusivity, invalid --prompt, and conflicting --output-format with exit code 2", async () => {
		for (const badRef of [
			["review", "--commit", "-n"],
			["review", "--commit=-evil"],
			["review", "--commit=--upload-pack=sh"],
			["review", "-c", "-bad"],
			["review", "-c=--exec=id"],
			["review", "--commit", "HEAD~2..HEAD"],
			["review", "-c", "main...feature"],
			["review", "--commit", "HEAD main"],
			["review", "--commit", "HEAD\nmain"],
			["review", "--commit", "HEAD\t1"],
			["review", "--commit", "HEAD\u0000"],
			["review", "--commit", "HEAD:src/a.ts"],
			["review", "--commit", ""],
			["review", "--commit="],
			["review", "-c="],
		]) {
			expect(parseArgs(badRef)).toEqual({
				kind: "usage error",
				message: "Invalid commit reference.",
			});
		}

		for (const exclusive of [
			["review", "--commit", "HEAD", "--staged"],
			["review", "--commit", "HEAD", "--committed"],
			["review", "--commit", "HEAD", "--base", "origin/main"],
			["review", "--commit", "HEAD", "--untracked"],
			["review", "-c", "HEAD", "--staged"],
			["review", "--staged", "--commit", "HEAD"],
		]) {
			const parsed = parseArgs(exclusive);
			expect(parsed.kind).toBe("usage error");
			if (parsed.kind === "usage error") {
				expect(parsed.message).toContain("--commit cannot be combined");
			}
		}

		// Autofix rejects --commit <ref>, -c <ref>, and --output-format stream-json.
		expect(parseArgs(["review", "--auto-fix", "--commit", "HEAD"]).kind).toBe("usage error");
		expect(parseArgs(["fix", "-c", "HEAD"]).kind).toBe("usage error");
		expect(parseArgs(["fix", "--output-format", "stream-json"]).kind).toBe("usage error");

		// Prompt client-side validation: non-empty and <= 500 chars.
		expect(parseArgs(["review", "--prompt", "   "]).kind).toBe("usage error");
		expect(parseArgs(["review", "-p", ""]).kind).toBe("usage error");
		expect(parseArgs(["review", "--prompt", "x".repeat(501)]).kind).toBe("usage error");
		expect(parseArgs(["review", "-p", "x".repeat(500)])).toMatchObject({
			kind: "review",
			prompt: "x".repeat(500),
		});

		// Conflicting --json and --output-format.
		expect(parseArgs(["review", "--json", "--output-format", "text"]).kind).toBe("usage error");
		expect(parseArgs(["review", "--json", "--output-format", "stream-json"]).kind).toBe(
			"usage error",
		);
		expect(parseArgs(["review", "--output-format", "yaml"]).kind).toBe("usage error");

		// Running via main() returns exit code 2 with zero git or network calls.
		const cli = await world("one-file");
		expect(await cli.run("review", "--commit", "HEAD~1..HEAD")).toBe(2);
		expect(cli.stderr()).toBe("Invalid commit reference.\n");
		expect(cli.gitCalls).toEqual([]);
		expect(cli.requests).toEqual([]);
	});

	test("--commit <ref> reviews regular and root commits with real git, strips secrets, skips binaries, and reads file contents at <ref>", async () => {
		let rootSha = "";
		let secondSha = "";
		const { dir } = makeRealGitRepo((repoDir, git) => {
			mkdirSync(join(repoDir, "src"), { recursive: true });
			writeFileSync(join(repoDir, "src", "init.ts"), "export const v = 1;\n");
			writeFileSync(join(repoDir, ".env"), "SECRET=root-secret\n");
			git("add", "src/init.ts", ".env");
			git("commit", "-qm", "root commit");
			rootSha = git("rev-parse", "HEAD").trim();

			writeFileSync(
				join(repoDir, "src", "init.ts"),
				"export const v = 2;\nexport const ok = true;\n",
			);
			writeFileSync(join(repoDir, "server.pem"), "PRIVATE KEY MATERIAL\n");
			writeFileSync(join(repoDir, "icon.bin"), Buffer.from([0, 1, 2, 3, 255, 0]));
			git("add", "src/init.ts", "server.pem", "icon.bin");
			git("commit", "-qm", "second commit");
			secondSha = git("rev-parse", "HEAD").trim();

			// Modify working tree AFTER second commit to prove --commit reads git show <sha>:<path>, not disk!
			writeFileSync(join(repoDir, "src", "init.ts"), "export const v = 999;\n");
		});

		// 1. Regular commit (secondSha): diffs rootSha..secondSha, reads file at secondSha, strips server.pem, skips binary icon.bin.
		const regularAnswers = new Map<string, Answer[]>([
			[`POST ${API}/api/v1/local-reviews`, [SHAPES.queued("lr_commit_regular")]],
			[
				`GET ${API}/api/v1/local-reviews/lr_commit_regular`,
				[SHAPES.done("lr_commit_regular", [], ["icon.bin"], 1)],
			],
		]);
		const regular = await runCliInRealRepo(
			dir,
			["review", "-c", secondSha, "--prompt", "Focus on init.ts"],
			regularAnswers,
		);
		expect(regular.code).toBe(0);
		expect(regular.stderr).toBe("Not sent: server.pem\n");
		expect(regular.stdout).toContain(
			`in commit ${secondSha.slice(0, 7)} against ${rootSha.slice(0, 7)}`,
		);
		const regularBody = regular.requests[0]?.body;
		expect(field(regularBody, "base_sha")).toBe(rootSha);
		expect(field(regularBody, "prompt")).toBe("Focus on init.ts");
		expect(String(field(regularBody, "diff"))).not.toContain("PRIVATE KEY MATERIAL");
		expect(String(field(regularBody, "diff"))).not.toContain("server.pem");
		expect(field(regularBody, "files")).toEqual([
			{ path: "src/init.ts", content: "export const v = 2;\nexport const ok = true;\n" },
		]);

		// 2. Root commit (rootSha): uses git diff-tree --root --patch --no-commit-id, strips .env, reads file at rootSha.
		const rootAnswers = new Map<string, Answer[]>([
			[`POST ${API}/api/v1/local-reviews`, [SHAPES.queued("lr_commit_root")]],
			[
				`GET ${API}/api/v1/local-reviews/lr_commit_root`,
				[SHAPES.done("lr_commit_root", [], [], 1)],
			],
		]);
		const rootRun = await runCliInRealRepo(dir, ["review", "--commit", rootSha], rootAnswers);
		expect(rootRun.code).toBe(0);
		expect(rootRun.stderr).toBe("Not sent: .env\n");
		expect(rootRun.stdout).toContain(`in commit ${rootSha.slice(0, 7)}.`);
		const rootBody = rootRun.requests[0]?.body;
		expect(field(rootBody, "base_sha")).toBe(rootSha);
		expect(String(field(rootBody, "diff"))).not.toContain("root-secret");
		expect(field(rootBody, "files")).toEqual([
			{ path: "src/init.ts", content: "export const v = 1;\n" },
		]);

		// 3. Unknown commit exits 2 cleanly.
		const missing = await runCliInRealRepo(
			dir,
			["review", "--commit", "nonexistent_ref_xyz"],
			new Map(),
		);
		expect(missing.code).toBe(2);
		expect(missing.stderr).toBe("Could not find commit nonexistent_ref_xyz.\n");
		expect(missing.requests).toEqual([]);
	});

	test("--output-format stream-json emits valid NDJSON start/status/finding/result lines and preserves exact exit codes", async () => {
		// 1. Happy path with status transitions (queued -> running -> done) and findings exceeding --fail-on (exit 1).
		const w = await world("one-file");
		const f1 = SHAPES.localFinding("high", "src/billing.ts", 2, "Missing check", "Check null.");
		const f2 = SHAPES.localFinding("low", "src/billing.ts", 3, "Minor note", "Small nit.");
		w.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_stream_1"));
		w.answer(
			"GET",
			"/api/v1/local-reviews/lr_stream_1",
			SHAPES.pending("lr_stream_1", "queued"),
			SHAPES.pending("lr_stream_1", "running"),
			SHAPES.pending("lr_stream_1", "running"),
			SHAPES.done("lr_stream_1", [f1, f2], [], 1),
		);
		w.isTty = true;
		const code1 = await w.run(
			"review",
			"--output-format",
			"stream-json",
			"--prompt",
			"Focus on null safety",
		);
		expect(code1).toBe(1);
		expect(w.stderr()).toBe("");
		expect(field(w.requests[0]?.body, "prompt")).toBe("Focus on null safety");

		const lines = w.stdout().trim().split("\n");
		const events: unknown[] = lines.map((line) => JSON.parse(line));
		expect(events).toHaveLength(6);
		expect(events[0]).toEqual({
			type: "start",
			schema_version: 1,
			mode: "working",
			files: 1,
			added_lines: 0,
			removed_lines: 3,
		});
		expect(events[1]).toEqual({ type: "status", review_id: "lr_stream_1", status: "queued" });
		expect(events[2]).toEqual({ type: "status", review_id: "lr_stream_1", status: "running" });
		expect(events[3]).toEqual({ type: "finding", review_id: "lr_stream_1", finding: f1 });
		expect(events[4]).toEqual({ type: "finding", review_id: "lr_stream_1", finding: f2 });
		expect(events[5]).toEqual({
			type: "result",
			schema_version: 1,
			review_id: "lr_stream_1",
			status: "done",
			summary: "Sensor reviewed 1 file. 2 findings.",
			findings_count: 2,
			exit_code: 1,
		});

		// 2. Clean exit 0 when below --fail-on threshold in --commit mode (includes commit SHA on start event).
		let childSha = "";
		const { dir } = makeRealGitRepo((repoDir, git) => {
			writeFileSync(join(repoDir, "a.ts"), "export const a = 1;\n");
			git("add", "a.ts");
			git("commit", "-qm", "init");
			writeFileSync(join(repoDir, "a.ts"), "export const a = 2;\nexport const b = 3;\n");
			git("add", "a.ts");
			git("commit", "-qm", "update");
			childSha = git("rev-parse", "HEAD").trim();
		});
		const commitStream = await runCliInRealRepo(
			dir,
			["review", "--commit", childSha, "--output-format=stream-json", "--fail-on", "critical"],
			new Map([
				[`POST ${API}/api/v1/local-reviews`, [SHAPES.queued("lr_stream_commit")]],
				[
					`GET ${API}/api/v1/local-reviews/lr_stream_commit`,
					[SHAPES.done("lr_stream_commit", [f2], [], 1)],
				],
			]),
		);
		expect(commitStream.code).toBe(0);
		const commitEvents: unknown[] = commitStream.stdout
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(commitEvents[0]).toEqual({
			type: "start",
			schema_version: 1,
			mode: "commit",
			commit: childSha,
			files: 1,
			added_lines: 2,
			removed_lines: 1,
		});
		expect(commitEvents.at(-1)).toMatchObject({
			type: "result",
			schema_version: 1,
			review_id: "lr_stream_commit",
			status: "done",
			findings_count: 1,
			exit_code: 0,
		});

		// 3. Refused review emits terminal result with status "refused" and exit_code 2.
		const refused = await world("one-file");
		refused.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_stream_refused"));
		refused.answer(
			"GET",
			"/api/v1/local-reviews/lr_stream_refused",
			SHAPES.ended("lr_stream_refused", "refused", "reviews_off"),
		);
		expect(await refused.run("review", "--output-format", "stream-json")).toBe(2);
		const refusedEvents: unknown[] = refused
			.stdout()
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(refusedEvents.at(-1)).toEqual({
			type: "result",
			schema_version: 1,
			review_id: "lr_stream_refused",
			status: "refused",
			summary: "Reviews are turned off for this repository.",
			findings_count: 0,
			exit_code: 2,
		});

		// 4. Failed review emits terminal result with status "failed" and exit_code 3.
		const failed = await world("one-file");
		failed.answer("POST", "/api/v1/local-reviews", SHAPES.queued("lr_stream_failed"));
		failed.answer(
			"GET",
			"/api/v1/local-reviews/lr_stream_failed",
			SHAPES.ended("lr_stream_failed", "failed", "review_failed"),
		);
		expect(await failed.run("review", "--output-format", "stream-json")).toBe(3);
		const failedEvents: unknown[] = failed
			.stdout()
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(failedEvents.at(-1)).toEqual({
			type: "result",
			schema_version: 1,
			review_id: "lr_stream_failed",
			status: "failed",
			summary: "The review could not finish. Try again.",
			findings_count: 0,
			exit_code: 3,
		});

		// 5. Nothing to review emits start + done result and exits 0.
		const empty = await world("no-changes");
		expect(await empty.run("review", "--output-format", "stream-json")).toBe(0);
		const emptyEvents: unknown[] = empty
			.stdout()
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(emptyEvents).toEqual([
			{
				type: "start",
				schema_version: 1,
				mode: "working",
				files: 0,
				added_lines: 0,
				removed_lines: 0,
			},
			{
				type: "result",
				schema_version: 1,
				review_id: "",
				status: "done",
				summary: "Nothing to review against origin/main.",
				findings_count: 0,
				exit_code: 0,
			},
		]);
	});
});
