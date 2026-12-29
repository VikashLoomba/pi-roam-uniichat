// Focused real-worker integration tests for UniiChat's zoom hints, `Recall`, and `Arrival` on forked session workers
// (`testServer` + `vikash.test-provider`, zero sleeps, zero source-patching):
// - Zoom hints E2E: classifier scores matching lines, injects hints before user input, updates `Hinting`, excludes from memory
// - Zoom hints failure fallback & `off` mode
// - Bug A2: zoom hints see recent live summaries past unbuilt `Arrival` imports (`built < count`)
// - Bug A3: `Recall.look()` settles pending summarization before running `Search`
// - `Recall.note()` returns `false` while the chat is busy and `true` once idle
// - `Arrival` background import prioritizes live chat ahead of imported backlog and preserves imported images
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until, type WorkspaceId, withTicks } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	owner as machineOwner,
	type PagePerson,
	type TestServer,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { onlyBuiltIns, UNIICHAT_BUILT_INS } from "../../../test/built-ins.ts";
import {
	gate,
	type ProviderHandle,
	type ProviderHub,
	replyProbabilities,
	replyText,
	startProviderHub,
	TEST_HTTP_PROVIDER,
} from "../../../test/provider/controller.ts";
import { Arrival, Hinting, Memory, Recall } from "../contract.ts";
import { NODE } from "../tree.ts";
import {
	asPerson,
	enableMemory,
	isCompaction,
	makeChatSession,
	sendAndWait,
	userTextOf,
	waitBuilt,
} from "./session-helpers.ts";

const UNIICHAT = fileURLToPath(new URL("../", import.meta.url));
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

