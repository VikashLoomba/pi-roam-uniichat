// Shared real-server session helpers for UniiChat's Tier 4 real-worker integration tests (`lifecycle.test.ts` and
// `features.test.ts`). Every async wait requires `within("...", ctx)` and leaves zero leaked clients.
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	idOf,
	type PiRoamPrincipal,
	type SessionId,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { type PagePerson, type TestServer, within } from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import type { Message } from "@earendil-works/pi-roam/v1/worker";
import { TEST_CHAT_MODEL } from "../../../test/provider/contract.ts";
import type { ChatRequest } from "../../../test/provider/controller.ts";
import { isView } from "../context.ts";
import { Memory, type Status } from "../contract.ts";

const COMPACTION_RE = /Compaction:/;

export function isCompaction(req: ChatRequest): boolean {
	return req.messages.some(
		(m) =>
			m.role === "user" &&
			Array.isArray(m.content) &&
			m.content.some((p) => p.type === "text" && COMPACTION_RE.test(p.text)),
	);
}

export function viewTextOf(messages: readonly Message[]): string {
	const view = messages.find(isView);
	if (!view || typeof view.content === "string") return "";
	return view.content.map((p) => (p.type === "text" ? p.text : "")).join("");
}

export function userTextOf(messages: readonly Message[]): string {
	return messages
		.filter((m) => m.role === "user")
		.map((m) =>
			typeof m.content === "string" ? m.content : m.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
		)
		.join("\n");
}

export function systemSectionsOf(messages: readonly Message[]): ReadonlyMap<string, string> {
	const map = new Map<string, string>();
	for (const m of messages) {
		if (m.role !== "system") continue;
		for (const [k, v] of Object.entries(m.sections ?? {})) {
			if (v === null) map.delete(k);
			else map.set(k, v);
		}
	}
	return map;
}

export async function asPerson<T>(
	t: TestServer,
	who: PagePerson,
	fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
): Promise<T> {
	const client = await t.client(who, context);
	try {
		return await client.root(fn, context);
	} finally {
		await client.close(context);
	}
}

export async function makeChatSession(
	t: TestServer,
	pi: WorkspaceId,
	boss: PagePerson,
	provider: ProviderId | null,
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
				input: { model: provider === null ? null : { provider, model: TEST_CHAT_MODEL, thinking: "off" } },
				by: { kind: "person", person: boss.person },
			},
			ctx,
		);
		return sessionOf(made.workspace);
	}, context);
}

export async function mainConv(session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
	const list = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
	const [row] = (await until(list.list, (l) => l.rows.length > 0, within("agent row", ctx))).rows;
	const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
	const main = (await until(agent.main, (k) => k !== null, within("main key", ctx)))!;
	return { agent, main, conv: await ctx.get(AgentConversation, { session, conversation: main }) };
}

export async function sendAndWait(
	t: TestServer,
	who: PagePerson,
	session: SessionId,
	text: string,
	expectReply: string,
): Promise<ConversationView> {
	return asPerson(t, who, async (ctx) => {
		const { agent, main, conv } = await mainConv(session, ctx);
		await withTicks(conv, "send")!.submit({ parts: [text], whenBusy: "steer", requestId: uuidv7() }, ctx);
		const read = withTicks(conv, "read")!;
		const view = await until(
			read.view,
			(raw) => {
				const v = raw as ConversationView | null;
				return (
					v?.entries.some(
						(e) =>
							e.kind === "pi.assistant" &&
							e.model?.[0]?.role === "assistant" &&
							e.model[0].content.some((p) => p.type === "text" && p.text.includes(expectReply)),
					) ?? false
				);
			},
			within(`reply "${expectReply}"`, ctx),
		);
		await until(
			agent.conversations,
			(list) => list.rows.find((r) => r.conversation === main)?.run.kind !== "busy",
			within("main idle after reply", ctx),
		);
		return view as ConversationView;
	});
}

export async function enableMemory(
	t: TestServer,
	who: PagePerson,
	session: SessionId,
	summarizer: ProviderId | null = null,
): Promise<void> {
	await asPerson(t, who, async (ctx) => {
		const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
		await mem.setMemory(
			{
				enabled: true,
				summarizer: summarizer === null ? null : { provider: summarizer, model: TEST_CHAT_MODEL, thinking: "off" },
			},
			ctx,
		);
		await until(mem.status, (s) => s.enabled, within("memory enabled", ctx));
	});
}

export async function waitBuilt(t: TestServer, who: PagePerson, session: SessionId, minCount: number): Promise<Status> {
	return asPerson(t, who, async (ctx) => {
		const mem = withTicks(await ctx.get(Memory, { session }), "read")!;
		return until(mem.status, (s) => s.count >= minCount && s.built === s.count, within(`built >= ${minCount}`, ctx));
	});
}
