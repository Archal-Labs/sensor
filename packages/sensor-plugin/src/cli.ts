#!/usr/bin/env node

import {
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	type Stats,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_NAME = "@sensor-dev/plugin";
export const PACKAGE_VERSION = "0.1.0";

export const SUPPORTED_TARGETS = ["claude", "codex", "cursor", "gemini", "opencode"] as const;
export type AgentTarget = (typeof SUPPORTED_TARGETS)[number];

export type TargetSpec = {
	readonly id: AgentTarget;
	readonly label: string;
	readonly skillsRelDir: string;
	readonly commandsRelDir?: string;
};

export const TARGET_SPECS: Readonly<Record<AgentTarget, TargetSpec>> = {
	claude: {
		id: "claude",
		label: "Claude Code",
		skillsRelDir: join(".claude", "skills"),
		commandsRelDir: join(".claude", "commands", "sensor"),
	},
	codex: {
		id: "codex",
		label: "Codex",
		skillsRelDir: join(".codex", "skills"),
	},
	cursor: {
		id: "cursor",
		label: "Cursor",
		skillsRelDir: join(".cursor", "skills"),
	},
	gemini: {
		id: "gemini",
		label: "Gemini CLI",
		skillsRelDir: join(".gemini", "skills"),
	},
	opencode: {
		id: "opencode",
		label: "OpenCode",
		skillsRelDir: join(".opencode", "skills"),
	},
};

export type SkillSummary = {
	readonly dirName: string;
	readonly name: string;
	readonly description: string;
	readonly sourceDir: string;
};

export type CommandSummary = {
	readonly fileName: string;
	readonly slashName: string;
	readonly description: string;
	readonly sourcePath: string;
};

export type InstallOptions = {
	readonly targets: readonly AgentTarget[];
	readonly scope: "project" | "global";
	readonly baseDir: string;
	readonly withHook: boolean;
	readonly dryRun: boolean;
};

export type PlannedFile = {
	readonly sourcePath: string;
	readonly destPath: string;
	readonly executable: boolean;
	readonly status: "create" | "update";
};

export type InstallResult = {
	readonly scope: "project" | "global";
	readonly baseDir: string;
	readonly targets: readonly AgentTarget[];
	readonly files: readonly PlannedFile[];
	readonly hookDestPath?: string;
	readonly hookCommandPath?: string;
	readonly dryRun: boolean;
};

export type ParsedCommand =
	| { readonly kind: "help" }
	| { readonly kind: "version" }
	| { readonly kind: "list" }
	| { readonly kind: "install"; readonly options: InstallOptions }
	| { readonly kind: "error"; readonly message: string };

export type CliIo = {
	readonly stdout: (text: string) => void;
	readonly stderr: (text: string) => void;
	readonly cwd: () => string;
	readonly home: () => string;
};

function resolvePackageRoot(): string {
	const selfPath = fileURLToPath(import.meta.url);
	let realSelfPath = selfPath;
	try {
		realSelfPath = realpathSync(selfPath);
	} catch {
		realSelfPath = resolve(selfPath);
	}
	return resolve(dirname(realSelfPath), "..");
}

export const PACKAGE_ROOT = resolvePackageRoot();

function lstatOrNull(filePath: string): Stats | null {
	try {
		return lstatSync(filePath);
	} catch (error: unknown) {
		if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") {
			return null;
		}
		throw error;
	}
}

function isWithinBaseDir(realBaseDir: string, candidatePath: string): boolean {
	if (candidatePath === realBaseDir) {
		return true;
	}
	const prefix = realBaseDir.endsWith(sep) ? realBaseDir : `${realBaseDir}${sep}`;
	return candidatePath.startsWith(prefix);
}

function splitSafeRelativeSegments(baseDir: string, destPath: string): readonly string[] {
	const rel = relative(baseDir, destPath);
	if (rel === "" || isAbsolute(rel)) {
		throw new Error(`Refusing unsafe install destination "${destPath}" outside "${baseDir}".`);
	}
	const segments = rel.split(sep).filter((part) => part !== "" && part !== ".");
	if (segments.length === 0 || segments.some((part) => part === "..")) {
		throw new Error(`Refusing unsafe install destination "${destPath}" outside "${baseDir}".`);
	}
	return segments;
}