describe("zoom hints, Recall, and Arrival on real workers", () => {
	let t: TestServer;
	let hub: ProviderHub;
	let pi: WorkspaceId;
	let boss: PagePerson;
	const handles: ProviderHandle[] = [];

	before(async () => {
		hub = await startProviderHub();
		t = await testServer(
			{
				plugins: [UNIICHAT, TEST_HTTP_PROVIDER],
				leaveOut: onlyBuiltIns(...UNIICHAT_BUILT_INS),
			},
			context,
		);
		boss = await machineOwner(t, context);
		pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	});

	afterEach(() => {
		for (const handle of handles.splice(0)) handle.dispose();
		assert.deepEqual(t.errors, [], "no unexpected server errors");
	});

	after(async () => {
		try {
			await t?.close(context);
		} finally {
			await hub?.close();
		}
	});

	async function newProvider(name: string, classifiers = false): Promise<ProviderHandle> {
		const handle = await hub.createProvider(t, { workspace: pi, by: boss, name, classifiers }, context);
		handles.push(handle);
		return handle;
	}

	it("injects scored zoom hints before the user message, sets Hinting=on, and keeps hints out of memory", async () => {
		const chat = await newProvider("ChatWithCls", true);
		let turn = 0;
		chat.onChat((req) =>
			isCompaction(req) ? replyText("user: deployment checklist summary") : replyText(`ok-${++turn}`),
		);
		chat.onClassify(({ questions }) =>
			replyProbabilities(Object.fromEntries(Object.keys(questions).map((k) => [k, k === "0+1" ? 0.92 : 0.1]))),
		);
		const session = await makeChatSession(t, pi, boss, chat.provider, "HintsE2E");
		await enableMemory(t, boss, session);

		// Long message (> NODE bytes) so `whole()` is false and line 0+1 qualifies as a zoom hint.
		await sendAndWait(t, boss, session, `deploy secret checklist ${"d".repeat(NODE + 60)}`, "ok-1");
		await waitBuilt(t, boss, session, 2);

		const view = await sendAndWait(t, boss, session, "what was on the deploy checklist?", "ok-2");
		const turn2 = chat.chats.filter((c) => !isCompaction(c)).at(-1)!;
		assert.ok(
			userTextOf(turn2.messages).includes("Zoom hints, picked by a classifier"),
			"hints injected into request",
		);
		assert.ok(userTextOf(turn2.messages).includes("0+1|user: deployment checklist summary"), "scored line included");
		assert.ok(!JSON.stringify(view.entries).includes("Zoom hints"), "hints never stored in transcript");

		await asPerson(t, boss, async (ctx) => {
			const hint = withTicks(await ctx.get(Hinting, { session }), "read")!;
			await until(hint.hinting, (h) => h.state === "on", within("hinting on", ctx));
			const mem = withTicks(await ctx.get(Memory, { session }), "read")!;
			const orig = await mem.zoom({ id: 2, n: 1 }, ctx);
			assert.ok(!(orig.original?.text ?? "").includes("Zoom hints"), "hints excluded from memory originals");
		});
	});

	it("falls back cleanly with Hinting=failed on classifier error and skips classifying when set to off", async () => {
		const chat = await newProvider("ChatFailCls", true);
		let turn = 0;
		chat.onChat((req) => (isCompaction(req) ? replyText("summary") : replyText(`ok-${++turn}`)));
		chat.onClassify(() => ({ status: 500, stopReason: "error", errorMessage: "classifier exploded" }));
		const session = await makeChatSession(t, pi, boss, chat.provider, "HintsFail");
		await enableMemory(t, boss, session);

		await sendAndWait(t, boss, session, `seed ${"s".repeat(NODE + 60)}`, "ok-1");
		await waitBuilt(t, boss, session, 2);
		await sendAndWait(t, boss, session, "ask during failure", "ok-2");

		await asPerson(t, boss, async (ctx) => {
			const hint = withTicks(await ctx.get(Hinting, { session }), "configure")!;
			const st = await until(hint.hinting, (h) => h.state === "failed", within("hinting failed", ctx));
			assert.match(st.reason, /classifier exploded/);
			await hint.chooseHints({ choice: "off" }, ctx);
			await until(hint.hinting, (h) => h.state === "off", within("hinting off", ctx));
		});

		const callsBefore = chat.classifications.length;
		await sendAndWait(t, boss, session, "ask while off", "ok-3");
		assert.equal(chat.classifications.length, callsBefore, "no classifier call made while off");
	});

	it("scores recent live messages in zoom hints even when unbuilt Arrival imports precede them (Bug A2)", async () => {
		const chat = await newProvider("ChatA2", true);
		const sum = await newProvider("SumA2");
		const impGate = gate<void>();
		let turn = 0;
		chat.onChat(() => replyText(`ok-${++turn}`));
		sum.onChat(async (req, signal) => {
			if (JSON.stringify(req.messages).includes("IMPORTED_UNBUILT")) {
				await impGate.enter(signal);
				return replyText("imported summary");
			}
			return replyText("user: live rocket launch plan");
		});
		chat.onClassify(({ questions }) =>
			replyProbabilities(Object.fromEntries(Object.keys(questions).map((k) => [k, k === "3+1" ? 0.95 : 0.05]))),
		);

		const session = await makeChatSession(t, pi, boss, chat.provider, "HintsBugA2");
		await t.host.root(async (ctx) => {
			const arr = await ctx.get(Arrival, { session });
			await arr.bring(
				{
					at: 0,
					messages: [
						{ text: `user: IMPORTED_UNBUILT_0 ${"a".repeat(NODE + 60)}`, time: 1000, images: [] },
						{ text: `assistant: IMPORTED_UNBUILT_1 ${"b".repeat(NODE + 60)}`, time: 2000, images: [] },
						{ text: `user: IMPORTED_UNBUILT_2 ${"c".repeat(NODE + 60)}`, time: 3000, images: [] },
					],
				},
				ctx,
			);
			await arr.arrived({ view: [], seen: [] }, ctx);
		}, context);

		await enableMemory(t, boss, session, sum.provider);
		await impGate.wait(within("imported summary gated", context));

		// Short live turn (ids 3..4) builds inline without contending on single-flight with gated imports 0..2,
		// leaving built=2 < count=5 with live lines 3+1 and 4+1 in view.
		await sendAndWait(t, boss, session, "live rocket launch plan", "ok-1");
		await asPerson(t, boss, async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session }), "read")!;
			await until(
				mem.status,
				(s) => s.count === 5 && s.built === 2 && s.lines.some((l) => l.id === 3 && l.n === 1),
				within("live messages 3..4 built while imports 0..2 still unbuilt", ctx),
			);
		});

		await sendAndWait(t, boss, session, "what is the rocket launch plan?", "ok-2");
		assert.ok(
			chat.classifications.some((c) => "3+1" in c.questions),
			"Bug A2: classifier saw live line 3+1 past unbuilt imports",
		);
		impGate.release();
		await waitBuilt(t, boss, session, 5);
	});

	it("settles pending summarization before running Search in Recall.look (Bug A3)", async () => {
		const chat = await newProvider("ChatA3", true);
		const sum = await newProvider("SumA3");
		const sumGate = gate<void>();
		let turn = 0;
		chat.onChat(() => replyText(`ok-${++turn}`));
		sum.onChat(async (_req, signal) => {
			await sumGate.enter(signal);
			return replyText("user: quarterly revenue is 42M");
		});
		chat.onClassify(({ questions }) =>
			replyProbabilities(Object.fromEntries(Object.keys(questions).map((k) => [k, k === "2+1" ? 0.91 : 0.1]))),
		);

		const session = await makeChatSession(t, pi, boss, chat.provider, "RecallBugA3");
		await enableMemory(t, boss, session, sum.provider);
		// Seed a short built turn (ids 0..1) so Search immediately has lines to classify if it runs early.
		await sendAndWait(t, boss, session, "initial context", "ok-1");
		await waitBuilt(t, boss, session, 2);

		// Long turn (id 2) blocks on sumGate so line 2+1 stays PENDING until released.
		await sendAndWait(t, boss, session, `revenue report ${"v".repeat(NODE + 60)}`, "ok-2");
		await sumGate.wait(within("summary gated", context));
		const clsBeforeLook = chat.classifications.length;

		const lookPromise = t.host.root(
			async (ctx) => (await ctx.get(Recall, { session })).look({ message: "what is quarterly revenue?" }, ctx),
			context,
		);
		let looked: Awaited<typeof lookPromise>;
		try {
			// Complete full round-trips to the same worker (including classifier listing) before releasing sumGate
			// so a buggy concurrent Search would already have classified the pre-settled view.
			await asPerson(t, boss, async (ctx) => {
				const hint = withTicks(await ctx.get(Hinting, { session }), "read")!;
				await hint.hintOptions({}, ctx);
				await hint.hintOptions({}, ctx);
			});
			assert.equal(
				chat.classifications.length,
				clsBeforeLook,
				"Bug A3: Search waits for pending summary before classifying",
			);
		} finally {
			sumGate.release();
			looked = await lookPromise;
		}
		assert.ok(looked.hints.includes("2+1|user: quarterly revenue is 42M"), "newly settled line scored by Search");
	});

	it("returns false from Recall.note while chat is busy and writes once idle", async () => {
		const chat = await newProvider("ChatBusyNote");
		const turnGate = gate<void>();
		chat.onChat(async (_req, signal) => {
			await turnGate.enter(signal);
			return replyText("done");
		});
		const session = await makeChatSession(t, pi, boss, chat.provider, "BusyNote");
		await enableMemory(t, boss, session);

		const turn = sendAndWait(t, boss, session, "working", "done");
		await turnGate.wait(within("turn in flight", context));

		const noteArgs = {
			id: "busy-check",
			plugin: "vikash.routines",
			name: "Ticker",
			text: "hourly check",
			images: [],
			entry: { kind: "vikash.routines.note", data: {} },
		};
		assert.equal(
			await t.host.root(async (ctx) => (await ctx.get(Recall, { session })).note(noteArgs, ctx), context),
			false,
			"Recall.note refuses to write into an active run",
		);

		turnGate.release();
		await turn;

		assert.equal(
			await t.host.root(async (ctx) => (await ctx.get(Recall, { session })).note(noteArgs, ctx), context),
			true,
			"Recall.note succeeds once chat is idle",
		);
	});

	it("runs Arrival background imports below live turns and preserves imported images on zoom/open", async () => {
		const chat = await newProvider("ChatArr");
		const sum = await newProvider("SumArr");
		const impGate = gate<void>();
		chat.onChat(() => replyText("live reply"));
		sum.onChat(async (req, signal) => {
			if (JSON.stringify(req.messages).includes("OLD_IMPORT")) {
				await impGate.enter(signal);
				return replyText("old import summarized");
			}
			return replyText("live summarized");
		});
		const session = await makeChatSession(t, pi, boss, chat.provider, "ArrivalBg");

		await t.host.root(async (ctx) => {
			const arr = await ctx.get(Arrival, { session });
			await arr.bring(
				{
					at: 0,
					messages: [
						{
							text: `user: OLD_IMPORT ${"m".repeat(NODE + 60)}`,
							time: 1_700_000_000_000,
							images: [{ data: PNG_1X1, mimeType: "image/png" }],
						},
					],
				},
				ctx,
			);
			await arr.arrived({ view: [], seen: [] }, ctx);
		}, context);

		await enableMemory(t, boss, session, sum.provider);
		await impGate.wait(within("imported summary started", context));

		// Live turn completes without being blocked by the imported backlog.
		await sendAndWait(t, boss, session, "live question", "live reply");
		impGate.release();
		await waitBuilt(t, boss, session, 3);

		const opened = await t.host.root(
			async (ctx) => (await ctx.get(Recall, { session })).open({ id: 0, n: 1 }, ctx),
			context,
		);
		assert.ok(opened.text.includes("OLD_IMPORT"), "imported original text preserved");
		assert.equal(opened.time, 1_700_000_000_000);
		assert.equal(opened.images.length, 1);
		assert.equal(opened.images[0]!.data, PNG_1X1);
	});
});
