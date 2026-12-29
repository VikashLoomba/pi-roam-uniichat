// Focused real-worker integration tests for UniiChat's memory lifecycle on forked session workers (`testServer` +
// `vikash.test-provider`, zero sleeps, zero source-patching):
// - Bug A1: failed `setMemory(true)` while busy does not claim `naming.person`
// - Separate summarizer background tree building + `ViewEntry` written on idle
// - Waiting on pending summaries + Stop cancellation while summarization continues
// - Long-turn `<memory>` prefix stability across tool steps and steering
// - 128 KB (`HIGH`) windowing + `rest()` slicing without duplicating the prefix
// - Bug A4: no duplicate `<memory>` view after `Refresh` writes `ViewEntry`
// - Parallel tool round ordering in memory
// - Auto-compaction declined while enabled and resumed once paused
// - Subagent prompt (`SUB`, no `senders`), mid-run view freeze, main-only tool refusal, and `unii_zoom({ name })`
// - Provider faults & recovery: `429` + `Retry-After` auto-recovery, `401` -> Retry now / model switch / `t.restart()`,
//   and chat-model switches waking a follow-chat summarizer stuck in `retrying`, `failed`, or `unavailable`
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until, uuidv7, type WorkspaceId, withTicks } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	owner as machineOwner,
	type PagePerson,
	person,
	refused,
	type TestServer,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { onlyBuiltIns, UNIICHAT_BUILT_INS } from "../../../test/built-ins.ts";
import { TEST_CHAT_MODEL } from "../../../test/provider/contract.ts";
import {
	type ChatRequest,
	gate,
	type ProviderHandle,
	type ProviderHub,
	replyError,
	replyText,
	replyTools,
	startProviderHub,
	TEST_HTTP_PROVIDER,
} from "../../../test/provider/controller.ts";
import { isView } from "../context.ts";
import { Memory, Naming, Recall, ViewEntry } from "../contract.ts";
import { CAP, HIGH, NODE } from "../tree.ts";
import {
	asPerson,
	enableMemory as enableChatMemory,
	isCompaction,
	mainConv,
	makeChatSession,
	sendAndWait as sendChatAndWait,
	systemSectionsOf,
	userTextOf,
	viewTextOf,
	waitBuilt as waitChatBuilt,
} from "./session-helpers.ts";

const UNIICHAT = fileURLToPath(new URL("../", import.meta.url));

