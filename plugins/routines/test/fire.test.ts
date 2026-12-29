// Pure unit tests for `fire.ts` (`heading`, `refused`) and `store.ts` (`pause` backoff schedule).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ChordError, forbidden, invalid } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { heading, refused } from "../fire.ts";
import { type Due, pause } from "../store.ts";

const sampleDue: Due = {
	id: "r1",
	session: ids.session("s1"),
	name: "Morning brief",
	prompt: "Write the brief.",
	when: "every day at 09:00",
	zone: "UTC",
	steer: false,
	dueAt: Date.UTC(2027, 0, 5, 9, 0, 0),
	lastAt: 0,
};

describe("heading()", () => {
	it("marks manual executions as run by hand without due/late timestamps", () => {
		assert.equal(
			heading(sampleDue, sampleDue.dueAt + 300_000, true),
			'Routine "Morning brief" (every day at 09:00, UTC), run by hand.',
		);
	});

	it("omits the late suffix when delivered in the same local minute it was due", () => {
		assert.equal(
			heading(sampleDue, sampleDue.dueAt + 45_000, false),
			'Routine "Morning brief" (every day at 09:00, UTC), due 2027-01-05 09:00.',
		);
	});

	it("appends the delivered-late timestamp when delivered in a later local minute", () => {
		assert.equal(
			heading(sampleDue, sampleDue.dueAt + 120_000, false),
			'Routine "Morning brief" (every day at 09:00, UTC), due 2027-01-05 09:00, delivered late at 2027-01-05 09:02.',
		);
	});
});

describe("refused()", () => {
	it("treats gone, forbidden, and invalid Chord errors as permanent refusals", () => {
		assert.equal(refused(new ChordError({ code: "gone", message: "ended" })), true);
		assert.equal(refused(forbidden("no access")), true);
		assert.equal(refused(invalid("args", "bad")), true);
	});

	it("treats transient Chord and generic errors as retryable", () => {
		assert.equal(refused(new ChordError({ code: "unavailable", message: "link down" })), false);
		assert.equal(refused(new ChordError({ code: "not_ready", message: "starting" })), false);
		assert.equal(refused(new Error("socket closed")), false);
	});
});

describe("pause() backoff schedule", () => {
	it("doubles 2s..128s across 7 tries, pauses 60s on try 8, and cycles", () => {
		const waits = Array.from({ length: 10 }, (_, i) => pause(i + 1));
		assert.deepEqual(waits, [2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 60_000, 2_000, 4_000]);
	});
});
