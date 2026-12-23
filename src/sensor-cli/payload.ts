/**
 * Builds the body of `POST /api/v1/local-reviews` from git's diff text and
 * the files' contents. Pure: the diff and contents are read at the edge and
 * passed in.
 *
 * It cuts out every file whose name looks like a secret, whatever the flags,
 * and checks the same size limits the server checks, so a change too large is
 * refused here and nothing is sent.
 */

/** The server's size limits for one local review. */
export const LIMITS = {
	files: 100,
	lines: 5_000,
	diffBytes: 1024 * 1024,
	contentBytes: 1536 * 1024,
	fileBytes: 256 * 1024,
} as const;

/** What one file's entry in a diff does to it. */
export type EntryKind = "added" | "deleted" | "modified" | "renamed" | "copied";

/**
 * What the file is, read from the mode git prints for it: an ordinary file
 * (100644 or 100755), a symlink (120000), whose content is the path it points
 * to, or a submodule (160000), whose content is the commit it is pinned to.
 * Git prints no mode for a pure rename or copy, so such an entry is
 * "unstated" and the edge looks at the file itself.
 */
export type EntryType = "file" | "symlink" | "submodule" | "unstated";

/** One file's entry in a diff, with its exact text. */
export type DiffEntry = {
	readonly path: string;
	/** Where a renamed or copied file came from, else the same as `path`. */
	readonly oldPath: string;
	readonly kind: EntryKind;
	/** What the file is on the side the entry leaves it: the new side, or the old for a deletion. */
	readonly type: EntryType;
	readonly binary: boolean;
	/** Lines added plus lines removed. */
	readonly linesChanged: number;
	readonly addedLines: number;
	readonly removedLines: number;
	readonly text: string;
};

/** A diff entry's header could not be read. */
export class DiffEntryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DiffEntryError";
	}
}

/** Reads a path git wrote in C-style quotes, as for a name with a tab or non-ASCII letters. */
function unquote(quoted: string): string {
	const bytes: number[] = [];
	const encoder = new TextEncoder();
	const escapes: Readonly<Record<string, number>> = {
		a: 7,
		b: 8,
		t: 9,
		n: 10,
		v: 11,
		f: 12,
		r: 13,
		'"': 34,
		"\\": 92,
	};
	for (let index = 1; index < quoted.length - 1; index += 1) {
		const char = quoted[index] ?? "";
		if (char !== "\\") {
			bytes.push(...encoder.encode(char));
			continue;
		}
		const next = quoted[index + 1] ?? "";
		if (/[0-7]/.test(next)) {
			bytes.push(Number.parseInt(quoted.slice(index + 1, index + 4), 8));
			index += 3;
			continue;
		}
		const byte = escapes[next];
		if (byte === undefined) {
			throw new DiffEntryError(`A quoted path holds an escape git does not write: ${quoted}`);
		}
		bytes.push(byte);
		index += 1;
	}
	return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
}

/** A path as written after `--- `, `+++ `, `rename to ` and the like: quoted or not. */
function readPath(written: string): string {
	const trimmed = written.endsWith("\t") ? written.slice(0, -1) : written;
	return trimmed.startsWith('"') ? unquote(trimmed) : trimmed;
}

function dropPrefix(path: string, prefix: "a/" | "b/"): string {
	if (!path.startsWith(prefix)) {
		throw new DiffEntryError(`A path lacks git's ${prefix} prefix: ${path}`);
	}
	return path.slice(prefix.length);
}

/** The two paths of a `diff --git a/x b/y` line, for an entry with no `---` and `+++` lines. */
function headerPaths(line: string): { readonly oldPath: string; readonly path: string } {
	const rest = line.slice("diff --git ".length);
	if (rest.startsWith('"')) {
		const end = rest.indexOf('" ', 1);
		if (end === -1) {
			throw new DiffEntryError(`A diff header could not be read: ${line}`);
		}
		const first = unquote(rest.slice(0, end + 1));
		return {
			oldPath: dropPrefix(first, "a/"),
			path: dropPrefix(readPath(rest.slice(end + 2)), "b/"),
		};
	}
	// The same path twice, "a/P b/P", is the usual case.
	const half = (rest.length - 3) / 2;
	if (
		Number.isInteger(half) &&
		rest.slice(half, half + 3) === " b/" &&
		rest.slice(2, half) === rest.slice(half + 3)
	) {
		const path = rest.slice(2, half);
		return { oldPath: path, path };
	}
	const split = rest.indexOf(" b/");
	if (split === -1) {
		throw new DiffEntryError(`A diff header could not be read: ${line}`);
	}
	return { oldPath: dropPrefix(rest.slice(0, split), "a/"), path: readPath(rest.slice(split + 3)) };
}