function assertNoSymlinkInExistingPath(
	realBaseDir: string,
	segments: readonly string[],
	destPath: string,
): void {
	let current = realBaseDir;
	for (let i = 0; i < segments.length; i += 1) {
		const segment = segments[i];
		if (segment === undefined) {
			continue;
		}
		current = join(current, segment);
		const stat = lstatOrNull(current);
		if (stat === null) {
			return;
		}
		if (stat.isSymbolicLink()) {
			throw new Error(
				`Security error: refusing to follow symlink "${current}" while installing "${destPath}".`,
			);
		}
		const isLast = i === segments.length - 1;
		if (!isLast && !stat.isDirectory()) {
			throw new Error(`Cannot install "${destPath}": "${current}" exists and is not a directory.`);
		}
		if (isLast && stat.isDirectory()) {
			throw new Error(`Cannot install "${destPath}": target path is an existing directory.`);
		}
	}
}

function writeFileSafelyInsideBaseDir(
	realBaseDir: string,
	baseDir: string,
	item: PlannedFile,
): void {
	const segments = splitSafeRelativeSegments(baseDir, item.destPath);
	let current = realBaseDir;
	for (let i = 0; i < segments.length - 1; i += 1) {
		const segment = segments[i];
		if (segment === undefined) {
			continue;
		}
		current = join(current, segment);
		const stat = lstatOrNull(current);
		if (stat !== null) {
			if (stat.isSymbolicLink()) {
				throw new Error(
					`Security error: refusing to follow symlinked directory "${current}" while installing "${item.destPath}".`,
				);
			}
			if (!stat.isDirectory()) {
				throw new Error(
					`Cannot install "${item.destPath}": "${current}" exists and is not a directory.`,
				);
			}
		} else {
			mkdirSync(current);
		}
	}

	const lastSegment = segments[segments.length - 1];
	if (lastSegment === undefined) {
		throw new Error(`Refusing empty target filename for "${item.destPath}".`);
	}
	const realDestDir = realpathSync(current);
	if (!isWithinBaseDir(realBaseDir, realDestDir)) {
		throw new Error(
			`Security error: resolved directory "${realDestDir}" escapes target base directory "${realBaseDir}".`,
		);
	}

	const safeDestPath = join(realDestDir, lastSegment);
	const destStat = lstatOrNull(safeDestPath);
	if (destStat !== null) {
		if (destStat.isSymbolicLink()) {
			throw new Error(`Security error: refusing to overwrite symlinked file "${safeDestPath}".`);
		}
		if (destStat.isDirectory()) {
			throw new Error(`Cannot install "${safeDestPath}": target path is an existing directory.`);
		}
	}

	const mode = item.executable ? 0o755 : 0o644;
	const content = readFileSync(item.sourcePath);
	const openFlags =
		constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
	const fd = openSync(safeDestPath, openFlags, mode);
	try {
		writeFileSync(fd, content);
		if (item.executable) {
			fchmodSync(fd, 0o755);
		}
	} finally {
		closeSync(fd);
	}
}

function isAgentTarget(value: string): value is AgentTarget {
	return (
		value === "claude" ||
		value === "codex" ||
		value === "cursor" ||
		value === "gemini" ||
		value === "opencode"
	);
}

function parseFrontmatterField(markdown: string, field: string): string {
	const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
	if (match === null) {
		return "";
	}
	const block = match[1] ?? "";
	for (const line of block.split(/\r?\n/)) {
		const colonIdx = line.indexOf(":");
		if (colonIdx <= 0) {
			continue;
		}
		const key = line.slice(0, colonIdx).trim();
		if (key !== field) {
			continue;
		}
		const raw = line.slice(colonIdx + 1).trim();
		if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
			return raw.slice(1, -1);
		}
		return raw;
	}
	return "";
}

