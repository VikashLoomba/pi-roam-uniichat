// Direct SQLite store tests for Night Shift (`serveStore` on `openStore` + `openNodeSqliteDatabase`, zero workers):
// - `ShiftsV1 -> Shifts` v2 table migration on a persisted SQLite file (`docs/data.md`)
// - `EXPLAIN QUERY PLAN` verification on every real Chord-generated query (Rule 6, catches Bug S1)
// - `shiftsDue({ now })` scheduling, missed-nights coalescing, archived/held exclusion, and `on: false`
// - Item state machine, `putImage` missing-piece & SVG split (Bug S2 & Q1), `archived` pagination (> 50),
//   `due`/`later`/`begun`/`hold`/`letGo`/`still`/`unclosedWorks`/`forget`/`forgetPersons`, and `bring` idempotency.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	createHost,
	defineFacet,
	type Facet,
	type Host,
	method,
	obj,
	openStore,
	type PiRoamPrincipal,
	type Reference,
	Server,
	type SessionId,
	sqliteBackend,
} from "@earendil-works/pi-roam/v1";
import { callerKey, openNodeSqliteDatabase } from "@earendil-works/pi-roam/v1/server";
import { ids, refused } from "@earendil-works/pi-roam/v1/testing";
import { nightPlugin } from "../plugin.ts";
import { NEVER, ShiftsV1, Store, serveStore } from "../store.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const SVG_B64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString("base64");

type SqliteDb = Awaited<ReturnType<typeof openNodeSqliteDatabase>>;
type RecordedSql = { readonly sql: string; readonly params: readonly unknown[] };

type SqliteExec = Pick<SqliteDb, "exec" | "run" | "runCounted" | "get" | "all">;

/** Wraps `db` to record every SQL statement executed against Night Shift's tables for `EXPLAIN QUERY PLAN`. */
function recordingDb(db: SqliteDb, log: RecordedSql[]): SqliteDb {
	const wrapExec = (ex: SqliteExec): SqliteExec => ({
		exec: (sql) => ex.exec(sql),
		run: (sql, ...params) => {
			log.push({ sql, params });
			return ex.run(sql, ...params);
		},
		runCounted: (sql, ...params) => {
			log.push({ sql, params });
			return ex.runCounted(sql, ...params);
		},
		get: (sql, ...params) => {
			log.push({ sql, params });
			return ex.get(sql, ...params);
		},
		all: (sql, ...params) => {
			log.push({ sql, params });
			return ex.all(sql, ...params);
		},
	});
	return {
		...wrapExec(db),
		transaction: (cb) => db.transaction((tx) => cb(wrapExec(tx))),
		close: () => db.close(),
	} as SqliteDb;
}

async function withStoreHost(
	path: string,
	facet: Facet<PiRoamPrincipal>,
	work: (host: Host<PiRoamPrincipal>, db: SqliteDb, recorded: RecordedSql[]) => Promise<void>,
) {
	const recorded: RecordedSql[] = [];
	const rawDb = await openNodeSqliteDatabase(path);
	const store = await openStore(sqliteBackend(recordingDb(rawDb, recorded)), context);
	const host = createHost<PiRoamPrincipal>({
		address: Server(),
		principal: { kind: "server" },
		principalKey: callerKey,
		store,
		onError: (error) => assert.fail(`unexpected host error: ${JSON.stringify(error)}`),
	});
	try {
		await host.load([{ name: nightPlugin.name, facet }], context);
		await work(host, rawDb, recorded);
	} finally {
		await host.close(context);
		await store.close(context);
	}
}

