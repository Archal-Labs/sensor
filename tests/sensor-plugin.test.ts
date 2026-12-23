import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	type AgentTarget,
	type CliIo,
	discoverBundledCommands,
	discoverBundledSkills,
	installPlugin,
	PACKAGE_NAME,
	PACKAGE_ROOT,
	PACKAGE_VERSION,
	runCli,
	SUPPORTED_TARGETS,
	TARGET_SPECS,
} from "../packages/sensor-plugin/src/cli.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const PLUGIN_DIR = join(REPO_ROOT, "packages", "sensor-plugin");
const DIST_CLI = join(PLUGIN_DIR, "dist", "cli.js");
const HOOK_SCRIPT = join(PLUGIN_DIR, "hooks", "pre-commit-hook.sh");

function withTempDir(fn: (dir: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "sensor-plugin-test-"));
	try {
		fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function runCaptured(
	argv: readonly string[],
	dirs: { readonly cwd: string; readonly home: string },
): { readonly code: number; readonly stdout: string; readonly stderr: string } {
	let stdout = "";
	let stderr = "";
	const io: CliIo = {
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
		cwd: () => dirs.cwd,
		home: () => dirs.home,
	};
	const code = runCli(argv, io, PLUGIN_DIR);
	return { code, stdout, stderr };
}

describe("@sensor-dev/plugin package metadata and bundled assets", () => {
	test("manifest files, skills, commands, and hooks are valid and free of em/en dashes", () => {
		expect(PACKAGE_ROOT).toBe(PLUGIN_DIR);

		const pkg: unknown = JSON.parse(readFileSync(join(PLUGIN_DIR, "package.json"), "utf8"));
		expect(pkg).toMatchObject({
			name: PACKAGE_NAME,
			version: PACKAGE_VERSION,
			private: false,
			type: "module",
			license: "MIT",
			bin: { "sensor-plugin": "dist/cli.js" },
			publishConfig: { access: "public" },
			scripts: {
				prepublishOnly: "bun run build",
			},
		});

		const pluginManifest: unknown = JSON.parse(
			readFileSync(join(PLUGIN_DIR, ".claude-plugin", "plugin.json"), "utf8"),
		);
		expect(pluginManifest).toMatchObject({
			name: "sensor",
			version: PACKAGE_VERSION,
			commands: "./commands",
			skills: "./skills",
		});

		const marketplace: unknown = JSON.parse(
			readFileSync(join(PLUGIN_DIR, ".claude-plugin", "marketplace.json"), "utf8"),
		);
		expect(marketplace).toMatchObject({
			name: "sensor-marketplace",
			plugins: [{ name: "sensor", source: "./", version: PACKAGE_VERSION }],
		});

		const hookSettings: unknown = JSON.parse(
			readFileSync(join(PLUGIN_DIR, "hooks", "claude-settings.example.json"), "utf8"),
		);
		expect(hookSettings).toMatchObject({
			hooks: {
				PreToolUse: [
					{
						matcher: "Bash",
						hooks: [{ type: "command", command: ".claude/hooks/sensor-pre-commit.sh" }],
					},
				],
			},
		});

		const skills = discoverBundledSkills(PLUGIN_DIR);
		expect(skills.map((skill) => skill.name)).toEqual([
			"sensor-comments",
			"sensor-learnings",
			"sensor-loop",
			"sensor-review",
		]);
		for (const skill of skills) {
			expect(skill.description.length).toBeGreaterThan(20);
		}

		const commands = discoverBundledCommands(PLUGIN_DIR);
		expect(commands.map((command) => command.slashName)).toEqual([
			"/sensor:comments",
			"/sensor:learnings",
			"/sensor:loop",
			"/sensor:review",
		]);

		const filesToCheck = [
			join(PLUGIN_DIR, "README.md"),
			join(PLUGIN_DIR, "package.json"),
			join(PLUGIN_DIR, "src", "cli.ts"),
			HOOK_SCRIPT,
			...skills.map((skill) => join(skill.sourceDir, "SKILL.md")),
			...commands.map((command) => command.sourcePath),
		];
		for (const filePath of filesToCheck) {
			const text = readFileSync(filePath, "utf8");
			expect(text).not.toMatch(/[–—]/);
			expect(text).not.toMatch(/Swatter|swatter:/);
		}

		const learningsSkill = readFileSync(
			join(PLUGIN_DIR, "skills", "sensor-learnings", "SKILL.md"),
			"utf8",
		);
		expect(learningsSkill).toContain("`paths`");
		expect(learningsSkill).not.toContain("scope_paths");
		expect(learningsSkill).not.toContain("SENSOR.md");
		expect(learningsSkill).toContain(".sensor/rules.md");
		expect(learningsSkill).toContain("AGENTS.md");

		const reviewSkill = readFileSync(
			join(PLUGIN_DIR, "skills", "sensor-review", "SKILL.md"),
			"utf8",
		);
		expect(reviewSkill).not.toContain("`category`");
	});
});

describe("@sensor-dev/plugin CLI", () => {
	test("supports --help, --version, list, and rejects invalid arguments", () => {
		withTempDir((dir) => {
			const help = runCaptured(["--help"], { cwd: dir, home: dir });
			expect(help.code).toBe(0);
			expect(help.stdout).toContain("sensor-plugin install [options]");
			expect(help.stderr).toBe("");

			const version = runCaptured(["--version"], { cwd: dir, home: dir });
			expect(version.code).toBe(0);
			expect(version.stdout).toBe(`${PACKAGE_NAME} ${PACKAGE_VERSION}\n`);

			const listed = runCaptured(["list"], { cwd: dir, home: dir });
			expect(listed.code).toBe(0);
			expect(listed.stdout).toContain("Bundled skills (4):");
			expect(listed.stdout).toContain("sensor-review");
			expect(listed.stdout).toContain("sensor-comments");
			expect(listed.stdout).toContain("sensor-loop");
			expect(listed.stdout).toContain("sensor-learnings");
			expect(listed.stdout).toContain("hooks/pre-commit-hook.sh");

			const badCommand = runCaptured(["unknown"], { cwd: dir, home: dir });
			expect(badCommand.code).toBe(2);
			expect(badCommand.stderr).toContain("Unknown command: unknown");

			const badTarget = runCaptured(["install", "--target", "bogus"], { cwd: dir, home: dir });
			expect(badTarget.code).toBe(2);
			expect(badTarget.stderr).toContain('Invalid --target value "bogus"');

			const conflictScope = runCaptured(["install", "--project", "--global"], {
				cwd: dir,
				home: dir,
			});
			expect(conflictScope.code).toBe(2);
			expect(conflictScope.stderr).toContain("Use either --project or --global, not both.");

			const globalWithDir = runCaptured(["install", "--global", "--dir", dir], {
				cwd: dir,
				home: dir,
			});
			expect(globalWithDir.code).toBe(2);
			expect(globalWithDir.stderr).toContain("--dir cannot be combined with --global.");
		});
	});

	test("install --dry-run reports planned files and hook snippet without writing to disk", () => {
		withTempDir((dir) => {
			const targetDir = join(dir, "workspace");
			const res = runCaptured(["install", "--dir", targetDir, "--with-hook", "--dry-run"], {
				cwd: dir,
				home: dir,
			});
			expect(res.code).toBe(0);
			expect(res.stdout).toContain("Dry run (no files written)");
			expect(res.stdout).toContain("[would create]");
			expect(res.stdout).toContain(".claude/hooks/sensor-pre-commit.sh");
			expect(res.stdout).toContain('"PreToolUse"');
			expect(existsSync(targetDir)).toBe(false);
		});
	});

	test("installs cleanly for each individual target into a temp directory", () => {
		const expectedSkills = [
			"sensor-comments",
			"sensor-learnings",
			"sensor-loop",
			"sensor-review",
		] as const;

		for (const target of SUPPORTED_TARGETS) {
			withTempDir((dir) => {
				const projectDir = join(dir, `proj-${target}`);
				const res = runCaptured(["install", "--target", target, "--dir", projectDir], {
					cwd: dir,
					home: dir,
				});
				expect(res.code).toBe(0);
				expect(res.stderr).toBe("");

				const spec = TARGET_SPECS[target];
				for (const skill of expectedSkills) {
					const skillPath = join(projectDir, spec.skillsRelDir, skill, "SKILL.md");
					expect(existsSync(skillPath)).toBe(true);
					expect(readFileSync(skillPath, "utf8")).toContain(`name: ${skill}`);
				}

				if (target === "claude") {
					for (const cmd of ["review.md", "comments.md", "loop.md", "learnings.md"]) {
						expect(existsSync(join(projectDir, ".claude", "commands", "sensor", cmd))).toBe(true);
					}
				} else {
					expect(existsSync(join(projectDir, ".claude"))).toBe(false);
				}

				const otherTargets: readonly AgentTarget[] = SUPPORTED_TARGETS.filter((t) => t !== target);
				for (const other of otherTargets) {
					expect(existsSync(join(projectDir, TARGET_SPECS[other].skillsRelDir))).toBe(false);
				}
			});
		}
	});

	test("install --target all --with-hook writes all 5 agents, commands, and executable hook, and supports idempotent updates", () => {
		withTempDir((dir) => {
			const projectDir = join(dir, "all-agents");
			const first = runCaptured(
				["install", "--target", "all", "--dir", projectDir, "--with-hook"],
				{
					cwd: dir,
					home: dir,
				},
			);
			expect(first.code).toBe(0);
			expect(first.stdout).toContain("[created]");
			expect(first.stdout).toContain('".claude/hooks/sensor-pre-commit.sh"');

			for (const target of SUPPORTED_TARGETS) {
				expect(
					existsSync(
						join(projectDir, TARGET_SPECS[target].skillsRelDir, "sensor-review", "SKILL.md"),
					),
				).toBe(true);
			}
			expect(existsSync(join(projectDir, ".claude", "commands", "sensor", "review.md"))).toBe(true);

			const hookPath = join(projectDir, ".claude", "hooks", "sensor-pre-commit.sh");
			expect(existsSync(hookPath)).toBe(true);
			const mode = statSync(hookPath).mode;
			expect((mode & 0o111) !== 0).toBe(true);

			const second = runCaptured(
				["install", "--target", "all", "--dir", projectDir, "--with-hook"],
				{ cwd: dir, home: dir },
			);
			expect(second.code).toBe(0);
			expect(second.stdout).toContain("[updated]");
			expect(second.stdout).not.toContain("[created]");
		});
	});

	test("install --global installs into the home directory and prints home hook path", () => {
		withTempDir((dir) => {
			const fakeHome = join(dir, "home");
			const fakeCwd = join(dir, "cwd");
			const res = runCaptured(["install", "--target", "claude,cursor", "--global", "--with-hook"], {
				cwd: fakeCwd,
				home: fakeHome,
			});
			expect(res.code).toBe(0);
			expect(existsSync(join(fakeHome, ".claude", "skills", "sensor-review", "SKILL.md"))).toBe(
				true,
			);
			expect(existsSync(join(fakeHome, ".cursor", "skills", "sensor-review", "SKILL.md"))).toBe(
				true,
			);
			expect(existsSync(join(fakeHome, ".claude", "hooks", "sensor-pre-commit.sh"))).toBe(true);
			expect(res.stdout).toContain('"~/.claude/hooks/sensor-pre-commit.sh"');
			expect(existsSync(fakeCwd)).toBe(false);
		});
	});

	test("refuses symlink traversal attacks without overwriting or chmodding outside targets", () => {
		withTempDir((dir) => {
			// 1. Symlinked intermediate directory (.claude/skills -> outsideDir).
			const outsideDir = join(dir, "outside-dir");
			mkdirSync(outsideDir, { recursive: true });
			const proj1 = join(dir, "proj-symlink-dir");
			mkdirSync(join(proj1, ".claude"), { recursive: true });
			symlinkSync(outsideDir, join(proj1, ".claude", "skills"));

			expect(() =>
				installPlugin(
					{
						targets: ["claude"],
						scope: "project",
						baseDir: proj1,
						withHook: false,
						dryRun: false,
					},
					PLUGIN_DIR,
				),
			).toThrow(/symlink/i);

			const res1 = runCaptured(["install", "--target", "claude", "--dir", proj1], {
				cwd: dir,
				home: dir,
			});
			expect(res1.code).toBe(1);
			expect(res1.stderr).toMatch(/symlink/i);
			expect(existsSync(join(outsideDir, "sensor-review"))).toBe(false);

			// 2. Symlinked target file (.claude/hooks/sensor-pre-commit.sh -> outsideVictim).
			const victimFile = join(dir, "victim.txt");
			writeFileSync(victimFile, "ORIGINAL_CONTENT", "utf8");
			chmodSync(victimFile, 0o600);

			const proj2 = join(dir, "proj-symlink-file");
			mkdirSync(join(proj2, ".claude", "hooks"), { recursive: true });
			symlinkSync(victimFile, join(proj2, ".claude", "hooks", "sensor-pre-commit.sh"));

			const res2 = runCaptured(["install", "--target", "claude", "--dir", proj2, "--with-hook"], {
				cwd: dir,
				home: dir,
			});
			expect(res2.code).toBe(1);
			expect(res2.stderr).toMatch(/symlink/i);
			expect(readFileSync(victimFile, "utf8")).toBe("ORIGINAL_CONTENT");
			expect(statSync(victimFile).mode & 0o777).toBe(0o600);

			// 3. Symlinked base directory itself.
			const projLink = join(dir, "proj-base-link");
			symlinkSync(outsideDir, projLink);
			const res3 = runCaptured(["install", "--target", "codex", "--dir", projLink], {
				cwd: dir,
				home: dir,
			});
			expect(res3.code).toBe(1);
			expect(res3.stderr).toMatch(/symlink/i);
			expect(existsSync(join(outsideDir, ".codex"))).toBe(false);
		});
	});

	test("fails clearly with exit 1 if bundled skills or hook source files are missing", () => {
		withTempDir((dir) => {
			const brokenPkgRoot = join(dir, "broken-pkg");
			mkdirSync(brokenPkgRoot, { recursive: true });
			let stdout = "";
			let stderr = "";
			const io: CliIo = {
				stdout: (text) => {
					stdout += text;
				},
				stderr: (text) => {
					stderr += text;
				},
				cwd: () => dir,
				home: () => dir,
			};
			const code = runCli(
				["install", "--target", "claude", "--dir", join(dir, "out")],
				io,
				brokenPkgRoot,
			);
			expect(code).toBe(1);
			expect(stdout).toBe("");
			expect(stderr).toContain("Bundled Sensor skills were not found");

			const listCode = runCli(["list"], io, brokenPkgRoot);
			expect(listCode).toBe(1);
		});
	});

	test("plugin:build produces executable Node ESM dist/cli.js and works via symlinked .bin", () => {
		const buildResult = spawnSync(process.execPath, ["run", "plugin:build"], {
			cwd: REPO_ROOT,
			encoding: "utf8",
		});
		expect(buildResult.error).toBeUndefined();
		expect(buildResult.status).toBe(0);
		expect(existsSync(DIST_CLI)).toBe(true);

		const mode = statSync(DIST_CLI).mode & 0o777;
		expect(mode).toBe(0o755);

		const bundle = readFileSync(DIST_CLI, "utf8");
		expect(bundle.startsWith("#!/usr/bin/env node\n")).toBe(true);
		expect(bundle).not.toMatch(/\bBun\./);
		expect(bundle).not.toMatch(/[–—]/);
		expect(bundle).not.toMatch(/Swatter|swatter:/);

		const helpRes = spawnSync("node", [DIST_CLI, "--help"], { encoding: "utf8" });
		expect(helpRes.status).toBe(0);
		expect(helpRes.stdout).toContain(`${PACKAGE_NAME} v${PACKAGE_VERSION}`);

		withTempDir((dir) => {
			// Execute via a symlinked node_modules/.bin/sensor-plugin entry.
			const fakeBinDir = join(dir, "node_modules", ".bin");
			mkdirSync(fakeBinDir, { recursive: true });
			const binLink = join(fakeBinDir, "sensor-plugin");
			symlinkSync(DIST_CLI, binLink);

			const listRes = spawnSync(binLink, ["list"], { encoding: "utf8" });
			expect(listRes.error).toBeUndefined();
			expect(listRes.status).toBe(0);
			expect(listRes.stdout).toContain("Bundled skills (4):");
			expect(listRes.stdout).toContain("Claude Code slash commands (4):");

			const dryRes = spawnSync(
				binLink,
				["install", "--target", "claude", "--dir", join(dir, "p"), "--dry-run"],
				{ encoding: "utf8" },
			);
			expect(dryRes.error).toBeUndefined();
			expect(dryRes.status).toBe(0);
			expect(dryRes.stdout).toContain("Dry run (no files written)");
			expect(dryRes.stdout).toContain("Files (8):");
		});
	});
});

describe("@sensor-dev/plugin PreToolUse pre-commit hook", () => {
	test("allows non-commit commands immediately and blocks bad git commits with exit 2", () => {
		// Non-commit Bash call exits 0 immediately without touching git or sensor.
		const nonCommit = spawnSync("sh", [HOOK_SCRIPT], {
			input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" } }),
			encoding: "utf8",
		});
		expect(nonCommit.status).toBe(0);

		// Quoted string containing "git commit" is not treated as a git commit invocation.
		const quotedEcho = spawnSync("sh", [HOOK_SCRIPT], {
			input: JSON.stringify({
				tool_name: "Bash",
				tool_input: { command: 'echo "run; git commit -m foo"' },
			}),
			encoding: "utf8",
		});
		expect(quotedEcho.status).toBe(0);

		withTempDir((dir) => {
			const repoDir = join(dir, "repo");
			const binDir = join(dir, "bin");
			spawnSync("git", ["init", repoDir], { stdio: "ignore" });
			writeFileSync(join(repoDir, "app.ts"), "export const x = 1;\n", "utf8");
			spawnSync("git", ["add", "app.ts"], { cwd: repoDir, stdio: "ignore" });

			// Fake `sensor` binary that returns exit 1 with a High finding.
			const fakeSensorPath = join(binDir, "sensor");
			mkdirSync(binDir, { recursive: true });
			writeFileSync(
				fakeSensorPath,
				`#!/bin/sh
cat <<'EOF'
{"schema_version":1,"findings":[{"severity":"high","file":"app.ts","line":1,"title":"Null dereference","body":"Unchecked access can crash at runtime."}]}
EOF
exit 1
`,
				"utf8",
			);
			chmodSync(fakeSensorPath, 0o755);

			const blocked = spawnSync("sh", [HOOK_SCRIPT], {
				cwd: repoDir,
				env: { ...process.env, PATH: `${binDir}:${process.env["PATH"] ?? ""}` },
				input: JSON.stringify({
					tool_name: "Bash",
					cwd: repoDir,
					tool_input: { command: 'git commit -m "test"' },
				}),
				encoding: "utf8",
			});
			expect(blocked.status).toBe(2);
			expect(blocked.stderr).toContain("Sensor pre-commit hook blocked git commit");
			expect(blocked.stderr).toContain("[HIGH] app.ts:1: Null dereference");

			// Wrappers like `command git` and `env FOO=1 git` are also detected.
			const envWrapped = spawnSync("sh", [HOOK_SCRIPT], {
				cwd: repoDir,
				env: { ...process.env, PATH: `${binDir}:${process.env["PATH"] ?? ""}` },
				input: JSON.stringify({
					tool_name: "Bash",
					cwd: repoDir,
					tool_input: { command: 'env FOO=1 BAR=2 git commit -m "test"' },
				}),
				encoding: "utf8",
			});
			expect(envWrapped.status).toBe(2);

			const commandWrapped = spawnSync("sh", [HOOK_SCRIPT], {
				cwd: repoDir,
				env: { ...process.env, PATH: `${binDir}:${process.env["PATH"] ?? ""}` },
				input: JSON.stringify({
					tool_name: "Bash",
					cwd: repoDir,
					tool_input: { command: 'command git commit -m "test"' },
				}),
				encoding: "utf8",
			});
			expect(commandWrapped.status).toBe(2);

			// Fake `sensor` binary that returns exit 0 (clean).
			writeFileSync(
				fakeSensorPath,
				`#!/bin/sh
echo '{"schema_version":1,"findings":[]}'
exit 0
`,
				"utf8",
			);
			chmodSync(fakeSensorPath, 0o755);

			const clean = spawnSync("sh", [HOOK_SCRIPT], {
				cwd: repoDir,
				env: { ...process.env, PATH: `${binDir}:${process.env["PATH"] ?? ""}` },
				input: JSON.stringify({
					tool_name: "Bash",
					cwd: repoDir,
					tool_input: { command: 'git commit -m "test"' },
				}),
				encoding: "utf8",
			});
			expect(clean.status).toBe(0);
		});
	});

	test("handles ReDoS-style 60 repeated short flags in linear time (< 500ms)", () => {
		const flags = Array.from(
			{ length: 60 },
			(_, idx) => `-${String.fromCharCode(97 + (idx % 26))}`,
		).join(" ");
		const payload = JSON.stringify({
			tool_name: "Bash",
			tool_input: { command: `git ${flags} status` },
		});
		const startedAt = performance.now();
		const res = spawnSync("sh", [HOOK_SCRIPT], {
			input: payload,
			encoding: "utf8",
		});
		const elapsedMs = performance.now() - startedAt;
		expect(res.status).toBe(0);
		expect(elapsedMs).toBeLessThan(500);
	});

	test("fails open when sensor is missing from PATH (even with npx present) and blocks only in strict mode", () => {
		withTempDir((dir) => {
			const repoDir = join(dir, "repo");
			const controlledBin = join(dir, "controlled-bin");
			mkdirSync(controlledBin, { recursive: true });
			spawnSync("git", ["init", repoDir], { stdio: "ignore" });
			writeFileSync(join(repoDir, "app.ts"), "export const x = 1;\n", "utf8");
			spawnSync("git", ["add", "app.ts"], { cwd: repoDir, stdio: "ignore" });

			// Populate controlled PATH with only sh, node, git, and a trap npx (NO sensor).
			for (const tool of ["sh", "node", "git"]) {
				const resolvedTool = Bun.which(tool);
				expect(resolvedTool).not.toBeNull();
				if (resolvedTool !== null) {
					symlinkSync(resolvedTool, join(controlledBin, tool));
				}
			}
			const npxMarker = join(dir, "npx-was-called");
			const fakeNpx = join(controlledBin, "npx");
			writeFileSync(
				fakeNpx,
				`#!/bin/sh
echo "called" > "${npxMarker}"
echo "npm error could not determine executable to run" >&2
exit 1
`,
				"utf8",
			);
			chmodSync(fakeNpx, 0o755);

			const baseEnv: Record<string, string> = {
				PATH: controlledBin,
				HOME: dir,
			};
			const input = JSON.stringify({
				tool_name: "Bash",
				cwd: repoDir,
				tool_input: { command: 'git commit -m "test"' },
			});

			const failOpen = spawnSync("sh", [HOOK_SCRIPT], {
				cwd: repoDir,
				env: baseEnv,
				input,
				encoding: "utf8",
			});
			expect(failOpen.status).toBe(0);
			expect(failOpen.stderr).toContain("was not found on PATH");
			expect(existsSync(npxMarker)).toBe(false);

			const strictBlock = spawnSync("sh", [HOOK_SCRIPT], {
				cwd: repoDir,
				env: { ...baseEnv, SENSOR_HOOK_STRICT: "1" },
				input,
				encoding: "utf8",
			});
			expect(strictBlock.status).toBe(2);
			expect(strictBlock.stderr).toContain("was not found on PATH");
			expect(existsSync(npxMarker)).toBe(false);
		});
	});

	test("fails open when sensor exits 1 with non-JSON error text or invalid schema", () => {
		withTempDir((dir) => {
			const repoDir = join(dir, "repo");
			const binDir = join(dir, "bin");
			mkdirSync(binDir, { recursive: true });
			spawnSync("git", ["init", repoDir], { stdio: "ignore" });
			writeFileSync(join(repoDir, "app.ts"), "export const x = 1;\n", "utf8");
			spawnSync("git", ["add", "app.ts"], { cwd: repoDir, stdio: "ignore" });

			const fakeSensorPath = join(binDir, "sensor");
			writeFileSync(
				fakeSensorPath,
				`#!/bin/sh
echo "Error: authentication token expired" >&2
exit 1
`,
				"utf8",
			);
			chmodSync(fakeSensorPath, 0o755);

			const input = JSON.stringify({
				tool_name: "Bash",
				cwd: repoDir,
				tool_input: { command: 'git commit -m "test"' },
			});
			const env = { ...process.env, PATH: `${binDir}:${process.env["PATH"] ?? ""}` };

			const failOpen = spawnSync("sh", [HOOK_SCRIPT], {
				cwd: repoDir,
				env,
				input,
				encoding: "utf8",
			});
			expect(failOpen.status).toBe(0);
			expect(failOpen.stderr).toContain("without valid Sensor review JSON");

			const strict = spawnSync("sh", [HOOK_SCRIPT], {
				cwd: repoDir,
				env: { ...env, SENSOR_HOOK_STRICT: "1" },
				input,
				encoding: "utf8",
			});
			expect(strict.status).toBe(2);

			// Valid JSON object without schema_version: 1 / findings array must also fail open.
			writeFileSync(
				fakeSensorPath,
				`#!/bin/sh
echo '{"error":"bad gateway"}'
exit 1
`,
				"utf8",
			);
			chmodSync(fakeSensorPath, 0o755);

			const badSchema = spawnSync("sh", [HOOK_SCRIPT], {
				cwd: repoDir,
				env,
				input,
				encoding: "utf8",
			});
			expect(badSchema.status).toBe(0);
		});
	});

	test("handles git -C <subdir> commit, git commit -am, and NUL bytes in payload.cwd", () => {
		withTempDir((dir) => {
			const subRepo = join(dir, "subrepo");
			const binDir = join(dir, "bin");
			const argsLog = join(dir, "sensor-args.txt");
			mkdirSync(binDir, { recursive: true });
			spawnSync("git", ["init", subRepo], { stdio: "ignore" });
			writeFileSync(join(subRepo, "app.ts"), "export const x = 1;\n", "utf8");
			spawnSync("git", ["add", "app.ts"], { cwd: subRepo, stdio: "ignore" });
			spawnSync(
				"git",
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
				{ cwd: subRepo, stdio: "ignore" },
			);

			const fakeSensorPath = join(binDir, "sensor");
			writeFileSync(
				fakeSensorPath,
				`#!/bin/sh
printf '%s\n' "$*" > "${argsLog}"
cat <<'EOF'
{"schema_version":1,"findings":[{"severity":"high","file":"app.ts","line":1,"title":"Bug","body":"Breaks production."}]}
EOF
exit 1
`,
				"utf8",
			);
			chmodSync(fakeSensorPath, 0o755);

			const env = { ...process.env, PATH: `${binDir}:${process.env["PATH"] ?? ""}` };

			// 1. `git -C subrepo commit` invoked from parent non-git dir detects staged edit inside subrepo.
			writeFileSync(join(subRepo, "app.ts"), "export const x = 2;\n", "utf8");
			spawnSync("git", ["add", "app.ts"], { cwd: subRepo, stdio: "ignore" });
			const cFlagRes = spawnSync("sh", [HOOK_SCRIPT], {
				cwd: dir,
				env,
				input: JSON.stringify({
					tool_name: "Bash",
					cwd: dir,
					tool_input: { command: 'git -C subrepo commit -m "update"' },
				}),
				encoding: "utf8",
			});
			expect(cFlagRes.status).toBe(2);
			expect(readFileSync(argsLog, "utf8").trim()).toBe("review --staged --json --fail-on high");

			// 2. `git commit -am` reviews unstaged tracked changes even when index is empty.
			spawnSync("git", ["reset", "HEAD", "app.ts"], { cwd: subRepo, stdio: "ignore" });
			// Confirm staging area is empty (`git diff --cached --quiet` exits 0).
			expect(
				spawnSync("git", ["diff", "--cached", "--quiet"], { cwd: subRepo, stdio: "ignore" }).status,
			).toBe(0);

			const amRes = spawnSync("sh", [HOOK_SCRIPT], {
				cwd: subRepo,
				env,
				input: JSON.stringify({
					tool_name: "Bash",
					cwd: subRepo,
					tool_input: { command: 'git commit -am "update all"' },
				}),
				encoding: "utf8",
			});
			expect(amRes.status).toBe(2);
			expect(readFileSync(argsLog, "utf8").trim()).toBe("review --json --fail-on high");

			// 3. NUL byte in payload.cwd falls back to process.cwd() without crashing spawnSync.
			const nulCwdRes = spawnSync("sh", [HOOK_SCRIPT], {
				cwd: subRepo,
				env,
				input: JSON.stringify({
					tool_name: "Bash",
					cwd: `${subRepo}\0evil`,
					tool_input: { command: 'git commit -am "with bad cwd"' },
				}),
				encoding: "utf8",
			});
			expect(nulCwdRes.status).toBe(2);
		});
	});

	test("blocks stage-and-commit compound commands with exit 2 on both empty and stale indexes", () => {
		withTempDir((dir) => {
			const repoDir = join(dir, "repo");
			const binDir = join(dir, "bin");
			const sensorCalled = join(dir, "sensor-called");
			mkdirSync(binDir, { recursive: true });
			spawnSync("git", ["init", repoDir], { stdio: "ignore" });
			writeFileSync(join(repoDir, "clean.ts"), "export const ok = 1;\n", "utf8");
			spawnSync("git", ["add", "clean.ts"], { cwd: repoDir, stdio: "ignore" });
			spawnSync(
				"git",
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
				{ cwd: repoDir, stdio: "ignore" },
			);

			// Fake `sensor` that always succeeds (exit 0) and records if invoked.
			const fakeSensorPath = join(binDir, "sensor");
			writeFileSync(
				fakeSensorPath,
				`#!/bin/sh
echo "called" > "${sensorCalled}"
echo '{"schema_version":1,"findings":[]}'
exit 0
`,
				"utf8",
			);
			chmodSync(fakeSensorPath, 0o755);

			const env = { ...process.env, PATH: `${binDir}:${process.env["PATH"] ?? ""}` };

			// 1. Empty index: `git add . && git commit -m "fix"` MUST exit 2 (never silently skipped).
			writeFileSync(join(repoDir, "buggy.ts"), "export const crash = null;\n", "utf8");
			expect(
				spawnSync("git", ["diff", "--cached", "--quiet"], { cwd: repoDir, stdio: "ignore" }).status,
			).toBe(0);
			const emptyIndexCompound = spawnSync("sh", [HOOK_SCRIPT], {
				cwd: repoDir,
				env,
				input: JSON.stringify({
					tool_name: "Bash",
					cwd: repoDir,
					tool_input: { command: 'git add . && git commit -m "fix"' },
				}),
				encoding: "utf8",
			});
			expect(emptyIndexCompound.status).toBe(2);
			expect(emptyIndexCompound.stderr).toContain("separate Bash call");
			expect(existsSync(sensorCalled)).toBe(false);

			// 2. Non-empty stale index: clean edit staged, buggy edit unstaged, `git add buggy.ts && git commit -m "fix"` MUST exit 2.
			writeFileSync(join(repoDir, "clean.ts"), "export const ok = 2;\n", "utf8");
			spawnSync("git", ["add", "clean.ts"], { cwd: repoDir, stdio: "ignore" });
			const staleIndexCompound = spawnSync("sh", [HOOK_SCRIPT], {
				cwd: repoDir,
				env,
				input: JSON.stringify({
					tool_name: "Bash",
					cwd: repoDir,
					tool_input: { command: 'git add buggy.ts && git commit -m "fix"' },
				}),
				encoding: "utf8",
			});
			expect(staleIndexCompound.status).toBe(2);
			expect(staleIndexCompound.stderr).toContain("separate Bash call");
			expect(existsSync(sensorCalled)).toBe(false);

			// 3. Other index-mutating subcommands chained before `git commit` MUST also exit 2.
			for (const cmd of [
				'git stage buggy.ts && git commit -m "fix"',
				'git rm clean.ts && git commit -m "rm"',
				'git mv clean.ts renamed.ts && git commit -m "mv"',
				'git reset HEAD clean.ts && git commit -m "reset"',
				'git restore --staged clean.ts && git commit -m "restore"',
				'git apply --cached patch.diff && git commit -m "apply"',
				'git add . && git commit -am "fix all"',
				'env FOO=1 git add . ; command git commit -m "wrapped"',
			]) {
				const res = spawnSync("sh", [HOOK_SCRIPT], {
					cwd: repoDir,
					env,
					input: JSON.stringify({
						tool_name: "Bash",
						cwd: repoDir,
						tool_input: { command: cmd },
					}),
					encoding: "utf8",
				});
				expect(res.status).toBe(2);
				expect(res.stderr).toContain("separate Bash call");
			}

			// 4. Benign read-only command before `git commit`, or `git add` AFTER `git commit`, still runs normal review.
			const commitThenPush = spawnSync("sh", [HOOK_SCRIPT], {
				cwd: repoDir,
				env,
				input: JSON.stringify({
					tool_name: "Bash",
					cwd: repoDir,
					tool_input: { command: 'git status && git commit -m "clean" && git add buggy.ts' },
				}),
				encoding: "utf8",
			});
			expect(commitThenPush.status).toBe(0);
			expect(existsSync(sensorCalled)).toBe(true);
		});
	});

	test("blocks oversized >32 KiB commands containing git commit in both default and strict mode", () => {
		const paddedCommit = `${" ".repeat(33000)}git commit -m "bypass"`;
		const defaultBlocked = spawnSync("sh", [HOOK_SCRIPT], {
			input: JSON.stringify({ tool_name: "Bash", tool_input: { command: paddedCommit } }),
			encoding: "utf8",
		});
		expect(defaultBlocked.status).toBe(2);
		expect(defaultBlocked.stderr).toContain("32768-character inspection limit");

		const strictBlocked = spawnSync("sh", [HOOK_SCRIPT], {
			env: { ...process.env, SENSOR_HOOK_STRICT: "1" },
			input: JSON.stringify({ tool_name: "Bash", tool_input: { command: paddedCommit } }),
			encoding: "utf8",
		});
		expect(strictBlocked.status).toBe(2);
		expect(strictBlocked.stderr).toContain("32768-character inspection limit");

		const quoteObfuscatedCommit = `${" ".repeat(33000)}git 'com'mit -m "bypass"`;
		const obfuscatedBlocked = spawnSync("sh", [HOOK_SCRIPT], {
			input: JSON.stringify({
				tool_name: "Bash",
				tool_input: { command: quoteObfuscatedCommit },
			}),
			encoding: "utf8",
		});
		expect(obfuscatedBlocked.status).toBe(2);
		expect(obfuscatedBlocked.stderr).toContain("32768-character inspection limit");

		const lineContinuationCommit = `${" ".repeat(33000)}git c\\\nommit -m x`;
		const lineContinuationBlocked = spawnSync("sh", [HOOK_SCRIPT], {
			input: JSON.stringify({
				tool_name: "Bash",
				tool_input: { command: lineContinuationCommit },
			}),
			encoding: "utf8",
		});
		expect(lineContinuationBlocked.status).toBe(2);
		expect(lineContinuationBlocked.stderr).toContain("32768-character inspection limit");

		// Benign oversized non-commit command exits 0 in default mode and exits 2 in strict mode.
		const hugeBenign = `echo "${"x".repeat(33000)}"`;
		const benignDefault = spawnSync("sh", [HOOK_SCRIPT], {
			input: JSON.stringify({ tool_name: "Bash", tool_input: { command: hugeBenign } }),
			encoding: "utf8",
		});
		expect(benignDefault.status).toBe(0);

		const benignStrict = spawnSync("sh", [HOOK_SCRIPT], {
			env: { ...process.env, SENSOR_HOOK_STRICT: "1" },
			input: JSON.stringify({ tool_name: "Bash", tool_input: { command: hugeBenign } }),
			encoding: "utf8",
		});
		expect(benignStrict.status).toBe(2);
		expect(benignStrict.stderr).toContain("32768-character inspection limit");
	});
});
