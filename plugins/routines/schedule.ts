// When a routine is due. All steps but minutes are on the local clock, so 09:00 stays 09:00 when daylight saving changes. A time
// the clock skips is taken as late as the skip is long; one that comes twice is taken the first time.
import { invalid } from "@earendil-works/pi-roam/v1";
import type { Schedule, Unit } from "./contract.ts";

const AT = /^\d{4}-\d\d-\d\dT\d\d:\d\d$/;
const TIME = /^\d\d:\d\d$/;
const DAY = /^\d{4}-\d\d-\d\d$/;

export type Stored = { at: string } | { every: Unit; n: number; time: string; from: string };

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

/** Highest valid epoch ms for a scheduled routine (strictly below `store.ts`'s `NEVER` sentinel, 8.64e15). */
const MAX_TIME = 8.64e15;

/** `zone` as given; refused when it is none. */
export function checkZone(zone: string): string {
	read("zone", "an IANA time zone, such as Europe/Berlin", () => {
		Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(zone);
		// Intl rejects RFC 9557 datetime strings (e.g. "2026-01-01T00:00Z[UTC]") that Temporal accepts,
		// and `web.tsx` formats routine timestamps via `Intl.DateTimeFormat` / `toLocaleString`.
		new Intl.DateTimeFormat(undefined, { timeZone: zone });
	});
	return zone;
}

/** `schedule` checked, its defaults filled in as of `now`. */
export function normal(schedule: Schedule, zone: string, now: number): Stored {
	if ("at" in schedule) {
		read("at", "a real date and time, YYYY-MM-DDTHH:MM", () => {
			if (!AT.test(schedule.at)) throw new Error();
			Temporal.PlainDateTime.from(schedule.at, { overflow: "reject" });
		});
		return { at: schedule.at };
	}
	const { every, time } = schedule;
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
	return { every, n: schedule.n ?? 1, time, from };
}

/** The first time `schedule` is due after `after` (epoch ms); undefined for a single time that has passed. */
export function nextAfter(schedule: Stored, zone: string, after: number): number | undefined {
	const ms = (local: Temporal.PlainDateTime) => local.toZonedDateTime(zone).epochMilliseconds;
	if ("at" in schedule) {
		const at = ms(Temporal.PlainDateTime.from(schedule.at));
		return at > after ? at : undefined;
	}
	const { every, n } = schedule;
	const first = Temporal.PlainDateTime.from(`${schedule.from}T${schedule.time}`);
	if (every === "minutes") {
		// Real minutes: the hour a clock repeats has as many as any other.
		const start = ms(first);
		const size = n * 60_000;
		if (!Number.isFinite(size) || size <= 0) return undefined;
		const at = after < start ? start : start + (Math.floor((after - start) / size) + 1) * size;
		return Number.isSafeInteger(at) && at < MAX_TIME ? at : undefined;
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
	try {
		for (let k = Math.max(0, near - 2); ; k++) {
			const at = ms(step(k));
			if (at > after) return Number.isSafeInteger(at) && at < MAX_TIME ? at : undefined;
		}
	} catch {
		return undefined;
	}
}

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** `schedule` in words, without its zone. */
export function words(schedule: Stored): string {
	if ("at" in schedule) return `once, ${schedule.at.replace("T", " ")}`;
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
