// Shared real-server helpers for Night Shift's Tier 4 real-worker integration tests (`jobs.test.ts`, `recovery.test.ts`).
// Every async wait requires `within("...", ctx)` and leaves zero leaked clients.
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type FolderPath,
	idOf,
	type PiRoamPrincipal,
	type SessionId,
	sessionOf,
	ThingsList,
	until,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { type PagePerson, type TestServer, within } from "@earendil-works/pi-roam/v1/testing";
import { TEST_CHAT_MODEL } from "../../../test/provider/contract.ts";
import type { ChatRequest } from "../../../test/provider/controller.ts";
import { Memory } from "../../uniichat/contract.ts";
import { systemSectionsOf } from "../../uniichat/test/session-helpers.ts";
import { Inbox, type Item } from "../contract.ts";

export const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);
export const PNG_B64 = PNG.toString("base64");
export const SVG_B64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>').toString(
	"base64",
);

export function isJobRequest(req: ChatRequest): boolean {
	return (systemSectionsOf(req.messages).get("night-shift") ?? "").includes("background task from the Night Shift");
}

export function isHelperRequest(req: ChatRequest): boolean {
	return (systemSectionsOf(req.messages).get("night-shift") ?? "").includes("You help with a background task");
}

export function imageCount(req: ChatRequest): number {
	let count = 0;
	for (const message of req.messages) {
		if (typeof message.content === "string") continue;
		for (const part of message.content) {
			if (part.type === "image") count++;
		}
	}
	return count;
}

export function lastToolResultText(req: ChatRequest): string | undefined {
	const last = req.messages.at(-1);
	if (last?.role !== "toolResult") return undefined;
	return typeof last.content === "string"
		? last.content
		: last.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
}

export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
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

export async function mainConv(session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
	const list = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
	const [row] = (await until(list.list, (l) => l.rows.length > 0, within("agent row", ctx))).rows;
	const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
	const main = (await until(agent.main, (k) => k !== null, within("main key", ctx)))!;
	return { agent, main, conv: await ctx.get(AgentConversation, { session, conversation: main }) };
}

export async function makeSession(
	t: TestServer,
	pi: WorkspaceId,
	boss: PagePerson,
	provider: ProviderId,
	name: string,
	folder?: FolderPath,
): Promise<SessionId> {
	return t.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		let location: { kind: "folder"; location: { machine: MachineId; folder: FolderPath } } | undefined;
		if (folder !== undefined) {
			const machine = (await until(
				(
					await ctx.get(OneThing, { kind: ThisDevice.name })
				).thing,
				(id) => id !== "",
				within("ThisDevice", ctx),
			)) as MachineId;
			location = { kind: "folder", location: { machine, folder } };
		}
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: pi,
				name,
				input: {
					model: { provider, model: TEST_CHAT_MODEL, thinking: "off" },
					shared: false,
					...(location === undefined ? {} : { location }),
				},
				by: { kind: "person", person: boss.person },
			},
			ctx,
		);
		return sessionOf(made.workspace);
	}, context);
}

export async function setMemory(
	t: TestServer,
	who: PagePerson,
	session: SessionId,
	enabled: boolean,
	summarizer: ProviderId | null = null,
): Promise<void> {
	await asPerson(t, who, async (ctx) => {
		const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
		await mem.setMemory(
			{
				enabled,
				summarizer: summarizer === null ? null : { provider: summarizer, model: TEST_CHAT_MODEL, thinking: "off" },
			},
			ctx,
		);
		await until(mem.status, (s) => s.enabled === enabled, within(`memory enabled=${enabled}`, ctx));
	});
}

export async function waitItem(
	t: TestServer,
	who: PagePerson,
	session: SessionId,
	id: string,
	pred: (item: Item) => boolean,
	what: string,
): Promise<Item> {
	return asPerson(t, who, async (ctx) => {
		const inbox = await ctx.get(Inbox, { session });
		const rows = await until(
			inbox.items,
			(list) => {
				const found = list.find((r) => r.id === id);
				return found !== undefined && pred(found);
			},
			within(what, ctx),
		);
		return rows.find((r) => r.id === id)!;
	});
}

export async function isArchived(t: TestServer, workspace: SessionId): Promise<boolean | undefined> {
	return t.host.root(
		async (ctx) => (await (await ctx.get(Things, {})).archivedOf({ workspaces: [workspace] }, ctx))[0]?.archived,
		context,
	);
}

export async function entriesOf(t: TestServer, who: PagePerson, session: SessionId) {
	return asPerson(t, who, async (ctx) => {
		const { conv } = await mainConv(session, ctx);
		return (await withTicks(conv, "read")!.entries({ order: "ascending", limit: 100 }, ctx)).items as {
			kind: string;
			data?: unknown;
		}[];
	});
}
