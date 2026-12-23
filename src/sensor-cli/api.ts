/**
 * The client for the parts of Sensor's API the command line uses:
 * `GET /api/v1/me`, `POST /api/v1/local-reviews`, `GET
 * /api/v1/local-reviews/{id}` and `GET /api/v1/findings`. Every answer is read
 * into an exact shape or refused; every text the server sends back has its
 * control bytes removed here, since a finding's words can come from a
 * stranger's code.
 *
 * The token goes in the Authorization header and nowhere else.
 */

import type { LocalReviewBody } from "./payload.ts";

/** `fetch`, as the edge gives it. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** The error codes returned by the Sensor v1 API. */
export const API_ERROR_CODES = [
	"invalid_request",
	"unauthorized",
	"forbidden_scope",
	"installation_inactive",
	"plan_does_not_allow",
	"not_found",
	"method_not_allowed",
	"pr_not_open",
	"too_large",
	"unsupported_media_type",
	"rate_limited",
	"not_set_up",
	"not_installed",
	"base_not_pushed",
	"bad_diff",
	"files_do_not_match",
	"not_available",
	"day_limit",
	"busy",
	"plan_used_up",
	"reviews_off",
	"github_unavailable",
	"not_queued",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

/** What one call came to. */
export type Answer<T> =
	| { readonly kind: "ok"; readonly value: T }
	| {
			readonly kind: "refused";
			readonly status: number;
			readonly code: ApiErrorCode | null;
			readonly message: string;
	  }
	| { readonly kind: "unreachable" }
	| { readonly kind: "unreadable"; readonly status: number }
	/** Sensor's address answered with a redirect, which is never followed: the request is not sent again. */
	| { readonly kind: "redirected" };

/** Removes bytes a terminal could act on: below 0x20 but newline and tab, DEL, and C1 controls. */
export function clean(text: string): string {
	let out = "";
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		const control =
			(code < 0x20 && code !== 0x0a && code !== 0x09) || (code >= 0x7f && code <= 0x9f);
		if (!control) {
			out += char;
		}
	}
	return out;
}

type Json = { readonly [key: string]: unknown };

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
	return typeof value === "string" ? clean(value) : null;
}

function strings(value: unknown): string[] | null {
	if (!Array.isArray(value)) {
		return null;
	}
	const out: string[] = [];
	for (const item of value) {
		const text = str(item);
		if (text === null) {
			return null;
		}
		out.push(text);
	}
	return out;
}

function lineOf(value: unknown): number | null | "bad" {
	if (value === null) {
		return null;
	}
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : "bad";
}

/** How severe a finding is. */
export type Severity = "critical" | "high" | "medium" | "low";
const SEVERITIES: readonly Severity[] = ["critical", "high", "medium", "low"];

function severityOf(value: unknown): Severity | null {
	return SEVERITIES.find((severity) => severity === value) ?? null;
}

async function call(
	fetch: FetchLike,
	url: string,
	init: RequestInit,
): Promise<
	| { readonly kind: "answered"; readonly status: number; readonly json: unknown }
	| { readonly kind: "unreachable" }
	| { readonly kind: "unreadable"; readonly status: number }
	| { readonly kind: "redirected" }
> {
	let response: Response;
	try {
		// Every call takes a redirect as an answer and never follows it, so the
		// token in its header is never carried to another address, and a
		// redirect is told apart from a network failure.
		response = await fetch(url, { ...init, redirect: "manual" });
	} catch {
		return { kind: "unreachable" };
	}
	if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
		return { kind: "redirected" };
	}
	let text: string;
	try {
		text = await response.text();
	} catch {
		return { kind: "unreachable" };
	}
	try {
		return { kind: "answered", status: response.status, json: JSON.parse(text) };
	} catch {
		return { kind: "unreadable", status: response.status };
	}
}

function refusal<T>(status: number, json: unknown): Answer<T> {
	const error = isObject(json) ? json["error"] : undefined;
	if (!isObject(error)) {
		return { kind: "unreadable", status };
	}
	const code = API_ERROR_CODES.find((known) => known === error["code"]) ?? null;
	return { kind: "refused", status, code, message: str(error["message"]) ?? "" };
}

async function request<T>(
	fetch: FetchLike,
	url: string,
	init: RequestInit,
	read: (json: unknown) => T | null,
): Promise<Answer<T>> {
	const answered = await call(fetch, url, init);
	if (answered.kind !== "answered") {
		return answered;
	}
	if (answered.status < 200 || answered.status > 299) {
		return refusal(answered.status, answered.json);
	}
	const value = read(answered.json);
	return value === null ? { kind: "unreadable", status: answered.status } : { kind: "ok", value };
}

function headers(token: string): Record<string, string> {
	return { authorization: `Bearer ${token}`, accept: "application/json" };
}

/** Account and token metadata returned by `GET /api/v1/me`. */
export type Me = {
	readonly account: string;
	readonly tokenName: string;
	readonly scopes: readonly string[];
};

