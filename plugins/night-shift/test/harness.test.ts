// Agent/harness tests for Night Shift (`testHarness` with built-in `TEST_MODEL_PROVIDER` and `settings: "agent thing"`):
// - `night_shift__*` tool availability gated on UniiChat memory enable/pause (and `letGo` firing on enable — Bug B1)
// - Codemode `list`, `read`, `edit`, `schedule`, `archive`, `delete`, and `stop` error on non-running items
// - Workspace image upload via `night_shift__edit`, missing-file rejection, and SVG rejection (Bug B5 / Q1)
// - Downgraded own-agent RBAC refusal on write tools while read tools stay allowed (Bug A3)
// - `h.reload()` and `h.restart()` preservation with zero worker/server errors.
// (End-to-end `night_shift__add` / `night_shift__run` with server->worker `chatOf` + spawned child sessions is in `jobs.test.ts`.)
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	type FolderPath,
	until,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import {
	builtInPlugin,
	owner as machineOwner,
	type PagePerson,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { HARNESS_BUILT_INS, onlyBuiltIns } from "../../../test/built-ins.ts";
import { Memory } from "../../uniichat/contract.ts";
import { Store } from "../store.ts";

const NIGHT_SHIFT = fileURLToPath(new URL("../", import.meta.url));
const UNIICHAT = fileURLToPath(new URL("../../uniichat/", import.meta.url));
const HARNESS_PLUGINS = [
	UNIICHAT,
	NIGHT_SHIFT,
	builtInPlugin("context"),
	builtInPlugin("docs"),
	builtInPlugin("environments"),
	builtInPlugin("mentions"),
	builtInPlugin("providers"),
	builtInPlugin("subagents"),
] as const;

const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
	"base64",
);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

let t: TestServer;
let boss: PagePerson;
let h: TestHarness;
let workDir: FolderPath;

before(async () => {
	workDir = (await mkdtemp(join(tmpdir(), "night-shift-harness-"))) as FolderPath;
	await writeFile(join(workDir, "pic.png"), PNG);
	await writeFile(join(workDir, "vec.svg"), SVG);
	t = await testServer(
		{
			plugins: [UNIICHAT, NIGHT_SHIFT, TEST_MODEL_PROVIDER],
			leaveOut: onlyBuiltIns(...HARNESS_BUILT_INS),
		},
		context,
	);
	boss = await machineOwner(t, context);
});

beforeEach(async () => {
	const machine = (await t.host.root(
		async (ctx) =>
			until(
				(
					await ctx.get(OneThing, { kind: ThisDevice.name })
				).thing,
				(id) => id !== "",
				within("ThisDevice", ctx),
			),
		context,
	)) as MachineId;
	h = await testHarness(
		t,
		{
			plugins: HARNESS_PLUGINS,
			settings: "agent thing",
			location: { machine, folder: workDir },
		},
		context,
	);
});

afterEach(async () => {
	try {
		await waitBuilt().catch(() => {});
		assert.deepEqual(h.errors, [], "no unexpected worker errors");
		assert.deepEqual(t.errors, [], "no unexpected server errors");
	} finally {
		await h?.close(context);
	}
});

after(async () => {
	try {
		await t?.close(context);
	} finally {
		await rm(workDir, { recursive: true, force: true });
	}
});

async function setMemory(enabled: boolean): Promise<void> {
	await h.host.root(
		async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session: h.session }), "configure")!;
			await mem.setMemory({ enabled, summarizer: null }, ctx);
			await until(mem.status, (s) => s.enabled === enabled, within(`memory enabled=${enabled}`, ctx));
		},
		context,
		{ principal: boss },
	);
}

async function waitBuilt(): Promise<void> {
	await h.host.root(
		async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session: h.session }), "read")!;
			await until(mem.status, (s) => s.built === s.count, within("summaries settled", ctx));
		},
		context,
		{ principal: boss },
	);
}

/** Seeds a queued item in `h.session`'s inbox via server `Store` (no child worker spawn). */
async function seedItem(prompt: string, title?: string) {
	return t.host.root(
		async (ctx) =>
			(await ctx.get(Store, {})).add(
				{ session: h.session, draft: { prompt, ...(title === undefined ? {} : { title }), zone: "UTC" } },
				ctx,
			),
		context,
	);
}

