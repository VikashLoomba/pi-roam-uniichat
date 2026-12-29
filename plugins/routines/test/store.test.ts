// Store, SQLite migration (RowsV1 -> Rows v2), query-plan (Rule 6), and state-machine tests for `store.ts`.
// Runs `serveStore(host)` directly on real SQLite (`openStore` + `openNodeSqliteDatabase`, matching `docs/data.md`)
// with zero browser or session worker overhead.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	bool,
	BACKGROUND_CONTEXT as context,
	createHost,
	defineFacet,
	type Facet,
	type Host,
	int,
	method,
	obj,
	oneOf,
	openStore,
	type PiRoamPrincipal,
	Server,
	SessionId,
	sqliteBackend,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { callerKey, openNodeSqliteDatabase } from "@earendil-works/pi-roam/v1/server";
import { ids, refused } from "@earendil-works/pi-roam/v1/testing";
import { routinesPlugin } from "../plugin.ts";
import { NEVER, pause, RowsV1, Store, serveStore } from "../store.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const S1 = ids.session("s1");
const S2 = ids.session("s2");

const TABLE = '"vikash.uniichat-routines.store:vikash.uniichat-routines.routines"';
const IDX_SESSION = "vikash.uniichat-routines.store:vikash.uniichat-routines.routines:by_session";
const IDX_WAKE = "vikash.uniichat-routines.store:vikash.uniichat-routines.routines:by_wake";

const storeFacet = defineFacet((host) => serveStore(host));

/** Version-1 store contract sharing `Store`'s exact object name so it writes to the same SQLite table. */
const StoreV1 = routinesPlugin.local("store", {
	version: 1,
	params: {},
	members: {
		put: method(
			obj({
				id: str(),
				session: SessionId,
				name: str(),
				prompt: str(),
				schedule: union([
					obj({ at: str() }),
					obj({
						every: oneOf("hours", "days", "weekdays", "weeks", "months"),
						n: int(),
						time: str(),
						from: str(),
					}),
				]),
				zone: str(),
				steer: bool(),
				paused: bool(),
				held: bool(),
				dueAt: int(),
				wakeAt: int(),
				tries: int(),
				lastAt: int(),
			}),
		),
	},
});

const v1Facet = defineFacet((host) => {
	host.serve(StoreV1, (_params, self) => {
		const rows = self.table(RowsV1);
		return {
			put: (row, ctx) =>
				self.tx(async (tx) => {
					tx.put(rows, row);
					return null;
				}, ctx),
		};
	});
});

async function onStore(
	path: string,
	facet: Facet<PiRoamPrincipal>,
	work: (host: Host<PiRoamPrincipal>) => Promise<void>,
) {
	const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(path)), context);
	const host = createHost<PiRoamPrincipal>({
		address: Server(),
		principal: { kind: "server" },
		principalKey: callerKey,
		store,
		onError: (error) => assert.fail(`unexpected host error: ${error.kind}`),
	});
	try {
		await host.load([{ name: routinesPlugin.name, facet }], context);
		await work(host);
	} finally {
		await host.close(context);
		await store.close(context);
	}
}

type OpenedStore = {
	readonly host: Host<PiRoamPrincipal>;
	close(): Promise<void>;
};

async function openFreshStore(): Promise<OpenedStore> {
	const dir = await mkdtemp(join(tmpdir(), "routines-store-"));
	const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(join(dir, "store.db"))), context);
	const host = createHost<PiRoamPrincipal>({
		address: Server(),
		principal: { kind: "server" },
		principalKey: callerKey,
		store,
		onError: (error) => assert.fail(`unexpected host error: ${error.kind}`),
	});
	await host.load([{ name: routinesPlugin.name, facet: storeFacet }], context);
	return {
		host,
		close: async () => {
			try {
				await host.close(context);
				await store.close(context);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},
	};
}

