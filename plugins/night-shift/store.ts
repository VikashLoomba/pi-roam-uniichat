// The inboxes as stored on the server, and every change of one: each reads and writes its rows in one transaction.
import { createHash } from "node:crypto";
import {
	and,
	arr,
	bool,
	eq,
	evolveTable,
	type FacetHost,
	gt,
	int,
	invalid,
	json,
	lt,
	lte,
	method,
	nul,
	obj,
	oneOf,
	opt,
	type PiRoamPrincipal,
	queries,
	query,
	SessionId,
	type Static,
	str,
	union,
	uuidv7,
} from "@earendil-works/pi-roam/v1";
import { ModelChoiceOrNull } from "@earendil-works/pi-roam/v1/sessions";
import { Change, Draft, Ended, Item, Piece, Shift, ShiftChange, Shown, State, Stored } from "./contract.ts";
import { nightPlugin as plugin } from "./plugin.ts";
import { brief, read } from "./report.ts";
import { checkZone, localZone, nextAfter, normal, words } from "./schedule.ts";

/** A `wakeAt` that never comes: nothing is left to do, or it is held. */
export const NEVER = 8.64e15;
/** For a read that takes how many rows it may give: all there are. */
export const ALL = Number.MAX_SAFE_INTEGER - 1;
const TASK_MIME = /^image\/(png|jpeg|gif|webp)$/;
const REPORT_MIME = /^image\/(png|jpeg|gif|webp|svg\+xml)$/;

/**
 * `attempt` counts its runs. `work`: the session of this one, `""` until it is made; `sent`: its task is in it;
 * `closed`: it is archived, or there is none. `told`: what the main chat should hear of it, it heard. `wakeAt`: when the
 * clock looks at it next, `tries` the failures in a row since.
 */
const Items = plugin.table("items", {
	version: 1,
	columns: {
		id: str(),
		session: SessionId,
		title: str(),
		prompt: str(),
		images: json(arr(str()), { version: 1 }),
		model: json(ModelChoiceOrNull, { version: 1 }),
		ping: bool(),
		state: str<State>(),
		held: bool(),
		archived: bool(),
		created: int(),
		started: int(),
		ended: int(),
		attempt: int(),
		work: str(),
		sent: bool(),
		closed: bool(),
		remembered: bool(),
		told: bool(),
		wakeAt: int(),
		tries: int(),
		about: str(),
		report: str(),
		shown: json(arr(Shown), { version: 1 }),
		summary: str(),
		preview: str(),
		urgent: json(union([str(), nul()]), { version: 1 }),
		questions: bool(),
		error: str(),
		viewed: bool(),
		read: bool(),
	},
	key: ["id"],
	indexes: {
		by_session: ["session", "archived", "id"],
		by_state: ["session", "state", "id"],
		by_wake: ["wakeAt", "id"],
		by_work: ["work", "id"],
	},
});
/** One a session, made at its first use. `by`: the last person who used it, for whom its sessions are made. */
export const ShiftsV1 = plugin.table("shifts", {
	version: 1,
	columns: {
		session: SessionId,
		on: bool(),
		schedule: json(
			obj({ every: oneOf("hours", "days", "weekdays", "weeks", "months"), n: int(), time: str(), from: str() }),
			{ version: 1 },
		),
		zone: str(),
		by: str(),
		wakeAt: int(),
	},
	key: ["session"],
	indexes: { by_wake: ["wakeAt", "session"] },
});
/** Version 2: every so many minutes too. */
const Shifts = evolveTable(ShiftsV1, (t) =>
	t.json("schedule", json(Stored, { version: 2, migrate: (old) => old as Stored })),
);
/** An image, whole once it has a type. One that no item names, as a save failed, goes with the session. */
const Images = plugin.table("images", {
	version: 1,
	columns: { id: str(), session: SessionId, item: str(), mimeType: str(), at: int() },
	key: ["id"],
	indexes: { by_item: ["item", "id"], by_session: ["session", "id"] },
});
const Pieces = plugin.table("image-pieces", {
	version: 1,
	columns: { image: str(), at: int(), data: str() },
	key: ["image", "at"],
	indexes: {},
});