async function runCode<T = unknown>(code: string): Promise<T> {
	// Include spare summary replies after "Done." so UniiChat's background summarizer drains cleanly without contending.
	h.respond([
		fauxAssistantMessage([fauxToolCall("codemode", { code: `return { v: await (async () => { ${code} })() };` })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage([fauxText("Done.")]),
		...Array.from({ length: 8 }, () => fauxAssistantMessage([fauxText("summary")])),
	]);
	assert.equal((await h.ask("Run script.", context)).status, "done");
	const result = h.results().at(-1)!;
	assert.equal(result.isError, false, `codemode failed: ${result.text}`);
	const marker = "\nOutput:\n";
	const idx = result.text.indexOf(marker);
	assert.ok(idx >= 0, `unexpected codemode output: ${result.text}`);
	return (JSON.parse(result.text.slice(idx + marker.length).trim()) as { v: T }).v;
}

describe("memory-gated tool registration", () => {
	it("omits night_shift__* tools while memory is off, exposes them when enabled, and removes them on pause", async () => {
		const whileOff = await runCode<string>(
			`try { await tools.night_shift__list({}); return "ok"; } catch (e) { return String(e); }`,
		);
		assert.match(whileOff, /does not exist/);

		await setMemory(true);
		const whileOn = await runCode<{ items: unknown[]; schedule: { when: string } }>(
			`return await tools.night_shift__list({});`,
		);
		assert.deepEqual(whileOn.items, []);
		assert.equal(whileOn.schedule.when, "every day at 02:00");
		await waitBuilt();

		await setMemory(false);
		const afterPause = await runCode<string>(
			`try { await tools.night_shift__list({}); return "ok"; } catch (e) { return String(e); }`,
		);
		assert.match(afterPause, /does not exist/);
	});

	it("advertises night_shift namespace docs and all nine tools in Code Mode api()", async () => {
		await setMemory(true);
		const docs = await runCode<string>(`return await api("night_shift");`);
		for (const verb of ["list", "read", "add", "edit", "run", "stop", "archive", "delete", "schedule"]) {
			assert.ok(docs.includes(verb), `missing night_shift tool "${verb}" in api()`);
		}
	});
});

describe("night_shift__* codemode tool operations", () => {
	it("lists, reads, edits, schedules, archives, and deletes items with structured outputs", async () => {
		const seeded = await seedItem("Compare tea varieties.");
		await setMemory(true);

		const out = await runCode<{
			editedTitle: string;
			editedPing: boolean;
			when: string;
			readPrompt: string;
			archivedCount: number;
			stopErr: string;
			afterDelete: number;
		}>(`
			const id = ${JSON.stringify(seeded.id)};
			const edited = await tools.night_shift__edit({ id, title: "Tea", ping: true });
			const sched = await tools.night_shift__schedule({
				schedule: { every: "weeks", time: "04:00", from: "2027-01-04" },
				zone: "UTC",
			});
			const full = await tools.night_shift__read({ id });
			let stopErr = "";
			try { await tools.night_shift__stop({ id }); } catch (e) { stopErr = String(e); }
			await tools.night_shift__archive({ id, archived: true });
			const arch = await tools.night_shift__list({ archived: true });
			await tools.night_shift__delete({ id });
			const rest = await tools.night_shift__list({ archived: true });
			return {
				editedTitle: edited.title,
				editedPing: edited.ping,
				when: sched.when,
				readPrompt: full.prompt,
				archivedCount: arch.items.length,
				stopErr,
				afterDelete: rest.items.length,
			};
		`);
		assert.deepEqual(out, {
			editedTitle: "Tea",
			editedPing: true,
			when: "every week on Monday at 04:00",
			readPrompt: "Compare tea varieties.",
			archivedCount: 1,
			stopErr: "Error: It isn't running",
			afterDelete: 0,
		});
	});

	it("uploads workspace PNG files via night_shift__edit, rejects missing paths, and rejects SVG files (Bug B5 / Q1)", async () => {
		const seeded = await seedItem("Inspect images.");
		await setMemory(true);

		const out = await runCode<{ images: number; missingErr: string; svgErr: string }>(`
			const id = ${JSON.stringify(seeded.id)};
			const updated = await tools.night_shift__edit({ id, images: ["pic.png"] });
			let missingErr = "";
			try { await tools.night_shift__edit({ id, images: ["missing.png"] }); } catch (e) { missingErr = String(e); }
			let svgErr = "";
			try { await tools.night_shift__edit({ id, images: ["vec.svg"] }); } catch (e) { svgErr = String(e); }
			return { images: updated.images, missingErr, svgErr };
		`);
		assert.equal(out.images, 1);
		assert.match(out.missingErr, /No image at missing\.png/);
		assert.match(out.svgErr, /No image at vec\.svg/);
	});

	it("refuses write tools while keeping list/read working when the session's own agent is downgraded to viewer (Bug A3)", async () => {
		const seeded = await seedItem("Seed");
		await setMemory(true);

		// Downgrade the session's own agent from Editor to Viewer.
		await t.host.root(
			async (ctx) => {
				const ws = await ctx.get(Workspace, { workspace: h.workspace });
				await ws.setRole!({ party: { kind: "agent", session: h.session }, role: "viewer" }, ctx);
			},
			context,
			{ principal: boss },
		);

		const res = await runCode<{ listed: number; readPrompt: string; editErr: string; schedErr: string }>(`
			const id = ${JSON.stringify(seeded.id)};
			const list = await tools.night_shift__list({});
			const full = await tools.night_shift__read({ id });
			let editErr = "";
			try { await tools.night_shift__edit({ id, title: "Forbidden" }); } catch (e) { editErr = String(e); }
			let schedErr = "";
			try { await tools.night_shift__schedule({ on: false }); } catch (e) { schedErr = String(e); }
			return { listed: list.items.length, readPrompt: full.prompt, editErr, schedErr };
		`);
		assert.equal(res.listed, 1);
		assert.equal(res.readPrompt, "Seed");
		assert.match(res.editErr, /can't change its Night Shift/);
		assert.match(res.schedErr, /can't change its Night Shift/);
	});
});

describe("reload and restart resilience", () => {
	it("keeps night_shift__* tools working across h.reload() and h.restart()", async () => {
		const seeded = await seedItem("Survives reload and restart");
		await setMemory(true);

		await h.reload(context);
		const afterReload = await runCode<{ prompt: string }>(
			`return await tools.night_shift__read({ id: ${JSON.stringify(seeded.id)} });`,
		);
		assert.equal(afterReload.prompt, "Survives reload and restart");
		await waitBuilt();

		await h.restart(context);
		const afterRestart = await runCode<{ prompt: string }>(
			`return await tools.night_shift__read({ id: ${JSON.stringify(seeded.id)} });`,
		);
		assert.equal(afterRestart.prompt, "Survives reload and restart");
		await waitBuilt();
	});
});
