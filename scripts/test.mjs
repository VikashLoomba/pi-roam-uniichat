// Runs plugin tests from the repository root with Pi Roam 1.12's native testing register:
//   npm test [-- <plugin|file>…] [--name <pattern>] [--serial]
//   npm run test:page [-- <plugin|file>…] [--component | --full] [--name <pattern>] [--serial]
//
// `.test.ts` runs in Node; `.test.tsx` runs in real Chromium via `@earendil-works/pi-roam/v1/testing/component`
// (intercepted automatically by `@earendil-works/pi-roam/v1/testing/register`); `.page.ts` runs full-page browser
// tests (`openPage`) with `PI_ROAM_BROWSER_TESTS=1` by default.
import { spawn } from "node:child_process";
import { existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const PLUGINS_DIR = join(ROOT, "plugins");
const ALL_PLUGINS = readdirSync(PLUGINS_DIR)
	.filter((name) => statSync(join(PLUGINS_DIR, name)).isDirectory())
	.sort();

const REGISTER = "@earendil-works/pi-roam/v1/testing/register";
const TEST_TIMEOUT_MS = 120_000;
const LEAK_GRACE_MS = 5_000;

let mode = "node"; // "node" | "page" | "component" | "full"
let serial = false;
let batchTimeoutMs = Number(process.env.PI_ROAM_TEST_TIMEOUT_MS ?? 600_000);
const namePatterns = [];
const targets = [];

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i];
	if (arg === "--page") mode = "page";
	else if (arg === "--component") mode = "component";
	else if (arg === "--full") mode = "full";
	else if (arg === "--serial") serial = true;
	else if (arg === "--name") {
		const pattern = argv[++i];
		if (!pattern) throw new Error("--name requires a pattern");
		namePatterns.push(pattern);
	} else if (arg.startsWith("--name=")) {
		namePatterns.push(arg.slice("--name=".length));
	} else if (arg === "--timeout") {
		const seconds = Number(argv[++i]);
		if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("--timeout requires a positive number of seconds");
		batchTimeoutMs = seconds * 1000;
	} else if (arg.startsWith("--timeout=")) {
		const seconds = Number(arg.slice("--timeout=".length));
		if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("--timeout requires a positive number of seconds");
		batchTimeoutMs = seconds * 1000;
	} else if (arg.startsWith("-")) {
		throw new Error(`unknown option: ${arg}`);
	} else {
		targets.push(arg);
	}
}

/** Builds the list of test batches `{ label, files, browserFull }`. */
function planBatches() {
	const pluginNames = [];
	const explicitFiles = [];
	for (const target of targets) {
		if (ALL_PLUGINS.includes(target)) {
			pluginNames.push(target);
			continue;
		}
		const resolved = resolve(ROOT, target);
		if (existsSync(resolved) && statSync(resolved).isFile()) {
			explicitFiles.push(relative(ROOT, resolved));
			continue;
		}
		throw new Error(`no plugin or test file "${target}" (plugins: ${ALL_PLUGINS.join(", ")})`);
	}

	const batches = [];
	if (explicitFiles.length > 0) {
		const nodeFiles = explicitFiles.filter((file) => file.endsWith(".test.ts"));
		const componentFiles = explicitFiles.filter((file) => file.endsWith(".test.tsx"));
		const fullFiles = explicitFiles.filter((file) => file.endsWith(".page.ts"));
		const otherFiles = explicitFiles.filter(
			(file) => !file.endsWith(".test.ts") && !file.endsWith(".test.tsx") && !file.endsWith(".page.ts"),
		);
		if (nodeFiles.length) batches.push({ label: nodeFiles.join(", "), files: nodeFiles, browserFull: false });
		if (componentFiles.length)
			batches.push({ label: componentFiles.join(", "), files: componentFiles, browserFull: false });
		if (fullFiles.length) batches.push({ label: fullFiles.join(", "), files: fullFiles, browserFull: true });
		if (otherFiles.length) batches.push({ label: otherFiles.join(", "), files: otherFiles, browserFull: false });
	}

	const plugins = pluginNames.length > 0 ? pluginNames : explicitFiles.length > 0 ? [] : ALL_PLUGINS;
	for (const plugin of plugins) {
		const find = (pattern) => globSync(`plugins/${plugin}/test/${pattern}`, { cwd: ROOT }).sort();
		if (mode === "node") {
			const files = find("*.test.ts");
			if (files.length) batches.push({ label: plugin, files, browserFull: false });
			continue;
		}
		if (mode === "page" || mode === "component") {
			const files = find("*.test.tsx");
			if (files.length) batches.push({ label: `${plugin} (component)`, files, browserFull: false });
		}
		if (mode === "page" || mode === "full") {
			const files = find("*.page.ts");
			if (files.length) batches.push({ label: `${plugin} (page)`, files, browserFull: true });
		}
	}
	return batches;
}