describe("Store CRUD, validation, zone inheritance, and scale", () => {
	let opened: OpenedStore;

	beforeEach(async () => {
		opened = await openFreshStore();
	});

	afterEach(async () => {
		await opened?.close();
	});

	const storeOf = () => opened.host.get(Store, {}, context);

	it("trims name/prompt, inherits newest routine zone in the same session, and validates inputs", async () => {
		const store = await storeOf();
		const first = await store.create(
			{
				session: S1,
				draft: {
					name: "  Morning  ",
					prompt: "  Summarize news.  ",
					schedule: { every: "days", time: "09:00" },
					zone: "Asia/Tokyo",
				},
			},
			context,
		);
		assert.equal(first.name, "Morning");
		assert.equal(first.prompt, "Summarize news.");
		assert.equal(first.zone, "Asia/Tokyo");
		assert.equal(first.state, "scheduled");

		// Second routine without explicit zone inherits the newest routine's zone in S1.
		const second = await store.create(
			{
				session: S1,
				draft: { name: "Follow-up", prompt: "Check inbox.", schedule: { every: "hours", n: 2, time: "10:00" } },
			},
			context,
		);
		assert.equal(second.zone, "Asia/Tokyo");

		await refused(
			store.create(
				{
					session: S1,
					draft: { name: "   ", prompt: "ok", schedule: { every: "days", time: "09:00" }, zone: "UTC" },
				},
				context,
			),
			"invalid",
		);
		await refused(
			store.create(
				{
					session: S1,
					draft: { name: "ok", prompt: "   ", schedule: { every: "days", time: "09:00" }, zone: "UTC" },
				},
				context,
			),
			"invalid",
		);
		await refused(
			store.create(
				{ session: S1, draft: { name: "old", prompt: "ok", schedule: { at: "2020-01-01T00:00" }, zone: "UTC" } },
				context,
			),
			"invalid",
		);
		await refused(
			store.create(
				{
					session: S1,
					draft: {
						name: "bad-zone",
						prompt: "ok",
						schedule: { every: "days", time: "09:00" },
						zone: "2026-01-01T00:00Z[UTC]",
					},
				},
				context,
			),
			"invalid",
		);
		await refused(
			store.create(
				{
					session: S1,
					draft: {
						name: "overflow",
						prompt: "ok",
						schedule: { every: "months", n: 10_000_000, time: "09:00", from: "2020-01-01" },
						zone: "UTC",
					},
				},
				context,
			),
			"invalid",
		);
	});

	it("preserves held/retrying/dueAt on non-schedule edits, resets them on schedule or zone changes, and isolates sessions", async () => {
		const store = await storeOf();
		const r = await store.create(
			{
				session: S1,
				draft: { name: "Brief", prompt: "Original", schedule: { every: "days", time: "09:00" }, zone: "UTC" },
			},
			context,
		);
		await store.failed({ id: r.id, dueAt: r.next, now: r.next, held: true }, context);

		const renamed = await store.edit({ session: S1, change: { id: r.id, name: "New Brief", steer: true } }, context);
		assert.equal(renamed.name, "New Brief");
		assert.equal(renamed.steer, true);
		assert.equal(renamed.state, "held");
		assert.equal(renamed.next, r.next);

		const rezoned = await store.edit({ session: S1, change: { id: r.id, zone: "America/New_York" } }, context);
		assert.equal(rezoned.zone, "America/New_York");
		assert.equal(rezoned.state, "scheduled");

		// Cross-session access to S1's routine from S2 is refused.
		await refused(store.one({ session: S2, id: r.id }, context), "invalid");
		await refused(store.edit({ session: S2, change: { id: r.id, name: "Hijack" } }, context), "invalid");
		await refused(store.setPaused({ session: S2, id: r.id, paused: true }, context), "invalid");
		await refused(store.remove({ session: S2, id: r.id }, context), "invalid");
	});

	it("stores and lists 60 large routines in creation order without hidden caps", async () => {
		const store = await storeOf();
		for (let i = 0; i < 60; i++) {
			await store.create(
				{
					session: S1,
					draft: {
						name: `R${i}`.repeat(40),
						prompt: "x".repeat(20_000),
						schedule: { every: "minutes", n: 5, time: "09:00" },
						zone: "UTC",
					},
				},
				context,
			);
		}
		const page = await store.routines.ofSession.page({ session: S1 }, 100, context);
		assert.equal(page.items.length, 60);
		assert.equal(page.items[0]!.name, "R0".repeat(40));
		assert.equal(page.items[59]!.name, "R59".repeat(40));
	});
});

