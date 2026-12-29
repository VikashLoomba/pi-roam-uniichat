// Session worker storage: constant-size control, two bounded frontiers, keyed nodes, no duplicate transcript.
import {
	arr,
	bool,
	type Context,
	int,
	invalid,
	nul,
	obj,
	opt,
	PersonId,
	type PiRoamPrincipal,
	type Static,
	type StoreSelf,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { ModelChoiceOrNull } from "@earendil-works/pi-roam/v1/sessions";
import {
	CompactionEntry,
	type Conversation,
	type EntryId,
	type EntryRecord,
	type ImageContent,
} from "@earendil-works/pi-roam/v1/worker";
import { cuts, images, ordered, paged, pageOf } from "./context.ts";
import {
	DEFAULT_NAME,
	type Detail,
	Fault,
	HintChoice,
	HintStatus,
	HintsEntry,
	Line,
	type Moved,
	type Part,
	Picture,
	type Status,
	ViewEntry,
	type Views,
} from "./contract.ts";
import { append, type Job, remove } from "./jobs.ts";
import { uniichatPlugin as plugin } from "./plugin.ts";
import type { Writer } from "./summarize.ts";
import { before, bytes, children, fit, fits, HIGH, type Lookup, NODE, PENDING, PICS, ref, SEEN, size } from "./tree.ts";

const Config = plugin.document("settings", {
	version: 1,
	persist: true,
	schema: obj({
		enabled: bool(),
		conversation: union([ConversationKey, nul()]),
		profile: union([ConversationKey, nul()]),
		summarizer: ModelChoiceOrNull,
	}),
	initial: () => ({ enabled: false, conversation: null, profile: null, summarizer: null }),
	checkpointWhen: () => true,
});
/** What the agent is told of itself. `person`: who turned the memory on first; `null`: someone before this was kept. */
const Named = plugin.document("naming", {
	version: 1,
	persist: true,
	schema: obj({ name: str(), user: union([str(), nul()]), person: union([PersonId, nul()]) }),
	initial: () => ({ name: DEFAULT_NAME, user: null, person: null }),
	checkpointWhen: () => true,
});
const Hints = plugin.document("hinting", {
	version: 2,
	persist: true,
	schema: HintStatus,
	initial: () => ({ state: "unknown" as const, classifier: "", reason: "" }),
	// Version 1 had one more state. The next message tells anew.
	migrate: () => ({ state: "unknown" as const, classifier: "", reason: "" }),
	checkpointWhen: () => true,
});
const Chosen = plugin.document("hint-choice", {
	version: 1,
	persist: true,
	schema: obj({ choice: HintChoice }),
	initial: () => ({ choice: "auto" as const }),
	checkpointWhen: () => true,
});
// `importFault` is from a former history import, `recent` from an earlier way to find a turn. They stay in the stored
// shape: Roam refuses a stored document whose schema changed under the same version.
const JobShape = obj({ id: int(), n: int(), imported: bool() });
const Journal = plugin.document("frontiers", {
	version: 1,
	persist: true,
	schema: obj({
		last: int(),
		count: int(),
		built: int(),
		calls: int(),
		view: arr(Line),
		seen: arr(Line),
		recent: arr(obj({ entry: int(), id: int(), stamp: int(), role: str(), length: int() })),
		fault: Fault,
		importFault: Fault,
		pending: arr(JobShape),
		ready: arr(JobShape),
	}),
	initial: () => ({
		last: 0,
		count: 0,
		built: 0,
		calls: 0,
		view: [],
		seen: [],
		recent: [],
		fault: "none" as const,
		importFault: "none" as const,
		pending: [],
		ready: [],
	}),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});
/** Which of the two views is being merged to half and waits for lines still to be written (`Frontier`). */
const Batches = plugin.document("batches", {
	version: 1,
	persist: true,
	schema: obj({ view: bool(), seen: bool() }),
	initial: () => ({ view: false, seen: false }),
	checkpointWhen: () => true,
});
/**
 * `start`, `end`: the page's place in its source. None: stored before pages of `CAP` characters, cut as `paged` does.
 * `imported`: the whole text of a message from another app, with its `images`; it has no entry (0).
 */
const Source = obj({
	entry: int(),
	index: int(),
	part: int(),
	page: int(),
	time: int(),
	imported: opt(str()),
	images: opt(arr(Picture)),
	start: opt(int()),
	end: opt(int()),
});
type Source = Static<typeof Source>;
const Nodes = plugin.document("nodes", {
	version: 3,
	persist: true,
	keyed: true,
	schema: obj({ text: opt(str()), source: opt(Source) }),
	initial: () => ({}),
	// Version 1 had no `start` and `end`: its messages keep their pages and so their addresses. Version 2 had no `images`.
	migrate: (old) => old as { text?: string; source?: Source },
	checkpointWhen: () => true,
});
/**
 * What a run began with, one per conversation, the same for every request of the run (a task memo would only last for
 * one): its view. The main chat's: also the line on agents at work, with the zoom hints, and where its own messages start
 * when they are too long to be sent whole. A subagent's: how many system messages its baseline holds.
 */
const Snapshots = plugin.document("snapshots", {
	version: 4,
	persist: true,
	keyed: true,
	schema: obj({
		run: int(),
		lines: arr(Line),
		systems: int(),
		working: opt(str()),
		whole: opt(obj({ entry: int(), index: int(), start: int() })),
	}),
	initial: () => ({ run: -1, lines: [], systems: 0 }),
	// Version 3 had no `whole`.
	migrate: (old) => old as { run: number; lines: Line[]; systems: number; working?: string },
	checkpointWhen: () => true,
});

/** Only the model-visible text is indexed. Keep the immutable Durable entry as the original. */
async function original(conversation: Conversation, source: Source, ctx: Context) {
	if (source.imported !== undefined) {
		const images = (source.images ?? []).map((image): ImageContent => ({ type: "image", ...image }));
		return { text: source.imported, images };
	}
	const entry = source.entry as EntryId; // Stored from EntryRecord.id; Chord only stores its number.
	const found = await conversation.entries({ minEntryId: entry, maxEntryId: entry }, 1, undefined, ctx);
	const entryRecord = found.items[0];
	const message = entryRecord?.model?.[source.index];
	if (!message) throw invalid("args", "Original message unavailable");
	const author = inputAuthor(entryRecord);
	const { part, page, start, end } = source;
	const text =
		start === undefined || end === undefined
			? paged(message, author)[part]?.[page]
			: pageOf(message, author, part, { start, end });
	if (text === undefined) throw invalid("args", "No such page");
	return { text, images: source.page === 0 ? images(message) : [] };
}

export function openBook(self: StoreSelf<PiRoamPrincipal>) {
	const config = self.document(Config),
		naming = self.document(Named),
		hinting = self.document(Hints),
		chosen = self.document(Chosen),
		journal = self.document(Journal),
		batches = self.document(Batches),
		nodes = self.document(Nodes),
		snapshots = self.document(Snapshots);
	const status = self.derive(
		[config, journal],
		([choice, s]): Status => ({
			enabled: choice.enabled,
			conversation: choice.conversation,
			summarizer: choice.summarizer,
			count: s.count,
			built: s.built,
			calls: s.calls,
			bytes: size(s.view),
			fault: s.fault,
			lines: s.view,
		}),
	);

	/**
	 * One atomic batch: page references, position map and high-water mark advance together. A tool round is taken once it
	 * has all its results; up to entry `over` none are still to come.
	 */
	async function index(conversation: Conversation, over: number, ctx: Context) {
		while (config.value.enabled) {
			const last = journal.value.last;
			const items: EntryRecord[] = [];
			const additions: Source[] = [];
			let read = 0;
			let next: Awaited<ReturnType<Conversation["entries"]>>["next"];
			// More than a page only for a round that doesn't fit in one.
			do {
				const page = await conversation.entries(
					{ order: "ascending", minEntryId: (last + 1) as EntryId },
					64,
					next,
					ctx,
				);
				items.push(...page.items);
				next = page.next;
				const stored = items.map((entry) => ({
					id: entry.id,
					author: inputAuthor(entry),
					model: CompactionEntry.is(entry) || ViewEntry.is(entry) || HintsEntry.is(entry) ? [] : entry.model,
				}));
				const done = ordered(stored, (entry) => next === undefined && entry.id <= over);
				read = done.read;
				for (const { entry, index, message, part } of done.found)
					for (const [page, span] of cuts(message, entry.author)[part].entries())
						additions.push({ entry: entry.id, index, part, page, time: message.timestamp, ...span });
			} while (read === 0 && next !== undefined);
			if (read === 0) return;
			const { lookup } = reader(conversation, ctx);
			const moved = await self.tx(async (tx) => {
				const s = await tx.draft(journal);
				if (s.last !== last) return true;
				append(s, s.count, additions.length);
				for (const source of additions) {
					const id = s.count++;
					(await tx.draft(nodes, ref({ id, n: 1 }))).source = source;
				}
				if (s.recent.length) s.recent = [];
				s.last = items[read - 1].id;
				return false;
			}, ctx);
			if (!moved) await publish(lookup, undefined, ctx);
			if (next === undefined && !moved) return;
		}
	}

	/** Only into a memory that has nothing of its own yet. */
	function arriving() {
		if (config.value.enabled || journal.value.last > 0)
			throw invalid("args", "This chat has a memory already: a history from another app goes into a new one");
	}
	/** Adds `messages` from another app, the first at `at`, past those here already; how many are here now. */
	async function bring(at: number, messages: readonly Moved[], ctx: Context) {
		arriving();
		return self.tx(async (tx) => {
			const s = await tx.draft(journal);
			if (at > s.count) throw invalid("args", `The next message is ${s.count}`);
			for (const { text, time, images, line } of messages.slice(s.count - at)) {
				const id = s.count;
				const node = await tx.draft(nodes, ref({ id, n: 1 }));
				node.source = {
					entry: 0,
					index: 0,
					part: 0,
					page: 0,
					time,
					imported: text,
					...(images.length ? { images: images.map((image) => ({ ...image })) } : {}),
				};
				if (line === undefined) append(s, id, 1, true);
				else {
					node.text = line;
					s.built++;
				}
				s.count++;
			}
			return s.count;
		}, ctx);
	}
	/** Lines over the messages that `bring` added. */
	async function lines(given: readonly Line[], ctx: Context) {
		arriving();
		const { count } = journal.value;
		if (!given.every((line) => line.n > 1 && fits(line, count))) throw invalid("args", "No such lines here");
		await self.tx(async (tx) => {
			for (const { text, ...part } of given) (await tx.draft(nodes, ref(part))).text = text;
		}, ctx);
	}
	/** All is in: takes over the two views and queues the lines still to write. */
	async function arrived(views: Views, ctx: Context) {
		arriving();
		const { count } = journal.value;
		const text = async (part: Part) => (await nodes.get(ref(part), ctx))?.text;
		const whole = async (parts: readonly Part[]) => {
			let next = 0;
			const found: Line[] = [];
			for (const part of parts) {
				const line = part.id === next && fits(part, count) ? await text(part) : undefined;
				if (line === undefined) throw invalid("args", `No line ${ref(part)} for the view`);
				found.push({ ...part, text: line });
				next += part.n;
			}
			return found;
		};
		const [view, seen] = [await whole(views.view), await whole(views.seen)];
		const ready: Job[] = [];
		for (let n = 2; n <= count; n *= 2)
			for (let id = 0; id + n <= count; id += n) {
				const halves = await Promise.all(children({ id, n }).map(text));
				if (!halves.includes(undefined) && (await text({ id, n })) === undefined)
					ready.push({ id, n, imported: true });
			}
		await journal.change((s) => {
			s.view = view;
			s.seen = seen;
			s.ready = ready;
		}, ctx);
	}

	function reader(conversation: Conversation, ctx: Context) {
		async function lookup({ id, n }: Part): Promise<Line> {
			const node = await nodes.get(ref({ id, n }), ctx);
			if (node?.text !== undefined) return { id, n, text: node.text };
			return { id, n, text: PENDING };
		}
		async function zoom(part: Part): Promise<{ detail: Detail; images: ImageContent[] }> {
			if (!fits(part, journal.value.count))
				throw invalid("args", "Use a valid aligned id+n from the chat view, with n a positive power of two.");
			if (part.n > 1) return { detail: { lines: await Promise.all(children(part).map(lookup)) }, images: [] };
			const source = (await nodes.get(ref(part), ctx))?.source;
			if (!source) throw invalid("args", "No original at this address");
			const raw = await original(conversation, source, ctx);
			return {
				detail: { lines: [], original: { text: raw.text, time: source.time, images: raw.images.length } },
				images: raw.images,
			};
		}
		async function isWhole(part: Part): Promise<boolean> {
			if (part.n !== 1) return false;
			const source = (await nodes.get(ref(part), ctx))?.source;
			if (!source) return false;
			if (source.imported !== undefined) return bytes(source.imported) <= NODE;
			if (source.start !== undefined && source.end !== undefined) {
				const chars = source.end - source.start;
				if (chars > NODE) return false;
				if (chars <= Math.floor(NODE / 3)) return true;
			}
			return bytes((await original(conversation, source, ctx)).text) <= NODE;
		}
		return { lookup, zoom, isWhole };
	}

	/** The first message in `pending`, or how many there are. */
	const missing = (pending: readonly Part[]) => Math.min(journal.value.count, ...pending.map(({ id }) => id));
	// Serialize only frontier publication. Storage and model calls run independently.
	let publishing = Promise.resolve();
	/** Takes the line `part`, or else new messages, into the two views: the chat's, and the one summaries are written with. */
	function publish(lookup: Lookup, part: Line | undefined, ctx: Context) {
		const done = publishing.then(async () => {
			const { view, seen, pending, count } = journal.value;
			const leaf = part?.n === 1 ? part : undefined;
			const left = { pending: [...pending], ready: [] };
			if (leaf) remove(left, leaf);
			const end = missing(left.pending);
			const known = seen.filter((line) => line.id + line.n <= end);
			const from = known.length ? known[known.length - 1].id + known[known.length - 1].n : 0;
			const more = Array.from({ length: end - from }, (_, k) => lookup({ id: from + k, n: 1 }));
			const chat = leaf ? [...view, leaf].sort((a, b) => a.id - b.id) : view;
			const batch = batches.value;
			const [newView, newSeen] = await Promise.all([
				fit({ lines: chat, end: count, batch: batch.view }, HIGH, lookup, !part),
				fit({ lines: [...known, ...(await Promise.all(more))], end, batch: batch.seen }, SEEN, lookup, !part),
			]);
			/** Whether `now` only adds to `was`: then the store keeps what is new, not the whole view again. */
			const grows = (was: readonly Line[], now: readonly Line[]) =>
				was.length <= now.length && was.every(({ id, n }, k) => id === now[k].id && n === now[k].n);
			await self.tx(async (tx) => {
				const s = await tx.draft(journal);
				if (grows(view, newView.lines)) s.view.push(...newView.lines.slice(view.length));
				else s.view = [...newView.lines];
				if (grows(seen, newSeen.lines)) s.seen.push(...newSeen.lines.slice(seen.length));
				else s.seen = [...newSeen.lines];
				if (newView.batch !== batch.view || newSeen.batch !== batch.seen)
					Object.assign(await tx.draft(batches), { view: newView.batch, seen: newSeen.batch });
				if (!part) return;
				const { id, n } = part;
				remove(s, part);
				if (n === 1) s.built++;
				const start = id - (id % (n * 2));
				if (start + 2 * n > s.count) return;
				const parent = { id: start, n: n * 2 };
				if (s.ready.some((p) => p.id === start && p.n === parent.n)) return;
				const sibling = await tx.draft(nodes, ref({ id: id === start ? id + n : start, n }));
				if (sibling.text === undefined || (await tx.draft(nodes, ref(parent))).text !== undefined) return;
				const last = await tx.draft(nodes, ref({ id: start + 2 * n - 1, n: 1 }));
				s.ready.push({ ...parent, imported: last.source?.imported !== undefined });
			}, ctx);
		});
		publishing = done.catch(() => {});
		return done;
	}
	async function grow(conversation: Conversation, write: Writer, job: Job, ctx: Context) {
		const snapshot = journal.value;
		const { lookup } = reader(conversation, ctx);
		const { id, n } = job;
		const key = ref(job);
		const node = await nodes.get(key, ctx);
		let text = node?.text;
		if (text === undefined) {
			const source =
				n === 1
					? (await original(conversation, node!.source!, ctx)).text
					: (await Promise.all(children(job).map(lookup))).map((l) => l.text).join("\n");
			// Its history ends at the first message still without a line, so it only ever grows.
			const first = missing(snapshot.pending.filter((p) => p.imported === job.imported));
			const seen = await before(snapshot.seen, Math.min(n === 1 ? id : id + n, first), lookup);
			text = await write({ id, n }, source, seen);
			ctx.abortSignal?.throwIfAborted();
			const value = text;
			await nodes.change(
				key,
				(draft) => {
					draft.text = value;
				},
				ctx,
			);
		}
		ctx.abortSignal?.throwIfAborted();
		await publish(lookup, { id, n, text }, ctx);
	}
	/**
	 * From where on the messages after the first `from` are sent whole, as upstream: the newest `HIGH` bytes and `PICS`
	 * images, the last page always. `first`: the source that starts there, when some before it are left to the view.
	 */
	async function whole(conversation: Conversation, from: number, ctx: Context) {
		const { count } = journal.value;
		const sourceOf = async (id: number) => (await nodes.get(ref({ id, n: 1 }), ctx))!.source!;
		let [length, pics] = [0, 0];
		let first: Source | undefined;
		for (let id = count; id > from; id--) {
			const source = await sourceOf(id - 1);
			// Its images go with its last page.
			const last = first?.entry !== source.entry || first.index !== source.index;
			const page = await original(conversation, { ...source, page: 0 }, ctx);
			length += bytes(page.text);
			if (last) pics += page.images.length;
			if (id < count && (length > HIGH || pics > PICS)) return { from: id, first };
			first = source;
		}
		return { from, first: undefined };
	}
	/** How many messages came before stored entry `entry`. */
	async function until(entry: number, ctx: Context) {
		let id = journal.value.count;
		while (id > 0 && ((await nodes.get(ref({ id: id - 1, n: 1 }), ctx))?.source?.entry ?? 0) >= entry) id--;
		return id;
	}
	return {
		config,
		naming,
		hinting,
		chosen,
		journal,
		snapshots,
		status,
		index,
		bring,
		lines,
		arrived,
		grow,
		reader,
		until,
		whole,
	};
}
export type Book = ReturnType<typeof openBook>;
