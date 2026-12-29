// Pure unit tests for `schedule.ts`: one-time and repeating cadence math, DST transitions (spring-forward, fall-back,
// and 30-minute offsets), multi-year jump-ahead parity, time zone validation (Bug A2), huge-interval overflow guards
// (Bug A3), and human-readable formatting (`words`, `local`). No server or browser needed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Schedule } from "../contract.ts";
import { checkZone, local, nextAfter, normal, words } from "../schedule.ts";

const NY = "America/New_York";
const ms = (at: string, zone = NY) => Temporal.PlainDateTime.from(at).toZonedDateTime(zone).epochMilliseconds;

/** The next `count` times after `after`, formatted on `zone`'s local clock. */
function next(schedule: Schedule, after: string, count: number, zone = NY) {
	const stored = normal(schedule, zone, ms(after, zone));
	const found: string[] = [];
	for (let at: number | undefined = ms(after, zone); found.length < count; ) {
		at = nextAfter(stored, zone, at);
		if (at === undefined) break;
		found.push(local(at, zone));
	}
	return found;
}

describe("one-time schedules", () => {
	it("fires once when in the future and never at or after its timestamp", () => {
		assert.deepEqual(next({ at: "2027-01-05T09:00" }, "2027-01-01T00:00", 3), ["2027-01-05 09:00"]);
		assert.deepEqual(next({ at: "2027-01-05T09:00" }, "2027-01-05T09:00", 1), []);
		assert.deepEqual(next({ at: "2027-01-05T09:00" }, "2027-01-05T09:01", 1), []);
	});
});

describe("repeating units", () => {
	it("repeats by real elapsed minutes from `from` and `time`", () => {
		assert.deepEqual(next({ every: "minutes", n: 5, time: "09:00" }, "2027-01-05T10:02", 2), [
			"2027-01-05 10:05",
			"2027-01-05 10:10",
		]);
		assert.deepEqual(next({ every: "minutes", n: 45, time: "09:00", from: "2027-01-06" }, "2027-01-05T10:02", 2), [
			"2027-01-06 09:00",
			"2027-01-06 09:45",
		]);
	});

	it("repeats by hours and days counting from `from`", () => {
		assert.deepEqual(next({ every: "hours", n: 6, time: "09:30" }, "2027-01-05T10:00", 3), [
			"2027-01-05 15:30",
			"2027-01-05 21:30",
			"2027-01-06 03:30",
		]);
		assert.deepEqual(next({ every: "days", n: 3, time: "09:00", from: "2027-01-01" }, "2027-01-04T09:00", 2), [
			"2027-01-07 09:00",
			"2027-01-10 09:00",
		]);
		assert.deepEqual(next({ every: "days", time: "09:00", from: "2027-03-01" }, "2027-01-01T00:00", 1), [
			"2027-03-01 09:00",
		]);
	});

	it("skips weekends for weekdays and anchors weekend `from` to the following Monday", () => {
		// 2027-01-08 is Friday; 2027-01-09 is Saturday.
		assert.deepEqual(next({ every: "weekdays", time: "09:00" }, "2027-01-08T08:00", 3), [
			"2027-01-08 09:00",
			"2027-01-11 09:00",
			"2027-01-12 09:00",
		]);
		assert.deepEqual(next({ every: "weekdays", n: 2, time: "09:00", from: "2027-01-09" }, "2027-01-09T10:00", 4), [
			"2027-01-11 09:00",
			"2027-01-13 09:00",
			"2027-01-15 09:00",
			"2027-01-19 09:00",
		]);
	});

	it("repeats by weeks and preserves month-end / leap-day anchors across shorter months", () => {
		assert.deepEqual(next({ every: "weeks", n: 2, time: "18:30", from: "2027-01-08" }, "2027-01-08T18:30", 2), [
			"2027-01-22 18:30",
			"2027-02-05 18:30",
		]);
		assert.deepEqual(next({ every: "months", time: "09:00", from: "2027-01-31" }, "2027-01-31T12:00", 3), [
			"2027-02-28 09:00",
			"2027-03-31 09:00",
			"2027-04-30 09:00",
		]);
		assert.deepEqual(next({ every: "months", n: 12, time: "09:00", from: "2028-02-29" }, "2028-02-29T10:00", 4), [
			"2029-02-28 09:00",
			"2030-02-28 09:00",
			"2031-02-28 09:00",
			"2032-02-29 09:00",
		]);
	});
});

