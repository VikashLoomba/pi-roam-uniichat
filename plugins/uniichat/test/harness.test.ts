// Agent/harness tests for UniiChat (`testHarness` with built-in `TEST_MODEL_PROVIDER` and `settings: "agent thing"`):
// prompt section rewrites (`identity`, `codemode`), withdrawn tools (`pi__context__tools__*`, `handoff`), narrowed
// subagent schemas (`spawn`, `send`), `unii_zoom` and `unii_date` tools including Bug A8 (`at: 0`), pause/resume,
// Bug A5 on a switched real main conversation, `h.reload()`, and `h.restart()`.
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, idOf, ThingsList, until, withTicks } from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import {
	builtInPlugin,
	owner as machineOwner,
	type PagePerson,
	refused,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { HARNESS_BUILT_INS, onlyBuiltIns } from "../../../test/built-ins.ts";
import { Memory, Naming } from "../contract.ts";

const UNIICHAT = fileURLToPath(new URL("../", import.meta.url));
const HARNESS_PLUGINS = [
	UNIICHAT,
	builtInPlugin("context"),
	builtInPlugin("docs"),
	builtInPlugin("mentions"),
	builtInPlugin("providers"),
	builtInPlugin("subagents"),
] as const;

let t: TestServer;
let boss: PagePerson;
let h: TestHarness;

before(async () => {
	t = await testServer(
		{
			plugins: [UNIICHAT, TEST_MODEL_PROVIDER],
			leaveOut: onlyBuiltIns(...HARNESS_BUILT_INS),
		},
		context,
	);
	boss = await machineOwner(t, context);
});

beforeEach(async () => {
	h = await testHarness(t, { plugins: HARNESS_PLUGINS, settings: "agent thing" }, context);
});

afterEach(async () => {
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
		await until(mem.status, (s) => s.enabled === enabled, within(`memory enabled=${enabled}`, ctx));
	});
}

async function waitBuilt(minCount: number) {
	await onWorker(async (ctx) => {
		const mem = withTicks(await ctx.get(Memory, { session: h.session }), "read")!;
		await until(mem.status, (s) => s.count >= minCount && s.built === s.count, within(`built >= ${minCount}`, ctx));
	});
}