describe("Store pause/resume missed-time semantics", () => {
	it("skips missed repeating occurrences on resume while keeping a missed one-time dueAt", async (t) => {
		const base = Date.UTC(2027, 0, 5, 8, 0, 0);
		t.mock.timers.enable({ apis: ["Date"], now: base });
		const opened = await openFreshStore();
		try {
			const store = await opened.host.get(Store, {}, context);
			const daily = await store.create(
				{
					session: S1,
					draft: { name: "Daily", prompt: "Go", schedule: { every: "days", time: "09:00" }, zone: "UTC" },
				},
				context,
			);
			const once = await store.create(
				{
					session: S1,
					draft: { name: "Once", prompt: "Go", schedule: { at: "2027-01-05T09:00" }, zone: "UTC" },
				},
				context,
			);
			await store.setPaused({ session: S1, id: daily.id, paused: true }, context);
			await store.setPaused({ session: S1, id: once.id, paused: true }, context);
			assert.equal((await store.wakes.first.page({}, 1, context)).items[0]!.wakeAt, NEVER);

			// Advance 3 days + 1 hour past both 09:00 due times.
			t.mock.timers.setTime(daily.next + 3 * DAY + HOUR);
			const resumedDaily = await store.setPaused({ session: S1, id: daily.id, paused: false }, context);
			const resumedOnce = await store.setPaused({ session: S1, id: once.id, paused: false }, context);

			assert.equal(resumedDaily.state, "scheduled");
			assert.equal(resumedDaily.next, daily.next + 4 * DAY, "repeating skips missed occurrences");
			assert.equal(resumedOnce.state, "scheduled");
			assert.equal(resumedOnce.next, once.next, "one-time keeps its missed dueAt to fire late");
		} finally {
			t.mock.timers.reset();
			await opened.close();
		}
	});
});