describe("DST transitions", () => {
	it("keeps wall-clock time on spring-forward and shifts skipped times by the skip length", () => {
		assert.deepEqual(next({ every: "days", time: "09:00" }, "2027-03-13T10:00", 2), [
			"2027-03-14 09:00",
			"2027-03-15 09:00",
		]);
		// 02:30 is skipped on 2027-03-14 in America/New_York -> 03:30, then 02:30 next day.
		assert.deepEqual(next({ every: "days", time: "02:30" }, "2027-03-13T03:00", 2), [
			"2027-03-14 03:30",
			"2027-03-15 02:30",
		]);
		assert.deepEqual(next({ every: "hours", time: "00:00" }, "2027-03-14T01:00", 2), [
			"2027-03-14 03:00",
			"2027-03-14 04:00",
		]);
	});

	it("takes the first ambiguous fall-back hour for wall-clock units and uses real elapsed time for minutes", () => {
		// 2027-11-07 in America/New_York: 01:30 EDT = 05:30Z, 01:30 EST = 06:30Z.
		const first0130 = Date.UTC(2027, 10, 7, 5, 30);
		const second0115 = Date.UTC(2027, 10, 7, 6, 15);
		assert.equal(nextAfter({ every: "days", n: 1, time: "01:30", from: "2027-11-06" }, NY, first0130 - 1), first0130);
		assert.equal(
			local(nextAfter({ every: "days", n: 1, time: "01:30", from: "2027-11-06" }, NY, second0115)!, NY),
			"2027-11-08 01:30",
		);
		assert.equal(
			local(nextAfter({ every: "hours", n: 1, time: "00:30", from: "2027-11-07" }, NY, second0115)!, NY),
			"2027-11-07 02:30",
		);
		// Real minutes: 1 minute after first 01:59 EDT is 01:00 EST (60_000 ms later), not 02:00 EST.
		assert.equal(
			nextAfter({ every: "minutes", n: 1, time: "00:00", from: "2027-11-07" }, NY, ms("2027-11-07T01:59")),
			ms("2027-11-07T01:59") + 60_000,
		);
	});

	it("handles half-hour DST zones such as Australia/Lord_Howe", () => {
		// 2027-10-03 02:00 jumps forward 30 minutes to 02:30 in Australia/Lord_Howe.
		assert.deepEqual(next({ every: "days", time: "02:15" }, "2027-10-02T03:00", 2, "Australia/Lord_Howe"), [
			"2027-10-03 02:45",
			"2027-10-04 02:15",
		]);
	});
});

describe("multi-year jump parity", () => {
	it("matches step-by-step walking years after `from` for every unit and cadence", () => {
		const end = ms("2027-06-15T13:20");
		for (const every of ["hours", "days", "weekdays", "weeks", "months"] as const) {
			for (const n of [1, 2, 7]) {
				const stored = normal({ every, n, time: "09:00", from: "2026-01-31" }, NY, 0);
				let at = ms("2026-01-01T00:00");
				while (at <= end) at = nextAfter(stored, NY, at)!;
				assert.equal(nextAfter(stored, NY, end), at, `${every} n=${n}`);
			}
		}
	});
});

describe("validation, zones, and overflow guards", () => {
	it("rejects malformed dates, times, and non-existent calendar days", () => {
		const wrong = (schedule: Schedule, pattern: RegExp) => assert.throws(() => normal(schedule, NY, 0), pattern);
		wrong({ at: "2027-02-30T09:00" }, /at must be a real date/);
		wrong({ at: "2027-02-29T09:00" }, /at must be a real date/);
		wrong({ at: "2027-01-05T09:00:00" }, /at must be a real date/);
		wrong({ at: "tomorrow" }, /at must be a real date/);
		wrong({ every: "days", time: "9:00" }, /time must be HH:MM/);
		wrong({ every: "days", time: "24:00" }, /time must be HH:MM/);
		wrong({ every: "days", time: "09:00:00" }, /time must be HH:MM/);
		wrong({ every: "days", time: "09:00", from: "2027-13-01" }, /from must be a real date/);
		wrong({ every: "days", time: "09:00", from: "2027-02-29" }, /from must be a real date/);
	});

	it("accepts valid IANA zones and rejects invalid or RFC 9557 datetime strings (Bug A2)", () => {
		assert.equal(checkZone("UTC"), "UTC");
		assert.equal(checkZone("Europe/Berlin"), "Europe/Berlin");
		assert.equal(checkZone("Asia/Kathmandu"), "Asia/Kathmandu");
		for (const bad of ["Mars/Base", "", "  UTC  ", "[UTC]", "2026-01-01T00:00Z[UTC]"]) {
			assert.throws(() => checkZone(bad), /zone must be/, `expected rejection for ${JSON.stringify(bad)}`);
		}
	});

	it("returns undefined instead of throwing or overflowing NEVER on huge intervals (Bug A3)", () => {
		const now = Date.UTC(2027, 0, 5, 10, 0);
		assert.equal(
			nextAfter({ every: "months", n: 10_000_000, time: "09:00", from: "2027-01-01" }, "UTC", now),
			undefined,
		);
		assert.equal(
			nextAfter({ every: "days", n: 1_000_000_000, time: "09:00", from: "2027-01-01" }, "UTC", now),
			undefined,
		);
		assert.equal(
			nextAfter({ every: "minutes", n: 200_000_000_000, time: "09:00", from: "2027-01-01" }, "UTC", now),
			undefined,
		);
	});
});

describe("formatting", () => {
	it("formats all seven schedule forms into human-readable words", () => {
		const said = (schedule: Schedule) => words(normal(schedule, NY, ms("2027-01-08T00:00")));
		assert.equal(said({ at: "2027-01-05T09:00" }), "once, 2027-01-05 09:00");
		assert.equal(said({ every: "minutes", time: "09:00" }), "every minute, from 09:00");
		assert.equal(said({ every: "minutes", n: 15, time: "09:00" }), "every 15 minutes, from 09:00");
		assert.equal(said({ every: "hours", n: 6, time: "09:00" }), "every 6 hours, from 09:00");
		assert.equal(said({ every: "days", time: "09:00" }), "every day at 09:00");
		assert.equal(said({ every: "weekdays", time: "09:00" }), "every weekday at 09:00");
		assert.equal(said({ every: "weeks", n: 2, time: "09:00" }), "every 2 weeks on Friday at 09:00");
		assert.equal(said({ every: "months", time: "09:00" }), "every month on day 8 at 09:00");
	});

	it("formats epoch timestamps to minute-precision local strings in the given zone", () => {
		assert.equal(local(Date.UTC(2027, 0, 5, 14, 30, 45), NY), "2027-01-05 09:30");
		assert.equal(local(Date.UTC(2027, 0, 5, 14, 30, 45), "Asia/Tokyo"), "2027-01-05 23:30");
	});
});
