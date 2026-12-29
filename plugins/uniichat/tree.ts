// Binary memory and cache-stable cuts. Adapted from UniiChat's Memory.ts (see NOTICE).
import type { Line, Part } from "./contract.ts";

export const PENDING = "(not summarized yet: zoom it)";
export const NODE = 512;
export const HIGH = 128_000;
export const SEEN = 32_000;
/** The most images a turn's own messages bring, upstream's `PICS`. */
export const PICS = 20;
/** The most text in one page, in characters: upstream's `CAP`. */
export const CAP = 30_000;
/** The page size before, in bytes. */
export const PAGE = 24_000;
export const bytes = (s: string) => Buffer.byteLength(s, "utf8");
export const flat = (s: string) => s.replace(/[\r\n]+/g, " ").trim();
export const ref = ({ id, n }: Part) => `${id}+${n}`;
export const render = (line: Line) => `${ref(line)}|${flat(line.text)}\n`;
export const size = (lines: readonly Line[]) => lines.reduce((sum, line) => sum + bytes(render(line)), 0);
export const fits = ({ id, n }: Part, count: number) =>
	Number.isSafeInteger(id) &&
	Number.isSafeInteger(n) &&
	id >= 0 &&
	n > 0 &&
	Number.isInteger(Math.log2(n)) &&
	id % n === 0 &&
	id + n <= count;

/** A UTF-8 boundary, not a JS code-unit cut. */
export function clip(text: string, limit: number): string {
	if (bytes(text) <= limit) return text;
	const buf = Buffer.from(text);
	let k = Math.max(0, limit);
	while (k > 0 && (buf[k] & 192) === 128) k--;
	return buf.toString("utf8", 0, k);
}

export type Span = { readonly start: number; readonly end: number };
/** Where the pages of `text` start and end: `CAP` characters on, after the last newline if there is one (as upstream). */
export function spans(text: string): Span[] {
	const out: Span[] = [];
	let start = 0;
	do {
		let end = text.length;
		if (end - start > CAP) {
			const line = text.lastIndexOf("\n", start + CAP - 1);
			const half = text.charCodeAt(start + CAP) >> 10 === 0x37;
			end = line >= start ? line + 1 : start + CAP - (half ? 1 : 0);
		}
		out.push({ start, end });
		start = end;
	} while (start < text.length);
	return out;
}

/** The pages of messages stored before `spans`, which keep their cuts: their addresses are in the memory's own lines. */
export function pages(text: string): string[] {
	const buf = Buffer.from(text);
	const out: string[] = [];
	for (let start = 0; start < buf.length; ) {
		let end = Math.min(start + PAGE, buf.length);
		while (end < buf.length && (buf[end] & 192) === 128) end--;
		out.push(buf.toString("utf8", start, end));
		start = end;
	}
	return out;
}

export function children({ id, n }: Part): Part[] {
	return n === 1
		? []
		: [
				{ id, n: n / 2 },
				{ id: id + n / 2, n: n / 2 },
			];
}

/** Minimal aligned binary cover of [start,end), even while compaction is behind. */
export function cover(start: number, end: number): Part[] {
	const parts: Part[] = [];
	for (let id = start; id < end; ) {
		let n = 1;
		while (id % (2 * n) === 0 && id + 2 * n <= end) n *= 2;
		parts.push({ id, n });
		id += n;
	}
	return parts;
}

/** Exactly the additional ancestors made possible by appending message id. */
export function ancestors(id: number): Part[] {
	const out: Part[] = [];
	for (let n = 1; (id + 1) % n === 0; n *= 2) out.push({ id: id + 1 - n, n });
	return out;
}

export type Lookup = (part: Part) => Promise<Line>;

/** A cut crossing a node must open it, not quietly omit its left-hand messages. */
export async function before(lines: readonly Line[], end: number, lookup: Lookup): Promise<Line[]> {
	const out: Line[] = [];
	for (const line of lines) {
		if (line.id >= end) break;
		if (line.id + line.n <= end) out.push(line);
		else {
			out.push(...(await Promise.all(cover(line.id, end).map(lookup))));
			break;
		}
	}
	return out;
}

/**
 * `lines`, a view to message `end`, with its most due pairs merged until it has half of `high`, as far as the lines above
 * them are written. Eligible parents are aligned siblings; priority is age divided by child width, ties oldest first. No
 * size estimates: every reference, newline and byte of the actual line counts.
 */
export async function merge(lines: readonly Line[], end: number, high: number, lookup: Lookup): Promise<Line[]> {
	let total = size(lines);
	const out = [...lines];
	const missing = new Set<string>();
	while (total > high / 2) {
		let best = -1,
			priority = -1;
		for (let k = 0; k + 1 < out.length; k++) {
			const { id, n } = out[k];
			const b = out[k + 1];
			if (missing.has(ref({ id, n })) || id % (n * 2) !== 0 || b.id !== id + n || b.n !== n) continue;
			const due = (end + 1 - id) / n;
			if (due > priority) {
				priority = due;
				best = k;
			}
		}
		if (best < 0) break;
		const { id, n } = out[best];
		const parent = await lookup({ id, n: 2 * n });
		if (parent.text === PENDING) {
			missing.add(ref({ id, n }));
			continue;
		}
		total += bytes(render(parent)) - size(out.splice(best, 2, parent));
	}
	return out;
}

/** A view to message `end`. `batch`: its merge to half waits for lines still to be written. */
export type Frontier = { lines: readonly Line[]; end: number; batch: boolean };
/**
 * Merges a view past `high`, as upstream's `fit`. With a new message (`next`) as far as it can, and a batch under way goes
 * on; between messages only a whole batch, as each change makes the next request write the view to the cache anew.
 */
export async function fit(
	{ lines, end, batch }: Frontier,
	high: number,
	lookup: Lookup,
	next: boolean,
): Promise<Pick<Frontier, "lines" | "batch">> {
	const now = size(lines);
	if (now <= high && !(next && batch)) return { lines, batch };
	const merged = await merge(lines, end, high, lookup);
	const kept = next || size(merged) <= Math.max(high / 2, now - high) ? merged : lines;
	return { lines: kept, batch: size(kept) > high / 2 };
}

/** A view of the messages before `end`. Incomplete ranges still have exact zoom addresses. */
export async function projection(view: readonly Line[], built: number, end: number, lookup: Lookup): Promise<Line[]> {
	const stable = await before(view, Math.min(built, end), lookup);
	const lines: Line[] = [];
	let cursor = 0;
	for (const line of stable) {
		if (line.id > cursor) lines.push(...(await Promise.all(cover(cursor, line.id).map(lookup))));
		lines.push(line);
		cursor = line.id + line.n;
	}
	if (end > cursor) lines.push(...(await Promise.all(cover(cursor, end).map(lookup))));
	return lines;
}

/** Blocks of four keep previous complete blocks identical on the next request. */
export function blocks(lines: readonly Line[]): string[] {
	const out: string[] = ["<memory>\n"];
	let i = 0;
	for (; i + 4 <= lines.length; i += 4)
		out.push(
			lines
				.slice(i, i + 4)
				.map(render)
				.join(""),
		);
	return [...out, `${lines.slice(i).map(render).join("")}</memory>\n`];
}
