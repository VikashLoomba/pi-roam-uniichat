// Agent/harness tests for Routines (`testHarness` with built-in `TEST_MODEL_PROVIDER` and `HARNESS_BUILT_INS`):
// - Tools absent while memory is off, registered when enabled, and withdrawn when paused
// - Full Code Mode CRUD lifecycle (`routines__create`, `edit`, `pause`, `list`, `delete`)
// - Bug A5: downgraded session agent (`viewer`) can list routines but is refused mutation tools
// - `h.reload()` and `h.restart()` continuity and Bug A1 watcher resilience (zero errors, zero leaked holds)
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	awaitWithContext,
	BACKGROUND_CONTEXT as context,
	defineFacet,
	type Host,
	memoryLinkPair,
	type PiRoamPrincipal,
	type SessionId,
	until,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { WorkerRunners } from "@earendil-works/pi-roam/v1/server";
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
import { Memory, ViewEntry } from "../../uniichat/contract.ts";
import { Routines } from "../contract.ts";

const UNIICHAT = fileURLToPath(new URL("../../uniichat/", import.meta.url));
const ROUTINES = fileURLToPath(new URL("../", import.meta.url));
const HARNESS_PLUGINS = [
	UNIICHAT,
	ROUTINES,
	builtInPlugin("context"),
	builtInPlugin("docs"),
	builtInPlugin("mentions"),
	builtInPlugin("providers"),
	builtInPlugin("subagents"),
] as const;

// Routes server -> session calls (like `Routines.create`'s `memoryOn`) directly to the in-process `testHarness` host.
const activeHosts = new Map<SessionId, () => Host<PiRoamPrincipal>>();
const harnessRunnerFacet = defineFacet((_host, self) => {
	self.contribute(WorkerRunners, {
		start: async (address, ctx) => {
			const target = activeHosts.get(address.params.session)?.();
			if (!target) throw new Error(`no active harness host for ${address.params.session}`);
			const [up, down] = memoryLinkPair();
			target.accept(up, { principal: { kind: "server" }, trusted: true }, ctx);
			return { link: down, refused: () => {} };
		},
		stop: async () => {},
		retry: () => {},
		remove: async () => {},
		stored: async () => [],
		state: () => ({}),
		pids: () => [],
		reload: async () => ({ hosts: [] }),
	});
});

let t: TestServer;
let boss: PagePerson;
let h: TestHarness;

before(async () => {
	t = await testServer(
		{
			plugins: [UNIICHAT, ROUTINES, TEST_MODEL_PROVIDER],
			facets: [{ name: "test.harness-runner", facet: harnessRunnerFacet }],
			leaveOut: onlyBuiltIns(...HARNESS_BUILT_INS),
		},
		context,
	);
	boss = await machineOwner(t, context);
});

beforeEach(async () => {
	h = await testHarness(t, { plugins: HARNESS_PLUGINS, settings: "agent thing" }, context);
	activeHosts.set(h.session, () => h.host);
});

afterEach(async () => {
	activeHosts.delete(h.session);
	try {
		assert.deepEqual(h.errors, [], "no unexpected worker errors");
		assert.deepEqual(t.errors, [], "no unexpected server errors");
	} finally {
		await h?.close(context);
	}
});

after(async () => {
	await t?.close(context);
});

function onWorker<T>(fn: (ctx: Parameters<Parameters<typeof h.host.root>[0]>[0]) => Promise<T>): Promise<T> {
	return h.host.root(fn, context, { principal: boss });
}

function onServer<T>(fn: (ctx: Parameters<Parameters<typeof t.host.root>[0]>[0]) => Promise<T>): Promise<T> {
	return t.host.root(fn, context, { principal: boss });
}

async function setMemory(enabled: boolean) {
	await onWorker(async (ctx) => {
		const mem = withTicks(await ctx.get(Memory, { session: h.session }), "configure")!;
		await mem.setMemory({ enabled, summarizer: null }, ctx);
		await until(mem.status, (s) => s.enabled === enabled, within(`memory=${enabled}`, ctx));
	});
}

/** Waits for UniiChat to finish indexing `minCount` messages and commit its idle `ViewEntry` so no store tx is in flight. */
async function settleMemory(minCount: number, minViews = 1) {
	await onWorker(async (ctx) => {
		const mem = withTicks(await ctx.get(Memory, { session: h.session }), "read")!;
		await until(
			mem.status,
			(s) => s.count >= minCount && s.built === s.count,
			within(`memory settled >= ${minCount}`, ctx),
		);
	});
	const open = await h.harness(context);
	const root = await open.durable.root(context);
	const hasViews = () =>
		open.durable.commit(async (tx) => {
			const page = await tx.scanEntries({ conversationId: root.id, order: "ascending" }, 200);
			return page.items.filter((e) => e.kind === ViewEntry.kind).length >= minViews;
		}, context);
	if (await hasViews()) return;
	// Wait reactively via `observeCommits` until `Refresh` commits the idle `ViewEntry`.
	const done = Promise.withResolvers<void>();
	const obs = open.durable.observeCommits({
		advance: (pub) => {
			if (pub.changes.some((c) => c.type === "entry" && c.value.kind === ViewEntry.kind)) done.resolve();
		},
		end: () => done.resolve(),
	});
	try {
		if (!(await hasViews())) await awaitWithContext(done.promise, within("ViewEntry committed", context));
	} finally {
		obs.detach();
	}
}