export function discoverBundledSkills(packageRoot: string = PACKAGE_ROOT): readonly SkillSummary[] {
	const skillsRoot = join(packageRoot, "skills");
	if (!existsSync(skillsRoot)) {
		return [];
	}
	const entries = readdirSync(skillsRoot, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name.startsWith("sensor-"))
		.sort((a, b) => a.name.localeCompare(b.name));

	const out: SkillSummary[] = [];
	for (const entry of entries) {
		const sourceDir = join(skillsRoot, entry.name);
		const skillFile = join(sourceDir, "SKILL.md");
		if (!existsSync(skillFile)) {
			continue;
		}
		const content = readFileSync(skillFile, "utf8");
		const name = parseFrontmatterField(content, "name") || entry.name;
		const description = parseFrontmatterField(content, "description");
		out.push({
			dirName: entry.name,
			name,
			description,
			sourceDir,
		});
	}
	return out;
}

export function discoverBundledCommands(
	packageRoot: string = PACKAGE_ROOT,
): readonly CommandSummary[] {
	const commandsRoot = join(packageRoot, "commands");
	if (!existsSync(commandsRoot)) {
		return [];
	}
	const entries = readdirSync(commandsRoot, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.sort((a, b) => a.name.localeCompare(b.name));

	const out: CommandSummary[] = [];
	for (const entry of entries) {
		const sourcePath = join(commandsRoot, entry.name);
		const content = readFileSync(sourcePath, "utf8");
		const stem = entry.name.slice(0, -3);
		out.push({
			fileName: entry.name,
			slashName: `/sensor:${stem}`,
			description: parseFrontmatterField(content, "description"),
			sourcePath,
		});
	}
	return out;
}

function listFilesRecursively(dir: string): readonly string[] {
	const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
		a.name.localeCompare(b.name),
	);
	const files: string[] = [];
	for (const entry of entries) {
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...listFilesRecursively(fullPath));
		} else if (entry.isFile()) {
			files.push(fullPath);
		}
	}
	return files;
}

export function formatHelp(): string {
	return [
		`${PACKAGE_NAME} v${PACKAGE_VERSION}`,
		"Universal coding-agent skills, Claude Code plugin, and pre-commit hook for Sensor AI code review.",
		"",
		"Usage:",
		"  sensor-plugin install [options]",
		"  sensor-plugin list",
		"  sensor-plugin --help | --version",
		"",
		"Install options:",
		"  --target <agent>   Target agent: claude, codex, cursor, gemini, opencode, or all (default: all)",
		"                     Repeat --target or pass comma-separated names to select multiple agents.",
		"  --project          Install into the current project directory (default).",
		"  --global           Install into your home directory (~/).",
		"  --dir <path>       Project root directory to install into (implies --project).",
		"  --with-hook        Install the Claude Code PreToolUse pre-commit hook and print settings JSON.",
		"  --dry-run          Preview files that would be written without modifying disk.",
		"",
		"Examples:",
		"  npx @sensor-dev/plugin install",
		"  npx @sensor-dev/plugin install --target claude --with-hook",
		"  npx @sensor-dev/plugin install --target codex,cursor --global",
		"  npx @sensor-dev/plugin list",
		"",
	].join("\n");
}

function parseTargetValue(raw: string): readonly AgentTarget[] | null {
	const parts = raw
		.split(",")
		.map((part) => part.trim().toLowerCase())
		.filter((part) => part !== "");
	if (parts.length === 0) {
		return null;
	}
	const out: AgentTarget[] = [];
	for (const part of parts) {
		if (part === "all") {
			for (const target of SUPPORTED_TARGETS) {
				if (!out.includes(target)) {
					out.push(target);
				}
			}
			continue;
		}
		if (!isAgentTarget(part)) {
			return null;
		}
		if (!out.includes(part)) {
			out.push(part);
		}
	}
	return out;
}