describe("ShiftsV1 -> Shifts v2 SQLite migration", () => {
	it("reads a version-1 shifts row cleanly under current serveStore and updates to minutes (v2)", async () => {
		const dir = await mkdtemp(join(tmpdir(), "night-shift-mig-"));
		const dbPath = join(dir, "store.sqlite");
		const s1 = ids.session("mig-s1");
		const OldStore = nightPlugin.local("store", {
			version: 1,
			params: {},
			members: { seed: method(obj({})) },
		});
		const oldFacet = defineFacet((host) => {
			host.serve(OldStore, (_params, self) => {
				const shifts = self.table(ShiftsV1);
				return {
					seed: (_args, ctx) =>
						self.tx(async (tx) => {
							tx.put(shifts, {
								session: s1,
								on: true,
								schedule: { every: "days", n: 1, time: "02:00", from: "2027-01-01" },
								zone: "UTC",
								by: "p1",
								wakeAt: Date.parse("2027-01-02T02:00:00Z"),
							});
							return null;
						}, ctx),
				};
			});
		});

		try {
			await withStoreHost(dbPath, oldFacet, async (host) => {
				await (await host.get(OldStore, {}, context)).seed({}, context);
			});
			await withStoreHost(dbPath, defineFacet(serveStore), async (host) => {
				const store = await host.get(Store, {}, context);
				const page = await store.shifts.ofSession.page({ session: s1 }, 10, context);
				assert.equal(page.items.length, 1);
				assert.equal(page.items[0]!.when, "every day at 02:00");
				assert.equal(await store.by({ session: s1 }, context), "p1");
				const updated = await store.setShift(
					{ session: s1, change: { schedule: { every: "minutes", n: 15, time: "09:00", from: "2027-01-01" } } },
					context,
				);
				assert.equal(updated.when, "every 15 minutes, from 09:00");
			});
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("SQLite query plans (Rule 6, Bug S1)", () => {
	it("executes every Store query via an index with zero full table scans and zero temp B-tree sorts", async () => {
		const dir = await mkdtemp(join(tmpdir(), "night-shift-plans-"));
		const dbPath = join(dir, "store.sqlite");
		const s1 = ids.session("plan-s1");
		const w1 = ids.session("plan-w1");
		try {
			await withStoreHost(dbPath, defineFacet(serveStore), async (host, db, recorded) => {
				const store = await host.get(Store, {}, context);
				// Seed items, shifts, and images so SQLite evaluates real table statistics.
				await store.putImage(
					{ session: s1, piece: { id: "img-1", at: 0, data: PNG_B64, mimeType: "image/png", last: true } },
					context,
				);
				const a = await store.add(
					{ session: s1, draft: { prompt: "first", images: ["img-1"], zone: "UTC" } },
					context,
				);
				const b = await store.add({ session: s1, draft: { prompt: "second", run: true, zone: "UTC" } }, context);
				await store.begun({ id: b.id, attempt: 1, work: w1 }, context);
				await store.setArchived({ session: s1, id: a.id, archived: true }, context);
				await store.hold({ id: b.id, attempt: 1 }, context);
				await store.used({ session: s1, by: "p1", zone: "UTC" }, context);

				recorded.length = 0;
				// Exercise every query path in `store.ts`.
				await store.items.active.page({ session: s1 }, 50, context);
				await store.shifts.ofSession.page({ session: s1 }, 1, context);
				await store.jobs.ofWork.page({ work: w1 }, 1, context);
				await store.wakes.first.page({}, 1, context);
				await store.shiftWakes.first.page({}, 1, context);
				await store.archived({ session: s1 }, context);
				await store.ofWork({ work: w1 }, context);
				await store.due({ now: Date.now() + DAY, again: Date.now() + 2 * DAY }, context);
				await store.shiftsDue({ now: Date.now() + 2 * DAY }, context);
				const c = await store.add({ session: s1, draft: { prompt: "to remove", zone: "UTC" } }, context);
				await store.remove({ session: s1, id: c.id }, context);
				await store.letGo({ session: s1 }, context);
				await store.unclosedWorks({ session: s1 }, context);
				await store.viewed({ session: s1 }, context);
				await store.forgetPersons({ persons: ["p1"] }, context);
				await store.forget({ session: s1 }, context);

				const ownTables = /"vikash\.uniichat-nightshift\.store:/;
				const checked = new Set<string>();
				for (const { sql, params } of recorded) {
					if (!ownTables.test(sql) || /^(INSERT|CREATE|PRAGMA)/i.test(sql.trim())) continue;
					if (checked.has(sql)) continue;
					checked.add(sql);
					const plan = await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...(params as never[]));
					const details = plan.map((row) => row.detail).join(" | ");
					assert.ok(!/USE TEMP B-TREE/i.test(details), `temp B-tree sort in plan:\nSQL: ${sql}\nPLAN: ${details}`);
					// A bare table `SCAN "..."` without `USING ... INDEX` or `PRIMARY KEY` is a full table scan.
					// `forgetPersons` intentionally walks `shifts` in PK order (`WITHOUT ROWID` PK scan over tiny table).
					const isShiftsPkWalk =
						/FROM "vikash\.uniichat-nightshift\.store:vikash\.uniichat-nightshift\.shifts" ORDER BY "session" ASC/i.test(
							sql,
						);
					if (!isShiftsPkWalk) {
						assert.ok(
							!/\bSCAN "vikash\.uniichat-nightshift\.store:[^"]+"(?! USING (?:COVERING )?INDEX)/i.test(details),
							`unindexed table scan:\nSQL: ${sql}\nPLAN: ${details}`,
						);
					}
				}
				assert.ok(checked.size >= 10, `expected >= 10 distinct SQL statements checked, saw ${checked.size}`);
			});
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("Store transactions and invariants", () => {
	let dir: string;
	let host: Host<PiRoamPrincipal>;
	let store: Reference<typeof Store>;
	let chordStore: Awaited<ReturnType<typeof openStore>>;
	let seq = 0;

	const newSession = (): SessionId => ids.session(`st-${++seq}`);

	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "night-shift-store-"));
		const db = await openNodeSqliteDatabase(join(dir, "store.sqlite"));
		chordStore = await openStore(sqliteBackend(db), context);
		host = createHost<PiRoamPrincipal>({
			address: Server(),
			principal: { kind: "server" },
			principalKey: callerKey,
			store: chordStore,
			onError: (error) => assert.fail(`unexpected host error: ${JSON.stringify(error)}`),
		});
		await host.load([{ name: nightPlugin.name, facet: defineFacet(serveStore) }], context);
		store = await host.get(Store, {}, context);
	});

	after(async () => {
		await host?.close(context);
		await chordStore?.close(context);
		await rm(dir, { recursive: true, force: true });
	});

	it("validates draft inputs, defaults image-only title to 'Images', and rejects edits while running", async () => {
		const s = newSession();
		await refused(store.add({ session: s, draft: { prompt: "   ", zone: "UTC" } }, context), "invalid");
		await refused(
			store.add({ session: s, draft: { prompt: "x", images: ["missing"], zone: "UTC" } }, context),
			"invalid",
		);

		await store.putImage(
			{ session: s, piece: { id: "img-a", at: 0, data: PNG_B64, mimeType: "image/png", last: true } },
			context,
		);
		const imgOnly = await store.add({ session: s, draft: { prompt: "", images: ["img-a"], zone: "UTC" } }, context);
		assert.equal(imgOnly.title, "Images");
		assert.equal(imgOnly.images, 1);

		const running = await store.add({ session: s, draft: { prompt: "go", run: true, zone: "UTC" } }, context);
		assert.equal(running.state, "running");
		await refused(store.change({ session: s, change: { id: running.id, prompt: "nope" } }, context), "invalid");
	});

	it("rejects missing pieces on last=true (Bug S2), rejects SVG for task images (Q1), and allows SVG for reports", async () => {
		const s = newSession();
		// Missing piece 0 -> must reject finalizing piece 1.
		await refused(
			store.putImage(
				{ session: s, piece: { id: "gap", at: 1, data: PNG_B64, mimeType: "image/png", last: true } },
				context,
			),
			"invalid",
		);
		// Multi-piece upload in order succeeds and reassembles byte-identically.
		await store.putImage(
			{ session: s, piece: { id: "two", at: 0, data: PNG_B64.slice(0, 20), mimeType: "image/png", last: false } },
			context,
		);
		await refused(store.image({ session: s, id: "two" }, context), "invalid");
		await store.putImage(
			{ session: s, piece: { id: "two", at: 1, data: PNG_B64.slice(20), mimeType: "image/png", last: true } },
			context,
		);
		assert.deepEqual(await store.image({ session: s, id: "two" }, context), { mimeType: "image/png", data: PNG_B64 });
		// Duplicate complete image id is rejected.
		await refused(
			store.putImage(
				{ session: s, piece: { id: "two", at: 0, data: PNG_B64, mimeType: "image/png", last: true } },
				context,
			),
			"invalid",
		);
		// SVG refused on task upload (default allowSvg=false) and accepted on report upload (allowSvg=true).
		await refused(
			store.putImage(
				{ session: s, piece: { id: "svg-task", at: 0, data: SVG_B64, mimeType: "image/svg+xml", last: true } },
				context,
			),
			"invalid",
		);
		await store.putImage(
			{
				session: s,
				piece: { id: "svg-rep", at: 0, data: SVG_B64, mimeType: "image/svg+xml", last: true },
				allowSvg: true,
			},
			context,
		);
		assert.equal((await store.image({ session: s, id: "svg-rep" }, context)).mimeType, "image/svg+xml");
	});

	it("starts due shifts once across missed nights, skips archived/held items, and respects on=false", async () => {
		const s = newSession();
		const q1 = await store.add({ session: s, draft: { prompt: "active queued", zone: "UTC" } }, context);
		const qArch = await store.add({ session: s, draft: { prompt: "archived queued", zone: "UTC" } }, context);
		const qHeld = await store.add({ session: s, draft: { prompt: "held queued", run: true, zone: "UTC" } }, context);
		await store.setArchived({ session: s, id: qArch.id, archived: true }, context);
		await store.hold({ id: qHeld.id, attempt: 1 }, context);

		const shift = await store.setShift(
			{ session: s, change: { on: true, schedule: { every: "days", time: "02:00" }, zone: "UTC" } },
			context,
		);
		const next = shift.next!;
		// Before due: nothing starts, next unchanged.
		await store.shiftsDue({ now: next - 1 }, context);
		assert.equal((await store.item({ session: s, id: q1.id }, context)).state, "queued");
		assert.equal((await store.shifts.ofSession.page({ session: s }, 1, context)).items[0]!.next, next);

		// At due: q1 starts, archived and held stay queued, next advances by 1 day.
		await store.shiftsDue({ now: next }, context);
		assert.equal((await store.item({ session: s, id: q1.id }, context)).state, "running");
		assert.equal((await store.item({ session: s, id: qArch.id }, context)).state, "queued");
		assert.equal((await store.item({ session: s, id: qHeld.id }, context)).state, "queued");
		assert.equal((await store.shifts.ofSession.page({ session: s }, 1, context)).items[0]!.next, next + DAY);

		// Missed 3 nights: a new queued item starts once and next jumps 4 days from the original due time.
		const late = await store.add({ session: s, draft: { prompt: "late", zone: "UTC" } }, context);
		await store.shiftsDue({ now: next + 3 * DAY + HOUR }, context);
		assert.equal((await store.item({ session: s, id: late.id }, context)).state, "running");
		assert.equal((await store.shifts.ofSession.page({ session: s }, 1, context)).items[0]!.next, next + 4 * DAY);

		// Schedule off: never fires.
		const offItem = await store.add({ session: s, draft: { prompt: "manual only", zone: "UTC" } }, context);
		const offShift = await store.setShift({ session: s, change: { on: false } }, context);
		assert.equal(offShift.next, null);
		await store.shiftsDue({ now: next + 30 * DAY }, context);
		assert.equal((await store.item({ session: s, id: offItem.id }, context)).state, "queued");
	});

	it("fences run attempts in begun/end/later/still and releases both queued-held and ended-held items in letGo", async () => {
		const s = newSession();
		const w1 = ids.session("w-fence-1");
		const w2 = ids.session("w-fence-2");
		const item = await store.add({ session: s, draft: { prompt: "work", run: true, zone: "UTC" } }, context);
		assert.equal(await store.still({ id: item.id, attempt: 1 }, context), true);
		assert.equal(await store.begun({ id: item.id, attempt: 1, work: w1 }, context), true);
		// Second begun on same attempt is rejected.
		assert.equal(await store.begun({ id: item.id, attempt: 1, work: w2 }, context), false);
		assert.deepEqual(await store.unclosedWorks({ session: s }, context), [w1]);

		// `due` moves wakeAt to `again`; `later` ignores stale `was` and tracks `tries` on failure.
		const now = Date.now();
		const again = now + 30_000;
		const dueRows = await store.due({ now: now + 1000, again }, context);
		const picked = dueRows.find((r) => r.item.id === item.id)!;
		assert.equal(picked.item.wakeAt, again);
		await store.later({ id: item.id, attempt: 1, was: again - 1, at: now + 5000, failed: true }, context);
		assert.equal((await store.one({ session: s, id: item.id }, context)).tries, 0, "stale was ignored");
		await store.later({ id: item.id, attempt: 1, was: again, at: now + 5000, failed: true }, context);
		assert.equal((await store.one({ session: s, id: item.id }, context)).tries, 1);

		// End, close, hold ended item, then letGo wakes it back up.
		await store.end({ id: item.id, attempt: 1, end: { state: "done", report: "R", summary: "S" } }, context);
		assert.deepEqual(await store.unclosedWorks({ session: s }, context), [w1], "unclosed until closed() called");
		await store.closed({ id: item.id, attempt: 1 }, context);
		assert.deepEqual(await store.unclosedWorks({ session: s }, context), []);
		await store.hold({ id: item.id, attempt: 1 }, context);
		assert.equal((await store.one({ session: s, id: item.id }, context)).wakeAt, NEVER);
		await store.letGo({ session: s }, context);
		assert.ok((await store.one({ session: s, id: item.id }, context)).wakeAt < NEVER);

		// Retry bumps attempt to 2 -> old attempt 1 is no longer `still`.
		await store.run({ session: s, id: item.id }, context);
		assert.equal(await store.still({ id: item.id, attempt: 1 }, context), false);
		assert.equal(await store.still({ id: item.id, attempt: 2 }, context), true);
	});

	it("paginates more than 50 archived items cleanly with before cursor and more flag", async () => {
		const s = newSession();
		for (let i = 0; i < 55; i++) {
			const added = await store.add({ session: s, draft: { prompt: `item ${i}`, zone: "UTC" } }, context);
			await store.setArchived({ session: s, id: added.id, archived: true }, context);
		}
		const page1 = await store.archived({ session: s }, context);
		assert.equal(page1.items.length, 50);
		assert.equal(page1.more, true);
		const page2 = await store.archived({ session: s, before: page1.items.at(-1)!.id }, context);
		assert.equal(page2.items.length, 5);
		assert.equal(page2.more, false);
		assert.equal(new Set([...page1.items, ...page2.items].map((i) => i.id)).size, 55);
	});

	it("imports ended items idempotently via bring() and clears shift owners via forgetPersons()", async () => {
		const s = newSession();
		const ended = {
			key: "ext-1",
			title: "Imported",
			prompt: "Check logs",
			images: [{ data: PNG_B64, mimeType: "image/png" }],
			report: "[URGENT: hot]\nSummary: Found it.\n\nDetails.\n\n## Open Questions\n\n- Next?",
			error: "",
			urgent: null,
			questions: false,
			archived: false,
			created: 1_700_000_000_000,
			started: 1_700_000_001_000,
			ended: 1_700_000_002_000,
		};
		await store.bring({ session: s, items: [ended] }, context);
		await store.bring({ session: s, items: [ended] }, context); // idempotent replay
		const listed = (await store.items.active.page({ session: s }, 10, context)).items;
		assert.equal(listed.length, 1);
		assert.equal(listed[0]!.state, "done");
		assert.equal(listed[0]!.urgent, "hot");
		assert.equal(listed[0]!.questions, true);
		assert.equal(listed[0]!.remembered, true);
		assert.equal(listed[0]!.viewed, true);
		assert.equal(listed[0]!.read, true);

		await store.used({ session: s, by: "person-a", zone: "UTC" }, context);
		assert.equal(await store.by({ session: s }, context), "person-a");
		await store.forgetPersons({ persons: ["person-a"] }, context);
		assert.equal(await store.by({ session: s }, context), null);
	});
});
