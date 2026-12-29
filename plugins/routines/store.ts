// The routines as stored on the server, and every change of one: each reads and writes its row in one transaction.
import {
	arr,
	bool,
	eq,
	evolveTable,
	type FacetHost,
	int,
	invalid,
	json,
	lte,
	method,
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
import { Change, Draft, Routine, Unit } from "./contract.ts";
import { routinesPlugin as plugin } from "./plugin.ts";
import { checkZone, localZone, nextAfter, normal, type Stored, words } from "./schedule.ts";

/** Wait after `failures` in a row, in ms (2, 4, 8… seconds for 8 tries, then a minute). */
export function pause(failures: number): number {
	const k = ((failures - 1) % 8) + 1;
	return k < 8 ? 2 ** k * 1000 : 60_000;
}

/** A `wakeAt` that never comes: paused or held. */
export const NEVER = 8.64e15;
/** For a read that takes how many rows it may give: all there are. */
export const ALL = Number.MAX_SAFE_INTEGER - 1;

const StoredSchedule = union([obj({ at: str() }), obj({ every: Unit, n: int(), time: str(), from: str() })]);

/** `dueAt`: the time it is due by its schedule. `wakeAt`: when to try to fire it, later than that after a failure. */
export const RowsV1 = plugin.table("routines", {
	version: 1,
	columns: {
		id: str(),
		session: SessionId,
		name: str(),
		prompt: str(),
		schedule: json(
			union([
				obj({ at: str() }),
				obj({ every: oneOf("hours", "days", "weekdays", "weeks", "months"), n: int(), time: str(), from: str() }),
			]),
			{ version: 1 },
		),
		zone: str(),
		steer: bool(),
		paused: bool(),
		held: bool(),
		dueAt: int(),
		wakeAt: int(),
		tries: int(),
		lastAt: int({ default: 0 }),
	},
	key: ["id"],
	indexes: { by_session: ["session", "id"], by_wake: ["wakeAt", "id"] },
});

/** Version 2: every so many minutes too. */
const Rows = evolveTable(RowsV1, (t) =>
	t.json("schedule", json(StoredSchedule, { version: 2, migrate: (old) => old as Stored })),
);

/** What firing a routine needs. */
export const Due = obj({
	id: str(),
	session: SessionId,
	name: str(),
	prompt: str(),
	when: str(),
	zone: str(),
	steer: bool(),
	dueAt: int(),
	lastAt: int(),
});
export type Due = Static<typeof Due>;

const Named = obj({ session: SessionId, id: str() });

/** For the plugin's own server code: it checks no caller. */
export const Store = plugin.local("store", {
	version: 2,
	params: {},
	members: {
		routines: queries(Routine, { ofSession: obj({ session: SessionId }) }),
		wakes: queries(obj({ wakeAt: int() }), { first: obj({}) }),
		create: method(obj({ session: SessionId, draft: Draft }), Routine),
		edit: method(obj({ session: SessionId, change: Change }), Routine),
		setPaused: method(obj({ ...{ session: SessionId, id: str() }, paused: bool() }), Routine),
		remove: method(Named),
		one: method(Named, Due),
		/** Those to fire by `now`, the longest due first. One still here at `again` is given again. */
		due: method(obj({ now: int(), again: int() }), arr(Due)),
		/**
		 * It fired at `at`: for the time `dueAt`, so it moves on to its next or, a single one, goes. Without `dueAt` it
		 * was run by hand, and its schedule stays.
		 */
		fired: method(obj({ id: str(), at: int(), dueAt: opt(int()) })),
		/** It couldn't be sent: `held` until `letGo`, or tried again later. */
		failed: method(obj({ id: str(), dueAt: int(), now: int(), held: bool() })),
		letGo: method(obj({ session: SessionId })),
		forget: method(obj({ session: SessionId })),
	},
});

type Row = {
	id: string;
	name: string;
	prompt: string;
	schedule: Stored;
	zone: string;
	steer: boolean;
	paused: boolean;
	held: boolean;
	dueAt: number;
	tries: number;
	lastAt: number;
};
const shown = (row: Row): Routine => ({
	id: row.id,
	name: row.name,
	prompt: row.prompt,
	schedule: row.schedule,
	zone: row.zone,
	when: words(row.schedule),
	steer: row.steer,
	state: row.paused ? "paused" : row.held ? "held" : row.tries > 0 ? "retrying" : "scheduled",
	next: row.dueAt,
	last: row.lastAt || null,
});
const due = (row: Row & { session: SessionId }): Due => ({
	id: row.id,
	session: row.session,
	name: row.name,
	prompt: row.prompt,
	when: words(row.schedule),
	zone: row.zone,
	steer: row.steer,
	dueAt: row.dueAt,
	lastAt: row.lastAt,
});

function upcoming(schedule: Stored, zone: string, now: number): number {
	const at = nextAfter(schedule, zone, now);
	if (at === undefined) {
		throw invalid(
			"args",
			"at" in schedule
				? `That time has passed: ${words(schedule)} (${zone})`
				: `Schedule is out of range: ${words(schedule)} (${zone})`,
		);
	}
	return at;
}

export function serveStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(Store, (_params, self) => {
		const rows = self.table(Rows);
		type Tx = Parameters<Parameters<typeof self.tx>[0]>[0];
		const own = async (tx: Tx, { session, id }: { session: SessionId; id: string }) => {
			const row = await tx.get(rows, { id });
			if (row?.session !== session) throw invalid("args", `No routine ${id} here`);
			return row;
		};
		const clean = (text: string, what: string) => {
			const said = text.trim();
			if (!said) throw invalid("args", `${what} is empty`);
			return said;
		};
		return {
			routines: self.queries(
				rows,
				{
					map: shown,
					reads: [
						"id",
						"name",
						"prompt",
						"schedule",
						"zone",
						"steer",
						"paused",
						"held",
						"dueAt",
						"tries",
						"lastAt",
					],
				},
				{
					// Index `by_session`: session fixed, oldest id first.
					ofSession: ({ session }: { session: SessionId }) =>
						query(Rows)
							.where((row) => eq(row.session, session))
							.orderBy((row) => row.id, "asc"),
				},
			),
			wakes: self.queries(
				rows,
				{ map: ({ wakeAt }) => ({ wakeAt }), reads: ["wakeAt"] },
				// Index `by_wake`: earliest wakeAt first.
				{ first: (_all: object) => query(Rows).orderBy((row) => row.wakeAt, "asc") },
			),
			create: ({ session, draft }, ctx) =>
				self.tx(async (tx) => {
					// Index `by_session` (reverse): newest routine in this session for default zone inheritance.
					const { items } = await tx.page(
						rows,
						query(Rows)
							.where((row) => eq(row.session, session))
							.orderBy((row) => row.id, "desc"),
						1,
					);
					const now = Date.now();
					const zone = checkZone(draft.zone ?? items[0]?.zone ?? localZone());
					const schedule = normal(draft.schedule, zone, now);
					const dueAt = upcoming(schedule, zone, now);
					const row = {
						id: uuidv7(),
						session,
						name: clean(draft.name, "name"),
						prompt: clean(draft.prompt, "prompt"),
						schedule,
						zone,
						steer: draft.steer ?? false,
						paused: false,
						held: false,
						dueAt,
						wakeAt: dueAt,
						tries: 0,
						lastAt: 0,
					};
					tx.put(rows, row);
					return shown(row);
				}, ctx),
			edit: ({ session, change }, ctx) =>
				self.tx(async (tx) => {
					const row = await own(tx, { session, id: change.id });
					const patch: Partial<typeof row> = {
						...(change.name === undefined ? {} : { name: clean(change.name, "name") }),
						...(change.prompt === undefined ? {} : { prompt: clean(change.prompt, "prompt") }),
						...(change.steer === undefined ? {} : { steer: change.steer }),
					};
					if (change.schedule !== undefined || (change.zone !== undefined && change.zone !== row.zone)) {
						const now = Date.now();
						const zone = checkZone(change.zone ?? row.zone);
						const schedule = normal(change.schedule ?? row.schedule, zone, now);
						const dueAt = upcoming(schedule, zone, now);
						patch.zone = zone;
						patch.schedule = schedule;
						patch.dueAt = dueAt;
						patch.wakeAt = row.paused ? NEVER : dueAt;
						patch.held = false;
						patch.tries = 0;
					}
					if (Object.keys(patch).length > 0) tx.update(rows, { id: row.id }, patch);
					return shown({ ...row, ...patch });
				}, ctx),
			setPaused: ({ session, id, paused }, ctx) =>
				self.tx(async (tx) => {
					const row = await own(tx, { session, id });
					if (row.paused === paused) return shown(row);
					// What a repeating one missed while paused was not wanted; a single one still is.
					const dueAt = paused ? row.dueAt : (nextAfter(row.schedule, row.zone, Date.now()) ?? row.dueAt);
					const patch = { paused, held: false, tries: 0, dueAt, wakeAt: paused ? NEVER : dueAt };
					tx.update(rows, { id }, patch);
					return shown({ ...row, ...patch });
				}, ctx),
			remove: ({ session, id }, ctx) =>
				self.tx(async (tx) => {
					await own(tx, { session, id });
					tx.delete(rows, { id });
					return null;
				}, ctx),
			one: (named, ctx) => self.tx(async (tx) => due(await own(tx, named)), ctx),
			due: ({ now, again }, ctx) =>
				self.tx(async (tx) => {
					// Index `by_wake`: due rows oldest wakeAt first.
					const { items } = await tx.page(
						rows,
						query(Rows)
							.where((row) => lte(row.wakeAt, now))
							.orderBy((row) => row.wakeAt, "asc"),
						ALL,
					);
					for (const { id } of items) tx.update(rows, { id }, { wakeAt: again });
					return items.map(due);
				}, ctx),
			fired: ({ id, at, dueAt }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, { id });
					if (row === undefined) return null;
					// Edited while it was sent: the new schedule stands.
					if (dueAt === undefined || row.dueAt !== dueAt) {
						tx.update(rows, { id }, { lastAt: at });
						return null;
					}
					// However many times were missed, the next one is still to come.
					const next = nextAfter(row.schedule, row.zone, Math.max(at, dueAt));
					if (next === undefined) tx.delete(rows, { id });
					else
						tx.update(
							rows,
							{ id },
							{ lastAt: at, dueAt: next, wakeAt: row.paused ? NEVER : next, held: false, tries: 0 },
						);
					return null;
				}, ctx),
			failed: ({ id, dueAt, now, held }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, { id });
					if (row === undefined || row.dueAt !== dueAt || row.paused) return null;
					const wakeAt = held ? NEVER : now + pause(row.tries + 1);
					tx.update(rows, { id }, { held, tries: held ? 0 : row.tries + 1, wakeAt });
					return null;
				}, ctx),
			letGo: ({ session }, ctx) =>
				self.tx(async (tx) => {
					// Index `by_session`: all rows of this session.
					const { items } = await tx.page(
						rows,
						query(Rows)
							.where((row) => eq(row.session, session))
							.orderBy((row) => row.id, "asc"),
						ALL,
					);
					for (const row of items)
						if (!row.paused && (row.held || row.tries > 0))
							tx.update(rows, { id: row.id }, { held: false, tries: 0, wakeAt: row.dueAt });
					return null;
				}, ctx),
			forget: ({ session }, ctx) =>
				self.tx(async (tx) => {
					// Index `by_session`.
					tx.deleteWhere(rows, (row) => eq(row.session, session));
					return null;
				}, ctx),
		};
	});
}