/** What each file mode git writes says the file is. */
const TYPE_OF_MODE: Readonly<Record<string, EntryType>> = {
	"100644": "file",
	"100755": "file",
	"120000": "symlink",
	"160000": "submodule",
};

function typeOfMode(mode: string): EntryType {
	const type = TYPE_OF_MODE[mode];
	if (type === undefined) {
		throw new DiffEntryError(`A diff entry states a file mode git does not write: ${mode}`);
	}
	return type;
}

/** The header lines that state the mode of the side an entry leaves, with the mode at the end. */
const MODE_HEADERS = ["new file mode ", "deleted file mode ", "new mode "] as const;
/** An `index` line: the old and new object names, then the mode when it did not change. */
const INDEX_HEADER = /^index [0-9a-f]+\.\.[0-9a-f]+ (\d+)$/;

function readEntry(lines: readonly string[]): DiffEntry {
	const header = lines[0] ?? "";
	let kind: EntryKind = "modified";
	let type: EntryType = "unstated";
	let binary = false;
	let minus: string | null = null;
	let plus: string | null = null;
	let renamedFrom: string | null = null;
	let renamedTo: string | null = null;
	let addedLines = 0;
	let removedLines = 0;
	let inHunk = false;
	for (const line of lines.slice(1)) {
		if (inHunk) {
			if (line.startsWith("+")) {
				addedLines += 1;
			} else if (line.startsWith("-")) {
				removedLines += 1;
			}
			continue;
		}
		const modeHeader = MODE_HEADERS.find((prefix) => line.startsWith(prefix));
		const indexMode = INDEX_HEADER.exec(line)?.[1];
		if (modeHeader !== undefined) {
			type = typeOfMode(line.slice(modeHeader.length));
		} else if (indexMode !== undefined) {
			type = typeOfMode(indexMode);
		}
		if (line.startsWith("@@")) {
			inHunk = true;
		} else if (line.startsWith("new file mode")) {
			kind = "added";
		} else if (line.startsWith("deleted file mode")) {
			kind = "deleted";
		} else if (line.startsWith("rename from ")) {
			kind = "renamed";
			renamedFrom = readPath(line.slice("rename from ".length));
		} else if (line.startsWith("rename to ")) {
			renamedTo = readPath(line.slice("rename to ".length));
		} else if (line.startsWith("copy from ")) {
			kind = "copied";
			renamedFrom = readPath(line.slice("copy from ".length));
		} else if (line.startsWith("copy to ")) {
			renamedTo = readPath(line.slice("copy to ".length));
		} else if (line.startsWith("--- ")) {
			minus = readPath(line.slice(4));
		} else if (line.startsWith("+++ ")) {
			plus = readPath(line.slice(4));
		} else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
			binary = true;
		}
	}
	const fromHeader = headerPaths(header);
	const oldPath =
		renamedFrom ??
		(minus !== null && minus !== "/dev/null" ? dropPrefix(minus, "a/") : fromHeader.oldPath);
	const path =
		renamedTo ??
		(plus !== null && plus !== "/dev/null"
			? dropPrefix(plus, "b/")
			: kind === "deleted"
				? oldPath
				: fromHeader.path);
	return {
		path,
		oldPath,
		kind,
		type,
		binary,
		linesChanged: addedLines + removedLines,
		addedLines,
		removedLines,
		text: `${lines.join("\n")}\n`,
	};
}

