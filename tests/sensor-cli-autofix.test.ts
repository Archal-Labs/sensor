/**
 * Tests for local/CI autonomous autofix (`src/sensor-cli/autofix.ts`):
 * multi-round convergence, atomic rollback on check failure or thrown errors,
 * stall and A->B->A oscillation detection, round caps, strict path/symlink/
 * hard-link safety, atomic disk writes, patch parser and overlap fail-closed
 * checks, non-force git commit --only / push guards, and GitHub Actions
 * workflow generation.
 */

import { describe, expect, onTestFinished, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LocalReview } from "../src/sensor-cli/api.ts";
import {
	type AutofixFileIo,
	type AutofixFinding,
	applyFindingSuggestions,
	clampMaxRounds,
	createDiskAutofixIo,
	DEFAULT_FAIL_ON,
	DEFAULT_MAX_ROUNDS,
	HARD_MAX_ROUNDS,
	MAX_AUTOFIX_FILE_BYTES,
	parseSuggestedFixBlock,
	renderGithubAutofixWorkflow,
	rollbackSnapshots,
	runAutofixUntilClean,
	validateAutofixTargetPath,
	validateGitBranchName,
} from "../src/sensor-cli/autofix.ts";
import type { GitResult, RunGit } from "../src/sensor-cli/git.ts";

function makeMemoryIo(initial: Readonly<Record<string, string>>): {
	readonly files: Map<string, string>;
	readonly io: AutofixFileIo;
} {
	const files = new Map<string, string>(Object.entries(initial));
	const io: AutofixFileIo = {
		readFile: async (_rootDir, relativePath) => {
			const text = files.get(relativePath);
			return text === undefined ? { kind: "missing" } : { kind: "file", text };
		},
		writeFile: async (_rootDir, relativePath, text) => {
			if (!files.has(relativePath)) {
				return { ok: false, reason: "Target file does not exist." };
			}
			files.set(relativePath, text);
			return { ok: true };
		},
	};
	return { files, io };
}

function makeFinding(
	overrides: Partial<AutofixFinding> & Pick<AutofixFinding, "id" | "file">,
): AutofixFinding {
	return {
		severity: "high",
		line: 1,
		title: "Test finding",
		body: "Details about the issue.",
		suggested_fix: null,
		...overrides,
	};
}

describe("validateAutofixTargetPath", () => {
	test("allows clean repository-relative source paths", () => {
		const validPaths = [
			"src/index.ts",
			"packages/core/src/utils/parser.test.ts",
			"src/sensor.ts",
			"src/codeowners.ts",
			"docs/sensor-guide.md",
			".eslintrc.json",
			"README.md",
		];
		for (const candidate of validPaths) {
			const result = validateAutofixTargetPath(candidate);
			expect(result).toEqual({ ok: true, normalizedPath: candidate });
		}
	});

	test("rejects traversal, OS canonicalization, invisible Unicode, git/hooks, workflows, and secrets", () => {
		const rejectedPaths = [
			"",
			`${"a".repeat(1025)}.ts`,
			"../outside.ts",
			"src/../outside.ts",
			"./src/app.ts",
			"src/./app.ts",
			"/etc/passwd",
			"src/app.ts/",
			"src//app.ts",
			"C:\\Windows\\System32\\cmd.exe",
			"C:/foo/bar.ts",
			"foo/C:bar.ts",
			"key.pem::$DATA",
			".env:stream",
			"src\\app.ts",
			"~",
			"~/.ssh/id_rsa",
			"src/a.ts\0.txt",
			"src/a\nb.ts",
			"src/a\rb.ts",
			"src/a\tb.ts",
			"src/a\u202eb.ts",
			".\u200Bgit/config",
			".\uFEFFenv",
			"src/a\u00ADb.ts",
			"src/a\u2060b.ts",
			"src/a\u2028b.ts",
			".env ",
			".git.",
			"cert.pem ",
			"src/file.ts.",
			"[unsafe_path]",
			"src/[unsafe_path]",
			"src/[UNSAFE_PATH]",
			".git",
			".git/config",
			".git/hooks/pre-commit",
			".GIT/HEAD",
			"sub/.git/config",
			".gitmodules",
			".gitattributes",
			".gitconfig",
			".git-credentials",
			".husky/pre-commit",
			".githooks/pre-push",
			".github/workflows",
			".github/workflows/ci.yml",
			".GITHUB/WORKFLOWS/deploy.yml",
			".github/actions/release/action.yml",
			".GITHUB/ACTIONS/build/index.js",
			".env",
			".envrc",
			".env.local",
			".env-prod",
			".env_local",
			"prod.env",
			"apps/web/.env.production",
			".ENV",
			"certs/server.pem",
			"secrets/app.key",
			"certs/bundle.p12",
			"certs/bundle.pfx",
			"certs/trust.jks",
			"certs/app.keystore",
			"vault/secrets.kdbx",
			"id_rsa",
			"keys/id_rsa.pub",
			"id_ed25519",
			"keys/id_ecdsa",
			"id_dsa",
			".npmrc",
			"packages/a/.npmrc",
			".pypirc",
			".netrc",
			".htpasswd",
			"authorized_keys",
			"known_hosts",
			"credentials.json",
			"credentials-staging.json",
			"config/credentials.prod.json",
			"gcp/service-account-prod.json",
			"service_account.json",
			".ssh/config",
			".aws/credentials",
			".gnupg/secring.gpg",
		];

		for (const candidate of rejectedPaths) {
			const result = validateAutofixTargetPath(candidate);
			expect(result.ok).toBe(false);
		}
	});

	test("blocks CODEOWNERS, dependabot, sensor config, and legacy config directories case-insensitively", () => {
		const blockedGovernanceAndConfig = [
			"CODEOWNERS",
			"codeowners",
			"Codeowners",
			".github/CODEOWNERS",
			".GITHUB/codeowners",
			"docs/CODEOWNERS",
			"DOCS/Codeowners",
			".github/dependabot.yml",
			".GITHUB/DEPENDABOT.YML",
			".github/dependabot.yaml",
			".github/Dependabot.YAML",
			"sensor.yaml",
			"SENSOR.YAML",
			"sensor.yml",
			"Sensor.Yml",
			".sensor.yaml",
			".SENSOR.YAML",
			".sensor.yml",
			".Sensor.Yml",
			".sensor",
			".sensor/rules.md",
			".SENSOR/config.yaml",
			"packages/api/.sensor/rules.md",
			".swatter",
			".swatter/rules.md",
			".SWATTER/config.json",
			"packages/api/.swatter/rules.md",
		];

		for (const candidate of blockedGovernanceAndConfig) {
			const result = validateAutofixTargetPath(candidate);
			expect(result.ok).toBe(false);
		}
	});
});