describe("Store due, fired, failed, letGo, and forget state machine", () => {
	let opened: OpenedStore;

	beforeEach(async () => {
		opened = await openFreshStore();
	});

	afterEach(async () => {
		await opened?.close();
	});

	const storeOf = () => opened.host.get(Store, {}, context);

	it("returns due rows oldest-first and bumps their wakeAt lease to `again`", async () => {
		const store = await storeOf();
		const later = await store.create(
			{ session: S1, draft: { name: "Later", prompt: "p", schedule: { at: "2029-01-02T10:00" }, zone: "UTC" } },
			context,
		);
		const earlier = await store.create(
			{ session: S1, draft: { name: "Earlier", prompt: "p", schedule: { at: "2029-01-02T09:00" }, zone: "UTC" } },
			context,
		);
		const now = later.next + 1000;
		const again = now + 30_000;
		const due = await store.due({ now, again }, context);
		assert.deepEqual(
			due.map((d) => d.id),
			[earlier.id, later.id],
		);
		assert.deepEqual(await store.due({ now, again: again + 30_000 }, context), [], "leased rows not returned twice");
		const wakes = (await store.wakes.first.page({}, 2, context)).items;
		assert.deepEqual(
			wakes.map((w) => w.wakeAt),
			[again, again],
		);
	});

	it("handles fired(): deletes once, skips missed repeating days, preserves schedule on manual run or stale edit/pause/delete", async () => {
		const store = await storeOf();
		const once = await store.create(
			{ session: S1, draft: { name: "Once", prompt: "p", schedule: { at: "2029-01-05T09:00" }, zone: "UTC" } },
			context,
		);
		// Manual run (`dueAt` omitted) sets `last` without deleting or moving schedule.
		await store.fired({ id: once.id, at: once.next - 5000 }, context);
		const afterManual = (await store.routines.ofSession.page({ session: S1 }, 10, context)).items;
		assert.equal(afterManual.length, 1);
		assert.equal(afterManual[0]!.last, once.next - 5000);
		assert.equal(afterManual[0]!.next, once.next);

		// Scheduled fire deletes one-time routine.
		await store.fired({ id: once.id, at: once.next, dueAt: once.next }, context);
		assert.deepEqual((await store.routines.ofSession.page({ session: S1 }, 10, context)).items, []);

		// Repeating routine fired 3 days late jumps straight to day 4.
		const daily = await store.create(
			{
				session: S1,
				draft: { name: "Daily", prompt: "p", schedule: { every: "days", time: "09:00" }, zone: "UTC" },
			},
			context,
		);
		const lateAt = daily.next + 3 * DAY + HOUR;
		await store.fired({ id: daily.id, at: lateAt, dueAt: daily.next }, context);
		const [advanced] = (await store.routines.ofSession.page({ session: S1 }, 10, context)).items;
		assert.equal(advanced!.next, daily.next + 4 * DAY);
		assert.equal(advanced!.last, lateAt);

		// Stale `dueAt` (edited while in flight) updates `last` only.
		await store.fired({ id: daily.id, at: lateAt + 10, dueAt: daily.next }, context);
		const [afterStale] = (await store.routines.ofSession.page({ session: S1 }, 10, context)).items;
		assert.equal(afterStale!.next, daily.next + 4 * DAY);
		assert.equal(afterStale!.last, lateAt + 10);

		// Paused mid-flight advances `dueAt` while keeping `wakeAt = NEVER`.
		await store.setPaused({ session: S1, id: daily.id, paused: true }, context);
		await store.fired({ id: daily.id, at: afterStale!.next, dueAt: afterStale!.next }, context);
		const [afterPausedFire] = (await store.routines.ofSession.page({ session: S1 }, 10, context)).items;
		assert.equal(afterPausedFire!.state, "paused");
		assert.equal(afterPausedFire!.next, daily.next + 5 * DAY);
		assert.equal((await store.wakes.first.page({}, 1, context)).items[0]!.wakeAt, NEVER);

		// Deleted mid-flight is a no-op (no resurrection).
		await store.remove({ session: S1, id: daily.id }, context);
		await store.fired({ id: daily.id, at: lateAt + 20, dueAt: afterPausedFire!.next }, context);
		assert.deepEqual((await store.routines.ofSession.page({ session: S1 }, 10, context)).items, []);
	});

	it("applies exact 9-step retry backoff on failed(held=false), parks at NEVER on held=true, and ignores stale/paused rows", async () => {
		const store = await storeOf();
		const r = await store.create(
			{
				session: S1,
				draft: { name: "Retry", prompt: "p", schedule: { every: "days", time: "09:00" }, zone: "UTC" },
			},
			context,
		);
		let now = r.next;
		for (let attempt = 1; attempt <= 9; attempt++) {
			await store.failed({ id: r.id, dueAt: r.next, now, held: false }, context);
			const [row] = (await store.routines.ofSession.page({ session: S1 }, 1, context)).items;
			const [wake] = (await store.wakes.first.page({}, 1, context)).items;
			assert.equal(row!.state, "retrying");
			assert.equal(wake!.wakeAt, now + pause(attempt), `attempt ${attempt}`);
			now = wake!.wakeAt;
		}

		// Stale dueAt is ignored.
		await store.failed({ id: r.id, dueAt: r.next - 1, now, held: true }, context);
		assert.equal((await store.routines.ofSession.page({ session: S1 }, 1, context)).items[0]!.state, "retrying");

		// held: true parks at NEVER and resets tries.
		await store.failed({ id: r.id, dueAt: r.next, now, held: true }, context);
		assert.equal((await store.routines.ofSession.page({ session: S1 }, 1, context)).items[0]!.state, "held");
		assert.equal((await store.wakes.first.page({}, 1, context)).items[0]!.wakeAt, NEVER);

		// Paused row ignores failed().
		await store.setPaused({ session: S1, id: r.id, paused: true }, context);
		await store.failed({ id: r.id, dueAt: r.next, now, held: false }, context);
		assert.equal((await store.routines.ofSession.page({ session: S1 }, 1, context)).items[0]!.state, "paused");
	});

	it("letGo() releases held and retrying rows for one session only, leaving paused and other sessions untouched; forget() clears one session", async () => {
		const store = await storeOf();
		const held = await store.create(
			{ session: S1, draft: { name: "Held", prompt: "p", schedule: { every: "days", time: "09:00" }, zone: "UTC" } },
			context,
		);
		const retrying = await store.create(
			{
				session: S1,
				draft: { name: "Retry", prompt: "p", schedule: { every: "days", time: "10:00" }, zone: "UTC" },
			},
			context,
		);
		const paused = await store.create(
			{
				session: S1,
				draft: { name: "Paused", prompt: "p", schedule: { every: "days", time: "11:00" }, zone: "UTC" },
			},
			context,
		);
		const other = await store.create(
			{
				session: S2,
				draft: { name: "Other", prompt: "p", schedule: { every: "days", time: "09:00" }, zone: "UTC" },
			},
			context,
		);

		await store.failed({ id: held.id, dueAt: held.next, now: held.next, held: true }, context);
		await store.failed({ id: retrying.id, dueAt: retrying.next, now: retrying.next, held: false }, context);
		await store.setPaused({ session: S1, id: paused.id, paused: true }, context);
		await store.failed({ id: other.id, dueAt: other.next, now: other.next, held: true }, context);

		await store.letGo({ session: S1 }, context);
		const s1Rows = (await store.routines.ofSession.page({ session: S1 }, 10, context)).items;
		assert.deepEqual(
			s1Rows.map((row) => [row.name, row.state]),
			[
				["Held", "scheduled"],
				["Retry", "scheduled"],
				["Paused", "paused"],
			],
		);
		assert.equal((await store.routines.ofSession.page({ session: S2 }, 10, context)).items[0]!.state, "held");

		await store.forget({ session: S1 }, context);
		assert.deepEqual((await store.routines.ofSession.page({ session: S1 }, 10, context)).items, []);
		assert.equal((await store.routines.ofSession.page({ session: S2 }, 10, context)).items.length, 1);
	});
});