describe("prompt rewrites and tool wraps", () => {
	it("leaves Roam's default identity and context tools intact while memory is disabled", async () => {
		h.respond([fauxAssistantMessage([fauxText("Hello.")])]);
		assert.equal((await h.ask("Hi", context)).status, "done");
		const identity = h.sections().get("identity") ?? "";
		assert.ok(identity.includes("You are Pi, the agent of Pi Roam"), "default Roam identity");
		assert.ok(!identity.includes("You are **Unii**"), "no UniiChat wrapper while off");
		assert.ok((h.sections().get("codemode") ?? "").includes("- pi__context__tools:"), "context tools kept");
		assert.equal(h.sections().has("history"), true, "Roam history section present while off");
	});

	it("rewrites identity with agent name and enabler display name once enabled, and updates live on rename", async () => {
		await setMemory(true);
		h.respond([fauxAssistantMessage([fauxText("Ready.")])]);
		await h.ask("Who are you?", context);
		const initial = h.sections().get("identity") ?? "";
		assert.ok(initial.includes(`You are **Unii**, the primary agent for ${boss.name}.`), "rewritten identity");
		assert.ok(initial.includes("You are Unii, an AI agent that works for one user"), "UniiChat prompt");

		await onWorker(async (ctx) => {
			const nam = withTicks(await ctx.get(Naming, { session: h.session }), "configure")!;
			await nam.setName({ name: "Nova" }, ctx);
			await until(nam.naming, (n) => n.name === "Nova", within("renamed to Nova", ctx));
		});
		h.respond([fauxAssistantMessage([fauxText("I am Nova.")])]);
		await h.ask("And now?", context);
		const renamed = h.sections().get("identity") ?? "";
		assert.ok(renamed.includes(`You are **Nova**, the primary agent for ${boss.name}.`), "updated name in opening");
		assert.ok(renamed.includes("You are Nova, an AI agent"), "updated name in prompt");
	});

	it("strips pi__context__tools from codemode and withdraws search, read, and handoff while enabled", async () => {
		await setMemory(true);
		h.respond([
			fauxAssistantMessage(
				[
					fauxToolCall("handoff", { text: "handing off" }, { id: "c-handoff" }),
					fauxToolCall(
						"codemode",
						{
							code: `const check = async (fn) => { try { await fn(); return "ok"; } catch (e) { return String(e); } };
							return {
								search: await check(() => tools.pi__context__tools__search({ query: "x" })),
								read: await check(() => tools.pi__context__tools__read({ id: 1 })),
							};`,
						},
						{ id: "c-ctx" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Checked.")]),
		]);
		await h.ask("Check withdrawn tools.", context);
		assert.ok(
			!(h.sections().get("codemode") ?? "").includes("- pi__context__tools:"),
			"removed from codemode section",
		);
		assert.equal(h.sections().has("history"), false, "Roam history section gone while enabled");
		const [handoffResult, ctxResult] = h.results();
		assert.equal(handoffResult!.isError, true, "handoff is withdrawn");
		assert.equal(ctxResult!.isError, false);
		const found = JSON.parse(ctxResult!.text.slice(ctxResult!.text.indexOf("{")));
		assert.match(found.search, /does not exist/, "pi__context__tools__search is withdrawn");
		assert.match(found.read, /does not exist/, "pi__context__tools__read is withdrawn");
	});

	it("narrows subagents spawn and send parameter schemas while enabled", async () => {
		await setMemory(true);
		h.respond([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `return await api("pi__subagents__tools__spawn", "pi__subagents__tools__send");`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Inspected.")]),
		]);
		await h.ask("Inspect subagent schemas.", context);
		const docs = h.results()[0]!.text;
		assert.ok(docs.includes("Start one subagent on `task`"), "narrowed spawn description");
		assert.ok(docs.includes("Send a message to a subagent, by name."), "narrowed send description");
		for (const dropped of ["context?:", "wait?:", "once?:", "schema?:"]) {
			assert.ok(!docs.includes(dropped), `dropped parameter ${dropped}`);
		}
	});
});

describe("unii_zoom and unii_date tools", () => {
	it("opens messages and merged lines with unii_zoom and rejects missing args, unaligned parts, and at: 0 (Bug A8)", async () => {
		await setMemory(true);
		h.respond([fauxAssistantMessage([fauxText("First answer.")])]);
		await h.ask("Secret code: alpha-42", context);
		await waitBuilt(2);

		h.respond([
			fauxAssistantMessage(
				[
					fauxToolCall("unii_zoom", { id: 0, n: 1 }, { id: "z-leaf" }),
					fauxToolCall("unii_zoom", { id: 0, n: 2 }, { id: "z-merge" }),
					fauxToolCall("unii_zoom", {}, { id: "z-empty" }),
					fauxToolCall("unii_zoom", { id: 1, n: 2 }, { id: "z-unaligned" }),
					fauxToolCall("unii_zoom", { name: "Worker", at: 0 }, { id: "z-at-zero" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Zoomed.")]),
		]);
		await h.ask("Zoom around.", context);
		const results = h.results();
		assert.equal(results[0]!.isError, false);
		assert.ok(results[0]!.text.includes("alpha-42"), "leaf zoom returns full original message");
		assert.equal(results[1]!.isError, false);
		assert.ok(
			results[1]!.text.includes("0+1|") && results[1]!.text.includes("1+1|"),
			"merged zoom returns two halves",
		);
		assert.equal(results[2]!.isError, true, "missing {id,n} or {name} is rejected");
		assert.equal(results[3]!.isError, true, "unaligned id+n is rejected");
		assert.equal(results[4]!.isError, true, "Bug A8: at: 0 is rejected by parameter schema (min: 1)");
	});

	it("returns ISO timestamps from unii_date and rejects out-of-range message ids", async () => {
		await setMemory(true);
		h.respond([fauxAssistantMessage([fauxText("Noted.")])]);
		await h.ask("Remember this.", context);
		await waitBuilt(2);

		h.respond([
			fauxAssistantMessage(
				[
					fauxToolCall("unii_date", { id: 0 }, { id: "d-ok" }),
					fauxToolCall("unii_date", { id: 99 }, { id: "d-bad" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Dated.")]),
		]);
		await h.ask("When was message 0?", context);
		const results = h.results();
		assert.equal(results[0]!.isError, false);
		assert.match(results[0]!.text, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
		assert.equal(results[1]!.isError, true);
	});
});

describe("pause, Bug A5 switched main, reload, and restart", () => {
	it("restores Roam's identity when paused and preserves prior summaries when re-enabled", async () => {
		await setMemory(true);
		h.respond([fauxAssistantMessage([fauxText("Saved.")])]);
		await h.ask("Keep this fact.", context);
		await waitBuilt(2);

		await setMemory(false);
		h.respond([fauxAssistantMessage([fauxText("Paused reply.")])]);
		await h.ask("While paused", context);
		const pausedIdentity = h.sections().get("identity") ?? "";
		assert.ok(pausedIdentity.includes("You are Pi, the agent of Pi Roam"), "original identity restored");
		assert.ok(!pausedIdentity.includes("You are **Unii**"), "UniiChat prompt removed while paused");

		await setMemory(true);
		await onWorker(async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session: h.session }), "read")!;
			assert.ok(mem.status.value.built >= 2, "previous summaries retained across pause/resume");
		});
	});

	it("allows switching main after disabling a never-enabled session, and refuses switching once pinned (Bug A5)", async () => {
		await setMemory(false);
		const open = await h.harness(context);
		const secondId = await open.durable.commit(
			async (tx) => (await tx.createConversation({ ownership: { kind: "ownerless" } })).id,
			context,
		);
		const secondKey = conversationKey(secondId);
		const thirdId = await open.durable.commit(
			async (tx) => (await tx.createConversation({ ownership: { kind: "ownerless" } })).id,
			context,
		);
		const thirdKey = conversationKey(thirdId);

		const switchMain = (conversation: typeof secondKey) =>
			onServer(async (ctx) => {
				const list = await ctx.get(ThingsList, { workspace: h.workspace, kind: AgentKind.name, from: "" });
				const [row] = (await until(list.list, (l) => l.rows.length > 0, within("agent row", ctx))).rows;
				const agent = withTicks(
					await ctx.get(AgentKind.contract, { workspace: h.workspace, thing: idOf(AgentKind, row!)! }),
					"configure",
				)!;
				await agent.setMain({ conversation }, ctx);
				await until(agent.main, (m) => m === conversation, within("agent main updated", ctx));
			});

		await switchMain(secondKey);
		await onWorker(async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session: h.session }), "configure")!;
			await mem.setMemory({ enabled: true, summarizer: null }, ctx);
			await until(
				mem.status,
				(s) => s.enabled && s.conversation === secondKey,
				within("enabled on switched main", ctx),
			);
			await mem.setMemory({ enabled: false, summarizer: null }, ctx);
		});
		await switchMain(thirdKey);
		await onWorker(async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session: h.session }), "configure")!;
			await refused(mem.setMemory({ enabled: true, summarizer: null }, ctx), "invalid");
		});
	});

	it("preserves memory state and tools across h.reload()", async () => {
		await setMemory(true);
		h.respond([fauxAssistantMessage([fauxText("Before reload.")])]);
		await h.ask("Fact before reload", context);
		await waitBuilt(2);

		await h.reload(context);

		h.respond([
			fauxAssistantMessage([fauxToolCall("unii_zoom", { id: 0, n: 1 })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("After reload.")]),
		]);
		assert.equal((await h.ask("Check after reload", context)).status, "done");
		assert.ok(h.results()[0]!.text.includes("Fact before reload"));
	});

	it("resumes enabled memory, existing summaries, and tools across h.restart()", async () => {
		await setMemory(true);
		h.respond([fauxAssistantMessage([fauxText("Before restart.")])]);
		await h.ask("Fact before restart", context);
		await waitBuilt(2);

		await h.restart(context);

		h.respond([
			fauxAssistantMessage([fauxToolCall("unii_zoom", { id: 0, n: 1 })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("After restart.")]),
		]);
		assert.equal((await h.ask("Check after restart", context)).status, "done");
		assert.ok(h.results()[0]!.text.includes("Fact before restart"));
		assert.ok(
			(h.sections().get("identity") ?? "").includes("You are **Unii**"),
			"UniiChat prompt active after restart",
		);
	});
});
