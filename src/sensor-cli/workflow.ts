/**
 * Pure, zero-Node-import renderer for `.github/workflows/sensor-autofix.yml`,
 * used by `sensor fix --print-workflow`.
 */

import type { FailOn } from "./args.ts";
import { VERSION as CLI_VERSION } from "./print.ts";

/** Options for {@link renderGithubAutofixWorkflow}. */
export type GithubAutofixWorkflowOptions = {
	readonly name?: string | undefined;
	readonly maxRounds?: number | undefined;
	readonly failOn?: FailOn | undefined;
	readonly checkCommand?: string | undefined;
	readonly nodeVersion?: string | undefined;
	readonly runsOn?: string | undefined;
	readonly baseBranch?: string | undefined;
	readonly cliVersion?: string | undefined;
};

const WORKFLOW_DEFAULT_MAX_ROUNDS = 3;
const WORKFLOW_HARD_MAX_ROUNDS = 5;
const WORKFLOW_DEFAULT_FAIL_ON: FailOn = "medium";
const WORKFLOW_VALID_FAIL_ON: readonly FailOn[] = ["low", "medium", "high", "critical", "never"];

function isInvisibleOrBidiCode(code: number): boolean {
	return (
		code === 0x00ad ||
		code === 0x061c ||
		(code >= 0x200b && code <= 0x200f) ||
		code === 0x2028 ||
		code === 0x2029 ||
		(code >= 0x202a && code <= 0x202e) ||
		code === 0x2060 ||
		(code >= 0x2066 && code <= 0x2069) ||
		code === 0xfeff
	);
}

function hasControlOrInvisibleChar(text: string): boolean {
	for (let index = 0; index < text.length; index += 1) {
		const code = text.charCodeAt(index);
		if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || isInvisibleOrBidiCode(code)) {
			return true;
		}
	}
	return false;
}

function validateWorkflowOptionString(
	value: string,
	label: string,
	pattern: RegExp,
	maxLength: number,
): string {
	if (value.length === 0 || value.length > maxLength) {
		throw new Error(`Invalid workflow ${label}: length out of bounds.`);
	}
	if (hasControlOrInvisibleChar(value)) {
		throw new Error(`Invalid workflow ${label}: contains control or invisible characters.`);
	}
	if (value.includes("${{") || value.includes("}}")) {
		throw new Error(`Invalid workflow ${label}: expressions are not allowed.`);
	}
	if (!pattern.test(value)) {
		throw new Error(`Invalid workflow ${label}: contains disallowed characters.`);
	}
	return value;
}

function validateWorkflowCheckCommand(command: string): string {
	const trimmed = command.trim();
	if (trimmed.length === 0 || trimmed.length > 500) {
		throw new Error("Invalid workflow checkCommand: must be 1 to 500 characters.");
	}
	if (hasControlOrInvisibleChar(command)) {
		throw new Error("Invalid workflow checkCommand: control or invisible chars are not allowed.");
	}
	if (trimmed.includes("${{") || trimmed.includes("}}")) {
		throw new Error("Invalid workflow checkCommand: workflow expressions are not allowed.");
	}
	return trimmed;
}

function ghaExpr(expression: string): string {
	return ["$", "{{ ", expression, " }}"].join("");
}

function shellVar(name: string): string {
	return ["$", "{", name, "}"].join("");
}

/**
 * Generates a `.github/workflows/sensor-autofix.yml` workflow that runs inside
 * the repository's own GitHub Actions runner so write permissions remain scoped
 * to the team's runner and Sensor's GitHub App stays strictly read-only.
 */
