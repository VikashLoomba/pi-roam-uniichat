// Focused real-worker clock and delivery integration tests for Routines (`testServer` + stateless `vikash.test-provider`,
// zero source-patching, zero fixed sleeps — only context-aware polling on non-watchable `t.workers()`, monotonic
// forward-only `Date.now` offset restored only after server close):
// - One-time routine fires on time with `<sender kind="plugin" ...>`, records `plugin: [Routines]` in memory, and self-deletes
// - Busy chat `followUp` waits for active run & survives Stop; `steer: true` joins active run on next step
// - Agent `routines__run_now` queues multiple follow-ups after a turn and joins mid-run when `steer: true`
// - Memory-off `held` -> Memory-on `letGo` immediate wake, plus deterministic mid-fire `letGo` race test (Bug A4)
// - Zoom hints on scheduled/`followUp` routine messages vs no hints on `steer: true` mid-run routines
// - Idle session stop (`idleMs: 500`) -> wake on due routine -> stop again, and archived session stays stopped until restored
// - Missed repeating occurrences across `t.restart()` fire once, marked late, advancing `next` past all missed days
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	allow,
	type Context,
	type Ctx,
	constant,
	BACKGROUND_CONTEXT as context,
	createHost,
	defineFacet,
	idOf,
	memoryLinkPair,
	type PiRoamPrincipal,
	Session,
	type SessionId,
	sessionOf,
	sleep,
	ThingsList,
	until,
	uuidv7,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { callerKey, makeWorkspace, Things, WorkerRunners } from "@earendil-works/pi-roam/v1/server";
import {
	AgentConversation,
	AgentKind,
	ROOT_MAIN,
	SessionControl,
	SessionWorkspace,
} from "@earendil-works/pi-roam/v1/sessions";
import {
	owner as machineOwner,
	type PagePerson,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { HARNESS_BUILT_INS, onlyBuiltIns, UNIICHAT_BUILT_INS } from "../../../test/built-ins.ts";
import { TEST_CHAT_MODEL } from "../../../test/provider/contract.ts";
import {
	type ChatRequest,
	gate,
	type ProviderHandle,
	type ProviderHub,
	replyProbabilities,
	replyText,
	replyTools,
	startProviderHub,
	TEST_HTTP_PROVIDER,
} from "../../../test/provider/controller.ts";
import { Memory } from "../../uniichat/contract.ts";
import { NODE } from "../../uniichat/tree.ts";
import { RoutineEntry, Routines } from "../contract.ts";

const UNIICHAT = fileURLToPath(new URL("../../uniichat/", import.meta.url));
const ROUTINES = fileURLToPath(new URL("../", import.meta.url));
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Monotonic forward-only running-offset clock over `Date.now`; always restore AFTER `t.close()`. */
function createClock() {
	const realNow = Date.now;
	let offset = 0;
	Date.now = () => realNow() + offset;
	return {
		advanceTo(target: number) {
			const now = realNow() + offset;
			if (target > now) offset += target - now;
		},
		restore() {
			Date.now = realNow;
		},
	};
}

const atUtc = (ms: number) => new Date(ms).toISOString().slice(0, 16);
const dayUtc = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function isCompaction(req: ChatRequest): boolean {
	return req.messages.some(
		(m) =>
			m.role === "user" &&
			Array.isArray(m.content) &&
			m.content.some((p) => p.type === "text" && /Compaction:/.test(p.text)),
	);
}

function isSubagentReq(req: ChatRequest): boolean {
	return req.messages.some(
		(m) =>
			m.role === "system" &&
			typeof m.sections?.identity === "string" &&
			m.sections.identity.includes("You are a subagent of Unii"),
	);
}

function lastUserText(req: ChatRequest): string {
	const last = req.messages.findLast((m) => m.role === "user");
	if (!last) return "";
	if (typeof last.content === "string") return last.content;
	return last.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
}

function allUserText(req: ChatRequest): string {
	return req.messages
		.filter((m) => m.role === "user")
		.map((m) =>
			typeof m.content === "string"
				? m.content
				: m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n"),
		)
		.join("\n");
}

async function asPerson<T>(t: TestServer, who: PagePerson, fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	const client = await t.client(who, context);
	try {
		return await client.root(fn, context);
	} finally {
		await client.close(context);
	}
}

async function makeSession(
	t: TestServer,
	pi: WorkspaceId,
	boss: PagePerson,
	provider: ProviderHandle["provider"],
	name: string,
): Promise<SessionId> {
	return t.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: pi,
				name,
				input: { model: { provider, model: TEST_CHAT_MODEL, thinking: "off" } },
				by: { kind: "person", person: boss.person },
			},
			ctx,
		);
		return sessionOf(made.workspace);
	}, context);
}

