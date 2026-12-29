// What the clock does with one item: makes its session, sees that it goes on, puts it away, and tells the main chat.
import {
	type Context,
	type Ctx,
	forbidden,
	idOf,
	isChordError,
	type PersonId,
	type PiRoamPrincipal,
	type Reference,
	reportError,
	type SessionId,
	sessionOf,
	ThingsList,
	until,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { makeWorkspace, type ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionControl, SessionStart, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { Memory, type Picture, Recall } from "../uniichat/contract.ts";
import { PingEntry, ReportEntry } from "./contract.ts";
import { NAME, nightPlugin } from "./plugin.ts";
import { failing, pinged, remembered } from "./report.ts";
import type { Store, Work } from "./store.ts";

/** Wait after `failures` in a row, in ms (2, 4, 8… seconds for 8 tries, then a minute). */
export function pause(failures: number): number {
	const k = ((failures - 1) % 8) + 1;
	return k < 8 ? 2 ** k * 1000 : 60_000;
}

type Root = Pick<ServerRuntime["host"], "root">;
type Kept = Reference<typeof Store>;

/** A run under way is looked at this often, and a busy chat asked again. */
const LOOK = 30_000;
const BUSY = 3_000;

/** Whether trying again soon can't help: the session is archived, ended or takes nothing from us. */
const refused = (error: unknown) =>
	isChordError(error, "gone") || isChordError(error, "forbidden") || isChordError(error, "invalid");

/** Whether `session` is there and not archived: reaching for one that is would start its worker for nothing. */
async function live(session: SessionId, root: Ctx<PiRoamPrincipal>): Promise<boolean> {
	const [found] = await (await root.get(Things, {})).archivedOf({ workspaces: [session] }, root);
	return found !== undefined && !found.archived;
}

/** The chat whose memory `session` has; undefined while the memory is off or the session is archived. */
export function chatOf(host: Root, session: SessionId, ctx: Context) {
	return host.root(async (root) => {
		if (!(await live(session, root))) return undefined;
		const read = withTicks(await root.get(Memory, { session }), "read");
		if (!read) throw forbidden("UniiChat's memory can't be read");
		const { enabled, conversation } = read.status.value;
		return enabled && conversation !== null ? conversation : undefined;
	}, ctx);
}

/** Archives `session`, which ends all that runs in it at once, its subagents too. */
export async function archive(session: SessionId, root: Ctx<PiRoamPrincipal>): Promise<void> {
	if (!(await live(session, root))) return;
	const { parent } = (await root.get(Workspace, { workspace: session })).info.value;
	const move = parent && withTicks(await root.get(Workspace, { workspace: parent }), "move");
	if (!move) throw forbidden(`${NAME}: ${session} can't be archived`);
	await move.archiveWorkspace({ workspace: session, archived: true }, root);
}
export const putAway = (host: Root, session: SessionId, ctx: Context): Promise<void> =>
	host.root((root) => archive(session, root), ctx);

/** The model the main chat's agent has, and the machine it works on now. */
async function chosen(session: SessionId, root: Ctx<PiRoamPrincipal>) {
	const { list } = await root.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
	const [row] = (await until(list, (now) => now.rows.length > 0, root)).rows;
	const agent = await root.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
	return { model: agent.model.value, machine: agent.location.value?.machine };
}

/** Makes the session `item` runs in, beside the main chat's: private, in a new folder of its own on the machine the chat works on. */
function make(host: Root, item: Work, by: string | null, ctx: Context): Promise<SessionId> {
	return host.root(async (root) => {
		const things = await root.get(Things, {});
		const { parent } = (await root.get(Workspace, { workspace: item.session })).info.value;
		if (parent === null) throw forbidden(`${NAME}: this chat has no place beside it`);
		const { model, machine } = await chosen(item.session, root);
		const { workspace } = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: parent,
				name: `${NAME}: ${item.title}`,
				input: {
					model: item.model ?? model,
					shared: false,
					// A new folder where the chat works; a chat that works nowhere: on this device.
					location: machine === undefined ? null : { kind: "scratch", machine },
				},
				by: { kind: "person", person: (by as PersonId | null) ?? (await things.owner({}, root)) },
			},
			root,
		);
		return sessionOf(workspace);
	}, ctx);
}

const author = { kind: "plugin", plugin: nightPlugin.name, name: NAME } as const;