const batches = planBatches();
if (batches.length === 0) {
	console.log("No matching test files.");
	process.exit(0);
}

// As Pi Roam's own runner: a crowded /tmp makes each plugin build many times slower.
const cacheDir = join(homedir(), ".cache/pi-roam-uniichat-tests");
mkdirSync(cacheDir, { recursive: true });
const TMPDIR = mkdtempSync(join(cacheDir, "run-"));

const activeGroups = new Set();
function killGroup(pid) {
	try {
		process.kill(-pid, "SIGKILL");
	} catch {}
}

let interrupted = false;
function cleanupAndExit(signal) {
	interrupted = true;
	for (const pid of activeGroups) killGroup(pid);
	rmSync(TMPDIR, { recursive: true, force: true });
	process.exit(signal === "SIGINT" ? 130 : 143);
}
process.on("SIGINT", () => cleanupAndExit("SIGINT"));
process.on("SIGTERM", () => cleanupAndExit("SIGTERM"));

const streamLive = batches.length === 1;

function runBatch({ label, files, browserFull }) {
	return new Promise((done) => {
		const args = [
			"--disable-warning=ExperimentalWarning",
			"--import",
			REGISTER,
			"--test",
			`--test-timeout=${TEST_TIMEOUT_MS}`,
			...namePatterns.map((pattern) => `--test-name-pattern=${pattern}`),
			...files,
		];
		const env = {
			...process.env,
			TMPDIR,
			...(browserFull && process.env.PI_ROAM_BROWSER_TESTS === undefined ? { PI_ROAM_BROWSER_TESTS: "1" } : {}),
		};
		const child = spawn(process.execPath, args, {
			cwd: ROOT,
			env,
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});
		if (child.pid !== undefined) activeGroups.add(child.pid);

		let output = "";
		let timedOut = false;
		let leakedChildren = false;
		let leakTimer;

		const append = (chunk, target) => {
			if (streamLive) target.write(chunk);
			else output += chunk;
		};
		child.stdout.on("data", (chunk) => append(chunk, process.stdout));
		child.stderr.on("data", (chunk) => append(chunk, process.stderr));

		const hardLimit = setTimeout(() => {
			timedOut = true;
			const msg = `\n[pi-roam-uniichat] ${label}: timed out after ${Math.round(batchTimeoutMs / 1000)}s (possible hung test or leaked handle)\n`;
			append(msg, process.stderr);
			if (child.pid !== undefined) killGroup(child.pid);
		}, batchTimeoutMs);

		// Do not blindly SIGKILL after exit: if grandchildren still hold stdio open past the grace period, report the leak.
		child.on("exit", () => {
			if (timedOut || interrupted) return;
			leakTimer = setTimeout(() => {
				leakedChildren = true;
				const msg = `\n[pi-roam-uniichat] ${label}: leaked child process(es) kept stdio open after test process exited; killing process group\n`;
				append(msg, process.stderr);
				if (child.pid !== undefined) killGroup(child.pid);
			}, LEAK_GRACE_MS);
		});

		child.on("close", (code, signal) => {
			clearTimeout(hardLimit);
			clearTimeout(leakTimer);
			if (child.pid !== undefined) activeGroups.delete(child.pid);
			const ok = code === 0 && signal === null && !timedOut && !leakedChildren;
			if (!streamLive) console.log(`\n${label}${ok ? "" : " FAILED"}\n${output}`);
			done(ok);
		});
	});
}

const concurrency = serial ? 1 : mode === "node" ? 4 : 2;
let cursor = 0;
const results = new Array(batches.length).fill(false);

async function worker() {
	while (cursor < batches.length) {
		const index = cursor++;
		results[index] = await runBatch(batches[index]);
	}
}

try {
	await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));
	process.exitCode = results.every(Boolean) ? 0 : 1;
} finally {
	rmSync(TMPDIR, { recursive: true, force: true });
}
