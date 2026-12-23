/**
 * The git commands `sensor review` runs, all of them read-only: it reads the
 * repository's root, its origin, its branches and diffs, and file contents
 * from the index or a commit. It never runs a command that writes (no `add`,
 * no `stash`, no `checkout`). Git itself is reached through `RunGit`, which
 * the edge in `main.ts` gives and the tests fake.
 */

import { isValidCommitRef, type ReviewScope } from "./args.ts";

const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** What one git command printed and its exit code. */
export type GitResult = { readonly code: number; readonly stdout: string; readonly stderr: string };

/** Runs git with these arguments in the folder `sensor` was started in. */
export type RunGit = (args: readonly string[]) => Promise<GitResult>;

/** Git exited in a way the command did not expect. Its stderr is kept for the reader. */
export class GitCommandError extends Error {
	readonly result: GitResult;

	constructor(args: readonly string[], result: GitResult) {
		super(`git ${args.join(" ")} exited ${result.code}: ${result.stderr.trim()}`);
		this.name = "GitCommandError";
		this.result = result;
	}
}

/**
 * Options every diff is read with, so the user's own git settings cannot
 * change its text: no colour, no external diff or text conversion, paths from
 * the repository's root with git's usual `a/` and `b/` before them.
 */
const DIFF_OPTIONS = [
	"--no-color",
	"--no-ext-diff",
	"--no-textconv",
	"--no-relative",
	"--src-prefix=a/",
	"--dst-prefix=b/",
] as const;

/** Git, run from the repository's root once it is known. */
export type Repo = { readonly root: string; readonly run: RunGit };

async function must(run: RunGit, args: readonly string[]): Promise<string> {
	const result = await run(args);
	if (result.code !== 0) {
		throw new GitCommandError(args, result);
	}
	return result.stdout;
}

function firstLine(text: string): string {
	return text.split("\n")[0]?.trim() ?? "";
}

/** The repository's root, or null when the folder is not inside a git repository. */
export async function findRepo(run: RunGit): Promise<Repo | null> {
	const result = await run(["rev-parse", "--show-toplevel"]);
	if (result.code !== 0) {
		return null;
	}
	const root = firstLine(result.stdout);
	if (root === "") {
		throw new GitCommandError(["rev-parse", "--show-toplevel"], result);
	}
	return { root, run: (args) => run(["-C", root, ...args]) };
}

/** The address of the remote `origin`, or null when there is none. */
export async function originUrl(repo: Repo): Promise<string | null> {
	const result = await repo.run(["remote", "get-url", "origin"]);
	return result.code === 0 ? firstLine(result.stdout) : null;
}

const GITHUB_REMOTES = [
	/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)\/?$/,
	/^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)\/?$/,
	/^ssh:\/\/git@github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)\/?$/,
];

/** `owner/name` from a GitHub remote address, or null for any other address. */
export function repositoryFromRemote(url: string): string | null {
	for (const pattern of GITHUB_REMOTES) {
		const match = pattern.exec(url);
		if (match !== null) {
			const owner = match[1] ?? "";
			const name = (match[2] ?? "").replace(/\.git$/, "");
			if (name !== "" && name !== "." && name !== "..") {
				return `${owner}/${name}`;
			}
		}
	}
	return null;
}

/** The branch checked out, or null when HEAD is detached. */
export async function currentBranch(repo: Repo): Promise<string | null> {
	const result = await repo.run(["symbolic-ref", "--quiet", "--short", "HEAD"]);
	return result.code === 0 ? firstLine(result.stdout) : null;
}

/**
 * The branch to compare against when none is named: the remote's default
 * branch, else `origin/main`, else `origin/master`, else null.
 */
