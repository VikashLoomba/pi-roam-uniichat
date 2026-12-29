// The agent's tools for routines, in the main chat while UniiChat's memory is on, and the word to the server that it is.
import {
	arr,
	bool,
	type Context,
	type Ctx,
	contribute,
	defineFacet,
	forbidden,
	type JsonValue,
	nul,
	obj,
	type PiRoamPrincipal,
	reportError,
	type SessionId,
	str,
	until,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { chord, defineExtension, type Extension, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { Memory } from "../uniichat/contract.ts";
import { ById, Change, Draft, Routine, Routines } from "./contract.ts";
import { routinesPlugin as plugin } from "./plugin.ts";

const NAMESPACE = {
	name: "routines",
	description:
		"Routines: scheduled prompts that wake this chat at a set time, once or repeating. Create, list, edit, pause, delete or run them; use it for reminders and anything the user wants done later or regularly.",
	instructions:
		"A routine's prompt comes to you as a message from the Routines plugin, when the chat may have moved on: write it to stand on its own. Times are local to `zone`. If the chat is busy, it waits for the run to end.",
};

async function edit<T>(
	session: SessionId,
	context: Context,
	fn: (held: NonNullable<ReturnType<typeof editing>>, ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
): Promise<T> {
	return chord(async (ctx) => {
		const held = editing(await ctx.get(Routines, { session }));
		if (!held) throw forbidden("This session's agent can't change its routines");
		return fn(held, ctx);
	}, context);
}
const editing = (held: Awaited<ReturnType<typeof get>>) => withTicks(held, "edit");
const get = (ctx: Ctx<PiRoamPrincipal>, session: SessionId) => ctx.get(Routines, { session });
/** A routine is JSON by its schema; its optional fields' `undefined` is TypeScript's alone. */
const json = (routine: Routine) => routine as Routine & { [key: string]: JsonValue };

function tools(session: SessionId) {
	return [
		defineTool({
			name: "routines__list",
			description:
				"This chat's routines, oldest first: what each says, its schedule, state and next time. `held`: it waits for UniiChat's memory to be on. `retrying`: it couldn't be sent and is tried again.",
			parameters: obj({}),
			structuredOutputSchema: obj({ routines: arr(Routine) }),
			scope: "main",
			replay: "safe",
			execute: async (_args, _api, context) =>
				answered({
					routines: await chord(async (ctx) => (await get(ctx, session)).routines.value.map(json), context),
				}),
		}),
		defineTool({
			name: "routines__create",
			description:
				'Creates a routine. `schedule`: `{ at: "2027-01-05T09:00" }` once, or `{ every: "weekdays", time: "09:00" }`, `{ every: "weeks", n: 2, time: "18:30", from: "2027-01-08" }` repeating. Answers it with its next time.',
			parameters: Draft,
			structuredOutputSchema: Routine,
			scope: "main",
			execute: async (draft, _api, context) =>
				answered(json(await edit(session, context, (held, ctx) => held.create(draft, ctx)))),
		}),
		defineTool({
			name: "routines__edit",
			description: "Changes the given fields of a routine. A new `schedule` replaces the old one whole.",
			parameters: Change,
			structuredOutputSchema: Routine,
			scope: "main",
			execute: async (change, _api, context) =>
				answered(json(await edit(session, context, (held, ctx) => held.change(change, ctx)))),
		}),
		defineTool({
			name: "routines__pause",
			description:
				"Pauses a routine (`paused: true`) or resumes it. What a repeating one missed while paused isn't made up for.",
			parameters: obj({ id: str(), paused: bool() }),
			structuredOutputSchema: Routine,
			scope: "main",
			execute: async (args, _api, context) =>
				answered(json(await edit(session, context, (held, ctx) => held.setPaused(args, ctx)))),
		}),
		defineTool({
			name: "routines__delete",
			description: "Deletes a routine for good.",
			parameters: ById,
			structuredOutputSchema: nul(),
			scope: "main",
			execute: async (args, _api, context) =>
				answered(await edit(session, context, (held, ctx) => held.remove(args, ctx))),
		}),
		defineTool({
			name: "routines__run_now",
			description:
				"Fires a routine now, beside its schedule, which stays. Its prompt reaches you as a message once this run ends.",
			parameters: ById,
			structuredOutputSchema: nul(),
			scope: "main",
			execute: async ({ id }, api, context) =>
				answered(await edit(session, context, (held, ctx) => held.runNow({ id, call: String(api.taskId) }, ctx))),
		}),
	];
}

export default defineFacet((host) => {
	contribute(host, plugin.id("agent"), (self) => {
		// Read once: a worker serves one session.
		const runtime = self.registry(WorkerRuntime);
		const extensions = self.writable<readonly Extension[]>([]);
		self.contribute(HarnessPlugins, extensions);
		// Without UniiChat this never comes, and the agent has no routines.
		self.onLive(async (ctx) => {
			const { session, host: workerHost } = runtime.value;
			const memory = withTicks(await ctx.get(Memory, { session }), "read");
			if (!memory) return;
			let on = false;
			for (;;) {
				const { enabled } = memory.status.value;
				if (enabled !== on) {
					on = enabled;
					extensions.set(
						enabled
							? [defineExtension({ name: plugin.id("tools"), namespace: NAMESPACE, tools: tools(session) })]
							: [],
					);
					if (enabled) {
						// Scoped root so the `Routines` hold releases as soon as `letGo` settles.
						await workerHost
							.root(
								async (callCtx) =>
									void (await withTicks(await get(callCtx, session), "edit")?.letGo({}, callCtx)),
								ctx,
							)
							.catch((error: unknown) => {
								if (!ctx.abortSignal?.aborted)
									reportError("routines: could not release held routines", error, ctx);
							});
					}
				}
				await until(memory.status, (status) => status.enabled !== on, ctx);
			}
		});
	});
});