describe("parseSuggestedFixBlock", () => {
	test("parses raw JSON, fenced JSON, trailing-newline snippets, search/replace, old/new, and suggestion blocks", () => {
		const rawJson = parseSuggestedFixBlock(
			JSON.stringify({
				old_code: "const a = 1;",
				new_code: "const a = 2;",
				start_line: 3,
				end_line: 3,
			}),
		);
		expect(rawJson).toEqual({
			kind: "replace_range",
			startLine: 3,
			endLine: 3,
			oldCode: "const a = 1;",
			newCode: "const a = 2;",
		});

		const snippetWithTrailingNewline = parseSuggestedFixBlock(
			JSON.stringify({
				old_code: "const a = 1;\n",
				new_code: "const a = 2;\n",
			}),
		);
		expect(snippetWithTrailingNewline).toEqual({
			kind: "replace_snippet",
			oldCode: "const a = 1;",
			newCode: "const a = 2;",
		});

		const fencedJson = parseSuggestedFixBlock(
			'Apply this fix:\n```json\n{"old": "foo()", "new": "bar()", "startLine": 7}\n```',
		);
		expect(fencedJson).toEqual({
			kind: "replace_snippet",
			oldCode: "foo()",
			newCode: "bar()",
			hintLine: 7,
		});

		const oldNewMarkers = parseSuggestedFixBlock(
			"<<<<<<< OLD\r\nconst x = 1;\r\n=======\r\nconst x = 2;\r\n>>>>>>> NEW",
		);
		expect(oldNewMarkers).toEqual({
			kind: "replace_snippet",
			oldCode: "const x = 1;",
			newCode: "const x = 2;",
		});

		const searchReplaceMarkers = parseSuggestedFixBlock(
			"<<<<<<< SEARCH\nreturn a;\n=======\nreturn b;\n>>>>>>> REPLACE",
		);
		expect(searchReplaceMarkers).toEqual({
			kind: "replace_snippet",
			oldCode: "return a;",
			newCode: "return b;",
		});

		const pairedBlocks = parseSuggestedFixBlock(
			"```old\nlet n = 0;\n```\n```new\nconst n = 1;\n```",
		);
		expect(pairedBlocks).toEqual({
			kind: "replace_snippet",
			oldCode: "let n = 0;",
			newCode: "const n = 1;",
		});

		const suggestionBlock = parseSuggestedFixBlock("```suggestion\nconst safe = value ?? 0;\n```");
		expect(suggestionBlock).toEqual({
			kind: "replace_line",
			newCode: "const safe = value ?? 0;",
		});
	});

	test("fails closed on prose, ANSI/C1/invisible controls, no-op, empty old_code, and oversized spans", () => {
		const fiftyOneLines = Array.from({ length: 51 }, (_, idx) => `const v${idx} = ${idx};`).join(
			"\n",
		);

		expect(parseSuggestedFixBlock(null)).toBeNull();
		expect(parseSuggestedFixBlock(undefined)).toBeNull();
		expect(parseSuggestedFixBlock("Check for null before calling .trim().")).toBeNull();
		expect(parseSuggestedFixBlock("```ts\nconst x = 1;\n```")).toBeNull();
		expect(parseSuggestedFixBlock("<<<<<<< OLD\n=======\nconst x = 1;\n>>>>>>> NEW")).toBeNull();
		expect(
			parseSuggestedFixBlock("<<<<<<< OLD\nconst x = 1;\n=======\nconst x = 1;\n>>>>>>> NEW"),
		).toBeNull();
		expect(
			parseSuggestedFixBlock("<<<<<<< OLD\nconst x = 1;\n=======\nconst x = 2;\n>>>>>>> REPLACE"),
		).toBeNull();
		expect(
			parseSuggestedFixBlock(
				"<<<<<<< SEARCH\nconst x = 1;\rconst y = 2;\n=======\nconst x = 2;\n>>>>>>> REPLACE",
			),
		).toBeNull();
		expect(
			parseSuggestedFixBlock(
				JSON.stringify({ old_code: "a", new_code: "b\u0000c", start_line: 1, end_line: 1 }),
			),
		).toBeNull();
		expect(
			parseSuggestedFixBlock(
				JSON.stringify({ old_code: "a", new_code: "b\u202ec", start_line: 1, end_line: 1 }),
			),
		).toBeNull();
		expect(parseSuggestedFixBlock("```suggestion\nconst x = '\u001b[31mred';\n```")).toBeNull();
		expect(parseSuggestedFixBlock("```suggestion\nconst x = '\u009b31mred';\n```")).toBeNull();
		expect(parseSuggestedFixBlock("```suggestion\nconst x = '\u200Bhidden';\n```")).toBeNull();
		expect(parseSuggestedFixBlock("```suggestion\nconst x = '\u2028sep';\n```")).toBeNull();
		expect(parseSuggestedFixBlock("```suggestion\nconst x = '\u2066bad';\n```")).toBeNull();
		expect(
			parseSuggestedFixBlock(
				JSON.stringify({
					old_code: fiftyOneLines,
					new_code: "const ok = true;",
					start_line: 1,
					end_line: 51,
				}),
			),
		).toBeNull();
		expect(
			parseSuggestedFixBlock(
				"<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE\n<<<<<<< SEARCH\nc\n=======\nd\n>>>>>>> REPLACE",
			),
		).toBeNull();
	});
});

