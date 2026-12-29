// Pure unit tests for Night Shift schedule normalization, recurrence math across all 6 units and DST transitions,
// human phrasing (`words`), local formatting (`local`), and retry backoff (`pause`).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pause } from "../run.ts";
import { checkZone, local, nextAfter, normal, words } from "../schedule.ts";

describe("checkZone() and normal()", () => {
	it("accepts valid IANA time zones and rejects unknown zones", () => {
		assert.equal(checkZone("UTC"), "UTC");
		assert.equal(checkZone("America/New_York"), "America/New_York");
		assert.throws(() => checkZone("Mars/Base"), /zone must be/);
		assert.throws(() => checkZone(""), /zone must be/);
	});

	it("fills default n=1 and from=today in the given zone, and rejects invalid time, date, or n", () => {
		const now = Date.parse("2027-03-14T01:00:00Z"); // still 2027-03-13 in America/New_York
		assert.deepEqual(normal({ every: "days", time: "02:00" }, "America/New_York", now), {
			every: "days",
			n: 1,
			time: "02:00",
			from: "2027-03-13",
		});
		assert.throws(() => normal({ every: "days", time: "25:00" }, "UTC", now), /time must be/);
		assert.throws(() => normal({ every: "days", time: "2:00" }, "UTC", now), /time must be/);
		assert.throws(() => normal({ every: "days", time: "02:00", from: "2027-02-30" }, "UTC", now), /from must be/);
		assert.throws(() => normal({ every: "days", n: 0, time: "02:00" }, "UTC", now), /n must be/);
		assert.throws(() => normal({ every: "days", n: 1.5, time: "02:00" }, "UTC", now), /n must be/);
	});
});