/** Wakes the main chat with `text`, once the run it finds has ended. */
function ping(host: Root, item: Work, conversation: NonNullable<Awaited<ReturnType<typeof chatOf>>>, ctx: Context) {
	const { id, title, attempt, session } = item;
	const told = { ...item, urgent: item.urgent ?? undefined };
	const text = item.state === "failed" ? failing(item, item.error) : pinged(told);
	return host.root(
		async (root) =>
			void (await (
				await root.get(SessionControl, { session })
			).send(
				{
					conversation,
					text,
					author,
					entry: { kind: PingEntry.kind, data: { item: id, title, text } },
					requestId: `${id}:${attempt}`,
					whenBusy: "followUp",
				},
				root,
			)),
		ctx,
	);
}

/** Puts the report into the main chat and its memory, silently; false while the chat is busy. */
async function remember(host: Root, store: Kept, item: Work, ctx: Context): Promise<boolean> {
	const { id, title, attempt, session, summary, shown } = item;
	const images: Picture[] = [];
	for (const image of shown) {
		const picture = await store.image({ session, id: image.id }, ctx);
		// No model takes a drawing.
		if (picture.mimeType !== "image/svg+xml") images.push(picture);
	}
	return host.root(
		async (root) =>
			(await root.get(Recall, { session })).note(
				{
					id: `${id}:${attempt}`,
					plugin: nightPlugin.name,
					name: NAME,
					text: remembered({ ...item, urgent: item.urgent ?? undefined }),
					images,
					entry: { kind: ReportEntry.kind, data: { item: id, title, summary } },
				},
				root,
			),
		ctx,
	);
}

/** One look at `item`, which the clock took: whatever it needs next. The clock moves its `wakeAt` on meanwhile. */
export async function attend(host: Root, store: Kept, item: Work, ctx: Context): Promise<void> {
	const { id, attempt, session } = item;
	const run = { id, attempt };
	const later = (ms: number, failed = false) =>
		store.later({ ...run, was: item.wakeAt, at: Date.now() + ms, failed }, ctx);
	const ended = (end: { state: "failed" | "stopped"; error: string }) => store.end({ ...run, end }, ctx);
	try {
		if (item.state === "running" && item.work === "") {
			if ((await chatOf(host, session, ctx)) === undefined) return void (await store.hold(run, ctx));
			let work: SessionId;
			try {
				work = await make(host, item, await store.by({ session }, ctx), ctx);
			} catch (error) {
				// Such as a model this place doesn't offer: trying again changes nothing.
				if (!refused(error)) throw error;
				return void (await ended({ state: "failed", error: `It couldn't start: ${words(error)}` }));
			}
			if (!(await store.begun({ ...run, work }, ctx))) await putAway(host, work, ctx);
			return;
		}
		if (item.state === "running") {
			const work = item.work as SessionId;
			const there = await host.root(async (root) => {
				if (!(await live(work, root))) return false;
				// Its worker does the rest (worker.ts); one that is down comes up again.
				await root.get(SessionStart, { session: work });
				return true;
			}, ctx);
			if (there) await later(LOOK);
			else await ended({ state: "stopped", error: "Its session was archived or removed" });
			return;
		}
		if (!item.closed) {
			await putAway(host, item.work as SessionId, ctx);
			await store.closed(run, ctx);
		}
		if (item.told) return;
		if (!(await store.still(run, ctx))) return;
		const chat = await chatOf(host, session, ctx);
		if (chat === undefined) return void (await store.hold(run, ctx));
		if (item.state === "done" && !item.remembered) {
			if (!(await store.still(run, ctx))) return;
			if (!(await remember(host, store, item, ctx))) return void (await later(BUSY));
			await store.remembered(run, ctx);
		}
		if (!(await store.still(run, ctx))) return;
		if (item.ping || item.urgent !== null) await ping(host, item, chat, ctx);
		await store.told(run, ctx);
	} catch (error) {
		// The clock itself is stopping: the next one takes it up.
		ctx.abortSignal?.throwIfAborted();
		// Item deleted or superseded by a retry while this look was in flight: no error, no retry.
		if (!(await store.still(run, ctx))) return;
		// Main chat archived or removed between `chatOf` and delivery: hold instead of logging a server error.
		if (refused(error) && item.state !== "running" && (await chatOf(host, session, ctx)) === undefined) {
			await store.hold(run, ctx);
			return;
		}
		reportError(`night shift: ${id} is looked at again`, error, ctx);
		await later(pause(item.tries + 1), true);
	}
}

export const words = (error: unknown) => (error instanceof Error ? error.message : String(error));