/** What the server's own code needs of an item. */
export const Work = obj({
	id: str(),
	session: SessionId,
	title: str(),
	prompt: str(),
	images: arr(str()),
	model: ModelChoiceOrNull,
	ping: bool(),
	state: State,
	attempt: int(),
	work: str(),
	sent: bool(),
	closed: bool(),
	remembered: bool(),
	told: bool(),
	report: str(),
	shown: arr(Shown),
	summary: str(),
	urgent: union([str(), nul()]),
	questions: bool(),
	error: str(),
	tries: int(),
	wakeAt: int(),
});
export type Work = Static<typeof Work>;

const Named = obj({ session: SessionId, id: str() });
const Run = obj({ id: str(), attempt: int() });
const End = obj({
	state: State,
	report: opt(str()),
	shown: opt(arr(Shown)),
	summary: opt(str()),
	preview: opt(str()),
	urgent: opt(str()),
	questions: opt(bool()),
	error: opt(str()),
});
const OfSession = obj({ session: SessionId });

/** For the plugin's own server code: it checks no caller. */
export const Store = plugin.local("store", {
	version: 4,
	params: {},
	members: {
		items: queries(Item, { active: OfSession }),
		shifts: queries(Shift, { ofSession: OfSession }),
		jobs: queries(obj({ sent: bool(), over: bool() }), { ofWork: obj({ work: str() }) }),
		wakes: queries(obj({ wakeAt: int() }), { first: obj({}) }),
		shiftWakes: queries(obj({ wakeAt: int() }), { first: obj({}) }),
		archived: method(obj({ session: SessionId, before: opt(str()) }), obj({ items: arr(Item), more: bool() })),
		add: method(obj({ session: SessionId, draft: Draft }), Item),
		bring: method(obj({ session: SessionId, items: arr(Ended) })),
		change: method(obj({ session: SessionId, change: Change }), Item),
		one: method(Named, Work),
		item: method(Named, Item),
		ofWork: method(obj({ work: str() }), union([Work, nul()])),
		/** Starts one, or all that are queued; how many. */
		run: method(obj({ session: SessionId, id: opt(str()) }), int()),
		stop: method(Named, obj({ closed: bool(), work: str(), attempt: int() })),
		remove: method(Named),
		setArchived: method(obj({ session: SessionId, id: str(), archived: bool() }), Item),
		setShift: method(obj({ session: SessionId, change: ShiftChange }), Shift),
		/** The person using the inbox, and their browser's zone if it has none yet. */
		used: method(obj({ session: SessionId, by: str(), zone: opt(str()) })),
		by: method(OfSession, union([str(), nul()])),
		putImage: method(obj({ session: SessionId, piece: Piece, allowSvg: opt(bool()) })),
		image: method(Named, obj({ mimeType: str(), data: str() })),
		viewed: method(OfSession),
		read: method(Named),
		letGo: method(OfSession),
		/** Every work session of `session` that is not archived yet. */
		unclosedWorks: method(OfSession, arr(str())),
		forget: method(OfSession),
		/** Clears `by` on any shift naming one of the removed `persons`. */
		forgetPersons: method(obj({ persons: arr(str()) })),
		/** Whether item `id` still exists at run `attempt` (not deleted or retried). */
		still: method(Run, bool()),
		/** The items to look at by `now`; `was`: since when. One still here at `again` is given again. */
		due: method(obj({ now: int(), again: int() }), arr(obj({ item: Work, was: int() }))),
		/** Look at it again at once: it changed under the look it had. */
		look: method(Run),
		/** Starts what is queued in every inbox whose time came by `now`. */
		shiftsDue: method(obj({ now: int() })),
		/** `work` is the session of run `attempt`. False: that run is over, so it has no use. */
		begun: method(obj({ ...{ id: str(), attempt: int() }, work: str() }), bool()),
		sent: method(Run),
		end: method(obj({ ...{ id: str(), attempt: int() }, end: End }), bool()),
		closed: method(Run),
		remembered: method(Run),
		told: method(Run),
		/** Back to the queue until the memory is on, or for an ended one, its news. */
		hold: method(Run),
		/** Look at one taken until `was` again at `at`; `failed`: this try failed. */
		later: method(obj({ ...{ id: str(), attempt: int() }, was: int(), at: int(), failed: bool() })),
	},
});

