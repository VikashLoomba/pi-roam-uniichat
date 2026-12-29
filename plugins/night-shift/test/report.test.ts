// Pure unit tests for Night Shift report parsing, Markdown image extraction, chat/memory formatting,
// binary image sniffing (`typeOf`), chunked image upload (`putImage`), and the `messages` catalog.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PIECE, type Piece } from "../contract.ts";
import { putImage, typeOf } from "../job.ts";
import { messages } from "../messages.ts";
import { brief, decoded, failing, pictures, pinged, read, remembered } from "../report.ts";

describe("read()", () => {
	it("extracts [URGENT: reason] and Summary: from the top of a report and strips Markdown from summary/preview", () => {
		const text =
			"[URGENT: it expires today]\nSummary: Renew the **certificate**.\n\n# Certificate\n\nIt ends at noon.";
		assert.deepEqual(read(text), {
			report: "# Certificate\n\nIt ends at noon.",
			summary: "Renew the certificate.",
			preview: "Certificate It ends at noon.",
			urgent: "it expires today",
			questions: false,
		});
	});

	it("accepts Summary and [URGENT] in either order and defaults bare [URGENT] to 'no reason given'", () => {
		const swapped = read("**Summary:** Fine.\n**[URGENT]**\n\nMore.");
		assert.equal(swapped.summary, "Fine.");
		assert.equal(swapped.urgent, "no reason given");
		assert.equal(swapped.report, "More.");
	});

	it("parses [URGENT] and Summary headers separated by CRLF line endings (Bug R1)", () => {
		const crlf =
			"[URGENT: disk full]\r\nSummary: Free **space**.\r\n\r\n# Disk\r\n\r\nClear logs.\r\n\r\n## Open Questions\r\n\r\n- Keep archives?";
		const parsed = read(crlf);
		assert.equal(parsed.urgent, "disk full");
		assert.equal(parsed.summary, "Free space.");
		assert.equal(parsed.questions, true);
		assert.match(parsed.report, /^# Disk\r\n\r\nClear logs\./);
	});

	it("derives summary from the first non-heading, non-image paragraph when Summary: is omitted", () => {
		const plain = read("# Title\n\n![Chart](chart.png)\n\nThe first *words* count.\n\n- a");
		assert.equal(plain.summary, "The first words count.");
		assert.equal(plain.urgent, undefined);
	});

	it("falls back to summary as report body when only Summary: is written, and ignores mid-body [URGENT]", () => {
		assert.equal(read("Summary: Only this.").report, "Only this.");
		assert.equal(read("It says [URGENT: no] in the middle.").urgent, undefined);
		assert.ok(read("word ".repeat(500)).summary.length <= 300);
	});

	it("flags non-empty Open Questions sections and ignores empty or 'None' placeholders", () => {
		for (const [end, asked] of [
			["## Open Questions\n\n- Which one?", true],
			["### Open questions\nWhich one?\n\n## Sources\n\nx", true],
			["## Open Questions\n\nNone.", false],
			["## Open Questions\n\nN/A", false],
			["## Open Questions\n\n## Sources\n\nx", false],
			["No open questions here.", false],
		] as const) {
			assert.equal(read(`Summary: S.\n\nText.\n\n${end}`).questions, asked, end);
		}
	});
});

describe("brief()", () => {
	it("collapses whitespace onto one line and truncates cleanly with an ellipsis", () => {
		assert.equal(brief("  hello\n\tworld  ", 20), "hello world");
		assert.equal(brief("abcdef", 5), "abcd…");
		assert.equal(brief("abc  def", 5), "abc…");
	});
});

describe("pictures() and decoded()", () => {
	it("extracts deduplicated local Markdown image paths and ignores URLs, data URIs, anchors, and plain links", () => {
		const text =
			'![a](one.png) ![b](<two words.png> "t") ![c](sub/three%20x.jpg "title") ![d](https://x.y/z.png) ![e](data:image/png;base64,xx) ![f](//cdn/a.png) ![g](#hash) ![a](one.png) [h](no.png)';
		assert.deepEqual(pictures(text), ["one.png", "two words.png", "sub/three%20x.jpg"]);
	});

	it("decodes percent-encoded file names and leaves malformed escapes unchanged", () => {
		assert.equal(decoded("sub/three%20x.jpg"), "sub/three x.jpg");
		assert.equal(decoded("100%.png"), "100%.png");
	});
});

describe("memory and ping formatting", () => {
	it("formats remembered() with urgent tag and '(images only)' for an empty prompt", () => {
		const told = { id: "i", title: "T", summary: "S.", urgent: "now", questions: false, prompt: "  ", report: "R" };
		assert.equal(remembered(told), 'Report "T" (item i) [URGENT: now]\nSummary: S.\nTask: (images only)\n\nR');
	});

	it("formats pinged() with optional urgent tag and open-questions notice, and failing() with the error", () => {
		assert.equal(
			pinged({ id: "i1", title: "Audit", summary: "Done.", urgent: "act", questions: true }),
			[
				'"Audit" (item i1) is done. [URGENT: act]',
				"Summary: Done.",
				"It has open questions.",
				'The whole report is in this chat\'s memory, as `plugin: [Night Shift] Report "…"`.',
			].join("\n"),
		);
		assert.equal(
			pinged({ id: "i2", title: "Quiet", summary: "OK.", urgent: undefined, questions: false }),
			[
				'"Quiet" (item i2) is done.',
				"Summary: OK.",
				'The whole report is in this chat\'s memory, as `plugin: [Night Shift] Report "…"`.',
			].join("\n"),
		);
		assert.equal(failing({ id: "i3", title: "Broken" }, "boom"), '"Broken" (item i3) failed: boom');
	});
});

describe("typeOf() and putImage()", () => {
	it("identifies PNG, JPEG, GIF87a/89a, WebP, and SVG headers and rejects non-images", () => {
		assert.equal(typeOf(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "image/png");
		assert.equal(typeOf(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
		assert.equal(typeOf(Buffer.from("GIF87a...")), "image/gif");
		assert.equal(typeOf(Buffer.from("GIF89a...")), "image/gif");
		assert.equal(typeOf(Buffer.from("RIFF1234WEBP")), "image/webp");
		assert.equal(
			typeOf(Buffer.from('<?xml version="1.0"?><!-- c --><svg viewBox="0 0 1 1"></svg>')),
			"image/svg+xml",
		);
		assert.equal(typeOf(Buffer.from("plain text")), undefined);
		assert.equal(typeOf(new Uint8Array()), undefined);
	});

	it("splits base64 payloads larger than PIECE into ordered chunks ending with last=true", async () => {
		const raw = new Uint8Array(PIECE); // base64 length > PIECE -> 2 chunks
		for (let i = 0; i < raw.length; i++) raw[i] = i & 0xff;
		const sent: Piece[] = [];
		const id = await putImage(async (piece) => void sent.push(piece), raw, "image/png");
		assert.equal(sent.length, 2);
		assert.equal(sent[0]!.id, id);
		assert.equal(sent[0]!.at, 0);
		assert.equal(sent[0]!.last, false);
		assert.equal(sent[0]!.data.length, PIECE);
		assert.equal(sent[1]!.id, id);
		assert.equal(sent[1]!.at, 1);
		assert.equal(sent[1]!.last, true);
		assert.deepEqual(Buffer.from(sent.map((p) => p.data).join(""), "base64"), Buffer.from(raw));
	});
});

describe("messages catalog", () => {
	it("has non-empty English strings and working formatters for every message key", () => {
		const en = messages.translations.find((entry) => entry.locale === "en");
		assert.ok(en !== undefined, "English catalog registered");
		assert.ok(Object.keys(en.messages).length > 0);
		for (const [key, entry] of Object.entries(en.messages)) {
			if (typeof entry === "string") {
				assert.ok(entry.trim().length > 0, `empty string message "${key}"`);
			} else {
				assert.equal(typeof entry, "function", `unexpected message entry "${key}"`);
			}
		}
		const t = messages.in(undefined);
		assert.equal(t("count", 3), "Night Shift (3)");
		assert.equal(t("fresh", 2), "Night Shift: 2 new");
		assert.equal(t("next", "every day at 02:00", "tomorrow"), "The queue runs every day at 02:00. Next: tomorrow");
		assert.match(t("zone", "UTC"), /UTC/);
		assert.equal(t("since", "10:00"), "since 10:00");
		assert.equal(t("at", "10:00"), "10:00");
		assert.equal(t("urgent", "now"), "Urgent: now");
		assert.match(t("discussing", "Trains", "id-1"), /Trains.*id-1/);
	});
});