describe("UniiChat real-worker memory lifecycle", () => {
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

	async function newProvider(name = "Chat", classifiers = false): Promise<ProviderHandle> {
		const handle = await hub.createProvider(t, { workspace: pi, by: boss, name, classifiers }, context);
		handles.push(handle);
		return handle;
	}

	const makeSession = (provider: ProviderHandle["provider"] | null, name = "Chat") =>
		makeChatSession(t, pi, boss, provider, name);
	const as = <T>(who: PagePerson, fn: Parameters<typeof asPerson<T>>[2]) => asPerson(t, who, fn);
	const sendAndWait = (session: Parameters<typeof sendChatAndWait>[2], text: string, expectReply: string) =>
		sendChatAndWait(t, boss, session, text, expectReply);
	const enableMemory = (
		session: Parameters<typeof enableChatMemory>[2],
		summarizer: Parameters<typeof enableChatMemory>[3] = null,
		who: PagePerson = boss,
	) => enableChatMemory(t, who, session, summarizer);
	const waitBuilt = (session: Parameters<typeof waitChatBuilt>[2], minCount: number) =>
		waitChatBuilt(t, boss, session, minCount);

	it("does not claim naming.person when setMemory(true) fails while the agent is busy (Bug A1)", async () => {
		const chat = await newProvider();
		const turnGate = gate<void>();
		chat.onChat(async (_req, signal) => {
			await turnGate.enter(signal);
			return replyText("finished");
		});
		const session = await makeSession(chat.provider, "BusyOwner");
		const bob = await person(t, { name: "Bob", in: [session], role: "editor" }, context);
		const alice = await person(t, { name: "Alice", in: [session], role: "editor" }, context);

		const submitted = sendAndWait(session, "hold on", "finished");
		await turnGate.wait(within("turn entered", context));

		// Bob tries to enable while the turn is active -> refused, must NOT claim naming.person.
		await refused(
			as(bob, async (ctx) => {
				const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
				await mem.setMemory({ enabled: true, summarizer: null }, ctx);
			}),
			"invalid",
		);

		turnGate.release();
		await submitted;

		// Alice enables once idle -> Alice becomes the agent's user.
		await enableMemory(session, null, alice);
		const naming = await as(
			alice,
			async (ctx) => withTicks(await ctx.get(Naming, { session }), "read")!.naming.value,
		);
		assert.equal(naming.user, "Alice", "failed busy enable by Bob did not claim ownership");
	});

	it("imports an existing idle session in place and writes its initial ViewEntry on enable", async () => {
		const chat = await newProvider("Chat");
		chat.onChat((req) => (isCompaction(req) ? replyText("prior summary") : replyText("before memory reply")));
		const session = await makeSession(chat.provider, "ImportInPlace");

		// Chat BEFORE enabling UniiChat.
		await sendAndWait(session, "message before enable", "before memory reply");
		await enableMemory(session);
		const status = await waitBuilt(session, 2);
		assert.equal(status.count, 2);
		assert.equal(status.built, 2);

		await as(boss, async (ctx) => {
			const { conv } = await mainConv(session, ctx);
			await until(
				withTicks(conv, "read")!.view,
				(raw) => ((raw as ConversationView | null)?.entries ?? []).some((e) => e.kind === ViewEntry.kind),
				within("initial ViewEntry written for imported history", ctx),
			);
		});
	});

	it("summarizes long messages with a separate summarizer provider and writes ViewEntry once idle", async () => {
		const chat = await newProvider("Chat");
		const sum = await newProvider("Summarizer");
		chat.onChat(() => replyText("got it"));
		sum.onChat(() => replyText("user: long message summarized"));
		const session = await makeSession(chat.provider, "SepSum");
		await enableMemory(session, sum.provider);

		await sendAndWait(session, `details ${"x".repeat(NODE + 80)}`, "got it");
		const status = await waitBuilt(session, 2);
		assert.ok(status.calls >= 1, "summarizer call counted");
		assert.ok(sum.chats.length >= 1, "separate summarizer provider received the compaction request");
		assert.equal(chat.chats.filter(isCompaction).length, 0, "chat provider was not asked to compact");

		await as(boss, async (ctx) => {
			const { conv } = await mainConv(session, ctx);
			const read = withTicks(conv, "read")!;
			await until(
				read.view,
				(raw) => ((raw as ConversationView | null)?.entries ?? []).some((e) => e.kind === ViewEntry.kind),
				within("ViewEntry written", ctx),
			);
			const mem = withTicks(await ctx.get(Memory, { session }), "read")!;
			const detail = await mem.zoom({ id: 0, n: 2 }, ctx);
			assert.equal(detail.lines.length, 2);
		});
	});

	it("waits on pending summaries for the next turn, and Stop cancels the turn without stopping summarization", async () => {
		const chat = await newProvider("Chat");
		const sum = await newProvider("Summarizer");
		const sumGate = gate<void>();
		let chatCalls = 0;
		chat.onChat(() => replyText(`reply-${++chatCalls}`));
		sum.onChat(async (_req, signal) => {
			await sumGate.enter(signal);
			return replyText("user: summarized long");
		});
		const session = await makeSession(chat.provider, "WaitStop");
		await enableMemory(session, sum.provider);

		await sendAndWait(session, `payload ${"y".repeat(NODE + 80)}`, "reply-1");
		await sumGate.wait(within("summary in flight", context));

		// Start turn 2 while turn 1's summary is still blocked on sumGate -> chat must NOT receive turn 2 yet.
		await as(boss, async (ctx) => {
			const { agent, main, conv } = await mainConv(session, ctx);
			await withTicks(conv, "send")!.submit({ parts: ["second turn"], whenBusy: "steer", requestId: uuidv7() }, ctx);
			await until(
				agent.conversations,
				(list) => list.rows.find((r) => r.conversation === main)?.run.kind === "busy",
				within("turn 2 busy waiting on summary", ctx),
			);
			assert.equal(chatCalls, 1, "turn 2 waits for pending summary before calling chat model");
			await withTicks(conv, "stop")!.abort(ctx);
			await until(
				agent.conversations,
				(list) => list.rows.find((r) => r.conversation === main)?.run.kind !== "busy",
				within("turn 2 stopped", ctx),
			);
		});

		sumGate.release();
		const status = await waitBuilt(session, 2);
		assert.equal(status.built, status.count, "summarization finished after turn Stop");
	});

	it("keeps the <memory> prefix byte-identical across tool steps and steering within a turn", async () => {
		const chat = await newProvider("Chat");
		const step1Gate = gate<void>();
		let step = 0;
		chat.onChat(async (req, signal) => {
			if (isCompaction(req)) return replyText("summary");
			step++;
			if (step === 1) return replyText("turn 1 done");
			if (step === 2) {
				await step1Gate.enter(signal);
				return replyTools([{ name: "unii_zoom", arguments: { id: 0, n: 1 } }]);
			}
			return replyText("turn 2 done");
		});
		const session = await makeSession(chat.provider, "Prefix");
		await enableMemory(session);
		await sendAndWait(session, "initial note", "turn 1 done");
		await waitBuilt(session, 2);

		const turn2 = sendAndWait(session, "open message 0", "turn 2 done");
		await step1Gate.wait(within("turn 2 step 1", context));
		// Steer a message mid-turn before releasing step 1.
		await as(boss, async (ctx) => {
			const { conv } = await mainConv(session, ctx);
			await withTicks(conv, "send")!.submit(
				{ parts: ["steered note"], whenBusy: "steer", requestId: uuidv7() },
				ctx,
			);
		});
		step1Gate.release();
		await turn2;

		const turn2Reqs = chat.chats.filter((c) => !isCompaction(c)).slice(1);
		assert.equal(turn2Reqs.length, 2);
		assert.equal(viewTextOf(turn2Reqs[0]!.messages), viewTextOf(turn2Reqs[1]!.messages), "exact prefix stability");
		assert.ok(viewTextOf(turn2Reqs[0]!.messages).includes("0+1|"), "memory block present");
	});

	it("windows a >128 KB user message into <memory> and slices the kept suffix with rest()", async () => {
		const chat = await newProvider("Chat");
		const sum = await newProvider("Sum");
		chat.onChat(() => replyText("sized ok"));
		sum.onChat(() => replyText("page summary"));
		const session = await makeSession(chat.provider, "Window128K");
		await enableMemory(session, sum.provider);

		const huge = `HEAD_MARKER_${"z".repeat(HIGH + 12_000)}_TAIL_MARKER`;
		await sendAndWait(session, huge, "sized ok");
		const chatReq = chat.chats[0]!;
		const view = viewTextOf(chatReq.messages);
		assert.ok(view.includes("0+1|"), "first page moved into <memory>");
		const sentUser = userTextOf(chatReq.messages.filter((m) => !isView(m)));
		assert.ok(!sentUser.includes("HEAD_MARKER_"), "leading page sliced off by rest()");
		assert.ok(sentUser.includes("_TAIL_MARKER"), "tail preserved in full");
	});

	it("sends exactly one <memory> block after Refresh writes ViewEntry (Bug A4)", async () => {
		const chat = await newProvider("Chat");
		let n = 0;
		chat.onChat((req) => (isCompaction(req) ? replyText("sum") : replyText(`ok-${++n}`)));
		const session = await makeSession(chat.provider, "SingleView");
		await enableMemory(session);

		await sendAndWait(session, "first", "ok-1");
		await as(boss, async (ctx) => {
			const { conv } = await mainConv(session, ctx);
			await until(
				withTicks(conv, "read")!.view,
				(raw) => ((raw as ConversationView | null)?.entries ?? []).some((e) => e.kind === ViewEntry.kind),
				within("ViewEntry committed", ctx),
			);
		});
		await sendAndWait(session, "second", "ok-2");
		const turn2 = chat.chats.filter((c) => !isCompaction(c)).at(-1)!;
		assert.equal(turn2.messages.filter(isView).length, 1, "never duplicates <memory> view");
	});

	it("indexes parallel tool calls followed immediately by their own results", async () => {
		const chat = await newProvider("Chat");
		let n = 0;
		chat.onChat((req) => {
			if (isCompaction(req)) return replyText("sum");
			n++;
			if (n === 1) return replyText("alpha");
			if (n === 2) {
				return replyTools([
					{ id: "p1", name: "unii_zoom", arguments: { id: 0, n: 1 } },
					{ id: "p2", name: "unii_zoom", arguments: { id: 1, n: 1 } },
				]);
			}
			return replyText("paired");
		});
		const session = await makeSession(chat.provider, "Parallel");
		await enableMemory(session);
		await sendAndWait(session, "seed", "alpha");
		await waitBuilt(session, 2);

		await sendAndWait(session, "zoom both", "paired");
		await waitBuilt(session, 8);
		await as(boss, async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session }), "read")!;
			const lines = await Promise.all(
				[3, 4, 5, 6].map(async (id) => (await mem.zoom({ id, n: 1 }, ctx)).original?.text ?? ""),
			);
			assert.ok(lines[0]!.startsWith("tool: unii_zoom") && lines[0]!.includes('"id":0'));
			assert.ok(lines[1]!.startsWith("echo (unii_zoom):") && lines[1]!.includes("seed"));
			assert.ok(lines[2]!.startsWith("tool: unii_zoom") && lines[2]!.includes('"id":1'));
			assert.ok(lines[3]!.startsWith("echo (unii_zoom):") && lines[3]!.includes("alpha"));
		});
	});

	it("declines auto-compaction while enabled and resumes Roam compaction when paused", async () => {
		const chat = await newProvider("Chat");
		let n = 0;
		const heavyUsage = {
			input: 120_000,
			output: 200,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120_200,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		chat.onChat((req) => {
			if (isCompaction(req)) return replyText("sum");
			if (
				req.messages.some(
					(m) =>
						m.role === "system" &&
						typeof m.content === "string" &&
						m.content.includes("context summarization assistant"),
				)
			) {
				return replyText("roam compacted summary");
			}
			return replyText(`turn-${++n}`, { usage: heavyUsage });
		});
		const session = await makeSession(chat.provider, "Compact");
		await as(boss, async (ctx) => {
			const { agent, main } = await mainConv(session, ctx);
			await withTicks(agent, "configure")!.setCompaction(
				{ conversation: main, compaction: { enabled: true, reserveTokens: 20_000, keepRecentTokens: 1 } },
				ctx,
			);
		});
		await enableMemory(session);

		await sendAndWait(session, "one", "turn-1");
		const viewOn = await sendAndWait(session, "two", "turn-2");
		assert.equal(
			viewOn.entries.some((e) => e.kind === "pi.compaction"),
			false,
			"auto-compaction declined while UniiChat is enabled",
		);

		await as(boss, async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
			await mem.setMemory({ enabled: false, summarizer: null }, ctx);
			await until(mem.status, (s) => !s.enabled, within("paused", ctx));
		});
		await sendAndWait(session, "three", "turn-3");
		await sendAndWait(session, "four", "turn-4");
		await as(boss, async (ctx) => {
			const { conv } = await mainConv(session, ctx);
			await until(
				withTicks(conv, "read")!.view,
				(raw) => ((raw as ConversationView | null)?.entries ?? []).some((e) => e.kind === "pi.compaction"),
				within("Roam auto-compaction ran while paused", ctx),
			);
		});
	});

	it("gives subagents SUB prompt (no senders), freezes view mid-run, refuses main-only tools, and supports unii_zoom({ name })", async () => {
		const chat = await newProvider("Chat");
		const subStepGate = gate<void>();
		let subName = "";
		let mainCalls = 0;
		let subCalls = 0;
		const subReqs: ChatRequest[] = [];

		chat.onChat(async (req, signal) => {
			if (isCompaction(req)) return replyText("sum");
			const sections = systemSectionsOf(req.messages);
			const isSub = (sections.get("identity") ?? "").includes("You are a subagent of Unii");
			if (isSub) {
				subReqs.push(req);
				subCalls++;
				if (subCalls === 1) {
					return replyTools([
						{
							name: "codemode",
							arguments: {
								code: `try { await tools.pi__subagents__tools__list({}); return "ALLOWED"; } catch (e) { return String(e); }`,
							},
						},
					]);
				}
				await subStepGate.enter(signal);
				return replyText("subagent report body");
			}
			mainCalls++;
			if (mainCalls === 1) return replyText("seed ok");
			if (mainCalls === 2) {
				return replyTools([
					{
						name: "codemode",
						arguments: {
							code: `const spawned = await tools.pi__subagents__tools__spawn({ name: "Scout", task: "Inspect" }); return spawned;`,
						},
					},
				]);
			}
			if (mainCalls === 3) {
				subName = "Scout";
				return replyText("spawned Scout");
			}
			if (mainCalls === 4) return replyText("main updated");
			if (mainCalls === 5) {
				return replyTools([{ name: "unii_zoom", arguments: { name: subName } }]);
			}
			return replyText("read Scout");
		});

		const session = await makeSession(chat.provider, "Subagents");
		await enableMemory(session);
		await sendAndWait(session, "initial fact", "seed ok");
		await waitBuilt(session, 2);

		await sendAndWait(session, "spawn Scout", "spawned Scout");
		await subStepGate.wait(within("subagent reached step 2", context));

		// Advance main memory while Scout is paused between step 1 and step 2.
		await sendAndWait(session, "later main fact", "main updated");
		await waitBuilt(session, 6);
		subStepGate.release();

		// Wait until Scout finishes and its report lands on main, then read Scout's transcript via unii_zoom({ name }).
		await chat.waitChat(
			(req) => userTextOf(req.messages).includes("subagent report body"),
			within("report arrived", context),
		);
		await as(boss, async (ctx) => {
			const { agent, main } = await mainConv(session, ctx);
			await until(
				agent.subagents,
				(list) => list.rows.some((r) => r.name === "Scout" && r.run.kind !== "busy"),
				within("Scout finished", ctx),
			);
			await until(
				agent.conversations,
				(list) => list.rows.find((r) => r.conversation === main)?.run.kind !== "busy",
				within("main idle after Scout report", ctx),
			);
		});

		assert.equal(subReqs.length, 2);
		assert.equal(systemSectionsOf(subReqs[0]!.messages).has("senders"), false, "senders dropped on subagent");
		assert.equal(viewTextOf(subReqs[0]!.messages), viewTextOf(subReqs[1]!.messages), "subagent view frozen mid-run");
		assert.ok(
			JSON.stringify(subReqs[1]!.messages).includes("Only the main agent may use this"),
			"main-only subagent tool refused",
		);

		await sendAndWait(session, "zoom Scout", "read Scout");
		const zoomReq = chat.chats.filter((c) => !isCompaction(c)).at(-1)!;
		assert.ok(
			JSON.stringify(zoomReq.messages).includes("subagent report body"),
			"unii_zoom({ name }) returned Scout's chat",
		);
	});

	it("reads archived and paginated subagent transcripts via unii_zoom({ name, at, page })", async () => {
		const chat = await newProvider("Chat");
		const longReport = `START_SUB_${"q".repeat(CAP + 4_000)}_END_SUB`;
		const continuations: { name: string; at: number; page: number }[] = [];
		let zoomedTail = false;

		chat.onChat((req) => {
			if (isCompaction(req)) return replyText("sum");
			if ((systemSectionsOf(req.messages).get("identity") ?? "").includes("You are a subagent of Unii")) {
				return replyText(longReport);
			}
			const last = req.messages.at(-1);
			if (last?.role === "toolResult") {
				const text =
					typeof last.content === "string"
						? last.content
						: last.content.map((p) => (p.type === "text" ? p.text : "")).join("");
				if (last.toolName === "codemode") return replyText("spawned LongRun");
				const match = /Continue with unii_zoom\((\{[^)]+\})\)/.exec(text);
				if (match !== null) {
					const next = JSON.parse(match[1]!) as { name: string; at: number; page: number };
					continuations.push(next);
					return replyTools([{ name: "unii_zoom", arguments: next }]);
				}
				if (text.includes("_END_SUB")) zoomedTail = true;
				return replyText("paginated ok");
			}
			const text = userTextOf([last!]);
			if (text.includes("start LongRun")) {
				return replyTools([
					{
						name: "codemode",
						arguments: {
							code: `return await tools.pi__subagents__tools__spawn({ name: "LongRun", task: "Write long" });`,
						},
					},
				]);
			}
			if (text.includes("read archived LongRun")) {
				return replyTools([{ name: "unii_zoom", arguments: { name: "LongRun" } }]);
			}
			return replyText("noted report");
		});

		const session = await makeSession(chat.provider, "SubPaginate");
		await enableMemory(session);
		await sendAndWait(session, "start LongRun", "spawned LongRun");

		// Wait for LongRun to finish and main to finish receiving its report, then archive LongRun before zooming.
		await as(boss, async (ctx) => {
			const { agent, main } = await mainConv(session, ctx);
			const row = (
				await until(
					agent.subagents,
					(list) => list.rows.some((r) => r.name === "LongRun" && r.run.kind !== "busy"),
					within("LongRun finished", ctx),
				)
			).rows.find((r) => r.name === "LongRun")!;
			await until(
				agent.conversations,
				(list) => list.rows.find((r) => r.conversation === main)?.run.kind !== "busy",
				within("main idle after LongRun report", ctx),
			);
			await withTicks(agent, "archive")!.archiveAgent({ conversation: row.conversation, archived: true }, ctx);
			await until(
				agent.archivedSubagents,
				(list) => list.rows.some((r) => r.name === "LongRun"),
				within("LongRun archived", ctx),
			);
		});

		await sendAndWait(session, "read archived LongRun", "paginated ok");
		assert.ok(
			continuations.some((c) => c.page >= 1),
			"paginated across multiple chunks of the long message",
		);
		assert.equal(zoomedTail, true, "final continuation page delivered tail");
	});

	it("auto-recovers from HTTP 429 with Retry-After via fault=retrying -> none", async () => {
		const chat = await newProvider("Chat");
		const sum = await newProvider("Sum429");
		let sumHits = 0;
		chat.onChat(() => replyText("ok"));
		sum.onChat(() => {
			if (++sumHits === 1) {
				return replyError(429, { headers: { "retry-after": "0.05" }, errorMessage: "429 rate limited" });
			}
			return replyText("recovered summary");
		});
		const session = await makeSession(chat.provider, "Retry429");
		await enableMemory(session, sum.provider);

		await sendAndWait(session, `rate test ${"r".repeat(NODE + 60)}`, "ok");
		await sum.waitChat((_req, index) => index === 1, within("429 retried", context));
		const status = await waitBuilt(session, 2);
		assert.equal(status.fault, "none");
		assert.ok(sumHits >= 2, "retried automatically after 429");
	});

	it("sets fault=failed on HTTP 401 and recovers via Retry now and via switching summarizer model", async () => {
		const chat = await newProvider("Chat");
		const badSum = await newProvider("BadSum");
		const goodSum = await newProvider("GoodSum");
		let failAuth = true;
		chat.onChat(() => replyText("ok"));
		badSum.onChat(() => (failAuth ? replyError(401, { errorMessage: "401 unauthorized" }) : replyText("retried ok")));
		goodSum.onChat(() => replyText("switched ok"));
		const session = await makeSession(chat.provider, "Recover401");
		await enableMemory(session, badSum.provider);

		await sendAndWait(session, `auth test ${"a".repeat(NODE + 60)}`, "ok");
		await as(boss, async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
			await until(mem.status, (s) => s.fault === "failed", within("failed on 401", ctx));
			// Fix provider and trigger Retry now via setMemory(true).
			failAuth = false;
			await mem.setMemory(
				{ enabled: true, summarizer: { provider: badSum.provider, model: TEST_CHAT_MODEL, thinking: "off" } },
				ctx,
			);
			await until(mem.status, (s) => s.fault === "none" && s.built === s.count, within("retry now recovered", ctx));
		});

		// Now fail again on next message and recover by switching to goodSum.
		failAuth = true;
		await sendAndWait(session, `switch test ${"b".repeat(NODE + 60)}`, "ok");
		await as(boss, async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
			await until(mem.status, (s) => s.fault === "failed", within("failed again on 401", ctx));
			await mem.setMemory(
				{ enabled: true, summarizer: { provider: goodSum.provider, model: TEST_CHAT_MODEL, thinking: "off" } },
				ctx,
			);
			await until(mem.status, (s) => s.fault === "none" && s.built === s.count, within("switched recovered", ctx));
		});
		assert.ok(goodSum.chats.length >= 1, "switched summarizer processed backlog");
	});

	it("wakes a follow-chat summarizer parked in long retry backoff when the chat model switches", async () => {
		const chatA = await newProvider("FollowRetryA");
		const chatB = await newProvider("FollowRetryB");
		chatA.onChat((req) =>
			isCompaction(req)
				? replyError(429, { headers: { "retry-after": "3600" }, errorMessage: "429 retry in an hour" })
				: replyText("ok"),
		);
		chatB.onChat((req) => replyText(isCompaction(req) ? "switched after 429" : "ok"));
		const session = await makeSession(chatA.provider, "FollowRetry");
		await enableMemory(session, null);

		await sendAndWait(session, `follow retry ${"r".repeat(NODE + 60)}`, "ok");
		await as(boss, async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session }), "read")!;
			await until(mem.status, (s) => s.fault === "retrying", within("retrying on 429", ctx));
			const { agent, main } = await mainConv(session, ctx);
			await withTicks(agent, "configure")!.setModel(
				{ conversation: main, model: { provider: chatB.provider, model: TEST_CHAT_MODEL, thinking: "off" } },
				ctx,
			);
			await until(
				mem.status,
				(s) => s.fault === "none" && s.built === s.count,
				within("follow-chat woken from long retry backoff", ctx),
			);
		});
		assert.equal(chatA.chats.filter(isCompaction).length, 1, "did not wait for or retry chatA");
		assert.ok(chatB.chats.some(isCompaction), "new chat provider summarized backlog");
	});

	it("resets a 401-faulted follow-chat summarizer before the new chat model responds", async () => {
		const chatA = await newProvider("Follow401A");
		const chatB = await newProvider("Follow401B");
		const sumGate = gate<void>();
		chatA.onChat((req) =>
			isCompaction(req) ? replyError(401, { errorMessage: "401 unauthorized" }) : replyText("ok"),
		);
		chatB.onChat(async (req, signal) => {
			if (!isCompaction(req)) return replyText("ok");
			await sumGate.enter(signal);
			return replyText("switched after 401");
		});
		const session = await makeSession(chatA.provider, "Follow401");
		await enableMemory(session, null);

		await sendAndWait(session, `follow 401 ${"f".repeat(NODE + 60)}`, "ok");
		await as(boss, async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session }), "read")!;
			await until(mem.status, (s) => s.fault === "failed", within("failed on 401", ctx));
			const { agent, main } = await mainConv(session, ctx);
			await withTicks(agent, "configure")!.setModel(
				{ conversation: main, model: { provider: chatB.provider, model: TEST_CHAT_MODEL, thinking: "off" } },
				ctx,
			);
			await sumGate.wait(within("chatB compaction started", ctx));
			// A natural patient() retry after AGAIN keeps fault="failed" until the request answers; the wake resets it first.
			assert.equal(mem.status.value.fault, "none", "fault cleared on wake while chatB request is still in flight");
			sumGate.release();
			await until(
				mem.status,
				(s) => s.fault === "none" && s.built === s.count,
				within("follow-chat finished on chatB", ctx),
			);
		});
		assert.ok(chatB.chats.some(isCompaction), "chatB summarized backlog");
	});

	it("wakes an unavailable follow-chat summarizer when a chat model is selected", async () => {
		const chatB = await newProvider("FollowUnavailB");
		chatB.onChat((req) => replyText(isCompaction(req) ? "restored summary" : "ok"));
		const session = await makeSession(null, "FollowUnavail");
		await enableMemory(session, null);

		await t.host.root(async (ctx) => {
			const recall = await ctx.get(Recall, { session });
			const kept = await recall.note(
				{
					id: "note-unavail",
					plugin: "vikash.test",
					name: "Note",
					text: `pending note ${"u".repeat(NODE + 60)}`,
					images: [],
					entry: { kind: "vikash.test.note", data: null },
				},
				ctx,
			);
			assert.equal(kept, true);
		}, context);

		await as(boss, async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session }), "read")!;
			await until(mem.status, (s) => s.fault === "unavailable", within("unavailable with no model", ctx));
			const { agent, main } = await mainConv(session, ctx);
			await withTicks(agent, "configure")!.setModel(
				{ conversation: main, model: { provider: chatB.provider, model: TEST_CHAT_MODEL, thinking: "off" } },
				ctx,
			);
			await until(
				mem.status,
				(s) => s.fault === "none" && s.count >= 1 && s.built === s.count,
				within("unavailable follow-chat woken on model select", ctx),
			);
		});
		assert.ok(chatB.chats.some(isCompaction), "newly selected chat provider summarized backlog");
	});
});

