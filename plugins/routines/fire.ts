// Puts a routine's prompt in front of the chat's agent, as this plugin. Roam starts the session if it is down.
import {
	type Context,
	forbidden,
	type Host,
	isChordError,
	type PiRoamPrincipal,
	type Reference,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { Memory } from "../uniichat/contract.ts";
import { RoutineEntry } from "./contract.ts";
import { routinesPlugin } from "./plugin.ts";
import { local } from "./schedule.ts";
import type { Due } from "./store.ts";

type Root = Pick<Host<PiRoamPrincipal>, "root">;

function status(memory: Reference<typeof Memory>) {
	const read = withTicks(memory, "read");
	if (!read) throw forbidden("UniiChat's memory can't be read");
	return read.status.value;
}

/** Whether `session` exists, is not archived, and has UniiChat's memory on: a routine is for a live UniiChat chat only. */
export function memoryOn(host: Root, session: Due["session"], ctx: Context): Promise<boolean> {
	return host.root(async (root) => {
		// Asked first: reaching for an archived or removed session would start its worker for nothing.
		const [found] = await (await root.get(Things, {})).archivedOf({ workspaces: [session] }, root);
		if (!found || found.archived) return false;
		return status(await root.get(Memory, { session })).enabled;
	}, ctx);
}

/** The line above the prompt: which routine this is, and when it was due. */
export function heading(routine: Due, now: number, byHand: boolean): string {
	const said = `Routine "${routine.name}" (${routine.when}, ${routine.zone})`;
	if (byHand) return `${said}, run by hand.`;
	const due = local(routine.dueAt, routine.zone);
	const sent = local(now, routine.zone);
	return `${said}, due ${due}${sent === due ? "" : `, delivered late at ${sent}`}.`;
}

/**
 * Sends `routine`, `call` naming a run by hand; false when memory is off or the session is archived. The id is the same at each try of the same
 * firing, so a try after a crash or a lost answer adds no second message. A message queued behind a run is kept when
 * that run is stopped.
 */
export function send(host: Root, routine: Due, now: number, call: string | undefined, ctx: Context): Promise<boolean> {
	return host.root(async (root) => {
		const { session, name, prompt, steer } = routine;
		// Asked first: reaching for an archived session would start its worker for nothing.
		const [found] = await (await root.get(Things, {})).archivedOf({ workspaces: [session] }, root);
		if (!found || found.archived) return false;
		const memory = status(await root.get(Memory, { session }));
		if (!memory.enabled || memory.conversation === null) return false;
		const note = heading(routine, now, call !== undefined);
		await (await root.get(SessionControl, { session })).send(
			{
				conversation: memory.conversation,
				text: `${note}\n\n${prompt}`,
				author: { kind: "plugin", plugin: routinesPlugin.name, name: "Routines" },
				entry: { kind: RoutineEntry.kind, data: { name, prompt, note } },
				requestId: `${routine.id}:${call === undefined ? routine.dueAt : `now:${call}`}`,
				whenBusy: steer ? "steer" : "followUp",
			},
			root,
		);
		return true;
	}, ctx);
}

/** Whether trying again soon can't help: the session is archived, ended or takes nothing from us. */
export const refused = (error: unknown) =>
	isChordError(error, "gone") || isChordError(error, "forbidden") || isChordError(error, "invalid");
