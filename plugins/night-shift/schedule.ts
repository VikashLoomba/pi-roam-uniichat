// When the queue is due. All steps but minutes are on the local clock, so 09:00 stays 09:00 when daylight saving changes. A time
// the clock skips is taken as late as the skip is long; one that comes twice is taken the first time.
import { invalid } from "@earendil-works/pi-roam/v1";
import type { Schedule, Stored } from "./contract.ts";

const TIME = /^\d\d:\d\d$/;
const DAY = /^\d{4}-\d\d-\d\d$/;

function read<T>(what: string, wanted: string, make: () => T): T {
	try {
		return make();
	} catch {
		throw invalid("args", `${what} must be ${wanted}`);
	}
}

export function localZone(): string {
	return Temporal.Now.timeZoneId();
}

/** `zone` as given; refused when it is none. */
export function checkZone(zone: string): string {
	read("zone", "an IANA time zone, such as Europe/Berlin", () =>
		Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(zone),
	);
	return zone;
}

/** `schedule` checked, its defaults filled in as of `now`. */
export function normal(schedule: Schedule, zone: string, now: number): Stored {
	const { every, time } = schedule;
	const n = schedule.n ?? 1;
	if (!Number.isInteger(n) || n < 1) throw invalid("args", "n must be a whole number, at least 1");
	const from =
		schedule.from ?? Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone).toPlainDate().toString();
	read("time", "HH:MM, 24 hours", () => {
		if (!TIME.test(time)) throw new Error();
		Temporal.PlainTime.from(time, { overflow: "reject" });
	});
	read("from", "a real date, YYYY-MM-DD", () => {
		if (!DAY.test(from)) throw new Error();
		Temporal.PlainDate.from(from, { overflow: "reject" });
	});
	return { every, n, time, from };
}

/** The first time `schedule` is due after `after` (epoch ms). */
export function nextAfter(schedule: Stored, zone: string, after: number): number {
	const ms = (local: Temporal.PlainDateTime) => local.toZonedDateTime(zone).epochMilliseconds;
	const { every, n } = schedule;
	const first = Temporal.PlainDateTime.from(`${schedule.from}T${schedule.time}`);
	if (every === "minutes") {
		// Real minutes: the hour a clock repeats has as many as any other.
		const start = ms(first);
		const size = n * 60_000;
		return after < start ? start : start + (Math.floor((after - start) / size) + 1) * size;
	}
	const now = Temporal.Instant.fromEpochMilliseconds(after).toZonedDateTimeISO(zone).toPlainDateTime();
	// Each step counts from the first, so that a month's 31st comes back after a shorter month.
	let step: (k: number) => Temporal.PlainDateTime;
	let near: number;
	if (every === "weekdays") {
		const monday = first.subtract({ days: first.dayOfWeek - 1 });
		// A first day at a weekend counts from the Monday after.
		const start = Math.min(first.dayOfWeek - 1, 5);
		step = (k) => {
			const day = start + k * n;
			return monday.add({ days: Math.floor(day / 5) * 7 + (day % 5) });
		};
		near = Math.floor((Math.floor(first.until(now, { largestUnit: "days" }).days / 7) * 5) / n);
	} else {
		step = (k) => first.add({ [every]: k * n });
		near = Math.floor(first.until(now, { largestUnit: every })[every] / n);
	}
	for (let k = Math.max(0, near - 2); ; k++) {
		const at = ms(step(k));
		if (at > after) return at;
	}
}

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** `schedule` in words, without its zone. */
export function words(schedule: Stored): string {
	const { every, n, time, from } = schedule;
	const unit = n === 1 ? `every ${every.slice(0, -1)}` : `every ${n} ${every}`;
	const day = Temporal.PlainDate.from(from);
	if (every === "minutes" || every === "hours") return `${unit}, from ${time}`;
	if (every === "weeks") return `${unit} on ${WEEKDAYS[day.dayOfWeek - 1]} at ${time}`;
	if (every === "months") return `${unit} on day ${day.day} at ${time}`;
	return `${unit} at ${time}`;
}

/** `at` on the clock of `zone`: `2026-12-23 09:00`. */
export function local(at: number, zone: string): string {
	return Temporal.Instant.fromEpochMilliseconds(at)
		.toZonedDateTimeISO(zone)
		.toPlainDateTime()
		.toString({ smallestUnit: "minute" })
		.replace("T", " ");
}