export function parseArgs(
	argv: readonly string[],
	defaults: { readonly cwd: string; readonly home: string },
): ParsedCommand {
	if (argv.length === 0) {
		return { kind: "help" };
	}

	const first = argv[0];
	if (first === undefined || first === "--help" || first === "-h" || first === "help") {
		return { kind: "help" };
	}
	if (first === "--version" || first === "-v" || first === "version") {
		return { kind: "version" };
	}

	if (first === "list") {
		const extra = argv[1];
		if (extra !== undefined) {
			if (extra === "--help" || extra === "-h") {
				return { kind: "help" };
			}
			return { kind: "error", message: `Unknown option for list: ${extra}` };
		}
		return { kind: "list" };
	}

	if (first !== "install") {
		return {
			kind: "error",
			message: `Unknown command: ${first}. Run "sensor-plugin --help" for usage.`,
		};
	}

	const selectedTargets: AgentTarget[] = [];
	let explicitTarget = false;
	let sawProject = false;
	let sawGlobal = false;
	let dirPath: string | undefined;
	let withHook = false;
	let dryRun = false;

	for (let i = 1; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === undefined) {
			continue;
		}
		if (arg === "--help" || arg === "-h") {
			return { kind: "help" };
		}
		if (arg === "--project") {
			sawProject = true;
			continue;
		}
		if (arg === "--global") {
			sawGlobal = true;
			continue;
		}
		if (arg === "--with-hook") {
			withHook = true;
			continue;
		}
		if (arg === "--dry-run") {
			dryRun = true;
			continue;
		}
		if (arg === "--target" || arg.startsWith("--target=")) {
			const rawValue = arg === "--target" ? argv[i + 1] : arg.slice("--target=".length);
			if (arg === "--target") {
				i += 1;
			}
			if (rawValue === undefined || rawValue.startsWith("-")) {
				return {
					kind: "error",
					message: "--target requires a value: claude, codex, cursor, gemini, opencode, or all.",
				};
			}
			const parsed = parseTargetValue(rawValue);
			if (parsed === null) {
				return {
					kind: "error",
					message: `Invalid --target value "${rawValue}". Expected one of: claude, codex, cursor, gemini, opencode, all.`,
				};
			}
			explicitTarget = true;
			for (const target of parsed) {
				if (!selectedTargets.includes(target)) {
					selectedTargets.push(target);
				}
			}
			continue;
		}
		if (arg === "--dir" || arg.startsWith("--dir=")) {
			const rawValue = arg === "--dir" ? argv[i + 1] : arg.slice("--dir=".length);
			if (arg === "--dir") {
				i += 1;
			}
			if (rawValue === undefined || rawValue.trim() === "" || rawValue.startsWith("-")) {
				return { kind: "error", message: "--dir requires a directory path." };
			}
			dirPath = resolve(defaults.cwd, rawValue);
			continue;
		}
		return { kind: "error", message: `Unknown option for install: ${arg}` };
	}

	if (sawGlobal && sawProject) {
		return { kind: "error", message: "Use either --project or --global, not both." };
	}
	if (sawGlobal && dirPath !== undefined) {
		return { kind: "error", message: "--dir cannot be combined with --global." };
	}

	const scope: "project" | "global" = sawGlobal ? "global" : "project";
	const baseDir = scope === "global" ? resolve(defaults.home) : (dirPath ?? resolve(defaults.cwd));
	const targets: readonly AgentTarget[] = explicitTarget ? selectedTargets : SUPPORTED_TARGETS;

	return {
		kind: "install",
		options: {
			targets,
			scope,
			baseDir,
			withHook,
			dryRun,
		},
	};
}

export function buildClaudeHookSettingsSnippet(commandPath: string): string {
	return JSON.stringify(
		{
			hooks: {
				PreToolUse: [
					{
						matcher: "Bash",
						hooks: [
							{
								type: "command",
								command: commandPath,
							},
						],
					},
				],
			},
		},
		null,
		2,
	);
}

