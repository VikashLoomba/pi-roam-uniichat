// Allow-list helper for `testServer({ leaveOut })`: reads the installed built-in plugins directory and omits
// everything not named in `keep`, matching `docs/testing.md` without a brittle hardcoded deny-list.
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { builtInPlugin } from "@earendil-works/pi-roam/v1/testing";

const BUILT_INS_DIR = dirname(builtInPlugin("sessions"));
const ALL_BUILT_INS = readdirSync(BUILT_INS_DIR, { withFileTypes: true })
	.filter((entry) => entry.isDirectory() && existsSync(join(BUILT_INS_DIR, entry.name, "plugin.json")))
	.map((entry) => entry.name)
	.sort();

/** Returns every built-in plugin except `keep`, for `testServer({ leaveOut: onlyBuiltIns(...) })`. */
export function onlyBuiltIns(...keep: readonly string[]): string[] {
	const kept = new Set(keep);
	for (const name of kept) {
		if (!ALL_BUILT_INS.includes(name)) throw new Error(`onlyBuiltIns: unknown built-in plugin "${name}"`);
	}
	return ALL_BUILT_INS.filter((name) => !kept.has(name));
}

/** Minimal built-ins needed to run UniiChat sessions, tools, preferences, providers, subagents and context hooks. */
export const UNIICHAT_BUILT_INS = [
	"auth",
	"context",
	"docs",
	"environments",
	"files",
	"harness",
	"mentions",
	"preferences",
	"prompt",
	"providers",
	"runner",
	"secrets",
	"sessions",
	"sign-in",
	"subagents",
	"things",
	"tools",
] as const;

/** Built-ins for `testHarness` servers (no `runner`: the harness runs its worker in-process). */
export const HARNESS_BUILT_INS = UNIICHAT_BUILT_INS.filter((name) => name !== "runner");