type Row = Omit<Static<typeof Work>, "session"> & {
	session: SessionId;
	held: boolean;
	archived: boolean;
	created: number;
	started: number;
	ended: number;
	about: string;
	preview: string;
	viewed: boolean;
	read: boolean;
};
const LIST = [
	"id",
	"title",
	"about",
	"images",
	"model",
	"ping",
	"state",
	"held",
	"archived",
	"work",
	"created",
	"started",
	"ended",
	"summary",
	"preview",
	"urgent",
	"questions",
	"error",
	"remembered",
	"viewed",
	"read",
] as const;
const shown = (row: Pick<Row, (typeof LIST)[number]>): Item => ({
	id: row.id,
	title: row.title,
	about: row.about,
	images: row.images.length,
	model: row.model,
	ping: row.ping,
	state: row.state,
	held: row.held,
	archived: row.archived,
	session: (row.work || null) as SessionId | null,
	created: row.created,
	started: row.started || null,
	ended: row.ended || null,
	summary: row.summary,
	preview: row.preview,
	urgent: row.urgent,
	questions: row.questions,
	error: row.error,
	remembered: row.remembered,
	viewed: row.viewed,
	read: row.read,
});
const work = (row: Row): Work => ({
	id: row.id,
	session: row.session,
	title: row.title,
	prompt: row.prompt,
	images: row.images,
	model: row.model,
	ping: row.ping,
	state: row.state,
	attempt: row.attempt,
	work: row.work,
	sent: row.sent,
	closed: row.closed,
	remembered: row.remembered,
	told: row.told,
	report: row.report,
	shown: row.shown,
	summary: row.summary,
	urgent: row.urgent,
	questions: row.questions,
	error: row.error,
	tries: row.tries,
	wakeAt: row.wakeAt,
});

/** A run not begun: what an item has when it is queued, for the first time or again. */
const FRESH = {
	held: false,
	started: 0,
	ended: 0,
	work: "",
	sent: false,
	closed: true,
	remembered: false,
	told: false,
	tries: 0,
	report: "",
	shown: [] as Shown[],
	summary: "",
	preview: "",
	urgent: null,
	questions: false,
	error: "",
	viewed: false,
	read: false,
};

const inWords = (shift: { on: boolean; schedule: Stored; zone: string; wakeAt: number }): Shift => ({
	on: shift.on,
	schedule: shift.schedule,
	zone: shift.zone,
	when: words(shift.schedule),
	next: shift.on ? shift.wakeAt : null,
});
/** What an inbox starts with: every night at two. */
function first(zone: string, now: number) {
	const schedule = normal({ every: "days", time: "02:00" }, zone, now);
	return { on: true, schedule, zone, wakeAt: nextAfter(schedule, zone, now) };
}
export const untouched = (now: number): Shift => inWords(first(localZone(), now));

/** An item's id by its time, as ids sort, and its name elsewhere. */
function idFrom(created: number, key: string): string {
	const time = created.toString(16).padStart(12, "0");
	const rest = createHash("sha256").update(key).digest("hex");
	return `${time.slice(0, 8)}-${time.slice(8)}-7${rest.slice(0, 3)}-8${rest.slice(3, 6)}-${rest.slice(6, 18)}`;
}

function titled(title: string, prompt: string): string {
	return title.replace(/\s+/g, " ").trim() || brief(prompt, 60) || "Images";
}