/** Cuts git's diff text into one entry per file, each keeping its exact text. */
export function splitDiff(diff: string): DiffEntry[] {
	if (diff === "") {
		return [];
	}
	const lines = diff.endsWith("\n") ? diff.slice(0, -1).split("\n") : diff.split("\n");
	const groups: string[][] = [];
	for (const line of lines) {
		if (line.startsWith("diff --git ")) {
			groups.push([line]);
		} else {
			const last = groups[groups.length - 1];
			if (last === undefined) {
				throw new DiffEntryError(`The diff does not start with a diff header: ${line}`);
			}
			last.push(line);
		}
	}
	return groups.map(readEntry);
}

/** Whether a path's file name is one that often holds a secret, so it is never sent. */
export function isSecretFile(path: string): boolean {
	const name = (path.split("/").pop() ?? path).toLowerCase();
	return (
		name === ".env" ||
		name.startsWith(".env.") ||
		name.endsWith(".pem") ||
		name.endsWith(".key") ||
		name.endsWith(".p12") ||
		name.startsWith("id_rsa") ||
		name.startsWith("id_ed25519") ||
		name === ".npmrc" ||
		name === ".pypirc" ||
		(name.startsWith("credentials") && name.endsWith(".json"))
	);
}

/** The diff with secret files cut out, and the names cut. */
export type Chosen = {
	readonly entries: readonly DiffEntry[];
	readonly notSent: readonly string[];
};

/** Leaves out every entry whose old or new name is a secret file's. */
export function chooseEntries(entries: readonly DiffEntry[]): Chosen {
	const kept: DiffEntry[] = [];
	const notSent: string[] = [];
	for (const entry of entries) {
		if (isSecretFile(entry.path) || isSecretFile(entry.oldPath)) {
			notSent.push(entry.path);
		} else {
			kept.push(entry);
		}
	}
	return { entries: kept, notSent };
}

/**
 * The text a one-line entry leaves the file holding, read from its hunk: the
 * new side's lines, without a last newline when git says there is none. Only
 * for a symlink or a submodule, whose whole content is one line that any
 * change rewrites, so its hunk always holds all of it.
 */
function oneLineContent(entry: DiffEntry): string {
	const kept: string[] = [];
	let inHunk = false;
	let last: "old" | "new" | null = null;
	let lastNewline = true;
	for (const line of entry.text.split("\n")) {
		if (line.startsWith("@@")) {
			inHunk = true;
		} else if (inHunk && (line.startsWith("+") || line.startsWith(" "))) {
			kept.push(line.slice(1));
			last = "new";
		} else if (inHunk && line.startsWith("-")) {
			last = "old";
		} else if (inHunk && line.startsWith("\\") && last === "new") {
			lastNewline = false;
		}
	}
	if (kept.length === 0) {
		throw new DiffEntryError(`A ${entry.type} entry shows no content: ${entry.path}`);
	}
	return `${kept.join("\n")}${lastNewline ? "\n" : ""}`;
}

/**
 * Where the content of each file the server needs (every file not deleted
 * and not binary) comes from. A symlink's content is the path it points to
 * and a submodule's is the commit it is pinned to, both taken from the diff
 * itself: such a file is never read, so a link to a secret outside the
 * repository sends only the link's own text. Every other file is read by the
 * edge, in the scope's way.
 */
export type ContentSource =
	| { readonly kind: "from diff"; readonly file: FileSent }
	| { readonly kind: "read"; readonly path: string };

/** Each file the server needs, in diff order, and where its content comes from. */
export function contentSources(entries: readonly DiffEntry[]): ContentSource[] {
	const sources: ContentSource[] = [];
	for (const entry of entries) {
		if (entry.kind === "deleted" || entry.binary) {
			continue;
		}
		switch (entry.type) {
			case "symlink":
			case "submodule":
				sources.push({
					kind: "from diff",
					file: { path: entry.path, content: oneLineContent(entry) },
				});
				break;
			case "file":
			case "unstated":
				sources.push({ kind: "read", path: entry.path });
				break;
		}
	}
	return sources;
}

/** How large the change is. */
export type Size = { readonly files: number; readonly lines: number };

/** The change's file and line counts. */
export function sizeOf(entries: readonly DiffEntry[]): Size {
	return {
		files: entries.length,
		lines: entries.reduce((sum, entry) => sum + entry.linesChanged, 0),
	};
}