async function setMemory(t: TestServer, boss: PagePerson, session: SessionId, enabled: boolean) {
	await asPerson(t, boss, async (ctx) => {
		const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
		await mem.setMemory({ enabled, summarizer: null }, ctx);
		await until(mem.status, (s) => s.enabled === enabled, within(`memory=${enabled}`, ctx));
	});
}

async function waitIdle(t: TestServer, boss: PagePerson, session: SessionId) {
	await asPerson(t, boss, async (ctx) => {
		const list = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
		const [row] = (await until(list.list, (l) => l.rows.length > 0, within("agent row", ctx))).rows;
		const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
		await until(
			agent.conversations,
			(c) => c.rows.find((r) => r.conversation === ROOT_MAIN)?.run.kind !== "busy",
			within("main idle", ctx),
		);
	});
}

describe("clock delivery, busy queues, agent run_now, held/letGo, and zoom hints", () => {
	let clock: ReturnType<typeof createClock>;
	let hub: ProviderHub;
	let t: TestServer;
	let pi: WorkspaceId;
	let boss: PagePerson;
	const handles: ProviderHandle[] = [];

	before(async () => {
		clock = createClock();
		hub = await startProviderHub();
		t = await testServer(
			{
				plugins: [UNIICHAT, ROUTINES, TEST_HTTP_PROVIDER],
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
			clock?.restore();
			await hub?.close();
		}
	});

	async function newProvider(name: string, classifiers = false): Promise<ProviderHandle> {
		const handle = await hub.createProvider(t, { workspace: pi, by: boss, name, classifiers }, context);
		handles.push(handle);
		return handle;
	}

	it("fires a one-time routine on time as plugin: [Routines], records it in UniiChat memory, and deletes itself", async () => {
		const chat = await newProvider("OnceChat");
		chat.onChat((req) => (isCompaction(req) ? replyText("summary") : replyText("Hello back.")));
		const session = await makeSession(t, pi, boss, chat.provider, "Once");
		await setMemory(t, boss, session, true);

		await asPerson(t, boss, async (ctx) => {
			const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
			const once = await routines.create(
				{ name: "Once", prompt: "Say hello.", schedule: { at: atUtc(Date.now() + 2 * HOUR) }, zone: "UTC" },
				ctx,
			);
			await routines.setPaused({ id: once.id, paused: true }, ctx);
			// Advance within the same local minute so delivery is on-time (no "delivered late at").
			clock.advanceTo(once.next + 1_000);
			await routines.setPaused({ id: once.id, paused: false }, ctx);

			await until(routines.routines, (rows) => rows.length === 0, within("once self-deleted", ctx));
			const req = await chat.waitChat((r) => !isCompaction(r), within("once prompt reached model", ctx));
			assert.match(
				lastUserText(req),
				/^<sender kind="plugin" plugin="vikash\.uniichat-routines" name="Routines"\/>\n?Routine "Once" \(once, [-\d]+ [\d:]+, UTC\), due [-\d]+ [\d:]+\.\n\nSay hello\.$/,
			);

			const mem = withTicks(await ctx.get(Memory, { session }), "read")!;
			await until(mem.status, (s) => s.count >= 2 && s.built === s.count, within("memory built", ctx));
			const lines = mem.status.value.lines.map((l) => l.text);
			assert.ok(
				lines.some((l) => l.startsWith('plugin: [Routines] Routine "Once"')),
				JSON.stringify(lines),
			);
			assert.ok(!lines.some((l) => l.startsWith("user:")), "routine is not recorded as a user message");
		});
	});

	it("queues a followUp routine behind a busy run and preserves it when the run is stopped", async () => {
		const chat = await newProvider("BusyFollowUp");
		const slowGate = gate<void>();
		let turn = 0;
		chat.onChat(async (req, signal) => {
			if (isCompaction(req)) return replyText("summary");
			if (lastUserText(req).includes("SLOW")) {
				await slowGate.enter(signal);
				return replyText("Slow done");
			}
			return replyText(`reply-${++turn}`);
		});
		const session = await makeSession(t, pi, boss, chat.provider, "BusyFollowUp");
		await setMemory(t, boss, session, true);

		await asPerson(t, boss, async (ctx) => {
			const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
			const feed = withTicks(
				await ctx.get(AgentConversation, { session, conversation: ROOT_MAIN }),
				"read",
				"send",
				"stop",
			)!;
			const once = await routines.create(
				{ name: "Brief", prompt: "Write the brief.", schedule: { at: atUtc(Date.now() + 2 * HOUR) }, zone: "UTC" },
				ctx,
			);
			await routines.setPaused({ id: once.id, paused: true }, ctx);

			await feed.submit({ parts: ["SLOW task"], whenBusy: "steer", requestId: uuidv7() }, ctx);
			await slowGate.wait(within("slow turn active", ctx));

			clock.advanceTo(once.next + 1_000);
			await routines.setPaused({ id: once.id, paused: false }, ctx);
			await until(routines.routines, (rows) => rows.length === 0, within("routine submitted while busy", ctx));
			assert.equal(chat.chats.filter((c) => !isCompaction(c)).length, 1, "active run is not interrupted");

			// Stop the busy run; the queued plugin routine survives abort (`onAbort: "keep"`) and runs when chat resumes.
			await feed.abort(ctx);
			slowGate.release();
			await feed.submit({ parts: ["Resume chat."], whenBusy: "steer", requestId: uuidv7() }, ctx);
			const afterStop = await chat.waitChat(
				(r) => !isCompaction(r) && allUserText(r).includes("Write the brief."),
				within("queued routine ran after Stop", ctx),
			);
			assert.match(allUserText(afterStop), /Write the brief\./);
		});
		await waitIdle(t, boss, session);
	});

	it("delivers agent routines__run_now twice as follow-ups after the turn, and joins mid-run when steer is true", async () => {
		const chat = await newProvider("AgentRunNow");
		let step = 0;
		let followId = "";
		let steerId = "";
		chat.onChat((req) => {
			if (isCompaction(req)) return replyText("summary");
			const last = req.messages.at(-1);
			if (last?.role === "toolResult") return replyText(`tool-done-${++step}`);
			const text = lastUserText(req);
			if (text.includes("RUN_TWICE")) {
				return replyTools([
					{
						name: "codemode",
						arguments: {
							code: `await tools.routines__run_now({ id: ${JSON.stringify(followId)} }); await tools.routines__run_now({ id: ${JSON.stringify(followId)} }); return "twice";`,
						},
					},
				]);
			}
			if (text.includes("RUN_STEER")) {
				return replyTools([
					{
						name: "codemode",
						arguments: { code: `return await tools.routines__run_now({ id: ${JSON.stringify(steerId)} });` },
					},
				]);
			}
			return replyText(`ok-${++step}`);
		});
		const session = await makeSession(t, pi, boss, chat.provider, "AgentRunNow");
		await setMemory(t, boss, session, true);

		await asPerson(t, boss, async (ctx) => {
			const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
			const feed = withTicks(
				await ctx.get(AgentConversation, { session, conversation: ROOT_MAIN }),
				"read",
				"send",
			)!;
			const futureFrom = dayUtc(Date.now() + 2 * DAY);
			followId = (
				await routines.create(
					{
						name: "Tea",
						prompt: "Tea time.",
						schedule: { every: "days", time: "16:00", from: futureFrom },
						zone: "UTC",
					},
					ctx,
				)
			).id;
			steerId = (
				await routines.create(
					{
						name: "Urgent",
						prompt: "Join now.",
						schedule: { every: "days", time: "17:00", from: futureFrom },
						zone: "UTC",
						steer: true,
					},
					ctx,
				)
			).id;

			await feed.submit({ parts: ["RUN_TWICE"], whenBusy: "steer", requestId: uuidv7() }, ctx);
			await until(
				feed.view,
				(view) =>
					((view as { entries?: { kind: string }[] } | null)?.entries ?? []).filter(
						(e) => e.kind === RoutineEntry.kind,
					).length === 2,
				within("both follow-up run_now entries written", ctx),
			);
		});
		await waitIdle(t, boss, session);

		// Now trigger steer routine from inside a tool call: the very next model request in that same run carries it!
		const beforeSteer = chat.chats.filter((c) => !isCompaction(c)).length;
		await asPerson(t, boss, async (ctx) => {
			const feed = withTicks(await ctx.get(AgentConversation, { session, conversation: ROOT_MAIN }), "send")!;
			await feed.submit({ parts: ["RUN_STEER"], whenBusy: "steer", requestId: uuidv7() }, ctx);
		});
		const joined = await chat.waitChat(
			(r) => !isCompaction(r) && JSON.stringify(r.messages).includes("Join now."),
			within("steered routine joined active run", context),
		);
		await waitIdle(t, boss, session);
		const afterSteer = chat.chats.filter((c) => !isCompaction(c));
		// Exactly 2 chat requests for the RUN_STEER turn (tool call + final answer carrying steered prompt), no separate run.
		assert.equal(afterSteer.length, beforeSteer + 2, "steer joined existing run without starting a new one");
		assert.ok(JSON.stringify(joined.messages).includes("Join now."));
	});

	it("holds a due routine while memory is off and fires immediately once memory is enabled via letGo", async () => {
		const chat = await newProvider("HeldChat");
		chat.onChat((req) => (isCompaction(req) ? replyText("sum") : replyText("Resumed.")));
		const session = await makeSession(t, pi, boss, chat.provider, "Held");
		await setMemory(t, boss, session, true);

		await asPerson(t, boss, async (ctx) => {
			const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
			const once = await routines.create(
				{ name: "Wait", prompt: "Check status.", schedule: { at: atUtc(Date.now() + 2 * HOUR) }, zone: "UTC" },
				ctx,
			);
			await routines.setPaused({ id: once.id, paused: true }, ctx);
			await setMemory(t, boss, session, false);

			clock.advanceTo(once.next + 1_000);
			await routines.setPaused({ id: once.id, paused: false }, ctx);
			await until(routines.routines, ([row]) => row?.state === "held", within("routine held", ctx));
			assert.equal(chat.chats.length, 0, "nothing sent while memory is off");

			await setMemory(t, boss, session, true);
			await until(routines.routines, (rows) => rows.length === 0, within("letGo fired held routine", ctx));
			const req = await chat.waitChat((r) => !isCompaction(r), within("released prompt reached model", ctx));
			assert.match(lastUserText(req), /Check status\./);
		});
		await waitIdle(t, boss, session);
	});

	it("injects classifier zoom hints for scheduled routines, and skips hints for steer routines joining a run", async () => {
		const chat = await newProvider("HintsRoutine", true);
		const stepGate = gate<void>();
		let steerId = "";
		chat.onChat(async (req, signal) => {
			if (isCompaction(req)) return replyText("user: deployment checklist summary");
			const last = req.messages.at(-1);
			if (last?.role === "toolResult") return replyText("Steer tool finished.");
			const text = lastUserText(req);
			if (text.includes("START_STEER")) {
				await stepGate.enter(signal);
				return replyTools([
					{
						name: "codemode",
						arguments: { code: `return await tools.routines__run_now({ id: ${JSON.stringify(steerId)} });` },
					},
				]);
			}
			return replyText("Handled.");
		});
		chat.onClassify(({ questions }) =>
			replyProbabilities(
				Object.fromEntries(
					Object.keys(questions).map((k) => [k, k === "has_relevant_memory" ? 0.92 : k === "m_0" ? 0.94 : 0.05]),
				),
			),
		);
		const session = await makeSession(t, pi, boss, chat.provider, "Hints");
		await setMemory(t, boss, session, true);

		// Seed a long message (> NODE bytes) so line 0+1 qualifies for zoom hints.
		await asPerson(t, boss, async (ctx) => {
			const feed = withTicks(await ctx.get(AgentConversation, { session, conversation: ROOT_MAIN }), "send")!;
			await feed.submit(
				{ parts: [`deploy checklist ${"d".repeat(NODE + 60)}`], whenBusy: "steer", requestId: uuidv7() },
				ctx,
			);
			const mem = withTicks(await ctx.get(Memory, { session }), "read")!;
			await until(mem.status, (s) => s.count >= 2 && s.built === s.count, within("seed built", ctx));
		});
		await waitIdle(t, boss, session);

		// 1) Scheduled routine -> receives zoom hints from classifier.
		await asPerson(t, boss, async (ctx) => {
			const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
			const once = await routines.create(
				{
					name: "DeployCheck",
					prompt: "Review the deploy checklist.",
					schedule: { at: atUtc(Date.now() + 2 * HOUR) },
					zone: "UTC",
				},
				ctx,
			);
			await routines.setPaused({ id: once.id, paused: true }, ctx);
			clock.advanceTo(once.next + 1_000);
			await routines.setPaused({ id: once.id, paused: false }, ctx);
			const req = await chat.waitChat(
				(r) => !isCompaction(r) && allUserText(r).includes("Review the deploy checklist."),
				within("scheduled routine reached model", ctx),
			);
			assert.ok(allUserText(req).includes("Zoom hints, picked by a classifier"), "zoom hints injected for routine");
			assert.ok(allUserText(req).includes("0+1|user: deployment checklist summary"), "scored line included");
		});
		await waitIdle(t, boss, session);

		// 2) Steer routine joining an active run -> receives NO zoom hints.
		await asPerson(t, boss, async (ctx) => {
			const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
			steerId = (
				await routines.create(
					{
						name: "SteerNoHints",
						prompt: "Quick mid-run steer.",
						schedule: { every: "days", time: "12:00", from: dayUtc(Date.now() + 2 * DAY) },
						zone: "UTC",
						steer: true,
					},
					ctx,
				)
			).id;
			const feed = withTicks(await ctx.get(AgentConversation, { session, conversation: ROOT_MAIN }), "send")!;
			await feed.submit({ parts: ["START_STEER"], whenBusy: "steer", requestId: uuidv7() }, ctx);
		});
		await stepGate.wait(within("START_STEER active", context));
		const clsBeforeSteer = chat.classifications.length;
		stepGate.release();
		const steeredReq = await chat.waitChat(
			(r) => !isCompaction(r) && JSON.stringify(r.messages).includes("Quick mid-run steer."),
			within("steer prompt reached model", context),
		);
		await waitIdle(t, boss, session);
		assert.equal(chat.classifications.length, clsBeforeSteer, "steer routine triggers no classifier call");
		assert.ok(!lastUserText(steeredReq).includes("Zoom hints"), "steer routine gets no zoom hints");
	});

	it("keeps routines__* tools scoped to main (subagents cannot invoke routines__list)", async () => {
		const chat = await newProvider("SubScope");
		let subResult = "";
		chat.onChat((req) => {
			if (isCompaction(req)) return replyText("sum");
			const last = req.messages.at(-1);
			if (isSubagentReq(req)) {
				if (last?.role === "toolResult") {
					subResult =
						typeof last.content === "string"
							? last.content
							: last.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
					return replyText("Sub finished.");
				}
				return replyTools([
					{
						name: "codemode",
						arguments: {
							code: `try { await tools.routines__list({}); return "LEAKED"; } catch (e) { return "BLOCKED:" + e; }`,
						},
					},
				]);
			}
			if (last?.role === "toolResult") return replyText("Spawned Helper.");
			if (lastUserText(req).includes("SPAWN_CHECK")) {
				return replyTools([
					{
						name: "codemode",
						arguments: {
							code: `return await tools.pi__subagents__tools__spawn({ name: "Helper", task: "Try routines" });`,
						},
					},
				]);
			}
			return replyText("Ack.");
		});
		const session = await makeSession(t, pi, boss, chat.provider, "SubScope");
		await setMemory(t, boss, session, true);

		await asPerson(t, boss, async (ctx) => {
			const feed = withTicks(await ctx.get(AgentConversation, { session, conversation: ROOT_MAIN }), "send")!;
			await feed.submit({ parts: ["SPAWN_CHECK"], whenBusy: "steer", requestId: uuidv7() }, ctx);
			const list = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
			const [row] = (await until(list.list, (l) => l.rows.length > 0, within("agent row", ctx))).rows;
			const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
			await until(
				agent.subagents,
				(s) => s.rows.some((r) => r.name === "Helper" && r.run.kind !== "busy"),
				within("Helper finished", ctx),
			);
			await until(
				agent.conversations,
				(c) => c.rows.every((r) => r.run.kind !== "busy"),
				within("all idle after report", ctx),
			);
		});

		assert.ok(subResult.includes("BLOCKED:"), `expected subagent refusal, got: ${subResult}`);
		assert.ok(!subResult.includes("LEAKED"), "routines__list leaked to subagent");
	});
});

describe("clock letGo race (Bug A4)", () => {
	it("retries send instead of stranding a routine in held when letGo arrives while fire() is mid-send", async () => {
		const clock = createClock();
		let workerHost: ReturnType<typeof createHost<PiRoamPrincipal>> | undefined;
		let targetSession: SessionId | undefined;
		const runnerFacet = defineFacet((_host, self) => {
			self.contribute(WorkerRunners, {
				start: async (address, ctx) => {
					if (!workerHost || address.params.session !== targetSession) {
						throw new Error(`unexpected session ${address.params.session}`);
					}
					const [up, down] = memoryLinkPair();
					workerHost.accept(up, { principal: { kind: "server" }, trusted: true }, ctx);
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
		const t = await testServer(
			{
				plugins: [UNIICHAT, ROUTINES, TEST_MODEL_PROVIDER],
				facets: [{ name: "test.gated-runner", facet: runnerFacet }],
				leaveOut: onlyBuiltIns(...HARNESS_BUILT_INS),
			},
			context,
		);
		try {
			const boss = await machineOwner(t, context);
			const pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
			const session = await t.host.root(async (ctx) => {
				const things = await ctx.get(Things, {});
				const made = await makeWorkspace(
					things,
					SessionWorkspace,
					{ workspace: pi, name: "Race", input: {}, by: { kind: "person", person: boss.person } },
					ctx,
				);
				return sessionOf(made.workspace);
			}, context);
			targetSession = session;

			// Minimal worker host serving gated `Memory` and `SessionControl` so we deterministically pause `fire()`
			// inside `send()` right before it returns `enabled: false` and land `Routines.letGo()` during that window.
			const sendGate = gate<void>();
			let mode: "create" | "off-gated" | "on" = "create";
			let delivered = 0;

			workerHost = createHost<PiRoamPrincipal>({
				address: Session({ session }),
				principal: { kind: "worker", session },
				principalKey: callerKey,
				onError: () => {},
			});
			await workerHost.load(
				[
					{
						name: "test.gated-worker",
						facet: defineFacet((host) => {
							host.serve(
								Memory,
								(_params, _principal, _admitted, self) => {
									const state = self.writable({
										enabled: false,
										conversation: null as typeof ROOT_MAIN | null,
										summarizer: null,
										count: 0,
										built: 0,
										bytes: 0,
										calls: 0,
										busy: false,
										fault: "none" as const,
										lines: [] as { id: number; n: number; text: string }[],
									});
									self.open(
										async (ctx) => {
											let on: boolean;
											if (mode === "off-gated") {
												await sendGate.enter(ctx.abortSignal);
												on = false;
											} else {
												on = mode === "create" || mode === "on";
											}
											state.set({ ...state.value, enabled: on, conversation: on ? ROOT_MAIN : null });
											return on;
										},
										() => {},
									);
									return {
										status: () => self.derive([state], ([s]) => s),
										zoom: async () => ({ lines: [] }),
										setMemory: async () => null,
									};
								},
								{ admit: () => constant(allow({ granted: ["read", "configure"] })) },
							);
							host.serve(
								SessionControl,
								() => ({
									send: async () => {
										delivered++;
										return null;
									},
									answer: async () => ({ state: "idle" as const, answers: [] }),
									stop: async () => ({ stopped: false }),
								}),
								{ admit: () => constant(allow({})) },
							);
						}),
					},
				],
				context,
			);

			await asPerson(t, boss, async (ctx) => {
				const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
				const once = await routines.create(
					{ name: "Race", prompt: "Don't strand me.", schedule: { at: atUtc(Date.now() + HOUR) }, zone: "UTC" },
					ctx,
				);
				await routines.setPaused({ id: once.id, paused: true }, ctx);

				// Next `Memory` read (inside `clock`'s `send()`) will block at `sendGate` and return `enabled: false`.
				mode = "off-gated";
				clock.advanceTo(once.next + 1_000);
				await routines.setPaused({ id: once.id, paused: false }, ctx);
				await sendGate.wait(within("fire() entered send()", ctx));

				// Memory turns ON and `letGo()` lands while `fire()` is still blocked in `send()`.
				mode = "on";
				await routines.letGo({}, ctx);
				sendGate.release();

				// Wait for EITHER completion (deleted) OR buggy stranding (`held`) so a reverted A4 fails immediately.
				const settled = await until(
					routines.routines,
					(rows) => rows.length === 0 || rows[0]?.state === "held",
					within("clock settled after mid-fire letGo", ctx),
				);
				assert.equal(settled.length, 0, "Bug A4: routine must retry and fire instead of stranding in held state");
				assert.equal(delivered, 1, "routine delivered exactly once");
			});
			assert.deepEqual(t.errors, [], "no unexpected server errors");
		} finally {
			await workerHost?.close(context);
			await t.close(context);
			clock.restore();
		}
	});
});

describe("idle worker stop/wake, archived sessions, and restart recovery", () => {
	async function eventually(probe: () => Promise<boolean>, ctx: Context) {
		for (;;) {
			if (await probe()) return;
			await sleep(25, ctx);
		}
	}

	it("stops an idle session, wakes it for a due routine, stops again, and waits out an archived session until restored", async () => {
		const clock = createClock();
		const hub = await startProviderHub();
		const t = await testServer(
			{
				plugins: [UNIICHAT, ROUTINES, TEST_HTTP_PROVIDER],
				leaveOut: onlyBuiltIns(...UNIICHAT_BUILT_INS),
				idleMs: 500,
			},
			context,
		);
		try {
			const boss = await machineOwner(t, context);
			const pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
			const chat = await hub.createProvider(t, { workspace: pi, by: boss, name: "IdleChat" }, context);
			chat.onChat((req) => (isCompaction(req) ? replyText("sum") : replyText("Awake.")));
			const session = await makeSession(t, pi, boss, chat.provider, "Idle");
			await setMemory(t, boss, session, true);

			// Create a paused one-time routine, wait until the idle worker exits, then trigger it cold.
			const r1 = await asPerson(t, boss, async (ctx) => {
				const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
				const once = await routines.create(
					{ name: "Wake", prompt: "Wake up.", schedule: { at: atUtc(Date.now() + HOUR) }, zone: "UTC" },
					ctx,
				);
				await routines.setPaused({ id: once.id, paused: true }, ctx);
				return once;
			});
			await eventually(
				async () => (await t.workers(context))[session] === undefined,
				within("worker stopped while idle", context),
			);

			clock.advanceTo(r1.next + 1_000);
			await asPerson(t, boss, async (ctx) => {
				const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
				await routines.setPaused({ id: r1.id, paused: false }, ctx);
			});
			await chat.waitChat(
				(r) => !isCompaction(r) && lastUserText(r).includes("Wake up."),
				within("woken cold", context),
			);
			await eventually(
				async () => (await t.workers(context))[session] === undefined,
				within("worker stopped again after routine", context),
			);

			// Create a second paused routine, archive the session, trigger while archived -> held without starting worker.
			const r2 = await asPerson(t, boss, async (ctx) => {
				const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
				const once = await routines.create(
					{ name: "Archived", prompt: "After restore.", schedule: { at: atUtc(Date.now() + HOUR) }, zone: "UTC" },
					ctx,
				);
				await routines.setPaused({ id: once.id, paused: true }, ctx);
				return once;
			});
			await asPerson(t, boss, async (ctx) => {
				const ws = withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!;
				await ws.archiveWorkspace({ workspace: session, archived: true }, ctx);
			});
			await eventually(
				async () => (await t.workers(context))[session] === undefined,
				within("archived worker stopped", context),
			);

			clock.advanceTo(r2.next + 120_000);
			// Unpause as server while archived -> clock wakes, sees archived, holds without starting worker.
			await t.host.root(async (ctx) => {
				const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
				await routines.setPaused({ id: r2.id, paused: false }, ctx);
				await until(routines.routines, ([row]) => row?.state === "held", within("archived routine held", ctx));
			}, context);
			assert.equal((await t.workers(context))[session], undefined, "archived session worker was not woken");

			// Unarchive and open the session -> worker starts, calls letGo, routine fires late and deletes itself.
			await asPerson(t, boss, async (ctx) => {
				const ws = withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!;
				await ws.archiveWorkspace({ workspace: session, archived: false }, ctx);
				await ctx.get(Memory, { session });
				const routines = await ctx.get(Routines, { session });
				await until(routines.routines, (rows) => rows.length === 0, within("restored routine fired", ctx));
			});
			const afterRestore = await chat.waitChat(
				(r) => !isCompaction(r) && lastUserText(r).includes("After restore."),
				within("restored prompt reached model", context),
			);
			assert.match(lastUserText(afterRestore), /delivered late at/);
			assert.deepEqual(t.errors, [], "no unexpected server errors");
		} finally {
			await t.close(context);
			clock.restore();
			await hub.close();
		}
	});

	it("fires a daily routine once, marked late, after Roam restarts 3 days past due, advancing to day 4", async () => {
		const clock = createClock();
		const hub = await startProviderHub();
		let t = await testServer(
			{
				plugins: [UNIICHAT, ROUTINES, TEST_HTTP_PROVIDER],
				leaveOut: onlyBuiltIns(...UNIICHAT_BUILT_INS),
			},
			context,
		);
		try {
			const boss = await machineOwner(t, context);
			const pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
			const chat = await hub.createProvider(t, { workspace: pi, by: boss, name: "RestartChat" }, context);
			chat.onChat((req) => (isCompaction(req) ? replyText("sum") : replyText("Late brief done.")));
			const session = await makeSession(t, pi, boss, chat.provider, "Restart");
			await setMemory(t, boss, session, true);

			// Schedule ~2h ahead so the pre-restart server clock cannot fire before `t.restart()` regardless of wall time.
			const target = atUtc(Date.now() + 2 * HOUR);
			const daily = await asPerson(t, boss, async (ctx) => {
				const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
				return routines.create(
					{
						name: "Daily",
						prompt: "Daily brief.",
						schedule: { every: "days", time: target.slice(11, 16), from: target.slice(0, 10) },
						zone: "UTC",
					},
					ctx,
				);
			});

			// Advance 3 days + 1 hour past due BEFORE restart (never mid-restart).
			clock.advanceTo(daily.next + 3 * DAY + HOUR);
			t = await t.restart(context);

			await asPerson(t, boss, async (ctx) => {
				const routines = await ctx.get(Routines, { session });
				await until(
					routines.routines,
					([row]) => row?.next === daily.next + 4 * DAY && row.last !== null,
					within("daily advanced to day 4 after restart", ctx),
				);
				const req = await chat.waitChat(
					(r) => !isCompaction(r) && lastUserText(r).includes("Daily brief."),
					within("late daily prompt reached model", ctx),
				);
				assert.match(lastUserText(req), /delivered late at/);
				const feed = withTicks(await ctx.get(AgentConversation, { session, conversation: ROOT_MAIN }), "read")!;
				const fired = (
					(await feed.entries({ order: "ascending", limit: 50 }, ctx)).items as { kind: string }[]
				).filter((e) => e.kind === RoutineEntry.kind);
				assert.equal(fired.length, 1, "missed 3 days delivered exactly once");
			});
			assert.deepEqual(t.errors, [], "no unexpected server errors");
		} finally {
			await t.close(context);
			clock.restore();
			await hub.close();
		}
	});
});
