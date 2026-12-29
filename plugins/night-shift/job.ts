// An item's own session, on its worker: puts its task in front of the agent, gives it the main chat's memory to read,
// and sends its last answer back as the report once nothing works there any more.
import {
	AssistantEntry,
	agentTool,
	awaitWithContext,
	type Context,
	int,
	obj,
	type Reference,
	type RegistryValue,
	until,
	uuidv7,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationId, inputDraft } from "@earendil-works/pi-roam/v1/harness";
import { ROOT_MAIN } from "@earendil-works/pi-roam/v1/sessions";
import {
	type Conversation,
	chord,
	defineExtension,
	type Extension,
	fitImages,
	type ImageContent,
	InboxDoc,
	imageLimits,
	LiveDoc,
	type WorkerRuntime,
	type Wrap,
} from "@earendil-works/pi-roam/v1/worker";
import { defineTool, type OpenHarness, type SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { emptyQueue, stopConversation } from "@earendil-works/pi-roam/v1/worker/sessions";
import { type Job, PIECE, type Piece, TaskEntry } from "./contract.ts";
import { NAME, nightPlugin as plugin } from "./plugin.ts";
import { DATE, HELPER, TASK, ZOOM } from "./prompts.ts";
import { decoded, pictures } from "./report.ts";

type Task = Reference<typeof Job>;
/** Roam's tools that ask a person: nobody is there. */
const ASKING = ["ask", "ask-elevation", "request"].map((verb) => agentTool(Workspace.name, verb));

/** What the agents of an item's session have beside Roam's own. */
export function extensions(job: Task): Extension[] {
	const rules = defineExtension({
		name: plugin.id("rules"),
		sections: [
			{
				key: "night-shift",
				render: async ({ conversationId: id }) => (id === MAIN ? TASK : HELPER),
			},
		],
		wraps: ASKING.map((tool): Wrap => ({ kind: "tool", tool, wrap: (base) => ({ ...base, callers: [] }) })),
	});
	const memory = defineExtension({
		name: plugin.id("job"),
		tools: [
			defineTool({
				name: "unii_zoom",
				direct: true,
				replay: "safe",
				description: ZOOM,
				parameters: obj({ id: int({ min: 0 }), n: int({ min: 1 }) }),
				execute: async (part, _api, context) => {
					const { text, images } = await chord((ctx) => job.open(part, ctx), context);
					return {
						output: [{ type: "text", text }, ...images.map((image) => ({ type: "image" as const, ...image }))],
					};
				},
			}),
			defineTool({
				name: "unii_date",
				direct: true,
				replay: "safe",
				description: DATE,
				parameters: obj({ id: int({ min: 0 }) }),
				execute: async ({ id }, _api, context) => {
					const { time } = await chord((ctx) => job.open({ id, n: 1 }, ctx), context);
					return { output: [{ type: "text", text: time ? new Date(time).toISOString() : "Unknown date" }] };
				},
			}),
		],
	});
	return [rules, memory];
}
/** Durable's root conversation, a new session's main one. */
const MAIN_KEY = ROOT_MAIN;
const MAIN = conversationId(MAIN_KEY);

const sleep = (ms: number, ctx: Context) =>
	new Promise<void>((done, fail) => {
		const signal = ctx.abortSignal;
		signal?.throwIfAborted();
		const stop = () => {
			clearTimeout(timer);
			fail(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", stop);
			done();
		}, ms);
		signal?.addEventListener("abort", stop, { once: true });
	});

/** Waits until nothing runs, sleeps or is queued in the session, its subagents and their reports included. */
async function quiet(open: OpenHarness, ctx: Context): Promise<void> {
	// On a restart `open.ready` can settle just before `wakeups.resumed`; ensure scheduling is active.
	open.durable.resume();
	for (;;) {
		const watch = await open.durable.watchTaskGraph(ctx);
		try {
			const settled = async () => {
				if (Object.keys(watch.value.tasks).length > 0) return false;
				const insp = await open.durable.inspect(ctx);
				return insp.tasks.length === 0 && insp.submissions.length === 0;
			};
			if (await settled()) return;
			// If no task is live yet, an unsettled submission is queued; wait for it before re-checking tasks.
			if (Object.keys(watch.value.tasks).length === 0) {
				const insp = await open.durable.inspect(ctx);
				if (insp.tasks.length === 0 && insp.submissions.length === 0) return;
				if (insp.tasks.length === 0 && insp.submissions.length > 0) {
					const sub = await open.durable.submission(insp.submissions[0]!.id, ctx);
					await sub?.wait(ctx);
					continue;
				}
			}
			const done = Promise.withResolvers<void>();
			watch.start(async (call) => {
				if (call.kind === "failed") {
					done.reject(call.error);
					return;
				}
				if (Object.keys(call.value.tasks).length === 0) {
					try {
						const insp = await open.durable.inspect(ctx);
						if (insp.tasks.length === 0 && insp.submissions.length === 0) done.resolve();
					} catch (error) {
						done.reject(error);
					}
				}
			});
			void watch.closed.then((end) => {
				if (end.kind === "failed") done.reject(end.error);
				else if (end.kind === "ended") done.resolve();
			});
			if (await settled()) return;
			await awaitWithContext(done.promise, ctx);
		} finally {
			await watch.stop();
		}
	}
}

/** Sends `data`, an image's bytes, in pieces; its id. */
export async function putImage(
	put: (piece: Piece) => Promise<unknown>,
	bytes: Uint8Array,
	mimeType: string,
): Promise<string> {
	const id = uuidv7();
	const data = Buffer.from(bytes).toString("base64");
	for (let at = 0, start = 0; start === 0 || start < data.length; at++, start += PIECE)
		await put({ id, at, mimeType, data: data.slice(start, start + PIECE), last: start + PIECE >= data.length });
	return id;
}

/** The image type `bytes` start as. */
export function typeOf(bytes: Uint8Array): string | undefined {
	const head = Buffer.from(bytes.subarray(0, 256)).toString("latin1");
	if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
	if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
	if (/^GIF8[79]a/.test(head)) return "image/gif";
	if (/^RIFF[\s\S]{4}WEBP/.test(head)) return "image/webp";
	if (/^\s*(<\?xml[\s\S]*?>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head)) return "image/svg+xml";
	return undefined;
}

/** The image in file `path`, as `conversation`'s own tools would find it; undefined: none there. */
export async function imageAt(
	open: OpenHarness,
	conversation: ConversationKey,
	path: string,
	ctx: Context,
	allowSvg = false,
) {
	const location = await open.location(conversation, ctx);
	const env = location && (await open.env(location, ctx));
	const read = await env?.readBinaryFile(path, ctx);
	const mimeType = read?.ok ? typeOf(read.value) : undefined;
	if (!read?.ok || !mimeType || (!allowSvg && mimeType === "image/svg+xml")) return undefined;
	return { bytes: read.value, mimeType };
}

async function send(self: Worker, open: OpenHarness, chat: Conversation, job: Task, ctx: Context) {
	const { id, title, prompt, images, view, hints } = await job.brief({}, ctx);
	const author = { kind: "plugin", plugin: plugin.name, name: NAME } as const;
	const said = `${hints}Your task, "${title}":\n\n${prompt || "See the images."}`;
	const draft = inputDraft(author, said, [], { kind: TaskEntry.kind, data: { title, prompt } });
	const [sender, ...rest] = draft.content;
	const given = images.map((image): ImageContent => ({ type: "image", ...image }));
	const fitted = await fitImages(given, imageLimits(undefined), self.images);
	const notes =
		fitted.kind !== "unchanged" && fitted.notes.length > 0
			? [{ type: "text" as const, text: fitted.notes.join(" ") }]
			: [];
	await chat.submit(
		{
			...draft,
			content: [
				sender!,
				...view.map((text) => ({ type: "text" as const, text })),
				...rest,
				...(fitted.kind === "unchanged" ? given : fitted.content),
				...notes,
			],
			requestId: `night-shift:${id}`,
		},
		ctx,
	);
	open.durable.resume();
	await job.sent({}, ctx);
}

/** The newest final answer; one cut off at the model's limit counts. */
async function answer(chat: Conversation, ctx: Context): Promise<string | undefined> {
	let next: Awaited<ReturnType<Conversation["entries"]>>["next"];
	do {
		const page = await chat.entries({ order: "descending" }, 50, next, ctx);
		for (const entry of page.items) {
			const message = AssistantEntry.is(entry) ? entry.model?.[0] : undefined;
			if (message?.role !== "assistant" || !["stop", "length"].includes(message.stopReason)) continue;
			const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
			if (text.trim()) return text;
		}
		next = page.next;
	} while (next !== undefined);
	return undefined;
}

/** What of the worker a run needs. */
type Worker = {
	images: WorkerRuntime["images"];
	settings: RegistryValue<SessionSettings | undefined | null>;
};

/** Stops all that a restored session of an item that is over would go on with. */
export async function silence(self: Worker, open: OpenHarness, ctx: Context) {
	await open.ready(ctx);
	const settings = await until(self.settings, (now) => now?.known === true, ctx);
	if (!settings?.known) return;
	// A stopped subagent reports to the main agent, which starts it again: loop until Durable has zero live work.
	for (;;) {
		let acted = false;
		const keys = new Set<ConversationKey>([settings.main, ...settings.conversations.keys()]);
		for (const key of keys) {
			const id = conversationId(key);
			const inbox = await open.durable.snapshot(InboxDoc, id, ctx);
			if (inbox?.items.some((item) => item.mode !== "write")) {
				await emptyQueue(open, key, ctx);
				acted = true;
			}
			if ((await open.durable.snapshot(LiveDoc, id, ctx))?.run !== undefined) {
				await stopConversation(open, key, ctx);
				acted = true;
			}
		}
		const insp = await open.durable.inspect(ctx);
		if (insp.tasks.length === 0 && insp.submissions.length === 0) return;
		if (!acted) {
			for (const task of insp.tasks) {
				if (!task.record.abortRequested) await open.durable.abortTask(task.record.id, ctx);
			}
			await sleep(50, ctx);
		}
	}
}

/** Runs the item to its end. */
export async function work(self: Worker, open: OpenHarness, job: Task, ctx: Context): Promise<void> {
	const chat = (await open.durable.conversation(MAIN, ctx))!;
	// The first request must have the task's tools already.
	while (!(await chat.agent(ctx)).extensions.some((each) => each.name === plugin.id("job"))) await sleep(20, ctx);
	if (!job.job.value?.sent) await send(self, open, chat, job, ctx);
	await quiet(open, ctx);
	const failure = (await open.durable.snapshot(LiveDoc, chat.id, ctx))?.runFailure;
	if (failure?.reason === "aborted") return void (await job.finish({ kind: "stopped" }, ctx));
	const text = failure ? undefined : await answer(chat, ctx);
	if (text === undefined) {
		const error = failure ? (failure.detail ?? failure.reason) : "It ended without a report";
		return void (await job.finish({ kind: "failed", error }, ctx));
	}
	const images: { id: string; path: string }[] = [];
	for (const path of pictures(text)) {
		const image = await imageAt(open, MAIN_KEY, decoded(path), ctx, true);
		if (image)
			images.push({
				path,
				id: await putImage((piece) => job.putImage(piece, ctx), image.bytes, image.mimeType),
			});
	}
	await job.finish({ kind: "answered", text, images }, ctx);
}