export function installPlugin(
	options: InstallOptions,
	packageRoot: string = PACKAGE_ROOT,
): InstallResult {
	const skills = discoverBundledSkills(packageRoot);
	if (skills.length === 0) {
		throw new Error(
			`Bundled Sensor skills were not found under "${join(packageRoot, "skills")}". Reinstall ${PACKAGE_NAME}.`,
		);
	}
	const commands = discoverBundledCommands(packageRoot);
	if (options.targets.includes("claude") && commands.length === 0) {
		throw new Error(
			`Bundled Claude Code commands were not found under "${join(packageRoot, "commands")}". Reinstall ${PACKAGE_NAME}.`,
		);
	}
	const planned: PlannedFile[] = [];

	for (const target of options.targets) {
		const spec = TARGET_SPECS[target];
		const destSkillsRoot = join(options.baseDir, spec.skillsRelDir);
		for (const skill of skills) {
			const sourceFiles = listFilesRecursively(skill.sourceDir);
			for (const sourcePath of sourceFiles) {
				const relPath = relative(skill.sourceDir, sourcePath);
				const destPath = join(destSkillsRoot, skill.dirName, relPath);
				planned.push({
					sourcePath,
					destPath,
					executable: false,
					status: existsSync(destPath) ? "update" : "create",
				});
			}
		}

		if (spec.commandsRelDir !== undefined) {
			const destCommandsRoot = join(options.baseDir, spec.commandsRelDir);
			for (const command of commands) {
				const destPath = join(destCommandsRoot, command.fileName);
				planned.push({
					sourcePath: command.sourcePath,
					destPath,
					executable: false,
					status: existsSync(destPath) ? "update" : "create",
				});
			}
		}
	}

	let hookDestPath: string | undefined;
	let hookCommandPath: string | undefined;
	if (options.withHook) {
		const sourceHookPath = join(packageRoot, "hooks", "pre-commit-hook.sh");
		if (!existsSync(sourceHookPath)) {
			throw new Error(
				`Bundled pre-commit hook was not found at "${sourceHookPath}". Reinstall ${PACKAGE_NAME}.`,
			);
		}
		hookDestPath = join(options.baseDir, ".claude", "hooks", "sensor-pre-commit.sh");
		hookCommandPath =
			options.scope === "global"
				? "~/.claude/hooks/sensor-pre-commit.sh"
				: ".claude/hooks/sensor-pre-commit.sh";
		planned.push({
			sourcePath: sourceHookPath,
			destPath: hookDestPath,
			executable: true,
			status: existsSync(hookDestPath) ? "update" : "create",
		});
	}

	if (!options.dryRun) {
		const existingBaseStat = lstatOrNull(options.baseDir);
		if (existingBaseStat !== null) {
			if (existingBaseStat.isSymbolicLink()) {
				throw new Error(
					`Security error: refusing to install into symlinked base directory "${options.baseDir}".`,
				);
			}
			if (!existingBaseStat.isDirectory()) {
				throw new Error(`Install base path "${options.baseDir}" exists and is not a directory.`);
			}
		} else {
			mkdirSync(options.baseDir, { recursive: true });
			const createdBaseStat = lstatOrNull(options.baseDir);
			if (
				createdBaseStat === null ||
				createdBaseStat.isSymbolicLink() ||
				!createdBaseStat.isDirectory()
			) {
				throw new Error(`Security error: invalid install base directory "${options.baseDir}".`);
			}
		}

		const realBaseDir = realpathSync(options.baseDir);
		for (const item of planned) {
			const segments = splitSafeRelativeSegments(options.baseDir, item.destPath);
			assertNoSymlinkInExistingPath(realBaseDir, segments, item.destPath);
		}

		for (const item of planned) {
			writeFileSafelyInsideBaseDir(realBaseDir, options.baseDir, item);
		}
	}

	return {
		scope: options.scope,
		baseDir: options.baseDir,
		targets: options.targets,
		files: planned,
		...(hookDestPath !== undefined ? { hookDestPath } : {}),
		...(hookCommandPath !== undefined ? { hookCommandPath } : {}),
		dryRun: options.dryRun,
	};
}