function readMe(json: unknown): Me | null {
	if (!isObject(json) || !isObject(json["account"]) || !isObject(json["token"])) {
		return null;
	}
	const account = str(json["account"]["login"]);
	const tokenName = str(json["token"]["name"]);
	const scopes = strings(json["token"]["scopes"]);
	return account === null || tokenName === null || scopes === null
		? null
		: { account, tokenName, scopes };
}

/** Who the token belongs to. */
export async function getMe(fetch: FetchLike, api: string, token: string): Promise<Answer<Me>> {
	return await request(
		fetch,
		`${api}/api/v1/me`,
		{ method: "GET", headers: headers(token) },
		readMe,
	);
}

/** A local review the server took. */
export type Started = {
	readonly id: string;
	readonly status: "queued" | "running" | "done" | "failed" | "refused";
};

function readStarted(json: unknown): Started | null {
	if (!isObject(json)) {
		return null;
	}
	const id = str(json["id"]);
	if (id === null || !/^[A-Za-z0-9_-]+$/.test(id)) {
		return null;
	}
	const rawStatus = json["status"];
	const status =
		rawStatus === "queued" ||
		rawStatus === "running" ||
		rawStatus === "done" ||
		rawStatus === "failed" ||
		rawStatus === "refused"
			? rawStatus
			: "queued";
	return { id, status };
}

/**
 * `POST /api/v1/local-reviews`. A network failure is tried once more with the
 * same `Idempotency-Key`, so a retry is never charged twice.
 */
export async function startLocalReview(
	fetch: FetchLike,
	api: string,
	token: string,
	idempotencyKey: string,
	body: LocalReviewBody,
): Promise<Answer<Started>> {
	const init: RequestInit = {
		method: "POST",
		headers: {
			...headers(token),
			"content-type": "application/json",
			"idempotency-key": idempotencyKey,
		},
		body: JSON.stringify(body),
	};
	const url = `${api}/api/v1/local-reviews`;
	const first = await request(fetch, url, init, readStarted);
	return first.kind === "unreachable" ? await request(fetch, url, init, readStarted) : first;
}

/** A structured line-range replacement attached to a local finding. */
export type LocalFindingReplacement = {
	readonly start_line: number;
	readonly end_line: number;
	readonly old_code: string;
	readonly new_code: string;
};

/** One finding returned by a local review. */
export type LocalFinding = {
	readonly id: string;
	readonly severity: Severity;
	readonly file: string;
	readonly line: number | null;
	readonly title: string;
	readonly body: string;
	readonly suggested_fix: string | null;
	readonly replacement?: LocalFindingReplacement;
};

/** A local review as `GET /api/v1/local-reviews/{id}` gives it. */
export type LocalReview =
	| { readonly status: "queued" | "running" }
	| { readonly status: "failed" | "refused"; readonly reason: string }
	| {
			readonly status: "done";
			readonly id: string;
			readonly repository: string;
			readonly branch: string | null;
			readonly base_sha: string;
			readonly mode: string;
			readonly files_reviewed: number;
			readonly files_not_read: readonly string[];
			readonly findings: readonly LocalFinding[];
	  };

function hasDisallowedControl(text: string): boolean {
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		if ((code < 0x20 && code !== 0x0a && code !== 0x09) || (code >= 0x7f && code <= 0x9f)) {
			return true;
		}
	}
	return false;
}

function readLocalReplacement(value: unknown): LocalFindingReplacement | undefined | "bad" {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (!isObject(value)) {
		return "bad";
	}
	const startLine = value["start_line"];
	const endLine = value["end_line"];
	const rawOld = value["old_code"];
	const rawNew = value["new_code"];
	if (
		typeof startLine !== "number" ||
		!Number.isSafeInteger(startLine) ||
		startLine < 1 ||
		typeof endLine !== "number" ||
		!Number.isSafeInteger(endLine) ||
		endLine < startLine ||
		typeof rawOld !== "string" ||
		typeof rawNew !== "string"
	) {
		return "bad";
	}
	const oldCode = rawOld.replaceAll("\r\n", "\n");
	const newCode = rawNew.replaceAll("\r\n", "\n");
	if (oldCode === "" || hasDisallowedControl(oldCode) || hasDisallowedControl(newCode)) {
		return "bad";
	}
	return {
		start_line: startLine,
		end_line: endLine,
		old_code: oldCode,
		new_code: newCode,
	};
}

function readLocalFinding(value: unknown): LocalFinding | null {
	if (!isObject(value)) {
		return null;
	}
	const id = str(value["id"]);
	const severity = severityOf(value["severity"]);
	const file = str(value["file"]);
	const line = lineOf(value["line"]);
	const title = str(value["title"]);
	const body = str(value["body"]);
	const fix =
		value["suggested_fix"] === null || value["suggested_fix"] === undefined
			? null
			: str(value["suggested_fix"]);
	const replacement = readLocalReplacement(value["replacement"]);
	if (
		id === null ||
		severity === null ||
		file === null ||
		line === "bad" ||
		title === null ||
		body === null ||
		(fix === null && value["suggested_fix"] !== null && value["suggested_fix"] !== undefined) ||
		replacement === "bad"
	) {
		return null;
	}
	return {
		id,
		severity,
		file,
		line,
		title,
		body,
		suggested_fix: fix,
		...(replacement !== undefined ? { replacement } : {}),
	};
}