function runScript(code: string) {
	h.respond([
		fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Done.")]),
	]);
	return h.ask("Run script.", context);
}

describe("tool availability with memory toggle", () => {
	it("omits routines tools while memory is off, exposes all 6 tools once enabled, and withdraws them on pause", async () => {
		await runScript(`return await api("routines");`);
		assert.ok(!(h.sections().get("codemode") ?? "").includes("- routines:"), "no routines namespace while off");
		assert.match(h.results()[0]!.text, /no namespace or tool named "routines"/);

		await setMemory(true);
		await runScript(`return await api("routines");`);
		assert.ok((h.sections().get("codemode") ?? "").includes("- routines:"), "routines namespace exposed when on");
		const apiText = h.results()[0]!.text;
		for (const tool of [
			"routines__list",
			"routines__create",
			"routines__edit",
			"routines__pause",
			"routines__delete",
			"routines__run_now",
		]) {
			assert.ok(apiText.includes(tool), `expected tool ${tool} in api("routines")`);
		}

		await setMemory(false);
		await runScript(`return await api("routines");`);
		assert.ok(
			!(h.sections().get("codemode") ?? "").includes("- routines:"),
			"routines namespace withdrawn when paused",
		);
	});
});

describe("agent tool CRUD and RBAC", () => {
	it("creates, edits, pauses, resumes, lists, and deletes routines via Code Mode scripts", async () => {
		await setMemory(true);
		const s1 = await runScript(
			`const r=await tools.routines__create({name:'Tea',prompt:'Hi',schedule:{every:'weekdays',time:'16:00'},zone:'UTC'});` +
				`await tools.routines__edit({id:r.id,name:'Green tea'});` +
				`const p=await tools.routines__pause({id:r.id,paused:true});` +
				`return {id:r.id,state:p.state,list:(await tools.routines__list({})).routines.map(x=>[x.name,x.when,x.state])}`,
		);
		assert.equal(s1.status, "done");
		const out1 = h.results()[0]!.text;
		const parsed = JSON.parse(out1.slice(out1.indexOf("{")));
		assert.deepEqual(parsed.list, [["Green tea", "every weekday at 16:00", "paused"]]);
		assert.equal(parsed.state, "paused");

		await onServer(async (ctx) => {
			const routines = await ctx.get(Routines, { session: h.session });
			assert.equal(routines.routines.value.length, 1);
			assert.equal(routines.routines.value[0]!.name, "Green tea");
		});
		await settleMemory(4);

		const s2 = await runScript(
			`const id='${parsed.id}';const r=await tools.routines__pause({id,paused:false});` +
				`await tools.routines__delete({id});` +
				`return [r.state,(await tools.routines__list({})).routines.length]`,
		);
		assert.equal(s2.status, "done");
		assert.match(h.results()[0]!.text, /scheduled[\s\S]*0/);

		await onServer(async (ctx) => {
			const routines = await ctx.get(Routines, { session: h.session });
			assert.equal(routines.routines.value.length, 0);
		});
		await settleMemory(8);
	});

	it("allows routines__list but refuses mutations when the session's own agent is downgraded to Viewer (Bug A5)", async () => {
		await setMemory(true);
		await onServer(async (ctx) => {
			const ws = await ctx.get(Workspace, { workspace: h.workspace });
			await ws.setRole!({ party: { kind: "agent", session: h.session }, role: "viewer" }, ctx);
		});

		const s = await runScript(
			`const n=(await tools.routines__list({})).routines.length; try{await tools.routines__create({name:'N',prompt:'N',schedule:{every:'days',time:'09:00'},zone:'UTC'});return 'OK'}catch(e){return n+':'+e}`,
		);
		assert.equal(s.status, "done");
		assert.match(h.results()[0]!.text, /0:.*can't change its routines/);
		await settleMemory(4);
	});
});

describe("reload and restart continuity (Rule 5 & Bug A1)", () => {
	it("preserves routine tools and server state across h.reload() and h.restart()", async () => {
		const futureDay = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
		await setMemory(true);
		assert.equal(
			(
				await runScript(
					`return (await tools.routines__create({name:'Stay',prompt:'Go',schedule:{every:'days',time:'09:00',from:${JSON.stringify(futureDay)}},zone:'UTC'})).name`,
				)
			).status,
			"done",
		);
		await settleMemory(4);

		await h.reload(context);
		assert.equal((await runScript(`return (await tools.routines__list({})).routines.map(r=>r.name)`)).status, "done");
		assert.ok(h.results()[0]!.text.includes("Stay"), "routine visible after reload");
		await settleMemory(8);

		await h.restart(context);
		assert.equal((await runScript(`return (await tools.routines__list({})).routines.map(r=>r.name)`)).status, "done");
		assert.ok(h.results()[0]!.text.includes("Stay"), "routine visible after restart");

		// Toggling memory off and back on after restart continues to work cleanly (Bug A1 watcher resilience).
		await settleMemory(12);
		await setMemory(false);
		await setMemory(true);
		assert.equal((await runScript(`return (await tools.routines__list({})).routines.length`)).status, "done");
		assert.ok(h.results()[0]!.text.trim().endsWith("1"));
		await settleMemory(16);
	});
});
