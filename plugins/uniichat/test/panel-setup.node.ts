// Node-side setup helpers for UniiChat component tests (`panel.test.tsx`, `app.test.tsx`), run against the case's
// own real server via `caseServer()`.
import {
	BACKGROUND_CONTEXT as context,
	idOf,
	type SessionId,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { ModelId, ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { caseServer, owner, testModelProvider, within } from "@earendil-works/pi-roam/v1/testing";
import { TEST_CHAT_MODEL } from "../../../test/provider/contract.ts";
import {
	type Gate,
	gate,
	type ProviderHandle,
	type ProviderHub,
	replyError,
	replyText,
	startProviderHub,
} from "../../../test/provider/controller.ts";
import { Arrival, Memory } from "../contract.ts";
import { NODE } from "../tree.ts";

const FAUX_1 = "faux-1" as ModelId;
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

type LiveFixture = {
	readonly hub: ProviderHub;
	readonly handles: ProviderHandle[];
	readonly session: SessionId;
	readonly release?: () => void;
	readonly fix?: () => void;
};

const fixtures = new Map<string, LiveFixture>();

/** Creates a built-in `TEST_MODEL_PROVIDER` in `workspace` (owned by machine owner). */
export async function makeFauxProvider(workspace: WorkspaceId, name = "Faux"): Promise<ProviderId> {
	const server = caseServer();
	const boss = await owner(server, context);
	return testModelProvider(server, { workspace, by: boss, name, script: ["ok"] }, context);
}

/** Creates a session in `workspace`, optionally enabling memory and seeding a 2-message merged tree via Arrival. */
export async function makeSession(
	workspace: WorkspaceId,
	options: { readonly enabled?: boolean; readonly seededTree?: boolean; readonly name?: string } = {},
): Promise<SessionId> {
	const server = caseServer();
	const boss = await owner(server, context);
	const provider = await testModelProvider(server, { workspace, by: boss, name: "Faux", script: ["ok"] }, context);
	const session = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace,
				name: options.name ?? "Chat",
				input: { model: { provider, model: FAUX_1, thinking: "off" } },
				by: { kind: "person", person: boss.person },
			},
			ctx,
		);
		return sessionOf(made.workspace);
	}, context);

	if (options.seededTree) {
		await server.host.root(async (ctx) => {
			const arr = await ctx.get(Arrival, { session });
			await arr.bring(
				{
					at: 0,
					messages: [
						{
							text: "user: Hello with picture",
							time: 1_700_000_000_000,
							images: [{ data: PNG_1X1, mimeType: "image/png" }],
							line: "user: Hello with picture",
						},
						{
							text: "assistant: Nice picture",
							time: 1_700_000_001_000,
							images: [],
							line: "assistant: Nice picture",
						},
					],
				},
				ctx,
			);
			await arr.lines({ lines: [{ id: 0, n: 2, text: "Picture exchange summary" }] }, ctx);
			await arr.arrived({ view: [{ id: 0, n: 2 }], seen: [{ id: 0, n: 2 }] }, ctx);
		}, context);
	}

	if (options.enabled) {
		const client = await server.client(boss, context);
		try {
			await client.root(async (ctx) => {
				const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
				await mem.setMemory({ enabled: true, summarizer: null }, ctx);
				await until(mem.status, (s) => s.enabled, within("enabled", ctx));
			}, context);
		} finally {
			await client.close(context);
		}
	}
	return session;
}

/** Starts a session with an active gated turn so the Panel sees it as busy. Call `closeFixture(id)` when done. */
export async function makeBusySession(
	workspace: WorkspaceId,
): Promise<{ readonly id: string; readonly session: SessionId }> {
	const server = caseServer();
	const boss = await owner(server, context);
	const hub = await startProviderHub();
	const turnGate: Gate<void> = gate<void>();
	const chat = await hub.createProvider(server, { workspace, by: boss, name: "BusyChat" }, context);
	chat.onChat(async (_req, signal) => {
		await turnGate.enter(signal);
		return replyText("done");
	});
	const session = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace,
				name: "Busy",
				input: { model: { provider: chat.provider, model: TEST_CHAT_MODEL, thinking: "off" } },
				by: { kind: "person", person: boss.person },
			},
			ctx,
		);
		return sessionOf(made.workspace);
	}, context);

	const client = await server.client(boss, context);
	try {
		await client.root(async (ctx) => {
			const list = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
			const [row] = (await until(list.list, (l) => l.rows.length > 0, within("agent", ctx))).rows;
			const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
			const main = (await until(agent.main, (k) => k !== null, within("main", ctx)))!;
			const conv = withTicks(await ctx.get(AgentConversation, { session, conversation: main }), "send")!;
			await conv.submit({ parts: ["hold busy"], whenBusy: "steer", requestId: uuidv7() }, ctx);
			await turnGate.wait(within("busy turn started", ctx));
		}, context);
	} finally {
		await client.close(context);
	}

	const id = uuidv7();
	fixtures.set(id, { hub, handles: [chat], session, release: () => turnGate.release() });
	return { id, session };
}