describe("applyFindingSuggestions and disk symlink/hard-link safety", () => {
	test("rejects overlapping hunks and mismatched context without mutating files", async () => {
		const initialA = "line1\nline2\nline3\nline4\nline5\n";
		const initialB = "alpha\nbeta\ngamma\n";
		const { files, io } = makeMemoryIo({
			"src/a.ts": initialA,
			"src/b.ts": initialB,
		});

		const findings: AutofixFinding[] = [
			makeFinding({
				id: "f-overlap-1",
				file: "src/a.ts",
				line: 2,
				replacement: {
					start_line: 2,
					end_line: 3,
					old_code: "line2\nline3",
					new_code: "LINE2\nLINE3",
				},
			}),
			makeFinding({
				id: "f-overlap-2",
				file: "src/a.ts",
				line: 3,
				replacement: {
					start_line: 3,
					end_line: 4,
					old_code: "line3\nline4",
					new_code: "OTHER3\nOTHER4",
				},
			}),
			makeFinding({
				id: "f-mismatch",
				file: "src/b.ts",
				line: 2,
				replacement: {
					start_line: 2,
					end_line: 2,
					old_code: "wrong_line",
					new_code: "fixed_line",
				},
			}),
		];

		const result = await applyFindingSuggestions("/repo", findings, io);
		expect(result.applied).toEqual([]);
		expect(result.modifiedFiles).toEqual([]);
		expect(result.skipped).toHaveLength(3);
		expect(files.get("src/a.ts")).toBe(initialA);
		expect(files.get("src/b.ts")).toBe(initialB);
	});

	test("applies trailing-newline JSON snippet cleanly, fails closed on ambiguous matches, and preserves CRLF", async () => {
		const dupText = "const x = 1;\nconst y = 2;\nconst x = 1;\n";
		const crlfText = "const a = 1;\r\nconst b = 2;";
		const trailingNewlineTarget = "const a = 1;\nconst b = 2;\n";
		const { files, io } = makeMemoryIo({
			"src/dup.ts": dupText,
			"src/crlf.ts": crlfText,
			"src/trail.ts": trailingNewlineTarget,
		});

		const ambiguous = await applyFindingSuggestions(
			"/repo",
			[
				makeFinding({
					id: "f-ambig",
					file: "src/dup.ts",
					line: 1,
					suggested_fix: "<<<<<<< SEARCH\nconst x = 1;\n=======\nconst x = 9;\n>>>>>>> REPLACE",
				}),
			],
			io,
		);
		expect(ambiguous.applied).toEqual([]);
		expect(files.get("src/dup.ts")).toBe(dupText);

		const crlfResult = await applyFindingSuggestions(
			"/repo",
			[
				makeFinding({
					id: "f-crlf",
					file: "src/crlf.ts",
					line: 2,
					suggested_fix: "```suggestion\nconst b = 42;\n```",
				}),
			],
			io,
		);
		expect(crlfResult.applied).toHaveLength(1);
		expect(files.get("src/crlf.ts")).toBe("const a = 1;\r\nconst b = 42;");

		const disambiguated = await applyFindingSuggestions(
			"/repo",
			[
				makeFinding({
					id: "f-hint",
					file: "src/dup.ts",
					line: 3,
					suggested_fix: JSON.stringify({
						old: "const x = 1;",
						new: "const x = 9;",
						startLine: 3,
					}),
				}),
			],
			io,
		);
		expect(disambiguated.applied).toHaveLength(1);
		expect(files.get("src/dup.ts")).toBe("const x = 1;\nconst y = 2;\nconst x = 9;\n");

		const trailingResult = await applyFindingSuggestions(
			"/repo",
			[
				makeFinding({
					id: "f-trail",
					file: "src/trail.ts",
					line: 1,
					suggested_fix: JSON.stringify({
						old_code: "const a = 1;\n",
						new_code: "const a = 10;\n",
					}),
				}),
			],
			io,
		);
		expect(trailingResult.applied).toHaveLength(1);
		expect(files.get("src/trail.ts")).toBe("const a = 10;\nconst b = 2;\n");
	});

	test("rolls back already-written files when io.writeFile fails or throws mid-batch, and rollbackSnapshots continues across errors", async () => {
		const files = new Map<string, string>([
			["src/a.ts", "const a = 1;\n"],
			["src/b.ts", "const b = 1;\n"],
		]);
		const throwingIo: AutofixFileIo = {
			readFile: async (_root, path) => {
				const text = files.get(path);
				return text === undefined ? { kind: "missing" } : { kind: "file", text };
			},
			writeFile: async (_root, path, text) => {
				if (path === "src/b.ts") {
					throw new Error("Simulated EIO crash");
				}
				files.set(path, text);
				return { ok: true };
			},
		};

		const result = await applyFindingSuggestions(
			"/repo",
			[
				makeFinding({
					id: "f-a",
					file: "src/a.ts",
					line: 1,
					suggested_fix: "```suggestion\nconst a = 2;\n```",
				}),
				makeFinding({
					id: "f-b",
					file: "src/b.ts",
					line: 1,
					suggested_fix: "```suggestion\nconst b = 2;\n```",
				}),
			],
			throwingIo,
		);

		expect(result.writeError).toBe("Simulated EIO crash");
		expect(result.rolledBack).toBe(true);
		expect(result.modifiedFiles).toEqual([]);
		expect(files.get("src/a.ts")).toBe("const a = 1;\n");
		expect(files.get("src/b.ts")).toBe("const b = 1;\n");

		const rollbackFiles = new Map<string, string>([
			["src/first.ts", "corrupted1\n"],
			["src/second.ts", "corrupted2\n"],
			["src/third.ts", "corrupted3\n"],
		]);
		const partialFailIo: AutofixFileIo = {
			readFile: async () => ({ kind: "missing" }),
			writeFile: async (_root, path, text) => {
				if (path === "src/first.ts") {
					throw new Error("first write threw");
				}
				rollbackFiles.set(path, text);
				return { ok: true };
			},
		};
		const rollbackResult = await rollbackSnapshots(
			"/repo",
			new Map<string, string>([
				["src/first.ts", "orig1\n"],
				["src/second.ts", "orig2\n"],
				["src/third.ts", "orig3\n"],
			]),
			partialFailIo,
		);
		expect(rollbackResult.ok).toBe(false);
		expect(rollbackResult.restoredFiles).toEqual(["src/second.ts", "src/third.ts"]);
		expect(rollbackResult.failedFiles).toEqual([
			{ file: "src/first.ts", reason: "first write threw" },
		]);
		expect(rollbackFiles.get("src/second.ts")).toBe("orig2\n");
		expect(rollbackFiles.get("src/third.ts")).toBe("orig3\n");
	});

	test("createDiskAutofixIo refuses symlinks, hard links, oversized writes, and leaves original intact on atomic write failure", async () => {
		const baseDir = mkdtempSync(join(tmpdir(), "sensor-autofix-test-"));
		onTestFinished(() => {
			rmSync(baseDir, { recursive: true, force: true });
		});

		const repoDir = join(baseDir, "repo");
		const outsideDir = join(baseDir, "outside");
		mkdirSync(join(repoDir, "src"), { recursive: true });
		mkdirSync(outsideDir, { recursive: true });

		const realInsidePath = join(repoDir, "src", "real.ts");
		const outsideFilePath = join(outsideDir, "secret.ts");
		const hardlinkSourcePath = join(outsideDir, "protected.txt");
		const hardlinkInRepoPath = join(repoDir, "src", "hardlinked.ts");
		writeFileSync(realInsidePath, "const ok = 1;\n", "utf8");
		writeFileSync(outsideFilePath, "const outside = 'untouched';\n", "utf8");
		writeFileSync(hardlinkSourcePath, "const protectedData = true;\n", "utf8");
		linkSync(hardlinkSourcePath, hardlinkInRepoPath);

		const fileSymlinkPath = join(repoDir, "src", "linked-file.ts");
		const escapingFileSymlinkPath = join(repoDir, "src", "escape-file.ts");
		const escapingDirSymlinkPath = join(repoDir, "src", "escape-dir");
		symlinkSync(realInsidePath, fileSymlinkPath);
		symlinkSync(outsideFilePath, escapingFileSymlinkPath);
		symlinkSync(outsideDir, escapingDirSymlinkPath);

		const diskIo = createDiskAutofixIo();

		expect(await diskIo.readFile(repoDir, "src/linked-file.ts")).toEqual({ kind: "symlink" });
		expect(await diskIo.readFile(repoDir, "src/escape-file.ts")).toEqual({ kind: "symlink" });
		expect(await diskIo.readFile(repoDir, "src/escape-dir/secret.ts")).toEqual({
			kind: "outside_repo",
		});
		expect(await diskIo.readFile(repoDir, "src/hardlinked.ts")).toEqual({ kind: "not_a_file" });

		expect((await diskIo.writeFile(repoDir, "src/linked-file.ts", "pwned\n")).ok).toBe(false);
		expect((await diskIo.writeFile(repoDir, "src/escape-dir/secret.ts", "pwned\n")).ok).toBe(false);
		expect((await diskIo.writeFile(repoDir, "src/hardlinked.ts", "pwned\n")).ok).toBe(false);
		expect(readFileSync(hardlinkSourcePath, "utf8")).toBe("const protectedData = true;\n");

		const oversized = "x".repeat(MAX_AUTOFIX_FILE_BYTES + 1);
		const oversizedWrite = await diskIo.writeFile(repoDir, "src/real.ts", oversized);
		expect(oversizedWrite.ok).toBe(false);
		expect(readFileSync(realInsidePath, "utf8")).toBe("const ok = 1;\n");

		const validApply = await applyFindingSuggestions(
			repoDir,
			[
				makeFinding({
					id: "f-real",
					file: "src/real.ts",
					line: 1,
					suggested_fix: "```suggestion\nconst ok = 2;\n```",
				}),
			],
			diskIo,
		);
		expect(validApply.applied).toHaveLength(1);
		expect(readFileSync(realInsidePath, "utf8")).toBe("const ok = 2;\n");

		const tempLeftovers = readdirSync(join(repoDir, "src")).filter((name) =>
			name.startsWith(".sensor-autofix-"),
		);
		expect(tempLeftovers).toEqual([]);

		const restored = await rollbackSnapshots(repoDir, validApply.snapshots, diskIo);
		expect(restored.ok).toBe(true);
		expect(readFileSync(realInsidePath, "utf8")).toBe("const ok = 1;\n");
	});

	test("createDiskAutofixIo preserves exact executable and group-writable file modes via fchmodSync despite restrictive umask", async () => {
		const baseDir = mkdtempSync(join(tmpdir(), "sensor-autofix-mode-"));
		onTestFinished(() => {
			rmSync(baseDir, { recursive: true, force: true });
		});

		const repoDir = join(baseDir, "repo");
		mkdirSync(join(repoDir, "scripts"), { recursive: true });
		const scriptPath = join(repoDir, "scripts", "run.sh");
		const groupPath = join(repoDir, "scripts", "shared.ts");
		writeFileSync(scriptPath, "#!/bin/sh\necho old\n", "utf8");
		writeFileSync(groupPath, "export const x = 1;\n", "utf8");
		chmodSync(scriptPath, 0o755);
		chmodSync(groupPath, 0o664);

		const diskIo = createDiskAutofixIo();
		const previousUmask = process.umask(0o077);
		try {
			const applied = await applyFindingSuggestions(
				repoDir,
				[
					makeFinding({
						id: "f-exec",
						file: "scripts/run.sh",
						line: 2,
						replacement: {
							start_line: 2,
							end_line: 2,
							old_code: "echo old",
							new_code: "echo new",
						},
					}),
					makeFinding({
						id: "f-group",
						file: "scripts/shared.ts",
						line: 1,
						replacement: {
							start_line: 1,
							end_line: 1,
							old_code: "export const x = 1;",
							new_code: "export const x = 2;",
						},
					}),
				],
				diskIo,
			);
			expect(applied.applied).toHaveLength(2);
			expect(readFileSync(scriptPath, "utf8")).toBe("#!/bin/sh\necho new\n");
			expect(readFileSync(groupPath, "utf8")).toBe("export const x = 2;\n");
			expect(statSync(scriptPath).mode & 0o777).toBe(0o755);
			expect(statSync(groupPath).mode & 0o777).toBe(0o664);

			const rolled = await rollbackSnapshots(repoDir, applied.snapshots, diskIo);
			expect(rolled.ok).toBe(true);
			expect(statSync(scriptPath).mode & 0o777).toBe(0o755);
			expect(statSync(groupPath).mode & 0o777).toBe(0o664);
		} finally {
			process.umask(previousUmask);
		}
	});
});

