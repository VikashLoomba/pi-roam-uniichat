// On a session's worker: the inbox's tools for the main chat's agent while UniiChat's memory is on, and in the session
// of an item, its run (job.ts).
import {
	arr,
	bool,
	type Context,
	type Ctx,
	contribute,
	defineFacet,
	described,
	forbidden,
	int,
	invalid,
	type JsonValue,
	nul,
	obj,
	opt,
	type PiRoamPrincipal,
	type SessionId,
	str,
	until,
	withCancel,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ModelChoiceOrNull } from "@earendil-works/pi-roam/v1/sessions";
import { chord, defineExtension, type Extension, WorkerBusy, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	HarnessPlugins,
	type OpenHarness,
	SessionHarness,
	SessionSettings,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { Memory } from "../uniichat/contract.ts";
import { ById, Inbox, Item, Job, Shift, ShiftChange } from "./contract.ts";
import { extensions as given, imageAt, putImage, silence, work } from "./job.ts";
import { nightPlugin as plugin } from "./plugin.ts";

const NAMESPACE = {
	name: "night_shift",
	description:
		"Night Shift: an inbox of background tasks and research beside this chat. Items run at night, or at once if asked, each in a session of its own, and bring back a report. Add, list, read, edit, run, stop, retry, archive or delete them, and set when the queue runs.",
	instructions:
		"An item's agent sees this chat's memory and works alone, without asking anyone, so say in its prompt what the user wants and what the report should answer. Its report is saved in this chat's memory without waking you; an urgent one, or one added with `ping`, also comes to you as a message.",
};

type Held = NonNullable<ReturnType<typeof editing>>;
const get = (ctx: Ctx<PiRoamPrincipal>, session: SessionId) => ctx.get(Inbox, { session });
const editing = (held: Awaited<ReturnType<typeof get>>) => withTicks(held, "edit");
/** An answer is JSON by its schema; its optional fields' `undefined` is TypeScript's alone. */
const json = <T extends object>(value: T) => value as T & { [key: string]: JsonValue };

function tools(session: SessionId, opened: (ctx: Context) => Promise<OpenHarness>) {
	const edit = <T>(context: Context, fn: (held: Held, ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> =>
		chord(async (ctx) => {
			const held = editing(await get(ctx, session));
			if (!held) throw forbidden("This session's agent can't change its Night Shift");
			return fn(held, ctx);
		}, context);
	const Files = described(arr(str()), "Paths of image files (PNG, JPEG, GIF, WebP) it should see.");
	const Prompt = described(str(), "What to do or find out, and what the report should answer.");
	const Model = described(
		ModelChoiceOrNull,
		"Provider, model and thinking level to run on. Default (null): this chat's.",
	);
	const Ping = described(bool(), "true: you get a message once it is done. Default: only its report in the memory.");
	const send = async (
		paths: readonly string[] | undefined,
		conversation: Parameters<typeof conversationKey>[0],
		context: Context,
	) => {
		if (paths === undefined) return undefined;
		const open = await opened(context);
		const ids: string[] = [];
		for (const path of paths) {
			const image = await imageAt(open, conversationKey(conversation), path, context, false);
			if (!image) throw invalid("args", `No image at ${path}`);
			ids.push(
				await putImage(
					(piece) => edit(context, (held, ctx) => held.putImage(piece, ctx)),
					image.bytes,
					image.mimeType,
				),
			);
		}
		return ids;
	};
	return [
		defineTool({
			name: "night_shift__list",
			description:
				"The inbox's items, newest first, and when the queue runs next. `held`: it waits for UniiChat's memory to be on. `archived: true` lists the archived ones instead, 50 at a time; `before`: the last id you have.",
			parameters: obj({ archived: opt(bool()), before: opt(str()) }),
			structuredOutputSchema: obj({ items: arr(Item), more: bool(), schedule: Shift }),
			scope: "main",
			replay: "safe",
			execute: async ({ archived, before }, _api, context) =>
				answered(
					json(
						await chord(async (ctx) => {
							const held = await get(ctx, session);
							const page = archived
								? await held.archived(before === undefined ? {} : { before }, ctx)
								: { items: held.items.value, more: false };
							return { ...page, items: page.items.map(json), schedule: json(held.shift.value) };
						}, context),
					),
				),
		}),
		defineTool({
			name: "night_shift__read",
			description: "An item's whole prompt and report.",
			parameters: ById,
			structuredOutputSchema: obj({ item: Item, prompt: str(), report: str() }),
			scope: "main",
			replay: "safe",
			execute: async ({ id }, _api, context) => {
				const { item, prompt, report } = await chord(
					async (ctx) => (await get(ctx, session)).full({ id }, ctx),
					context,
				);
				return answered({ item: json(item), prompt, report });
			},
		}),
		defineTool({
			name: "night_shift__add",
			description:
				"Adds an item to the queue, which runs on its schedule. `run: true` starts it at once. A prompt, images or both. Answers it.",
			parameters: obj({
				prompt: opt(Prompt),
				title: opt(described(str(), "Default: the start of the prompt.")),
				images: opt(Files),
				model: opt(Model),
				ping: opt(Ping),
				run: opt(bool()),
			}),
			structuredOutputSchema: Item,
			scope: "main",
			execute: async ({ images, prompt = "", ...draft }, api, context) => {
				const ids = await send(images, api.conversationId, context);
				return answered(
					json(
						await edit(context, (held, ctx) =>
							held.add({ ...draft, prompt, ...(ids ? { images: ids } : {}) }, ctx),
						),
					),
				);
			},
		}),
		defineTool({
			name: "night_shift__edit",
			description: "Changes the given fields of an item that isn't running. `images` replaces all it had.",
			parameters: obj({
				id: str(),
				prompt: opt(Prompt),
				title: opt(str()),
				images: opt(Files),
				model: opt(Model),
				ping: opt(Ping),
			}),
			structuredOutputSchema: Item,
			scope: "main",
			execute: async ({ images, ...change }, api, context) => {
				const ids = await send(images, api.conversationId, context);
				return answered(
					json(
						await edit(context, (held, ctx) => held.change({ ...change, ...(ids ? { images: ids } : {}) }, ctx)),
					),
				);
			},
		}),
		defineTool({
			name: "night_shift__run",
			description:
				"Starts an item now; one that ended runs again from the start (retry). Without `id`, starts all that are queued. Answers how many started.",
			parameters: obj({ id: opt(str()) }),
			structuredOutputSchema: obj({ started: int() }),
			scope: "main",
			execute: async (args, _api, context) => answered(await edit(context, (held, ctx) => held.run(args, ctx))),
		}),
		defineTool({
			name: "night_shift__stop",
			description: "Stops a running item and all its subagents.",
			parameters: ById,
			structuredOutputSchema: nul(),
			scope: "main",
			execute: async (args, _api, context) => answered(await edit(context, (held, ctx) => held.stop(args, ctx))),
		}),
		defineTool({
			name: "night_shift__archive",
			description: "Archives an item (`archived: true`) or brings it back. It changes nothing else.",
			parameters: obj({ id: str(), archived: bool() }),
			structuredOutputSchema: Item,
			scope: "main",
			execute: async (args, _api, context) =>
				answered(json(await edit(context, (held, ctx) => held.setArchived(args, ctx)))),
		}),
		defineTool({
			name: "night_shift__delete",
			description: "Deletes an item and its report from the inbox for good, stopping it first if it runs.",
			parameters: ById,
			structuredOutputSchema: nul(),
			scope: "main",
			execute: async (args, _api, context) => answered(await edit(context, (held, ctx) => held.remove(args, ctx))),
		}),
		defineTool({
			name: "night_shift__schedule",
			description:
				'Sets when the queue runs, for the whole inbox: `{ schedule: { every: "weekdays", time: "02:00" } }`, `zone`, or `on: false` to run items by hand only.',
			parameters: ShiftChange,
			structuredOutputSchema: Shift,
			scope: "main",
			execute: async (args, _api, context) =>
				answered(json(await edit(context, (held, ctx) => held.setShift(args, ctx)))),
		}),
	];
}

/** Persisted marker on a Night Shift work session: lets a restored session silence itself even after retry or delete. */
const Worked = plugin.document("worked", {
	schema: obj({ worked: bool() }),
	version: 1,
	persist: true,
	initial: () => ({ worked: false }),
	checkpointWhen: () => true,
});

export default defineFacet((host) => {
	contribute(host, plugin.id("agent"), (self) => {
		// Read once: a worker serves one session.
		const runtime = self.registry(WorkerRuntime);
		const harness = self.registry(SessionHarness);
		const extensions = self.writable<readonly Extension[]>([]);
		self.contribute(HarnessPlugins, extensions);
		const opened = async (ctx: Context) => (await until(harness, (open) => open !== undefined, ctx))!;
		// Without UniiChat this never comes, and the agent has no inbox.
		self.onLive(async (ctx) => {
			const { session } = runtime.value;
			const memory = withTicks(await ctx.get(Memory, { session }), "read");
			if (!memory) return;
			const toolsExt = defineExtension({
				name: plugin.id("tools"),
				namespace: NAMESPACE,
				tools: tools(session, opened),
			});
			let on = false;
			let status = memory.status.value;
			for (;;) {
				const enabled = status.enabled;
				if (enabled !== on) {
					extensions.set(enabled ? [toolsExt] : []);
					if (enabled) {
						// Scope the one-shot `letGo` hold to this call so the worker doesn't keep `Inbox` subscribed forever.
						await runtime.value.host.root(
							async (callCtx) => void (await editing(await get(callCtx, session))?.letGo({}, callCtx)),
							ctx,
						);
					}
					on = enabled;
				}
				status = await until(memory.status, (now) => now.enabled !== on, ctx);
			}
		});
	});
	contribute(host, plugin.id("work"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const harness = self.registry(SessionHarness);
		const settings = self.registry(SessionSettings);
		const worked = self.document(Worked);
		const extensions = self.writable<readonly Extension[]>([]);
		const busy = self.writable(0);
		self.contribute(HarnessPlugins, extensions);
		self.contribute(WorkerBusy, busy);
		self.onLive(async (ctx) => {
			const job = await ctx.get(Job, { session: runtime.value.session });
			let now = job.job.value;
			if (now === null) {
				if (worked.value.worked) {
					// Orphaned old work session restored after its item was retried or deleted: silence any frozen work.
					const open = (await until(harness, (value) => value !== undefined, ctx))!;
					busy.set(1);
					try {
						await silence({ images: runtime.value.images, settings }, open, ctx);
					} catch (error) {
						if (!ctx.abortSignal?.aborted && !open.closing) throw error;
					} finally {
						busy.set(0);
					}
					return;
				}
				// In any other session this is where it stays.
				now = (await until(job.job, (item) => item !== null, ctx))!;
			}
			const open = (await until(harness, (value) => value !== undefined, ctx))!;
			const parts = { images: runtime.value.images, settings };
			busy.set(1);
			try {
				if (now.over) {
					await silence(parts, open, ctx);
					return;
				}
				if (!worked.value.worked) {
					await worked.change((draft) => {
						draft.worked = true;
					}, ctx);
				}
				extensions.set(given(job));
				await open.ready(ctx);
				const run = withCancel(ctx);
				void until(job.job, (item) => item === null || item.over, run.context).then(
					() => run.cancel(),
					() => {},
				);
				try {
					await work(parts, open, job, run.context);
				} finally {
					run.cancel();
				}
			} catch (error) {
				// Stopped, ended, or shutting down / hot-swapping: nothing left to report.
				const ended = job.job.value === null || job.job.value.over;
				if (!ctx.abortSignal?.aborted && !open.closing && !ended) throw error;
			} finally {
				busy.set(0);
			}
		});
	});
});
