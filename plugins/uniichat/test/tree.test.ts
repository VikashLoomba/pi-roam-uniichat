// Pure unit tests for UniiChat's binary memory tree (`tree.ts`): alignment, UTF-8 / UTF-16 page cuts, binary covers,
// ancestor unlocking, cut-preserving `before`, priority `merge`, cache-stable `fit`, hole-safe `projection`, and 4-line
// `<memory>` blocks. No server or worker is needed because every invariant is deterministic over plain values.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Line, Part } from "../contract.ts";
import {
	ancestors,
	before,
	blocks,
	bytes,
	CAP,
	children,
	clip,
	cover,
	fit,
	fits,
	flat,
	merge,
	PAGE,
	PENDING,
	pages,
	projection,
	ref,
	render,
	size,
	spans,
} from "../tree.ts";

const line = (id: number, n: number, text = `s(${id}+${n})`): Line => ({ id, n, text });
const fromMap =
	(entries: ReadonlyMap<string, string>) =>
	async (part: Part): Promise<Line> => ({
		...part,
		text: entries.get(ref(part)) ?? PENDING,
	});

describe("fits and children", () => {
	it("accepts aligned power-of-two ranges within count", () => {
		assert.equal(fits({ id: 0, n: 1 }, 1), true);
		assert.equal(fits({ id: 4, n: 4 }, 8), true);
		assert.equal(fits({ id: 6, n: 2 }, 9), true);
	});

	it("rejects unaligned, non-power-of-two, negative, zero-width, or out-of-range parts", () => {
		assert.equal(fits({ id: 1, n: 2 }, 4), false);
		assert.equal(fits({ id: 0, n: 3 }, 4), false);
		assert.equal(fits({ id: -1, n: 1 }, 4), false);
		assert.equal(fits({ id: 0, n: 0 }, 4), false);
		assert.equal(fits({ id: 4, n: 4 }, 7), false);
	});

	it("splits a merged part into its two halves and returns empty for a leaf", () => {
		assert.deepEqual(children({ id: 3, n: 1 }), []);
		assert.deepEqual(children({ id: 4, n: 4 }), [
			{ id: 4, n: 2 },
			{ id: 6, n: 2 },
		]);
	});
});

describe("clip, spans, and legacy pages", () => {
	it("clips on UTF-8 code-point boundaries without producing replacement characters", () => {
		const text = "a😀b😀c"; // 1 + 4 + 1 + 4 + 1 = 11 bytes
		assert.equal(clip(text, 11), text);
		assert.equal(clip(text, 4), "a");
		assert.equal(clip(text, 5), "a😀");
		assert.equal(clip(text, 9), "a😀b");
		assert.equal(clip(text, 0), "");
	});

	it("splits spans at CAP preferring the last newline and never splitting a surrogate pair", () => {
		assert.deepEqual(spans(""), [{ start: 0, end: 0 }]);
		const withNewline = `${"x".repeat(CAP - 10)}\n${"y".repeat(20)}`;
		const nlSpans = spans(withNewline);
		assert.deepEqual(nlSpans, [
			{ start: 0, end: CAP - 9 },
			{ start: CAP - 9, end: withNewline.length },
		]);
		// Put a 2-unit emoji straddling index CAP - 1 .. CAP so a naive cut would split its surrogate pair.
		const emoji = "😀";
		const straddling = `${"a".repeat(CAP - 1)}${emoji}z`;
		const emojiSpans = spans(straddling);
		assert.equal(straddling.slice(emojiSpans[0]!.start, emojiSpans[0]!.end), "a".repeat(CAP - 1));
		assert.equal(straddling.slice(emojiSpans[1]!.start, emojiSpans[1]!.end), `${emoji}z`);
	});

	it("splits legacy byte-sized pages cleanly at UTF-8 boundaries", () => {
		const chunk = "é".repeat(PAGE); // 2 bytes each -> 2 * PAGE bytes
		const cut = pages(chunk);
		assert.equal(cut.join(""), chunk);
		assert.ok(cut.every((page) => bytes(page) <= PAGE));
	});
});