export async function defaultBase(repo: Repo): Promise<string | null> {
	const head = await repo.run(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
	if (head.code === 0) {
		const ref = firstLine(head.stdout);
		if (ref.startsWith("refs/remotes/")) {
			return ref.slice("refs/remotes/".length);
		}
	}
	for (const candidate of ["origin/main", "origin/master"]) {
		const found = await repo.run(["rev-parse", "--verify", "--quiet", candidate]);
		if (found.code === 0) {
			return candidate;
		}
	}
	return null;
}

/** The commit HEAD and `base` last shared, or null when git finds none. */
export async function mergeBase(repo: Repo, base: string): Promise<string | null> {
	const result = await repo.run(["merge-base", "HEAD", base]);
	const sha = firstLine(result.stdout);
	return result.code === 0 && COMMIT_SHA.test(sha) ? sha : null;
}

/**
 * Resolves a commit reference safely to its full 40-character SHA via
 * `git rev-parse --verify <ref>^{commit}` (array arguments only).
 */
export async function resolveCommit(repo: Repo, ref: string): Promise<string | null> {
	if (!isValidCommitRef(ref)) {
		return null;
	}
	const result = await repo.run(["rev-parse", "--verify", `${ref}^{commit}`]);
	const sha = firstLine(result.stdout);
	return result.code === 0 && COMMIT_SHA.test(sha) ? sha : null;
}

/**
 * Returns the first parent commit SHA of `commitSha` via
 * `git rev-parse --verify <sha>^`, or null when `commitSha` is a root commit.
 */
export async function commitParent(repo: Repo, commitSha: string): Promise<string | null> {
	if (!COMMIT_SHA.test(commitSha)) {
		return null;
	}
	const result = await repo.run(["rev-parse", "--verify", `${commitSha}^`]);
	const sha = firstLine(result.stdout);
	return result.code === 0 && COMMIT_SHA.test(sha) ? sha : null;
}

/**
 * Extracts the unified diff for one commit. Diffs `parentSha..commitSha` when
 * a parent exists, or uses `git diff-tree --root --patch --no-commit-id` for a
 * root commit.
 */
export async function commitDiff(
	repo: Repo,
	commitSha: string,
	parentSha: string | null,
): Promise<string> {
	if (!COMMIT_SHA.test(commitSha) || (parentSha !== null && !COMMIT_SHA.test(parentSha))) {
		throw new Error("Invalid commit SHA.");
	}
	if (parentSha !== null) {
		return await must(repo.run, [
			"diff",
			"--unified=3",
			...DIFF_OPTIONS,
			"-M",
			parentSha,
			commitSha,
			"--",
		]);
	}
	return await must(repo.run, [
		"diff-tree",
		"--root",
		"--patch",
		"--no-commit-id",
		"--unified=3",
		...DIFF_OPTIONS,
		"-M",
		commitSha,
	]);
}

/** The diff of `scope` against the merge base, as git prints it. */
export async function scopeDiff(
	repo: Repo,
	scope: Exclude<ReviewScope, "commit">,
	base: string,
): Promise<string> {
	switch (scope) {
		case "all":
			return await must(repo.run, ["diff", ...DIFF_OPTIONS, "-M", base]);
		case "staged":
			return await must(repo.run, ["diff", "--cached", ...DIFF_OPTIONS, "-M", base]);
		case "committed":
			return await must(repo.run, ["diff", ...DIFF_OPTIONS, "-M", base, "HEAD"]);
	}
}

/** Files git does not track and does not ignore, from the root. */
export async function untrackedFiles(repo: Repo): Promise<string[]> {
	const listed = await must(repo.run, ["ls-files", "--others", "--exclude-standard", "-z"]);
	return listed.split("\0").filter((path) => path !== "");
}

/**
 * One untracked file as git's diff that adds it, or "not read" when git
 * printed no diff for it. That is what git does for a symlink to a folder: it
 * exits 1 with an error and no output, so the file is named on the "Not sent"
 * line rather than left out without a word.
 */
export type UntrackedDiff =
	| { readonly kind: "diff"; readonly text: string }
	| { readonly kind: "not read" };

/** One untracked file as a diff that adds it. Git's exit code 1 here means "differs". */
export async function untrackedDiff(repo: Repo, path: string): Promise<UntrackedDiff> {
	const args = ["diff", ...DIFF_OPTIONS, "--no-index", "--", "/dev/null", path];
	const result = await repo.run(args);
	if (result.code !== 0 && result.code !== 1) {
		throw new GitCommandError(args, result);
	}
	return result.stdout === "" ? { kind: "not read" } : { kind: "diff", text: result.stdout };
}

/**
 * A file's text as `scope` sends it: from the index, or from HEAD. Disk is
 * read by the edge. The index is read at stage 0 by name (`:0:<path>`), so a
 * file named like `2:foo` is read as itself, never as stage 2 of `foo`.
 */
export async function blobText(
	repo: Repo,
	scope: "staged" | "committed",
	path: string,
): Promise<string> {
	const spec = scope === "staged" ? `:0:${path}` : `HEAD:${path}`;
	return await must(repo.run, ["show", spec]);
}

/** Reads a file's exact text at `commitSha` via `git show <sha>:<path>`. */
export async function commitBlobText(repo: Repo, commitSha: string, path: string): Promise<string> {
	if (!COMMIT_SHA.test(commitSha)) {
		throw new Error("Invalid commit SHA.");
	}
	return await must(repo.run, ["show", `${commitSha}:${path}`]);
}