function readLocalReview(json: unknown): LocalReview | null {
	if (!isObject(json)) {
		return null;
	}
	const status = json["status"];
	switch (status) {
		case "queued":
		case "running":
			return { status };
		case "failed":
		case "refused": {
			const reason = str(json["reason"]);
			return reason === null ? null : { status, reason };
		}
		case "done": {
			const id = str(json["id"]);
			const repository = str(json["repository"]);
			const branch =
				json["branch"] === null || json["branch"] === undefined ? null : str(json["branch"]);
			const baseSha = str(json["base_sha"]);
			const mode = str(json["mode"]);
			const filesReviewed = json["files_reviewed"];
			const notRead = strings(json["files_not_read"]);
			const rawFindings = json["findings"];
			if (
				id === null ||
				repository === null ||
				baseSha === null ||
				mode === null ||
				typeof filesReviewed !== "number" ||
				!Number.isSafeInteger(filesReviewed) ||
				filesReviewed < 0 ||
				notRead === null ||
				!Array.isArray(rawFindings)
			) {
				return null;
			}
			const findings: LocalFinding[] = [];
			for (const raw of rawFindings) {
				const finding = readLocalFinding(raw);
				if (finding === null) {
					return null;
				}
				findings.push(finding);
			}
			return {
				status,
				id,
				repository,
				branch,
				base_sha: baseSha,
				mode,
				files_reviewed: filesReviewed,
				files_not_read: notRead,
				findings,
			};
		}
		default:
			return null;
	}
}

/** `GET /api/v1/local-reviews/{id}`. */
export async function getLocalReview(
	fetch: FetchLike,
	api: string,
	token: string,
	id: string,
): Promise<Answer<LocalReview>> {
	return await request(
		fetch,
		`${api}/api/v1/local-reviews/${encodeURIComponent(id)}`,
		{ method: "GET", headers: headers(token) },
		readLocalReview,
	);
}

/** One finding on a pull request returned by `GET /api/v1/findings`. */
export type PullFinding = {
	readonly id: string;
	readonly severity: Severity;
	readonly state: "open" | "addressed" | "dismissed";
	readonly path: string;
	readonly line: number | null;
	readonly title: string;
	readonly summary: string;
};

const STATES: readonly PullFinding["state"][] = ["open", "addressed", "dismissed"];

function readPullFinding(value: unknown): PullFinding | null {
	if (!isObject(value)) {
		return null;
	}
	const id = typeof value["id"] === "number" ? String(value["id"]) : str(value["id"]);
	const severity = severityOf(value["severity"]);
	const state = STATES.find((known) => known === value["state"]) ?? null;
	const path = str(value["path"]);
	const line = lineOf(value["line"]);
	const title = str(value["title"]);
	const summary = str(value["summary"]);
	if (
		id === null ||
		severity === null ||
		state === null ||
		path === null ||
		line === "bad" ||
		title === null ||
		summary === null
	) {
		return null;
	}
	return { id, severity, state, path, line, title, summary };
}

type Page = { readonly data: readonly PullFinding[]; readonly next: string | null };

function readPage(json: unknown): Page | null {
	if (!isObject(json) || !Array.isArray(json["data"])) {
		return null;
	}
	const next = json["next_cursor"];
	if (next !== null && typeof next !== "string") {
		return null;
	}
	const data: PullFinding[] = [];
	for (const raw of json["data"]) {
		const finding = readPullFinding(raw);
		if (finding === null) {
			return null;
		}
		data.push(finding);
	}
	return { data, next };
}

/** The most pages `sensor findings` follows: 100 pages of 100 findings. */
const MAX_PAGES = 100;

/** `GET /api/v1/findings?repository=&pr=&state=`, every page. */
export async function listFindings(
	fetch: FetchLike,
	api: string,
	token: string,
	query: { readonly repository: string; readonly pr: number; readonly state: "open" | "all" },
): Promise<Answer<readonly PullFinding[]>> {
	const found: PullFinding[] = [];
	let cursor: string | null = null;
	for (let page = 0; page < MAX_PAGES; page += 1) {
		const params = new URLSearchParams({
			repository: query.repository,
			pr: String(query.pr),
			state: query.state,
			limit: "100",
		});
		if (cursor !== null) {
			params.set("cursor", cursor);
		}
		const answer: Answer<Page> = await request(
			fetch,
			`${api}/api/v1/findings?${params.toString()}`,
			{ method: "GET", headers: headers(token) },
			readPage,
		);
		if (answer.kind !== "ok") {
			return answer;
		}
		found.push(...answer.value.data);
		if (answer.value.next === null) {
			return { kind: "ok", value: found };
		}
		cursor = answer.value.next;
	}
	return { kind: "unreadable", status: 200 };
}
