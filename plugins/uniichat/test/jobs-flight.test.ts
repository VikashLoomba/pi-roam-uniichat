// Pure unit tests for UniiChat's compaction job queue (`jobs.ts`) and scoped single-flight pool (`flight.ts`).
// Uses explicit `Promise.withResolvers()` gates for concurrency coordination — zero sleeps and zero `setImmediate` timing.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFlight, keys } from "../flight.ts";
import { append, jobs, type Queue, remove, rolling, unsettled } from "../jobs.ts";

describe("job queue (jobs.ts)", () => {
	it("merges adjacent pending spans only when their imported flags match", () => {
		const q: Queue = { pending: [], ready: [] };
		append(q, 0, 0);
		append(q, 0, 2, true);
		append(q, 2, 2, true);
		append(q, 4, 1, false);
		append(q, 5, 2, false);
		assert.deepEqual(q.pending, [
			{ id: 0, n: 4, imported: true },
			{ id: 4, n: 3, imported: false },
		]);
	});

	it("prioritizes live over imported, earlier end first, and merges ahead of leaves at equal end", () => {
		const q: Queue = {
			pending: [
				{ id: 0, n: 2, imported: true },
				{ id: 2, n: 2, imported: false },
			],
			ready: [
				{ id: 0, n: 2, imported: false }, // end = 2, n = 2 (beats leaf 2+1 which also has end = 2)
				{ id: 0, n: 2, imported: true },
			],
		};
		assert.deepEqual(jobs(q), [
			{ id: 0, n: 2, imported: false },
			{ id: 2, n: 1, imported: false },
			{ id: 3, n: 1, imported: false },
			{ id: 0, n: 1, imported: true },
			{ id: 1, n: 1, imported: true },
			{ id: 0, n: 2, imported: true },
		]);
	});

	it("caps returned jobs at 64", () => {
		const q: Queue = { pending: [{ id: 0, n: 100, imported: false }], ready: [] };
		assert.equal(jobs(q).length, 64);
	});

	it("reports unsettled only for live pending spans below end", () => {
		assert.equal(unsettled({ pending: [{ id: 0, n: 3, imported: true }] }, 3), false);
		assert.equal(unsettled({ pending: [{ id: 3, n: 2, imported: false }] }, 3), false);
		assert.equal(unsettled({ pending: [{ id: 2, n: 2, imported: false }] }, 3), true);
	});

	it("removes a ready merge job and splits a pending span when removing a middle leaf", () => {
		const q: Queue = {
			pending: [{ id: 0, n: 5, imported: false }],
			ready: [{ id: 0, n: 2, imported: false }],
		};
		remove(q, { id: 0, n: 2 });
		assert.deepEqual(q.ready, []);
		remove(q, { id: 2, n: 1 });
		assert.deepEqual(q.pending, [
			{ id: 0, n: 2, imported: false },
			{ id: 3, n: 2, imported: false },
		]);
		remove(q, { id: 0, n: 1 });
		remove(q, { id: 1, n: 1 });
		assert.deepEqual(q.pending, [{ id: 3, n: 2, imported: false }]);
	});

	it("wakes rolling() when new work arrives mid-flight and drains before resolving", async () => {
		const q: Queue = { pending: [{ id: 0, n: 1, imported: false }], ready: [] };
		const wake = new Set<() => void>();
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const secondStarted = Promise.withResolvers<void>();
		const ran: string[] = [];

		const done = rolling(
			() => q,
			new AbortController().signal,
			async (job) => {
				ran.push(`${job.id}+${job.n}`);
				if (job.id === 0) {
					firstStarted.resolve();
					await releaseFirst.promise;
				} else {
					secondStarted.resolve();
				}
				remove(q, job);
			},
			wake,
		);

		await firstStarted.promise;
		append(q, 1, 1);
		for (const fill of wake) fill();
		await secondStarted.promise;
		releaseFirst.resolve();
		await done;
		assert.deepEqual(ran, ["0+1", "1+1"]);
	});

	it("drains already-started jobs and rejects with the first error when a job fails", async () => {
		const q: Queue = { pending: [{ id: 0, n: 2, imported: false }], ready: [] };
		const startedBoth = Promise.withResolvers<void>();
		const releaseOk = Promise.withResolvers<void>();
		let started = 0;
		let drained = false;

		const run = rolling(
			() => q,
			new AbortController().signal,
			async (job) => {
				if (++started === 2) startedBoth.resolve();
				if (job.id === 0) {
					await startedBoth.promise;
					throw new Error("boom");
				}
				await releaseOk.promise;
				drained = true;
			},
			new Set(),
		);

		await startedBoth.promise;
		releaseOk.resolve();
		await assert.rejects(run, /boom/);
		assert.equal(drained, true);
	});
});

describe("scoped single-flight pool (flight.ts)", () => {
	it("isolates state per pool instance and returns a no-op flight for empty keys", async () => {
		const a = createFlight();
		const b = createFlight();
		const ks = keys("head", ["block-1"]);
		const leadA = await a(ks, 60_000);
		// Pool B is unaffected by pool A's in-flight leader.
		const leadB = await b(ks, 60_000);
		leadB.begun();
		leadA.end();
		const empty = await a([], 60_000);
		empty.begun();
		empty.end();
	});

	it("coalesces followers behind a leader until begun() and skips leading on cache hit", async () => {
		const flight = createFlight();
		const ks = keys("head", ["b1", "b2"]);
		const leader = await flight(ks, 60_000);
		let followerResolved = false;
		const followerPromise = flight(ks, 60_000).then((f) => {
			followerResolved = true;
			return f;
		});
		await Promise.resolve();
		assert.equal(followerResolved, false);
		leader.begun();
		const follower = await followerPromise;
		// Already cached: calling end() without begun() must not evict the cached entry.
		follower.end();
		const second = await flight(ks, 60_000);
		second.end();
	});

	it("hands leadership to a waiting follower when the leader fails (end without begun)", async () => {
		const flight = createFlight();
		const ks = keys("head", ["b1"]);
		const first = await flight(ks, 60_000);
		const secondPromise = flight(ks, 60_000);
		first.end();
		const second = await secondPromise;
		// Second became the new leader, so a third waits until second calls begun().
		let thirdResolved = false;
		const thirdPromise = flight(ks, 60_000).then((f) => {
			thirdResolved = true;
			return f;
		});
		await Promise.resolve();
		assert.equal(thirdResolved, false);
		second.begun();
		(await thirdPromise).end();
	});

	it("aborts a waiting follower promptly without disturbing the active leader", async () => {
		const flight = createFlight();
		const ks = keys("head", ["b1"]);
		const leader = await flight(ks, 60_000);
		const controller = new AbortController();
		const waiting = flight(ks, 60_000, controller.signal);
		controller.abort(new Error("cancelled"));
		await assert.rejects(waiting, /cancelled/);
		leader.begun();
		const next = await flight(ks, 60_000);
		next.end();
	});
});