export function serveStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(Store, (_params, self) => {
		const items = self.table(Items);
		const shifts = self.table(Shifts);
		const images = self.table(Images);
		const pieces = self.table(Pieces);
		type Tx = Parameters<Parameters<typeof self.tx>[0]>[0];
		const own = async (tx: Tx, { session, id }: { session: SessionId; id: string }) => {
			const row = await tx.get(items, { id });
			if (row?.session !== session) throw invalid("args", `No item ${id} here`);
			return row;
		};
		const running = async (tx: Tx, { id, attempt }: { id: string; attempt: number }) => {
			const row = await tx.get(items, { id });
			return row?.attempt === attempt ? row : undefined;
		};
		/** Collects every row of an indexed query via cursor pagination (before writes in a transaction). */
		async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
			const out: T[] = [];
			for await (const row of iter) out.push(row);
			return out;
		}
		const bySession = async (tx: Tx, session: SessionId): Promise<Row[]> => {
			// Uses `by_session` (`session, archived, id`) for both halves so SQLite never sorts in a temp B-tree.
			const active = await collect(
				tx.rows(
					items,
					query(Items)
						.where((row) => and(eq(row.session, session), eq(row.archived, false)))
						.orderBy((row) => row.id, "asc"),
				),
			);
			const archived = await collect(
				tx.rows(
					items,
					query(Items)
						.where((row) => and(eq(row.session, session), eq(row.archived, true)))
						.orderBy((row) => row.id, "asc"),
				),
			);
			return [...active, ...archived];
		};
		const queued = (tx: Tx, session: SessionId) =>
			collect(
				tx.rows(
					items,
					query(Items)
						.where((row) => and(eq(row.session, session), eq(row.state, "queued")))
						.orderBy((row) => row.id, "asc"),
				),
			);
		const start = (tx: Tx, row: Row, now: number) =>
			tx.update(
				items,
				{ id: row.id },
				{ ...FRESH, state: "running", attempt: row.attempt + 1, started: now, wakeAt: now },
			);
		const drop = async (tx: Tx, ids: readonly string[]) => {
			for (const id of ids) {
				tx.deleteWhere(pieces, (row) => eq(row.image, id));
				tx.delete(images, { id });
			}
		};
		const imagesOf = async (tx: Tx, item: string) =>
			(
				await collect(
					tx.rows(
						images,
						query(Images)
							.where((row) => eq(row.item, item))
							.orderBy((row) => row.id, "asc"),
					),
				)
			).map((row) => row.id);
		/** Gives item `id` the images `now` in place of `was`. */
		const attach = async (
			tx: Tx,
			{ session, id }: { session: SessionId; id: string },
			now: readonly string[],
			was: readonly string[],
		) => {
			for (const image of now) {
				const row = await tx.get(images, { id: image });
				if (row?.session !== session || !row.mimeType || (row.item && row.item !== id))
					throw invalid("args", `No image ${image} here`);
				if (!row.item) tx.update(images, { id: image }, { item: id });
			}
			await drop(
				tx,
				was.filter((image) => !now.includes(image)),
			);
		};
		const asked = (prompt: string, pictures: readonly string[]) => {
			if (!prompt.trim() && pictures.length === 0) throw invalid("args", "Give it a prompt or an image");
			return prompt.trim();
		};
		return {
			items: self.queries(
				items,
				{ map: shown, reads: [...LIST] },
				{
					active: ({ session }: { session: SessionId }) =>
						query(Items)
							.where((row) => and(eq(row.session, session), eq(row.archived, false)))
							.orderBy((row) => row.id, "desc"),
				},
			),
			shifts: self.queries(
				shifts,
				{ map: inWords, reads: ["on", "schedule", "zone", "wakeAt"] },
				{
					ofSession: ({ session }: { session: SessionId }) =>
						query(Shifts)
							.where((row) => eq(row.session, session))
							.orderBy((row) => row.session, "asc"),
				},
			),
			jobs: self.queries(
				items,
				{ map: ({ sent, state }) => ({ sent, over: state !== "running" }), reads: ["sent", "state"] },
				{
					ofWork: ({ work }: { work: string }) =>
						query(Items)
							.where((row) => eq(row.work, work))
							.orderBy((row) => row.id, "asc"),
				},
			),
			wakes: self.queries(
				items,
				{ map: ({ wakeAt }) => ({ wakeAt }), reads: ["wakeAt"] },
				{ first: (_all: object) => query(Items).orderBy((row) => row.wakeAt, "asc") },
			),
			shiftWakes: self.queries(
				shifts,
				{ map: ({ wakeAt }) => ({ wakeAt }), reads: ["wakeAt"] },
				{ first: (_all: object) => query(Shifts).orderBy((row) => row.wakeAt, "asc") },
			),
			archived: ({ session, before }, ctx) =>
				self.tx(async (tx) => {
					const { items: rows } = await tx.page(
						items,
						query(Items)
							.where((row) =>
								and(
									eq(row.session, session),
									eq(row.archived, true),
									...(before === undefined ? [] : [lt(row.id, before)]),
								),
							)
							.orderBy((row) => row.id, "desc"),
						51,
					);
					return { items: rows.slice(0, 50).map(shown), more: rows.length > 50 };
				}, ctx),
			add: ({ session, draft }, ctx) =>
				self.tx(async (tx) => {
					const now = Date.now();
					const id = uuidv7();
					const pictures = [...new Set(draft.images ?? [])];
					const prompt = asked(draft.prompt, pictures);
					await attach(tx, { session, id }, pictures, []);
					if ((await tx.get(shifts, { session })) === undefined)
						tx.put(shifts, { session, by: "", ...first(checkZone(draft.zone ?? localZone()), now) });
					const row = {
						...FRESH,
						id,
						session,
						title: titled(draft.title ?? "", prompt),
						prompt,
						about: brief(prompt, 300),
						images: pictures,
						model: draft.model ?? null,
						ping: draft.ping ?? false,
						state: draft.run ? ("running" as const) : ("queued" as const),
						archived: false,
						created: now,
						started: draft.run ? now : 0,
						attempt: draft.run ? 1 : 0,
						wakeAt: draft.run ? now : NEVER,
					};
					tx.put(items, row);
					return shown(row);
				}, ctx),
			bring: ({ session, items: ended }, ctx) =>
				self.tx(async (tx) => {
					for (const { key, title, images: pictures, report, error, urgent, questions, ...item } of ended) {
						const id = idFrom(item.created, `${session} ${key}`);
						if ((await tx.get(items, { id })) !== undefined) continue;
						const ids = pictures.map((_picture, at) => idFrom(item.created, `${id} ${at}`));
						for (const [at, { data, mimeType }] of pictures.entries()) {
							tx.put(images, { id: ids[at], session, item: id, mimeType, at: item.created });
							tx.put(pieces, { image: ids[at], at: 0, data });
						}
						const said = read(report);
						tx.put(items, {
							...FRESH,
							...said,
							...item,
							id,
							session,
							title: titled(title, item.prompt),
							about: brief(item.prompt, 300),
							images: ids,
							model: null,
							ping: false,
							state: error ? "failed" : "done",
							error,
							urgent: urgent ?? said.urgent ?? null,
							questions: questions || said.questions,
							remembered: true,
							told: true,
							viewed: true,
							read: true,
							attempt: 1,
							wakeAt: NEVER,
						});
					}
					return null;
				}, ctx),
			change: ({ session, change }, ctx) =>
				self.tx(async (tx) => {
					const row = await own(tx, { session, id: change.id });
					if (row.state === "running") throw invalid("args", "It is running. Stop it first.");
					const pictures = change.images === undefined ? row.images : [...new Set(change.images)];
					const prompt = asked(change.prompt ?? row.prompt, pictures);
					await attach(tx, { session, id: row.id }, pictures, row.images);
					const patch = {
						title: change.title === undefined ? row.title : titled(change.title, prompt),
						prompt,
						about: brief(prompt, 300),
						images: pictures,
						model: change.model === undefined ? row.model : change.model,
						ping: change.ping ?? row.ping,
					};
					tx.update(items, { id: row.id }, patch);
					return shown({ ...row, ...patch });
				}, ctx),
			one: (named, ctx) => self.tx(async (tx) => work(await own(tx, named)), ctx),
			item: (named, ctx) => self.tx(async (tx) => shown(await own(tx, named)), ctx),
			ofWork: ({ work: session }, ctx) =>
				self.tx(async (tx) => {
					const { items: rows } = await tx.page(
						items,
						query(Items)
							.where((row) => eq(row.work, session))
							.orderBy((row) => row.id, "asc"),
						1,
					);
					return rows[0] ? work(rows[0]) : null;
				}, ctx),
			run: ({ session, id }, ctx) =>
				self.tx(async (tx) => {
					const now = Date.now();
					const rows = id === undefined ? await queued(tx, session) : [await own(tx, { session, id })];
					const ready = rows.filter((row) => (id === undefined ? !row.archived : row.state !== "running"));
					if (id !== undefined && ready.length === 0) throw invalid("args", "It is running already");
					for (const row of ready) {
						if (!row.closed) throw invalid("args", "Its last run is still being closed. Try again in a moment.");
						if (row.shown.length)
							await drop(
								tx,
								row.shown.map((image) => image.id),
							);
						start(tx, row, now);
						if (row.archived) tx.update(items, { id: row.id }, { archived: false });
					}
					return ready.length;
				}, ctx),
			stop: (named, ctx) =>
				self.tx(async (tx) => {
					const row = await own(tx, named);
					if (row.state !== "running") throw invalid("args", "It isn't running");
					const now = Date.now();
					const closed = row.work === "";
					// Nobody waits for the report of what they stopped, so it is no news.
					tx.update(
						items,
						{ id: row.id },
						{
							state: "stopped",
							ended: now,
							closed,
							told: true,
							viewed: true,
							read: true,
							wakeAt: closed ? NEVER : now,
							tries: 0,
						},
					);
					return { closed, work: row.work, attempt: row.attempt };
				}, ctx),
			remove: (named, ctx) =>
				self.tx(async (tx) => {
					const row = await own(tx, named);
					if (!row.closed) throw invalid("args", "Its run is still being closed. Try again in a moment.");
					await drop(tx, await imagesOf(tx, row.id));
					tx.delete(items, { id: row.id });
					return null;
				}, ctx),
			setArchived: ({ session, id, archived }, ctx) =>
				self.tx(async (tx) => {
					const row = await own(tx, { session, id });
					tx.update(items, { id }, { archived });
					return shown({ ...row, archived });
				}, ctx),
			setShift: ({ session, change }, ctx) =>
				self.tx(async (tx) => {
					const now = Date.now();
					const existing = await tx.get(shifts, { session });
					const was = existing ?? { session, by: "", ...first(localZone(), now) };
					const zone = checkZone(change.zone ?? was.zone);
					const schedule = change.schedule ? normal(change.schedule, zone, now) : was.schedule;
					const on = change.on ?? was.on;
					const patch = { on, zone, schedule, wakeAt: on ? nextAfter(schedule, zone, now) : NEVER };
					if (existing) tx.update(shifts, { session }, patch);
					else tx.put(shifts, { ...was, ...patch });
					return inWords({ ...was, ...patch });
				}, ctx),
			used: ({ session, by, zone }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(shifts, { session });
					if (row?.by === by) return null;
					if (row) tx.update(shifts, { session }, { by });
					else tx.put(shifts, { session, by, ...first(checkZone(zone ?? localZone()), Date.now()) });
					return null;
				}, ctx),
			by: ({ session }, ctx) => self.tx(async (tx) => (await tx.get(shifts, { session }))?.by || null, ctx),
			putImage: ({ session, piece, allowSvg }, ctx) =>
				self.tx(async (tx) => {
					const { id, at, data, mimeType, last } = piece;
					const allowed = allowSvg ? REPORT_MIME : TASK_MIME;
					if (!allowed.test(mimeType))
						throw invalid(
							"args",
							allowSvg
								? "Images are PNG, JPEG, GIF, WebP or, in a report, SVG"
								: "Task images must be PNG, JPEG, GIF or WebP",
						);
					const row = await tx.get(images, { id });
					if (row && (row.session !== session || row.mimeType))
						throw invalid("args", `Image ${id} is there already`);
					if (last) {
						for (let i = 0; i < at; i++) {
							if ((await tx.get(pieces, { image: id, at: i })) === undefined)
								throw invalid("args", `Image ${id} is missing piece ${i}`);
						}
					}
					if (!row) tx.put(images, { id, session, item: "", mimeType: last ? mimeType : "", at: Date.now() });
					else if (last) tx.update(images, { id }, { mimeType });
					tx.put(pieces, { image: id, at, data });
					return null;
				}, ctx),
			image: ({ session, id }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(images, { id });
					if (row?.session !== session || !row.mimeType) throw invalid("args", `No image ${id} here`);
					const data: string[] = [];
					for (let at = 0; ; at++) {
						const piece = await tx.get(pieces, { image: id, at });
						if (!piece) break;
						data.push(piece.data);
					}
					return { mimeType: row.mimeType, data: data.join("") };
				}, ctx),
			viewed: ({ session }, ctx) =>
				self.tx(async (tx) => {
					tx.updateWhere(items, (row) => and(eq(row.session, session), eq(row.viewed, false), gt(row.ended, 0)), {
						viewed: true,
					});
					return null;
				}, ctx),
			read: (named, ctx) =>
				self.tx(async (tx) => {
					const row = await own(tx, named);
					if (row.ended > 0 && !row.read) tx.update(items, { id: row.id }, { viewed: true, read: true });
					return null;
				}, ctx),
			letGo: ({ session }, ctx) =>
				self.tx(async (tx) => {
					const now = Date.now();
					const rows = (await bySession(tx, session)).filter((row) => row.held);
					for (const row of rows)
						if (row.state === "queued") start(tx, row, now);
						else tx.update(items, { id: row.id }, { held: false, tries: 0, wakeAt: now });
					return null;
				}, ctx),
			unclosedWorks: ({ session }, ctx) =>
				self.tx(async (tx) => {
					const rows = await bySession(tx, session);
					return rows.flatMap((row) => (!row.closed && row.work ? [row.work] : []));
				}, ctx),
			forget: ({ session }, ctx) =>
				self.tx(async (tx) => {
					const rows = await collect(
						tx.rows(
							images,
							query(Images)
								.where((row) => eq(row.session, session))
								.orderBy((row) => row.id, "asc"),
						),
					);
					await drop(
						tx,
						rows.map((row) => row.id),
					);
					tx.deleteWhere(items, (row) => eq(row.session, session));
					tx.deleteWhere(shifts, (row) => eq(row.session, session));
					return null;
				}, ctx),
			forgetPersons: ({ persons }, ctx) =>
				self.tx(async (tx) => {
					if (persons.length === 0) return null;
					const gone = new Set(persons);
					const rows = await collect(
						tx.rows(
							shifts,
							query(Shifts).orderBy((row) => row.session, "asc"),
						),
					);
					for (const row of rows) {
						if (gone.has(row.by)) tx.update(shifts, { session: row.session }, { by: "" });
					}
					return null;
				}, ctx),
			still: (run, ctx) => self.tx(async (tx) => (await running(tx, run)) !== undefined, ctx),
			due: ({ now, again }, ctx) =>
				self.tx(async (tx) => {
					const rows = await collect(
						tx.rows(
							items,
							query(Items)
								.where((row) => lte(row.wakeAt, now))
								.orderBy((row) => row.wakeAt, "asc"),
						),
					);
					for (const row of rows) tx.update(items, { id: row.id }, { wakeAt: again });
					return rows.map((row) => ({ item: { ...work(row), wakeAt: again }, was: row.wakeAt }));
				}, ctx),
			look: (run, ctx) =>
				self.tx(async (tx) => {
					const row = await running(tx, run);
					if (row && row.wakeAt < NEVER) tx.update(items, { id: run.id }, { wakeAt: Date.now() });
					return null;
				}, ctx),
			shiftsDue: ({ now }, ctx) =>
				self.tx(async (tx) => {
					const rows = await collect(
						tx.rows(
							shifts,
							query(Shifts)
								.where((row) => lte(row.wakeAt, now))
								.orderBy((row) => row.wakeAt, "asc"),
						),
					);
					const toStart: Row[] = [];
					for (const { session } of rows) {
						for (const row of await queued(tx, session)) if (!row.archived && !row.held) toStart.push(row);
					}
					for (const { session, schedule, zone } of rows) {
						// However many nights were missed, the queue runs once.
						tx.update(shifts, { session }, { wakeAt: nextAfter(schedule, zone, now) });
					}
					for (const row of toStart) start(tx, row, now);
					return null;
				}, ctx),
			begun: ({ id, attempt, work: session }, ctx) =>
				self.tx(async (tx) => {
					const row = await running(tx, { id, attempt });
					if (row?.state !== "running" || row.work) return false;
					tx.update(items, { id }, { work: session, closed: false, tries: 0, wakeAt: Date.now() });
					return true;
				}, ctx),
			sent: (run, ctx) =>
				self.tx(async (tx) => {
					if (await running(tx, run)) tx.update(items, { id: run.id }, { sent: true });
					return null;
				}, ctx),
			end: ({ id, attempt, end }, ctx) =>
				self.tx(async (tx) => {
					const row = await running(tx, { id, attempt });
					if (row?.state !== "running") return false;
					const now = Date.now();
					const { state, urgent, shown = [], ...rest } = end;
					await attach(
						tx,
						{ session: row.session, id },
						[...row.images, ...shown.map((image) => image.id)],
						row.images,
					);
					const news = state === "done" || (state === "failed" && row.ping);
					tx.update(
						items,
						{ id },
						{
							...rest,
							state,
							shown,
							urgent: urgent ?? null,
							ended: now,
							told: !news,
							viewed: state === "stopped",
							read: state === "stopped",
							tries: 0,
							wakeAt: news || !row.closed ? now : NEVER,
						},
					);
					return true;
				}, ctx),
			closed: (run, ctx) =>
				self.tx(async (tx) => {
					const row = await running(tx, run);
					if (row)
						tx.update(items, { id: run.id }, { closed: true, tries: 0, ...(row.told ? { wakeAt: NEVER } : {}) });
					return null;
				}, ctx),
			remembered: (run, ctx) =>
				self.tx(async (tx) => {
					if (await running(tx, run)) tx.update(items, { id: run.id }, { remembered: true, tries: 0 });
					return null;
				}, ctx),
			told: (run, ctx) =>
				self.tx(async (tx) => {
					if (await running(tx, run)) tx.update(items, { id: run.id }, { told: true, held: false, wakeAt: NEVER });
					return null;
				}, ctx),
			hold: (run, ctx) =>
				self.tx(async (tx) => {
					const row = await running(tx, run);
					if (!row) return null;
					const back = row.state === "running" ? { state: "queued" as const, started: 0 } : {};
					tx.update(items, { id: run.id }, { ...back, held: true, tries: 0, wakeAt: NEVER });
					return null;
				}, ctx),
			later: ({ id, attempt, was, at, failed }, ctx) =>
				self.tx(async (tx) => {
					const row = await running(tx, { id, attempt });
					// Else something changed it meanwhile, and asked for the clock itself.
					if (row?.wakeAt === was) tx.update(items, { id }, { wakeAt: at, tries: failed ? row.tries + 1 : 0 });
					return null;
				}, ctx),
		};
	});
}