describe("runAutofixUntilClean", () => {
	test("converges across multiple rounds until clean (round 1 fixes 2, round 2 fixes 1, round 3 clean)", async () => {
		const { files, io } = makeMemoryIo({
			"src/auth.ts": "const allowAll = true;\nexport const mode = 'dev';\n",
			"src/db.ts": "const timeout = 0;\n",
		});

		const checkRounds: number[] = [];
		const result = await runAutofixUntilClean({
			rootDir: "/repo",
			fileIo: io,
			runReview: async ({ round }) => {
				if (round === 1) {
					return {
						ok: true,
						findings: [
							makeFinding({
								id: "r1-auth",
								severity: "critical",
								file: "src/auth.ts",
								line: 1,
								suggested_fix:
									"<<<<<<< SEARCH\nconst allowAll = true;\n=======\nconst allowAll = false;\n>>>>>>> REPLACE",
							}),
							makeFinding({
								id: "r1-db",
								severity: "medium",
								file: "src/db.ts",
								line: 1,
								suggested_fix: "```suggestion\nconst timeout = 5000;\n```",
							}),
							makeFinding({
								id: "r1-low-ignored",
								severity: "low",
								file: "src/db.ts",
								line: 1,
								suggested_fix: "```suggestion\nconst timeout = 1;\n```",
							}),
						],
					};
				}
				if (round === 2) {
					const doneReview: LocalReview = {
						status: "done",
						id: "rev_2",
						repository: "acme/app",
						branch: "feat/fix",
						base_sha: "a".repeat(40),
						mode: "standard",
						files_reviewed: 2,
						files_not_read: [],
						findings: [
							{
								id: "r2-auth-followup",
								severity: "high",
								file: "src/auth.ts",
								line: 2,
								title: "Test finding",
								body: "Details about the issue.",
								suggested_fix:
									'{"old_code":"export const mode = \'dev\';","new_code":"export const mode = \'prod\';","start_line":2,"end_line":2}',
							},
						],
					};
					return doneReview;
				}
				return {
					ok: true,
					findings: [
						makeFinding({
							id: "r3-low-only",
							severity: "low",
							file: "src/db.ts",
							line: 1,
							suggested_fix: null,
						}),
					],
				};
			},
			runCheck: async ({ round }) => {
				checkRounds.push(round);
				return { ok: true, exitCode: 0, output: "ok" };
			},
		});

		expect(result.status).toBe("clean");
		expect(result.failOn).toBe(DEFAULT_FAIL_ON);
		expect(result.maxRounds).toBe(DEFAULT_MAX_ROUNDS);
		expect(result.roundsExecuted).toBe(3);
		expect(result.rolledBack).toBe(false);
		expect(result.modifiedFiles).toEqual(["src/auth.ts", "src/db.ts"]);
		expect(checkRounds).toEqual([1, 2]);
		expect(files.get("src/auth.ts")).toBe("const allowAll = false;\nexport const mode = 'prod';\n");
		expect(files.get("src/db.ts")).toBe("const timeout = 5000;\n");
	});

	test("atomically rolls back all edits when runCheck fails or throws an exception", async () => {
		const originalA = "const a = 1;\r\nconst keep = true;\r\n";
		const originalB = "export const b = 'old';";
		const { files, io } = makeMemoryIo({
			"src/a.ts": originalA,
			"src/b.ts": originalB,
		});

		let sawModifiedDuringCheck = false;
		const failedCheck = await runAutofixUntilClean({
			rootDir: "/repo",
			fileIo: io,
			checkCommand: "bun test",
			runReview: async () => ({
				ok: true,
				findings: [
					makeFinding({
						id: "f-a",
						file: "src/a.ts",
						line: 1,
						suggested_fix: "```suggestion\nconst a = 99;\n```",
					}),
					makeFinding({
						id: "f-b",
						file: "src/b.ts",
						line: 1,
						suggested_fix: "```suggestion\nexport const b = 'new';\n```",
					}),
				],
			}),
			runCheck: async ({ modifiedFiles, command }) => {
				expect(command).toBe("bun test");
				expect(modifiedFiles).toEqual(["src/a.ts", "src/b.ts"]);
				sawModifiedDuringCheck =
					files.get("src/a.ts") === "const a = 99;\r\nconst keep = true;\r\n" &&
					files.get("src/b.ts") === "export const b = 'new';";
				return { ok: false, exitCode: 1, output: "1 test failed" };
			},
		});

		expect(sawModifiedDuringCheck).toBe(true);
		expect(failedCheck.status).toBe("check_failed");
		expect(failedCheck.rolledBack).toBe(true);
		expect(failedCheck.modifiedFiles).toEqual([]);
		expect(files.get("src/a.ts")).toBe(originalA);
		expect(files.get("src/b.ts")).toBe(originalB);

		const thrownCheck = await runAutofixUntilClean({
			rootDir: "/repo",
			fileIo: io,
			runReview: async () => ({
				ok: true,
				findings: [
					makeFinding({
						id: "f-throw",
						file: "src/a.ts",
						line: 1,
						suggested_fix: "```suggestion\nconst a = 123;\n```",
					}),
				],
			}),
			runCheck: async () => {
				throw new Error("spawn ENOENT");
			},
		});

		expect(thrownCheck.status).toBe("check_failed");
		expect(thrownCheck.rolledBack).toBe(true);
		expect(thrownCheck.rounds[0]?.checkResult).toEqual({
			ok: false,
			exitCode: 1,
			output: "spawn ENOENT",
		});
		expect(files.get("src/a.ts")).toBe(originalA);
	});

	test("handles runReview and getDiff throwing cleanly and clears stale findings on later review failure", async () => {
		const { io } = makeMemoryIo({ "src/a.ts": "const a = 1;\n" });

		const reviewThrew = await runAutofixUntilClean({
			rootDir: "/repo",
			fileIo: io,
			runReview: async ({ round }) => {
				if (round === 1) {
					return {
						ok: true,
						findings: [
							makeFinding({
								id: "r1",
								file: "src/a.ts",
								line: 1,
								suggested_fix: "```suggestion\nconst a = 2;\n```",
							}),
						],
					};
				}
				throw new Error("network timeout");
			},
		});
		expect(reviewThrew.status).toBe("review_failed");
		expect(reviewThrew.reason).toBe("network timeout");
		expect(reviewThrew.remainingBlockingFindings).toEqual([]);

		const diffThrew = await runAutofixUntilClean({
			rootDir: "/repo",
			fileIo: io,
			getDiff: async () => {
				throw new Error("git diff crashed");
			},
			runReview: async () => ({
				ok: true,
				findings: [
					makeFinding({
						id: "r1",
						file: "src/a.ts",
						line: 1,
						suggested_fix: "```suggestion\nconst a = 3;\n```",
					}),
				],
			}),
		});
		expect(diffThrew.status).toBe("review_failed");
		expect(diffThrew.reason).toBe("git diff crashed");
		expect(diffThrew.remainingBlockingFindings).toEqual([]);
	});

	test("rejects invalid runtime failOn threshold fail-closed", async () => {
		const { io } = makeMemoryIo({ "src/a.ts": "const a = 1;\n" });
		const invalidOptions: unknown = {
			rootDir: "/repo",
			fileIo: io,
			failOn: "bogus",
			runReview: async () => ({ ok: true, findings: [] }),
		};
		await expect(Reflect.apply(runAutofixUntilClean, undefined, [invalidOptions])).rejects.toThrow(
			RangeError,
		);
	});

	test("stops immediately with stalled when diff hash repeats across consecutive rounds", async () => {
		const { io } = makeMemoryIo({ "src/a.ts": "const v = 1;\n" });
		let reviewCalls = 0;

		const result = await runAutofixUntilClean({
			rootDir: "/repo",
			fileIo: io,
			getDiff: async () => "diff --git a/src/a.ts b/src/a.ts\n+const v = 1;\n",
			runReview: async () => {
				reviewCalls += 1;
				return {
					ok: true,
					findings: [
						makeFinding({
							id: `f-${reviewCalls}`,
							file: "src/a.ts",
							line: 1,
							suggested_fix:
								reviewCalls === 1
									? "```suggestion\nconst v = 2;\n```"
									: "```suggestion\nconst v = 3;\n```",
						}),
					],
				};
			},
		});

		expect(result.status).toBe("stalled");
		expect(reviewCalls).toBe(2);
		expect(result.roundsExecuted).toBe(2);
	});

	test("detects A -> B -> A oscillation without getDiff via canonical file state hashing", async () => {
		const { files, io } = makeMemoryIo({ "src/toggle.ts": "const mode = 'A';\n" });
		let reviewCalls = 0;

		const result = await runAutofixUntilClean({
			rootDir: "/repo",
			fileIo: io,
			maxRounds: 5,
			runReview: async () => {
				reviewCalls += 1;
				const current = files.get("src/toggle.ts") ?? "";
				const isA = current.includes("'A'");
				return {
					ok: true,
					findings: [
						makeFinding({
							id: `osc-${reviewCalls}`,
							file: "src/toggle.ts",
							line: 1,
							suggested_fix: isA
								? "```suggestion\nconst mode = 'B';\n```"
								: "```suggestion\nconst mode = 'A';\n```",
						}),
					],
				};
			},
		});

		expect(result.status).toBe("stalled");
		expect(reviewCalls).toBe(3);
		expect(files.get("src/toggle.ts")).toBe("const mode = 'A';\n");
	});

	test("enforces default maxRounds (3) and hard cap (5 even when caller passes 20)", async () => {
		expect(clampMaxRounds(undefined)).toBe(DEFAULT_MAX_ROUNDS);
		expect(clampMaxRounds(20)).toBe(HARD_MAX_ROUNDS);
		expect(clampMaxRounds(0)).toBe(1);
		expect(clampMaxRounds(-5)).toBe(1);

		const makeEndless = async (requestedMaxRounds?: number) => {
			const { files, io } = makeMemoryIo({ "src/counter.ts": "const n = 0;\n" });
			let reviewCalls = 0;
			let finalCheckSeen = false;
			const res = await runAutofixUntilClean({
				rootDir: "/repo",
				fileIo: io,
				maxRounds: requestedMaxRounds,
				runReview: async ({ round, finalCheck }) => {
					reviewCalls += 1;
					if (finalCheck) {
						finalCheckSeen = true;
					}
					const current = (files.get("src/counter.ts") ?? "").trim();
					return {
						ok: true,
						findings: [
							makeFinding({
								id: `cnt-${round}`,
								file: "src/counter.ts",
								line: 1,
								suggested_fix: `<<<<<<< SEARCH\n${current}\n=======\nconst n = ${round};\n>>>>>>> REPLACE`,
							}),
						],
					};
				},
			});
			return { res, reviewCalls, finalCheckSeen, finalContent: files.get("src/counter.ts") };
		};

		const defaultRun = await makeEndless(undefined);
		expect(defaultRun.res.status).toBe("max_rounds_reached");
		expect(defaultRun.res.maxRounds).toBe(3);
		expect(defaultRun.res.roundsExecuted).toBe(3);
		expect(defaultRun.finalCheckSeen).toBe(true);
		expect(defaultRun.reviewCalls).toBe(4);
		expect(defaultRun.finalContent).toBe("const n = 3;\n");

		const cappedRun = await makeEndless(20);
		expect(cappedRun.res.status).toBe("max_rounds_reached");
		expect(cappedRun.res.maxRounds).toBe(5);
		expect(cappedRun.res.roundsExecuted).toBe(5);
		expect(cappedRun.finalCheckSeen).toBe(true);
		expect(cappedRun.reviewCalls).toBe(6);
		expect(cappedRun.finalContent).toBe("const n = 5;\n");
	});

	test("stops with no_fixable_findings when blocking findings lack verifiable patches", async () => {
		const { files, io } = makeMemoryIo({ "src/app.ts": "const x = 1;\n" });

		const result = await runAutofixUntilClean({
			rootDir: "/repo",
			fileIo: io,
			runReview: async () => ({
				ok: true,
				findings: [
					makeFinding({
						id: "f-prose",
						severity: "high",
						file: "src/app.ts",
						line: 1,
						suggested_fix: "Consider refactoring this function for clarity.",
					}),
				],
			}),
		});

		expect(result.status).toBe("no_fixable_findings");
		expect(result.roundsExecuted).toBe(1);
		expect(result.modifiedFiles).toEqual([]);
		expect(result.remainingBlockingFindings).toHaveLength(1);
		expect(files.get("src/app.ts")).toBe("const x = 1;\n");
	});

	test("treats failOn never as immediately clean and preserves round 1 edits when round 2 check fails", async () => {
		const { files: neverFiles, io: neverIo } = makeMemoryIo({ "src/a.ts": "const a = 1;\n" });
		const neverResult = await runAutofixUntilClean({
			rootDir: "/repo",
			fileIo: neverIo,
			failOn: "never",
			runReview: async () => ({
				ok: true,
				findings: [
					makeFinding({
						id: "crit-1",
						severity: "critical",
						file: "src/a.ts",
						line: 1,
						suggested_fix: "```suggestion\nconst a = 2;\n```",
					}),
				],
			}),
		});
		expect(neverResult.status).toBe("clean");
		expect(neverResult.modifiedFiles).toEqual([]);
		expect(neverFiles.get("src/a.ts")).toBe("const a = 1;\n");

		const { files, io } = makeMemoryIo({
			"src/a.ts": "const a = 1;\n",
			"src/b.ts": "const b = 1;\n",
		});
		const round2Fail = await runAutofixUntilClean({
			rootDir: "/repo",
			fileIo: io,
			runReview: async ({ round }) => {
				if (round === 1) {
					return {
						ok: true,
						findings: [
							makeFinding({
								id: "r1",
								file: "src/a.ts",
								line: 1,
								suggested_fix: "```suggestion\nconst a = 2;\n```",
							}),
						],
					};
				}
				return {
					ok: true,
					findings: [
						makeFinding({
							id: "r2",
							file: "src/b.ts",
							line: 1,
							suggested_fix: "```suggestion\nconst b = 2;\n```",
						}),
					],
				};
			},
			runCheck: async ({ round }) =>
				round === 1
					? { ok: true, exitCode: 0, output: "pass" }
					: { ok: false, exitCode: 2, output: "typecheck failed" },
		});

		expect(round2Fail.status).toBe("check_failed");
		expect(round2Fail.rolledBack).toBe(true);
		expect(round2Fail.modifiedFiles).toEqual(["src/a.ts"]);
		expect(files.get("src/a.ts")).toBe("const a = 2;\n");
		expect(files.get("src/b.ts")).toBe("const b = 1;\n");
	});
});