/** Starts an enabled session whose summarizer hits HTTP 401 (`fault: "failed"`). Call `fixFixture(id)` then `closeFixture(id)`. */
export async function makeFailedSession(
	workspace: WorkspaceId,
): Promise<{ readonly id: string; readonly session: SessionId }> {
	const server = caseServer();
	const boss = await owner(server, context);
	const hub = await startProviderHub();
	const chat = await hub.createProvider(server, { workspace, by: boss, name: "Chat" }, context);
	const sum = await hub.createProvider(server, { workspace, by: boss, name: "SumFail" }, context);
	let fail = true;
	chat.onChat(() => replyText("ok"));
	sum.onChat(() => (fail ? replyError(401, { errorMessage: "401 bad key" }) : replyText("fixed summary")));

	const session = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace,
				name: "Faulty",
				input: { model: { provider: chat.provider, model: TEST_CHAT_MODEL, thinking: "off" } },
				by: { kind: "person", person: boss.person },
			},
			ctx,
		);
		return sessionOf(made.workspace);
	}, context);

	const client = await server.client(boss, context);
	try {
		await client.root(async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
			await mem.setMemory(
				{ enabled: true, summarizer: { provider: sum.provider, model: TEST_CHAT_MODEL, thinking: "off" } },
				ctx,
			);
			const list = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
			const [row] = (await until(list.list, (l) => l.rows.length > 0, within("agent", ctx))).rows;
			const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
			const main = (await until(agent.main, (k) => k !== null, within("main", ctx)))!;
			const conv = withTicks(await ctx.get(AgentConversation, { session, conversation: main }), "send")!;
			await conv.submit({ parts: [`long ${"x".repeat(NODE + 60)}`], whenBusy: "steer", requestId: uuidv7() }, ctx);
			await until(mem.status, (s) => s.fault === "failed", within("fault=failed", ctx));
		}, context);
	} finally {
		await client.close(context);
	}

	const id = uuidv7();
	fixtures.set(id, {
		hub,
		handles: [chat, sum],
		session,
		fix: () => {
			fail = false;
		},
	});
	return { id, session };
}

/** Releases a busy fixture's turn gate without closing its HTTP hub yet so the turn finishes cleanly. */
export async function releaseFixture(id: string): Promise<void> {
	fixtures.get(id)?.release?.();
}

/** Switches a failed fixture's summarizer to return HTTP 200 so Retry now succeeds. */
export async function fixFixture(id: string): Promise<void> {
	fixtures.get(id)?.fix?.();
}

/** Releases any held gate and shuts down the fixture's local HTTP hub cleanly. */
export async function closeFixture(id: string): Promise<void> {
	const fixture = fixtures.get(id);
	if (!fixture) return;
	fixtures.delete(id);
	fixture.release?.();
	for (const h of fixture.handles) h.dispose();
	await fixture.hub.close();
}

/** Waits until the session's main conversation is no longer busy. */
export async function waitSessionIdle(session: SessionId): Promise<void> {
	const server = caseServer();
	const boss = await owner(server, context);
	const client = await server.client(boss, context);
	try {
		await client.root(async (ctx) => {
			const list = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
			const [row] = (await until(list.list, (l) => l.rows.length > 0, within("agent", ctx))).rows;
			const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
			const main = (await until(agent.main, (k) => k !== null, within("main", ctx)))!;
			await until(
				agent.conversations,
				(c) => c.rows.find((r) => r.conversation === main)?.run.kind !== "busy",
				within("session idle", ctx),
			);
		}, context);
	} finally {
		await client.close(context);
	}
}