export function renderGithubAutofixWorkflow(options?: GithubAutofixWorkflowOptions): string {
	const workflowName = validateWorkflowOptionString(
		options?.name ?? "Sensor Autofix",
		"name",
		/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/,
		80,
	);

	if (options?.maxRounds !== undefined && !Number.isFinite(options.maxRounds)) {
		throw new Error("Invalid workflow maxRounds: must be a finite number.");
	}
	const maxRounds =
		options?.maxRounds === undefined
			? WORKFLOW_DEFAULT_MAX_ROUNDS
			: Math.min(WORKFLOW_HARD_MAX_ROUNDS, Math.max(1, Math.trunc(options.maxRounds)));

	const failOn = options?.failOn ?? WORKFLOW_DEFAULT_FAIL_ON;
	if (!WORKFLOW_VALID_FAIL_ON.includes(failOn)) {
		throw new Error(`Invalid workflow failOn: ${String(failOn)}.`);
	}

	const nodeVersion = validateWorkflowOptionString(
		options?.nodeVersion ?? "20",
		"nodeVersion",
		/^\d+(?:\.\d+){0,2}$/,
		20,
	);

	const runsOn = validateWorkflowOptionString(
		options?.runsOn ?? "ubuntu-latest",
		"runsOn",
		/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
		64,
	);

	const cliVersion = validateWorkflowOptionString(
		options?.cliVersion ?? CLI_VERSION,
		"cliVersion",
		/^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/,
		64,
	);

	let baseBranch: string | undefined;
	if (options?.baseBranch !== undefined) {
		const validated = validateWorkflowOptionString(
			options.baseBranch,
			"baseBranch",
			/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/,
			128,
		);
		if (
			validated.includes("..") ||
			validated.includes("//") ||
			validated.includes("/.") ||
			validated.endsWith("/") ||
			validated.endsWith(".") ||
			validated.split("/").some((segment) => segment === "" || segment.endsWith(".lock"))
		) {
			throw new Error("Invalid workflow baseBranch: unsafe ref syntax.");
		}
		baseBranch = validated;
	}

	const checkCommand =
		options?.checkCommand !== undefined
			? validateWorkflowCheckCommand(options.checkCommand)
			: undefined;

	const lines: string[] = [`name: ${JSON.stringify(workflowName)}`, "", "on:", "  pull_request:"];

	if (baseBranch !== undefined) {
		lines.push("    branches:");
		lines.push(`      - ${JSON.stringify(baseBranch)}`);
	}

	lines.push(
		"    types: [opened, synchronize, reopened]",
		"",
		"concurrency:",
		`  group: sensor-autofix-${ghaExpr("github.workflow")}-${ghaExpr("github.event.pull_request.number")}`,
		"  cancel-in-progress: true",
		"",
		"permissions:",
		"  contents: write",
		"  pull-requests: read",
		"",
		"jobs:",
		"  autofix:",
		"    if: >-",
		"      github.event.pull_request.head.repo.full_name == github.repository &&",
		"      github.actor != 'github-actions[bot]' &&",
		"      !github.event.pull_request.draft",
		`    runs-on: ${JSON.stringify(runsOn)}`,
		"    steps:",
		"      - name: Checkout pull request head",
		"        uses: actions/checkout@v4",
		"        with:",
		`          ref: ${ghaExpr("github.head_ref")}`,
		"          fetch-depth: 0",
		"",
		"      - name: Set up Node.js",
		"        uses: actions/setup-node@v4",
		"        with:",
		`          node-version: "${nodeVersion}"`,
		"",
		"      - name: Configure git author",
		"        run: |",
		'          git config user.name "github-actions[bot]"',
		'          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"',
		"",
		"      - name: Run Sensor autofix",
		"        env:",
		`          SENSOR_API_TOKEN: ${ghaExpr("secrets.SENSOR_API_TOKEN")}`,
		`          SENSOR_AUTOFIX_MAX_ROUNDS: "${maxRounds}"`,
		`          SENSOR_AUTOFIX_FAIL_ON: "${failOn}"`,
		`          SENSOR_AUTOFIX_BASE_REF: ${ghaExpr("github.base_ref")}`,
	);

	if (checkCommand !== undefined) {
		lines.push(`          SENSOR_AUTOFIX_CHECK: ${JSON.stringify(checkCommand)}`);
	}

	lines.push(
		"        run: |",
		`          npx --yes @sensor-dev/cli@${cliVersion} autofix \\`,
		`            --base "origin/${shellVar("SENSOR_AUTOFIX_BASE_REF")}" \\`,
		`            --max-rounds "${shellVar("SENSOR_AUTOFIX_MAX_ROUNDS")}" \\`,
		`            --fail-on "${shellVar("SENSOR_AUTOFIX_FAIL_ON")}" \\`,
	);

	if (checkCommand !== undefined) {
		lines.push(`            --check "${shellVar("SENSOR_AUTOFIX_CHECK")}" \\`);
	}

	lines.push("            --commit \\", "            --push", "");

	return lines.join("\n");
}