describe("cover and ancestors", () => {
	it("computes the minimal aligned binary cover for any [start, end)", () => {
		assert.deepEqual(cover(0, 0), []);
		assert.deepEqual(cover(0, 7), [
			{ id: 0, n: 4 },
			{ id: 4, n: 2 },
			{ id: 6, n: 1 },
		]);
		assert.deepEqual(cover(1, 6), [
			{ id: 1, n: 1 },
			{ id: 2, n: 2 },
			{ id: 4, n: 2 },
		]);
	});

	it("lists exactly the ancestors completed by appending message id", () => {
		assert.deepEqual(ancestors(0), [{ id: 0, n: 1 }]);
		assert.deepEqual(ancestors(1), [
			{ id: 1, n: 1 },
			{ id: 0, n: 2 },
		]);
		assert.deepEqual(ancestors(7), [
			{ id: 7, n: 1 },
			{ id: 6, n: 2 },
			{ id: 4, n: 4 },
			{ id: 0, n: 8 },
		]);
	});
});

describe("before, merge, fit, and projection", () => {
	it("opens a straddling line in before() rather than dropping its left messages", async () => {
		const map = new Map([
			["4+2", "four-five"],
			["6+1", "six"],
		]);
		const cut = await before([line(0, 4, "zero-three"), line(4, 4, "four-seven")], 7, fromMap(map));
		assert.deepEqual(cut, [line(0, 4, "zero-three"), line(4, 2, "four-five"), line(6, 1, "six")]);
	});

	it("merges the highest (end + 1 - id) / n sibling pair first and skips PENDING parents", async () => {
		const view = [
			line(0, 1, "a".repeat(20)),
			line(1, 1, "b".repeat(20)),
			line(2, 1, "c".repeat(20)),
			line(3, 1, "d".repeat(20)),
		];
		// 0+2 is PENDING, so 2+2 must merge instead; total must drop below high/2.
		const map = new Map([["2+2", "cd"]]);
		const merged = await merge(view, 4, 140, fromMap(map));
		assert.deepEqual(merged, [view[0], view[1], line(2, 2, "cd")]);
	});

	it("leaves views below high untouched unless a batch is already active on next=true", async () => {
		const view = [line(0, 1, "a".repeat(20)), line(1, 1, "b".repeat(20))]; // 50 bytes total
		const map = new Map([["0+2", "ab"]]);
		const idle = await fit({ lines: view, end: 2, batch: false }, 80, fromMap(map), false);
		assert.deepEqual(idle, { lines: view, batch: false });
		const continued = await fit({ lines: view, end: 2, batch: true }, 80, fromMap(map), true);
		assert.deepEqual(continued, { lines: [line(0, 2, "ab")], batch: false });
	});

	it("holds off between messages (next=false) if a partial merge cannot reach half or save high", async () => {
		// 4 lines (~100 bytes total), high=80: only 0+2 is ready, reducing total to ~75 (> 40 and saved < 80).
		const view = [
			line(0, 1, "a".repeat(20)),
			line(1, 1, "b".repeat(20)),
			line(2, 1, "c".repeat(20)),
			line(3, 1, "d".repeat(20)),
		];
		const map = new Map([["0+2", "ab".repeat(5)]]);
		const deferred = await fit({ lines: view, end: 4, batch: false }, 80, fromMap(map), false);
		assert.deepEqual(deferred, { lines: view, batch: true });
		const immediate = await fit({ lines: view, end: 4, batch: false }, 80, fromMap(map), true);
		assert.deepEqual(immediate, { lines: [line(0, 2, "ab".repeat(5)), view[2], view[3]], batch: true });
	});

	it("projects views with unbuilt gaps without truncating later built messages", async () => {
		// Messages 0..1 are unbuilt imports, messages 2..3 are summarized in `view`.
		const map = new Map([
			["2+1", "live-2"],
			["3+1", "live-3"],
		]);
		const projected = await projection([line(2, 1, "live-2"), line(3, 1, "live-3")], 4, 4, fromMap(map));
		assert.deepEqual(projected, [line(0, 2, PENDING), line(2, 1, "live-2"), line(3, 1, "live-3")]);
	});
});

describe("blocks, flat, render, and size", () => {
	it("groups lines into stable 4-line blocks inside <memory> tags and counts exact UTF-8 bytes", () => {
		const lines = [0, 1, 2, 3, 4].map((i) => line(i, 1, `line\n${i} é`));
		assert.equal(flat("a\r\n\nb "), "a b");
		assert.equal(render(lines[0]!), "0+1|line 0 é\n");
		assert.equal(
			size(lines),
			lines.reduce((sum, each) => sum + bytes(render(each)), 0),
		);
		assert.deepEqual(blocks(lines), [
			"<memory>\n",
			lines.slice(0, 4).map(render).join(""),
			`${render(lines[4]!)}</memory>\n`,
		]);
		assert.deepEqual(blocks([]), ["<memory>\n", "</memory>\n"]);
	});
});