describe("git commit and push safety", () => {
	function runCleanFixWithGit(options: {
		readonly branchOutput: string;
		readonly explicitBranch?: string;
		readonly defaultBranch?: string | null;
		readonly allowDefaultBranch?: boolean;
		readonly commit?: boolean;
		readonly push?: boolean;
		readonly remote?: string;
		readonly commitMessage?: string;
		readonly statusOutput?: string;
		readonly diffCachedOutput?: string;
		readonly commitExitCode?: number;
		readonly commitStderr?: string;
	}) {
		const { files, io } = makeMemoryIo({ "src/a.ts": "const a = 1;\n" });
		const gitCalls: (readonly string[])[] = [];
		const runGit: RunGit = async (args): Promise<GitResult> => {
			gitCalls.push(args);
			if (args[0] === "rev-parse") {
				return { code: 0, stdout: `${options.branchOutput}\n`, stderr: "" };
			}
			if (args[0] === "status") {
				return { code: 0, stdout: options.statusOutput ?? "", stderr: "" };
			}
			if (args[0] === "diff" && args[1] === "--cached") {
				return { code: 0, stdout: options.diffCachedOutput ?? "", stderr: "" };
			}
			if (args[0] === "commit" && options.commitExitCode !== undefined) {
				return {
					code: options.commitExitCode,
					stdout: "",
					stderr: options.commitStderr ?? "pre-commit hook failed",
				};
			}
			return { code: 0, stdout: "", stderr: "" };
		};

		let round = 0;
		const promise = runAutofixUntilClean({
			rootDir: "/repo",
			fileIo: io,
			runGit,
			commit: options.commit ?? true,
			push: options.push ?? true,
			branch: options.explicitBranch,
			defaultBranch: options.defaultBranch,
			remote: options.remote,
			commitMessage: options.commitMessage,
			allowDefaultBranch: options.allowDefaultBranch,
			runReview: async () => {
				round += 1;
				if (round === 1) {
					return {
						ok: true,
						findings: [
							makeFinding({
								id: "f-1",
								file: "src/a.ts",
								line: 1,
								suggested_fix: "```suggestion\nconst a = 2;\n```",
							}),
						],
					};
				}
				return { ok: true, findings: [] };
			},
		});

		return { promise, gitCalls, files };
	}

	test("refuses default branches case-insensitively, detached HEAD, @, refs/, and checked-out main even with explicit branch", async () => {
		expect(validateGitBranchName("@", true).ok).toBe(false);
		expect(validateGitBranchName("refs/heads/feat", true).ok).toBe(false);
		expect(validateGitBranchName("REFS/heads/feat", true).ok).toBe(false);
		expect(validateGitBranchName("Main", false).ok).toBe(false);
		expect(validateGitBranchName("MASTER", false).ok).toBe(false);
		expect(validateGitBranchName("head", true).ok).toBe(false);

		for (const protectedBranch of ["main", "Main", "master", "MASTER", "HEAD", "head"]) {
			const { promise, gitCalls } = runCleanFixWithGit({ branchOutput: protectedBranch });
			const result = await promise;
			expect(result.status).toBe("git_failed");
			expect(gitCalls).toEqual([["rev-parse", "--abbrev-ref", "HEAD"]]);
		}

		for (const checkedOut of ["main", "Main"]) {
			const { promise, gitCalls } = runCleanFixWithGit({
				branchOutput: checkedOut,
				explicitBranch: "feat/x",
			});
			const result = await promise;
			expect(result.status).toBe("git_failed");
			expect(gitCalls).toEqual([["rev-parse", "--abbrev-ref", "HEAD"]]);
		}

		const detachedEvenAllowed = runCleanFixWithGit({
			branchOutput: "HEAD",
			allowDefaultBranch: true,
		});
		const detachedResult = await detachedEvenAllowed.promise;
		expect(detachedResult.status).toBe("git_failed");
		expect(detachedEvenAllowed.gitCalls).toEqual([["rev-parse", "--abbrev-ref", "HEAD"]]);
	});

	test("refuses push: true without commit: true and rejects unsafe/oversized commit messages", async () => {
		const pushOnly = runCleanFixWithGit({
			branchOutput: "feat/fix",
			commit: false,
			push: true,
		});
		const pushOnlyResult = await pushOnly.promise;
		expect(pushOnlyResult.status).toBe("git_failed");
		expect(pushOnly.gitCalls).toEqual([]);

		const badMsg = runCleanFixWithGit({
			branchOutput: "feat/fix",
			commitMessage: "bad\u2028message",
		});
		expect((await badMsg.promise).status).toBe("git_failed");

		const longMsg = runCleanFixWithGit({
			branchOutput: "feat/fix",
			commitMessage: "a".repeat(501),
		});
		expect((await longMsg.promise).status).toBe("git_failed");
	});

	test("allows main only when allowDefaultBranch is explicitly true", async () => {
		const { promise, gitCalls } = runCleanFixWithGit({
			branchOutput: "main",
			allowDefaultBranch: true,
		});
		const result = await promise;
		expect(result.status).toBe("clean");
		expect(result.git).toEqual({
			branch: "main",
			committed: true,
			pushed: true,
			remote: "origin",
		});
		expect(gitCalls).toEqual([
			["rev-parse", "--abbrev-ref", "HEAD"],
			["status", "--porcelain=v1", "-z", "--", "src/a.ts"],
			["rev-parse", "--abbrev-ref", "HEAD"],
			["diff", "--cached", "--name-only", "-z", "--", "src/a.ts"],
			["add", "--", "src/a.ts"],
			["commit", "--only", "-m", "fix: apply Sensor autofix suggestions", "--", "src/a.ts"],
			["push", "origin", "HEAD:refs/heads/main"],
		]);
	});

	test("stages only modified files, uses git commit --only, and pushes without force flags or + refspec", async () => {
		const { promise, gitCalls } = runCleanFixWithGit({ branchOutput: "feat/fix" });
		const result = await promise;

		expect(result.status).toBe("clean");
		expect(result.git).toEqual({
			branch: "feat/fix",
			committed: true,
			pushed: true,
			remote: "origin",
		});
		expect(gitCalls).toEqual([
			["rev-parse", "--abbrev-ref", "HEAD"],
			["status", "--porcelain=v1", "-z", "--", "src/a.ts"],
			["rev-parse", "--abbrev-ref", "HEAD"],
			["diff", "--cached", "--name-only", "-z", "--", "src/a.ts"],
			["add", "--", "src/a.ts"],
			["commit", "--only", "-m", "fix: apply Sensor autofix suggestions", "--", "src/a.ts"],
			["push", "origin", "HEAD:refs/heads/feat/fix"],
		]);

		for (const args of gitCalls) {
			expect(args).not.toContain("--force");
			expect(args).not.toContain("-f");
			expect(args).not.toContain("--force-with-lease");
			for (const arg of args) {
				expect(arg.startsWith("+")).toBe(false);
			}
		}
	});

	test("protects custom defaultBase branches (trunk, develop, release/v1) unless allowDefaultBranch is true", async () => {
		expect(validateGitBranchName("trunk", false, "origin/trunk").ok).toBe(false);
		expect(validateGitBranchName("TRUNK", false, "origin/trunk").ok).toBe(false);
		expect(validateGitBranchName("develop", false, "develop").ok).toBe(false);
		expect(validateGitBranchName("release/v1", false, "refs/remotes/origin/release/v1").ok).toBe(
			false,
		);
		expect(validateGitBranchName("trunk", true, "origin/trunk")).toEqual({
			ok: true,
			branch: "trunk",
		});
		expect(validateGitBranchName("feat/fix", false, "origin/trunk")).toEqual({
			ok: true,
			branch: "feat/fix",
		});

		const refused = runCleanFixWithGit({
			branchOutput: "trunk",
			defaultBranch: "origin/trunk",
			push: false,
		});
		const refusedRes = await refused.promise;
		expect(refusedRes.status).toBe("git_failed");
		expect(refusedRes.reason).toContain('default branch "trunk"');
		expect(refusedRes.modifiedFiles).toEqual([]);
		expect(refused.files.get("src/a.ts")).toBe("const a = 1;\n");
		expect(refused.gitCalls).toEqual([["rev-parse", "--abbrev-ref", "HEAD"]]);

		const allowed = runCleanFixWithGit({
			branchOutput: "trunk",
			defaultBranch: "origin/trunk",
			allowDefaultBranch: true,
			push: false,
		});
		const allowedRes = await allowed.promise;
		expect(allowedRes.status).toBe("clean");
		expect(allowedRes.git).toEqual({ branch: "trunk", committed: true, pushed: false });
	});

	test("refuses dirty target files (staged or unstaged) before modifying disk, and runs git reset HEAD -- on commit failure", async () => {
		for (const dirtyStatus of [
			" M src/a.ts\0",
			"M  src/a.ts\0",
			"MM src/a.ts\0",
			"?? src/a.ts\0",
		]) {
			const run = runCleanFixWithGit({
				branchOutput: "feat/fix",
				statusOutput: dirtyStatus,
				push: false,
			});
			const res = await run.promise;
			expect(res.status).toBe("git_failed");
			expect(res.reason).toContain("pre-existing staged or unstaged changes: src/a.ts");
			expect(res.modifiedFiles).toEqual([]);
			expect(run.files.get("src/a.ts")).toBe("const a = 1;\n");
			expect(run.gitCalls).toEqual([
				["rev-parse", "--abbrev-ref", "HEAD"],
				["status", "--porcelain=v1", "-z", "--", "src/a.ts"],
			]);
		}

		// Concurrent staging right before commit is also caught fail-closed.
		const stagedRace = runCleanFixWithGit({
			branchOutput: "feat/fix",
			diffCachedOutput: "src/a.ts\0",
			push: false,
		});
		const stagedRaceRes = await stagedRace.promise;
		expect(stagedRaceRes.status).toBe("git_failed");
		expect(stagedRaceRes.reason).toContain("pre-existing staged changes: src/a.ts");
		expect(stagedRace.gitCalls.some((args) => args[0] === "add")).toBe(false);
		expect(stagedRace.gitCalls.some((args) => args[0] === "commit")).toBe(false);

		// When git commit fails, git reset HEAD -- <files...> unstages the files cleanly.
		const commitFails = runCleanFixWithGit({
			branchOutput: "feat/fix",
			commitExitCode: 1,
			commitStderr: "hook failed",
			push: false,
		});
		const commitFailRes = await commitFails.promise;
		expect(commitFailRes.status).toBe("git_failed");
		expect(commitFailRes.reason).toContain("git commit failed: hook failed");
		expect(commitFails.gitCalls).toEqual([
			["rev-parse", "--abbrev-ref", "HEAD"],
			["status", "--porcelain=v1", "-z", "--", "src/a.ts"],
			["rev-parse", "--abbrev-ref", "HEAD"],
			["diff", "--cached", "--name-only", "-z", "--", "src/a.ts"],
			["add", "--", "src/a.ts"],
			["commit", "--only", "-m", "fix: apply Sensor autofix suggestions", "--", "src/a.ts"],
			["reset", "HEAD", "--", "src/a.ts"],
		]);
	});

	test("(real git): refuses dirty target, allows unrelated dirty file, and leaves index clean on commit failure", async () => {
		const repoDir = mkdtempSync(join(tmpdir(), "sensor-autofix-git-"));
		onTestFinished(() => {
			rmSync(repoDir, { recursive: true, force: true });
		});

		const runGit: RunGit = async (args) => {
			const res = spawnSync("git", ["-C", repoDir, ...args], { encoding: "utf8" });
			if (res.error !== undefined) {
				throw res.error;
			}
			return { code: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
		};

		const mustGit = async (...args: string[]) => {
			const res = await runGit(args);
			if (res.code !== 0) {
				throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
			}
			return res.stdout;
		};

		await mustGit("init", "-b", "trunk");
		await mustGit("config", "user.name", "Ada");
		await mustGit("config", "user.email", "ada@example.com");
		mkdirSync(join(repoDir, "src"), { recursive: true });
		writeFileSync(join(repoDir, "src", "a.ts"), "const a = 1;\n", "utf8");
		writeFileSync(join(repoDir, "src", "unrelated.ts"), "const u = 1;\n", "utf8");
		await mustGit("add", "src/a.ts", "src/unrelated.ts");
		await mustGit("commit", "-m", "initial");
		await mustGit("checkout", "-b", "feat/fix");

		const diskIo = createDiskAutofixIo();

		// 1. Pre-existing unstaged edit on target file is refused without modifying disk.
		writeFileSync(join(repoDir, "src", "a.ts"), "const a = 1;\n// developer wip\n", "utf8");
		const dirtyRes = await runAutofixUntilClean({
			rootDir: repoDir,
			fileIo: diskIo,
			runGit,
			commit: true,
			defaultBranch: "origin/trunk",
			runReview: async () => ({
				ok: true,
				findings: [
					makeFinding({
						id: "f-dirty",
						file: "src/a.ts",
						line: 1,
						replacement: {
							start_line: 1,
							end_line: 1,
							old_code: "const a = 1;",
							new_code: "const a = 2;",
						},
					}),
				],
			}),
		});
		expect(dirtyRes.status).toBe("git_failed");
		expect(readFileSync(join(repoDir, "src", "a.ts"), "utf8")).toBe(
			"const a = 1;\n// developer wip\n",
		);

		// Restore src/a.ts, dirty an UNRELATED file src/unrelated.ts, and install a failing pre-commit hook.
		writeFileSync(join(repoDir, "src", "a.ts"), "const a = 1;\n", "utf8");
		writeFileSync(join(repoDir, "src", "unrelated.ts"), "const u = 999;\n", "utf8");
		const hookPath = join(repoDir, ".git", "hooks", "pre-commit");
		writeFileSync(hookPath, "#!/bin/sh\nexit 1\n", "utf8");
		chmodSync(hookPath, 0o755);

		let hookRound = 0;
		const failedCommit = await runAutofixUntilClean({
			rootDir: repoDir,
			fileIo: diskIo,
			runGit,
			commit: true,
			defaultBranch: "origin/trunk",
			runReview: async () => {
				hookRound += 1;
				return hookRound === 1
					? {
							ok: true,
							findings: [
								makeFinding({
									id: "f-hook",
									file: "src/a.ts",
									line: 1,
									replacement: {
										start_line: 1,
										end_line: 1,
										old_code: "const a = 1;",
										new_code: "const a = 2;",
									},
								}),
							],
						}
					: { ok: true, findings: [] };
			},
		});
		expect(failedCommit.status).toBe("git_failed");
		// Index MUST be completely clean (reset HEAD -- src/a.ts unstaged it), while unrelated file stays untouched.
		expect(await mustGit("diff", "--cached", "--name-only")).toBe("");
		expect(readFileSync(join(repoDir, "src", "unrelated.ts"), "utf8")).toBe("const u = 999;\n");

		// Remove failing hook, restore src/a.ts, and confirm clean target commits while unrelated dirty file stays unstaged.
		rmSync(hookPath);
		writeFileSync(join(repoDir, "src", "a.ts"), "const a = 1;\n", "utf8");
		let okRound = 0;
		const okCommit = await runAutofixUntilClean({
			rootDir: repoDir,
			fileIo: diskIo,
			runGit,
			commit: true,
			defaultBranch: "origin/trunk",
			runReview: async () => {
				okRound += 1;
				return okRound === 1
					? {
							ok: true,
							findings: [
								makeFinding({
									id: "f-ok",
									file: "src/a.ts",
									line: 1,
									replacement: {
										start_line: 1,
										end_line: 1,
										old_code: "const a = 1;",
										new_code: "const a = 2;",
									},
								}),
							],
						}
					: { ok: true, findings: [] };
			},
		});
		expect(okCommit.status).toBe("clean");
		expect(okCommit.git).toEqual({ branch: "feat/fix", committed: true, pushed: false });
		expect((await mustGit("show", "--name-only", "--format=", "HEAD")).trim()).toBe("src/a.ts");
		expect((await mustGit("status", "--porcelain=v1")).trim()).toBe("M src/unrelated.ts");
	});
});

describe("renderGithubAutofixWorkflow", () => {
	test("renders runner-scoped workflow YAML with quoted scalars, draft/fork/bot guards, pinned CLI, and safe env check", () => {
		const yaml = renderGithubAutofixWorkflow({
			name: "Sensor Autofix CI",
			maxRounds: 99,
			failOn: "high",
			checkCommand: "bun run typecheck && bun test",
			nodeVersion: "22",
			baseBranch: "main",
		});

		expect(yaml).toContain('name: "Sensor Autofix CI"');
		expect(yaml).toContain('      - "main"');
		expect(yaml).toContain('    runs-on: "ubuntu-latest"');
		expect(yaml).toContain("permissions:\n  contents: write\n  pull-requests: read");
		expect(yaml).toContain("github.event.pull_request.head.repo.full_name == github.repository");
		expect(yaml).toContain("github.actor != 'github-actions[bot]'");
		expect(yaml).toContain("!github.event.pull_request.draft");
		expect(yaml).toContain(`ref: \${{ github.head_ref }}`);
		expect(yaml).toContain(`SENSOR_API_TOKEN: \${{ secrets.SENSOR_API_TOKEN }}`);
		expect(yaml).toContain('SENSOR_AUTOFIX_MAX_ROUNDS: "5"');
		expect(yaml).toContain('SENSOR_AUTOFIX_FAIL_ON: "high"');
		expect(yaml).toContain('SENSOR_AUTOFIX_CHECK: "bun run typecheck && bun test"');
		expect(yaml).toContain("npx --yes @sensor-dev/cli@0.2.0 autofix \\");
		expect(yaml).toContain(`--check "\${SENSOR_AUTOFIX_CHECK}"`);
		expect(yaml).toContain("--commit");
		expect(yaml).toContain("--push");

		const boolNameYaml = renderGithubAutofixWorkflow({
			name: "true",
			cliVersion: "1.2.3-rc.1",
		});
		expect(boolNameYaml).toContain('name: "true"');
		expect(boolNameYaml).toContain("npx --yes @sensor-dev/cli@1.2.3-rc.1 autofix \\");

		const runSection = yaml.slice(yaml.indexOf("run: |\n          npx"));
		expect(runSection).not.toContain("${{");

		expect(yaml).not.toContain("\u2014");
		expect(yaml).not.toContain("\u2013");
		expect(yaml).not.toMatch(/https?:\/\//i);
		expect(yaml).not.toMatch(/\b(cost|usd|pricing)\b/i);
	});

	test("rejects YAML, invisible-Unicode, expression, ref, and supply-chain injection in workflow options", () => {
		expect(() => renderGithubAutofixWorkflow({ name: "Bad\n  evil: true" })).toThrow();
		expect(() => renderGithubAutofixWorkflow({ name: "Bad: value" })).toThrow();
		expect(() => renderGithubAutofixWorkflow({ name: "Bad\u2028Name" })).toThrow();
		expect(() => renderGithubAutofixWorkflow({ checkCommand: "bun test\nrm -rf /" })).toThrow();
		expect(() => renderGithubAutofixWorkflow({ checkCommand: "bun test\u2028evil" })).toThrow();
		expect(() => renderGithubAutofixWorkflow({ checkCommand: "bun test\u200B" })).toThrow();
		expect(() => renderGithubAutofixWorkflow({ checkCommand: "bun test\uFEFF" })).toThrow();
		expect(() =>
			renderGithubAutofixWorkflow({ checkCommand: `echo \${{ secrets.GITHUB_TOKEN }}` }),
		).toThrow();
		expect(() => renderGithubAutofixWorkflow({ checkCommand: "   " })).toThrow();
		expect(() => renderGithubAutofixWorkflow({ nodeVersion: "20; rm -rf /" })).toThrow();
		expect(() => renderGithubAutofixWorkflow({ runsOn: "-evil" })).toThrow();
		expect(() => renderGithubAutofixWorkflow({ runsOn: "ubuntu-latest\n  steps:" })).toThrow();
		expect(() => renderGithubAutofixWorkflow({ baseBranch: "feat//bar" })).toThrow();
		expect(() => renderGithubAutofixWorkflow({ baseBranch: "feat/.hidden" })).toThrow();
		expect(() => renderGithubAutofixWorkflow({ baseBranch: "feat/foo.lock" })).toThrow();
		expect(() => renderGithubAutofixWorkflow({ cliVersion: "latest" })).toThrow();
		expect(() => renderGithubAutofixWorkflow({ cliVersion: "0.1.0; rm -rf /" })).toThrow();
		expect(() => renderGithubAutofixWorkflow({ maxRounds: Number.NaN })).toThrow();
	});
});