/** Added and removed line counts across changed files. */
export type LineStats = {
	readonly files: number;
	readonly addedLines: number;
	readonly removedLines: number;
};

/** Computes total file, added-line, and removed-line counts for `entries`. */
export function lineStatsOf(entries: readonly DiffEntry[]): LineStats {
	let addedLines = 0;
	let removedLines = 0;
	for (const entry of entries) {
		addedLines += entry.addedLines;
		removedLines += entry.removedLines;
	}
	return { files: entries.length, addedLines, removedLines };
}

function utf8Bytes(text: string): number {
	return new TextEncoder().encode(text).byteLength;
}

/** Whether a change of this size is within the file and line limits. */
export function sizeWithinLimits(size: Size): boolean {
	return size.files <= LIMITS.files && size.lines <= LIMITS.lines;
}

/** The diff against the limits, before any file is read: within them, or which one it passes. */
export type DiffLimit =
	| { readonly kind: "within" }
	| { readonly kind: "files or lines"; readonly size: Size }
	| { readonly kind: "diff bytes" };

/** Checks the diff alone: files and lines first, then its bytes. */
export function diffLimit(entries: readonly DiffEntry[]): DiffLimit {
	const size = sizeOf(entries);
	if (!sizeWithinLimits(size)) {
		return { kind: "files or lines", size };
	}
	const diffBytes = entries.reduce((sum, entry) => sum + utf8Bytes(entry.text), 0);
	return diffBytes > LIMITS.diffBytes ? { kind: "diff bytes" } : { kind: "within" };
}

/** One file as sent. */
export type FileSent = { readonly path: string; readonly content: string };

/** The files' contents against the limits: within them, one file too large, or too much in all. */
export type ContentsLimit =
	| { readonly kind: "within" }
	| { readonly kind: "file bytes"; readonly path: string }
	| { readonly kind: "content bytes" };

/** Checks each file's bytes, in order, then their total. */
export function contentsLimit(files: readonly FileSent[]): ContentsLimit {
	let total = 0;
	for (const file of files) {
		const bytes = utf8Bytes(file.content);
		if (bytes > LIMITS.fileBytes) {
			return { kind: "file bytes", path: file.path };
		}
		total += bytes;
	}
	return total > LIMITS.contentBytes ? { kind: "content bytes" } : { kind: "within" };
}

/** The request body accepted by `POST /api/v1/local-reviews`. */
export type LocalReviewBody = {
	readonly repository: string;
	readonly base_sha: string;
	readonly branch?: string;
	readonly mode: "standard";
	readonly diff: string;
	readonly files: readonly FileSent[];
	readonly prompt?: string;
};

/** Maximum UTF-8 byte length of the serialized request body accepted by the API. */
export const BODY_BYTES_MAX = 1_800_000;

/** Whether the request, as JSON, is within {@link BODY_BYTES_MAX}. */
export function bodyWithinLimit(body: LocalReviewBody): boolean {
	return utf8Bytes(JSON.stringify(body)) <= BODY_BYTES_MAX;
}

/** The longest branch name accepted by the API. */
export const LONGEST_BRANCH = 255;

/**
 * The request body. A detached HEAD has no branch, so none is sent. The
 * branch is only shown, so a name longer than the server keeps is left out
 * rather than cut, which could name another branch.
 */
export function buildBody(input: {
	readonly repository: string;
	readonly baseSha: string;
	readonly branch: string | null;
	readonly entries: readonly DiffEntry[];
	readonly files: readonly FileSent[];
	readonly prompt?: string | null;
}): LocalReviewBody {
	const diff = input.entries.map((entry) => entry.text).join("");
	const trimmedPrompt = input.prompt?.trim() ?? "";
	return {
		repository: input.repository,
		base_sha: input.baseSha,
		...(input.branch !== null && input.branch.length <= LONGEST_BRANCH
			? { branch: input.branch }
			: {}),
		mode: "standard",
		diff,
		files: input.files,
		...(trimmedPrompt !== "" ? { prompt: trimmedPrompt } : {}),
	};
}