describe("nextAfter()", () => {
	it("steps minutes by real elapsed time even across a fall-back repeated hour and respects future start", () => {
		const zone = "America/New_York";
		const sched = normal({ every: "minutes", n: 30, time: "01:00", from: "2027-11-07" }, zone, 0);
		// Before start: returns exact start (01:00 EDT = 05:00Z).
		const before = Date.parse("2027-11-07T04:00:00Z");
		const t0 = nextAfter(sched, zone, before);
		assert.equal(new Date(t0).toISOString(), "2027-11-07T05:00:00.000Z");
		// 30 real minutes later -> 05:30Z, then 06:00Z (01:00 EST, the repeated hour).
		const t1 = nextAfter(sched, zone, t0);
		const t2 = nextAfter(sched, zone, t1);
		assert.equal(new Date(t1).toISOString(), "2027-11-07T05:30:00.000Z");
		assert.equal(new Date(t2).toISOString(), "2027-11-07T06:00:00.000Z");
	});

	it("steps hours on local clock with n > 1", () => {
		const sched = normal({ every: "hours", n: 3, time: "01:00", from: "2027-01-01" }, "UTC", 0);
		const after = Date.parse("2027-01-01T04:00:00Z");
		assert.equal(new Date(nextAfter(sched, "UTC", after)).toISOString(), "2027-01-01T07:00:00.000Z");
	});

	it("handles DST spring-forward skipped time and fall-back repeated time for daily schedules", () => {
		const zone = "America/New_York";
		// Spring forward 2027-03-14: 02:00 doesn't exist -> shifts forward to 03:00 EDT (07:00Z); next day is 02:00 EDT (06:00Z).
		const spring = normal({ every: "days", time: "02:00", from: "2027-03-13" }, zone, 0);
		const s1 = nextAfter(spring, zone, Date.parse("2027-03-13T12:00:00Z"));
		assert.equal(new Date(s1).toISOString(), "2027-03-14T07:00:00.000Z");
		assert.equal(new Date(nextAfter(spring, zone, s1)).toISOString(), "2027-03-15T06:00:00.000Z");

		// Fall back 2027-11-07: 01:30 occurs twice -> taken the first time (01:30 EDT = 05:30Z).
		const fall = normal({ every: "days", time: "01:30", from: "2027-11-06" }, zone, 0);
		const f1 = nextAfter(fall, zone, Date.parse("2027-11-06T12:00:00Z"));
		assert.equal(new Date(f1).toISOString(), "2027-11-07T05:30:00.000Z");
		// Next day is 01:30 EST (06:30Z).
		assert.equal(new Date(nextAfter(fall, zone, f1)).toISOString(), "2027-11-08T06:30:00.000Z");
	});

	it("skips weekends for weekdays schedules and starts weekend 'from' dates on the following Monday", () => {
		// Friday 2027-01-08 -> next weekday is Monday 2027-01-11.
		const daily = normal({ every: "weekdays", time: "09:00", from: "2027-01-04" }, "UTC", 0);
		assert.equal(
			new Date(nextAfter(daily, "UTC", Date.parse("2027-01-08T09:00:00Z"))).toISOString(),
			"2027-01-11T09:00:00.000Z",
		);
		// Starting on Saturday 2027-01-09 with n=2 -> Monday Jan 11, then Wednesday Jan 13.
		const weekendStart = normal({ every: "weekdays", n: 2, time: "08:00", from: "2027-01-09" }, "UTC", 0);
		const first = nextAfter(weekendStart, "UTC", Date.parse("2027-01-09T00:00:00Z"));
		assert.equal(new Date(first).toISOString(), "2027-01-11T08:00:00.000Z");
		assert.equal(new Date(nextAfter(weekendStart, "UTC", first)).toISOString(), "2027-01-13T08:00:00.000Z");
	});

	it("preserves weekday for weeks and restores the 31st after shorter months for months", () => {
		const biweekly = normal({ every: "weeks", n: 2, time: "04:00", from: "2027-01-04" }, "UTC", 0);
		const w1 = nextAfter(biweekly, "UTC", Date.parse("2027-01-04T04:00:00Z"));
		assert.equal(new Date(w1).toISOString(), "2027-01-18T04:00:00.000Z");

		const monthly = normal({ every: "months", time: "02:00", from: "2027-01-31" }, "UTC", 0);
		const feb = nextAfter(monthly, "UTC", Date.parse("2027-01-31T02:00:00Z"));
		assert.equal(new Date(feb).toISOString(), "2027-02-28T02:00:00.000Z");
		const mar = nextAfter(monthly, "UTC", feb);
		assert.equal(new Date(mar).toISOString(), "2027-03-31T02:00:00.000Z");
	});
});

describe("words() and local()", () => {
	it("formats singular and plural schedules across all six units", () => {
		assert.equal(words({ every: "minutes", n: 1, time: "09:00", from: "2027-01-04" }), "every minute, from 09:00");
		assert.equal(words({ every: "hours", n: 4, time: "09:00", from: "2027-01-04" }), "every 4 hours, from 09:00");
		assert.equal(words({ every: "days", n: 1, time: "02:00", from: "2027-01-04" }), "every day at 02:00");
		assert.equal(words({ every: "weekdays", n: 2, time: "07:30", from: "2027-01-04" }), "every 2 weekdays at 07:30");
		assert.equal(words({ every: "weeks", n: 1, time: "04:00", from: "2027-01-04" }), "every week on Monday at 04:00");
		assert.equal(
			words({ every: "months", n: 3, time: "06:00", from: "2027-01-31" }),
			"every 3 months on day 31 at 06:00",
		);
		assert.equal(local(Date.parse("2027-01-04T09:00:00Z"), "America/New_York"), "2027-01-04 04:00");
	});
});

describe("pause() retry backoff", () => {
	it("doubles from 2s to 128s over 7 failures, caps at 60s on the 8th, and cycles", () => {
		assert.deepEqual(
			[1, 2, 3, 4, 5, 6, 7, 8, 9].map(pause),
			[2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 60_000, 2_000],
		);
	});
});