export function formatListOutput(packageRoot: string = PACKAGE_ROOT): string {
	const skills = discoverBundledSkills(packageRoot);
	if (skills.length === 0) {
		throw new Error(
			`Bundled Sensor skills were not found under "${join(packageRoot, "skills")}". Reinstall ${PACKAGE_NAME}.`,
		);
	}
	const commands = discoverBundledCommands(packageRoot);
	const lines: string[] = [
		`${PACKAGE_NAME} v${PACKAGE_VERSION}`,
		"",
		`Bundled skills (${skills.length}):`,
	];
	for (const skill of skills) {
		lines.push(`  - ${skill.name}: ${skill.description}`);
	}
	lines.push("", `Claude Code slash commands (${commands.length}):`);
	for (const command of commands) {
		lines.push(`  - ${command.slashName}: ${command.description}`);
	}
	lines.push("", "Supported agent targets:");
	for (const target of SUPPORTED_TARGETS) {
		const spec = TARGET_SPECS[target];
		lines.push(`  - ${spec.id} (${spec.label}): ${spec.skillsRelDir}/`);
	}
	lines.push(
		"",
		"Pre-commit hook:",
		"  - hooks/pre-commit-hook.sh (Claude Code PreToolUse hook for git commit; install with --with-hook)",
		"",
	);
	return lines.join("\n");
}

function formatInstallOutput(result: InstallResult): string {
	const modeLabel = result.dryRun ? "Dry run (no files written)" : "Installed";
	const targetLabels = result.targets.map((target) => TARGET_SPECS[target].label).join(", ");
	const lines: string[] = [
		`${modeLabel}: ${PACKAGE_NAME} v${PACKAGE_VERSION}`,
		`Scope: ${result.scope} (${result.baseDir})`,
		`Targets: ${targetLabels}`,
		`Files (${result.files.length}):`,
	];
	for (const file of result.files) {
		const verb = result.dryRun
			? file.status === "create"
				? "would create"
				: "would update"
			: file.status === "create"
				? "created"
				: "updated";
		lines.push(`  [${verb}] ${file.destPath}`);
	}
	if (result.hookCommandPath !== undefined) {
		const settingsPath =
			result.scope === "global" ? "~/.claude/settings.json" : ".claude/settings.json";
		lines.push(
			"",
			`Add this PreToolUse hook to ${settingsPath}:`,
			buildClaudeHookSettingsSnippet(result.hookCommandPath),
		);
	}
	lines.push("");
	return lines.join("\n");
}

export function runCli(
	argv: readonly string[],
	io: CliIo = {
		stdout: (text: string) => {
			process.stdout.write(text);
		},
		stderr: (text: string) => {
			process.stderr.write(text);
		},
		cwd: () => process.cwd(),
		home: () => homedir(),
	},
	packageRoot: string = PACKAGE_ROOT,
): number {
	const parsed = parseArgs(argv, { cwd: io.cwd(), home: io.home() });
	switch (parsed.kind) {
		case "help":
			io.stdout(formatHelp());
			return 0;
		case "version":
			io.stdout(`${PACKAGE_NAME} ${PACKAGE_VERSION}\n`);
			return 0;
		case "list": {
			try {
				io.stdout(formatListOutput(packageRoot));
				return 0;
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				io.stderr(`Error: ${message}\n`);
				return 1;
			}
		}
		case "error":
			io.stderr(`Error: ${parsed.message}\n`);
			return 2;
		case "install": {
			try {
				const result = installPlugin(parsed.options, packageRoot);
				io.stdout(formatInstallOutput(result));
				return 0;
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				io.stderr(`Error: ${message}\n`);
				return 1;
			}
		}
	}
}

function isMainModule(): boolean {
	const entry = process.argv[1];
	if (entry === undefined) {
		return false;
	}
	const selfPath = fileURLToPath(import.meta.url);
	try {
		return realpathSync(entry) === realpathSync(selfPath);
	} catch {
		return resolve(entry) === resolve(selfPath);
	}
}

if (isMainModule()) {
	process.exitCode = runCli(process.argv.slice(2));
}