describe("SQLite migration (RowsV1 -> Rows v2) and query plans (Rule 6)", () => {
	it("migrates a version-1 store written with RowsV1 cleanly under v2 serveStore and adds minutes routines", async () => {
		const dir = await mkdtemp(join(tmpdir(), "routines-migrate-"));
		const path = join(dir, "store.db");
		try {
			await onStore(path, v1Facet, async (host) => {
				const v1 = await host.get(StoreV1, {}, context);
				await v1.put(
					{
						id: "01900000-0000-7000-8000-000000000001",
						session: S1,
						name: "Legacy daily",
						prompt: "Run checks.",
						schedule: { every: "days", n: 2, time: "08:30", from: "2027-01-01" },
						zone: "Europe/Berlin",
						steer: false,
						paused: false,
						held: false,
						dueAt: Date.UTC(2027, 0, 3, 7, 30),
						wakeAt: Date.UTC(2027, 0, 3, 7, 30),
						tries: 0,
						lastAt: 0,
					},
					context,
				);
				await v1.put(
					{
						id: "01900000-0000-7000-8000-000000000002",
						session: S1,
						name: "Legacy once",
						prompt: "Ping once.",
						schedule: { at: "2027-06-01T12:00" },
						zone: "UTC",
						steer: true,
						paused: true,
						held: false,
						dueAt: Date.UTC(2027, 5, 1, 12, 0),
						wakeAt: NEVER,
						tries: 0,
						lastAt: 0,
					},
					context,
				);
			});

			await onStore(path, storeFacet, async (host) => {
				const store = await host.get(Store, {}, context);
				const before = (await store.routines.ofSession.page({ session: S1 }, 10, context)).items;
				assert.deepEqual(
					before.map((r) => [r.name, r.when, r.zone, r.state, r.steer]),
					[
						["Legacy daily", "every 2 days at 08:30", "Europe/Berlin", "scheduled", false],
						["Legacy once", "once, 2027-06-01 12:00", "UTC", "paused", true],
					],
				);
				const minutes = await store.create(
					{
						session: S1,
						draft: {
							name: "V2 minutes",
							prompt: "Fast tick.",
							schedule: { every: "minutes", n: 10, time: "09:00" },
							zone: "UTC",
						},
					},
					context,
				);
				assert.equal(minutes.when, "every 10 minutes, from 09:00");
			});
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("serves every store query through by_session or by_wake with zero temp B-tree sorts", async () => {
		const dir = await mkdtemp(join(tmpdir(), "routines-plans-"));
		const path = join(dir, "store.db");
		try {
			await onStore(path, storeFacet, async (host) => {
				await host.get(Store, {}, context);
			});
			const db = new DatabaseSync(path, { readOnly: true });
			try {
				const plan = (sql: string) =>
					(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join(" | ");

				const ofSession = plan(`SELECT * FROM ${TABLE} WHERE "session" = 's1' ORDER BY "id" ASC LIMIT 10`);
				assert.ok(ofSession.includes(IDX_SESSION), ofSession);
				assert.ok(!ofSession.includes("TEMP B-TREE"), ofSession);

				const newestZone = plan(`SELECT * FROM ${TABLE} WHERE "session" = 's1' ORDER BY "id" DESC LIMIT 1`);
				assert.ok(newestZone.includes(IDX_SESSION), newestZone);
				assert.ok(!newestZone.includes("TEMP B-TREE"), newestZone);

				const wakesFirst = plan(`SELECT "wakeAt" FROM ${TABLE} ORDER BY "wakeAt" ASC, "id" ASC LIMIT 1`);
				assert.ok(wakesFirst.includes(IDX_WAKE), wakesFirst);
				assert.ok(!wakesFirst.includes("TEMP B-TREE"), wakesFirst);

				const dueQuery = plan(`SELECT * FROM ${TABLE} WHERE "wakeAt" <= 1000 ORDER BY "wakeAt" ASC, "id" ASC`);
				assert.ok(dueQuery.includes(IDX_WAKE), dueQuery);
				assert.ok(!dueQuery.includes("TEMP B-TREE"), dueQuery);

				const forgetQuery = plan(`DELETE FROM ${TABLE} WHERE "session" = 's1'`);
				assert.ok(forgetQuery.includes(IDX_SESSION), forgetQuery);
			} finally {
				db.close();
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