describe("restart recovery during pending summary / fault", () => {
	it("resumes summarization cleanly after t.restart() when a 401 fault recovers", async () => {
		const hub = await startProviderHub();
		let t = await testServer(
			{
				plugins: [UNIICHAT, TEST_HTTP_PROVIDER],
				leaveOut: onlyBuiltIns(...UNIICHAT_BUILT_INS),
			},
			context,
		);
		try {
			const boss = await machineOwner(t, context);
			const pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
			const chat = await hub.createProvider(t, { workspace: pi, by: boss, name: "Chat" }, context);
			const sum = await hub.createProvider(t, { workspace: pi, by: boss, name: "Sum" }, context);
			let allow = false;
			chat.onChat(() => replyText("ok"));
			sum.onChat(() => (allow ? replyText("after restart") : replyError(401, { errorMessage: "401 bad" })));

			const session = await makeChatSession(t, pi, boss, chat.provider, "Restart");

			await asPerson(t, boss, async (ctx) => {
				const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
				await mem.setMemory(
					{ enabled: true, summarizer: { provider: sum.provider, model: TEST_CHAT_MODEL, thinking: "off" } },
					ctx,
				);
				const { conv } = await mainConv(session, ctx);
				await withTicks(conv, "send")!.submit(
					{ parts: [`restart ${"x".repeat(NODE + 60)}`], whenBusy: "steer", requestId: uuidv7() },
					ctx,
				);
				await until(mem.status, (s) => s.fault === "failed", within("failed before restart", ctx));
			});

			allow = true;
			t = await t.restart(context);

			await asPerson(t, boss, async (ctx) => {
				const mem = withTicks(await ctx.get(Memory, { session }), "read")!;
				await until(
					mem.status,
					(s) => s.fault === "none" && s.count >= 2 && s.built === s.count,
					within("resumed and built after restart", ctx),
				);
			});
			assert.deepEqual(t.errors, [], "no unexpected server errors");
		} finally {
			await t.close(context);
			await hub.close();
		}
	});
});
