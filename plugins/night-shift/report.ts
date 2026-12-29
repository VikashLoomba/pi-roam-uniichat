// What an item's final reply says, and the words the main chat gets of it.

export type Report = {
	/** The Markdown without the lines read off its top. */
	report: string;
	summary: string;
	preview: string;
	urgent: string | undefined;
	questions: boolean;
};

const URGENT = /^\s*\**\[URGENT(?::\s*([^\]\r\n]*))?\]\**[ \t]*(?:\r?\n|$)/i;
const SUMMARY = /^\s*\**summary:?\**:?[ \t]+([^\r\n]+?)[ \t]*(?:\r?\n|$)/i;
const QUESTIONS = /^#{1,6}[ \t]+open questions?\b[^\r\n]*\r?\n([\s\S]*?)(?=^#{1,6}[ \t]|(?![\s\S]))/im;
const NONE = /^[\s\-*_]*(none|nothing|n\/a|no open questions)?[\s.*_]*$/i;

/** `text` on one line, at most `max` characters. */
export function brief(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

/** Markdown as plain words, for a line of a list. */
const plain = (text: string) =>
	text
		.replace(/```[^\n]*\n?/g, "")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/^\s*(#{1,6}|[-*+]|\d+\.|>)\s+/gm, "")
		.replace(/[*_`]{1,3}/g, "");

export function read(text: string): Report {
	let rest = text.trim();
	let urgent: string | undefined;
	let summary = "";
	// In either order, as models do.
	for (let i = 0; i < 2; i++) {
		const flag = urgent === undefined ? URGENT.exec(rest) : null;
		if (flag) {
			urgent = flag[1]?.trim() || "no reason given";
			rest = rest.slice(flag[0].length).trimStart();
		}
		const line = summary ? null : SUMMARY.exec(rest);
		if (line) {
			summary = plain(line[1]).replace(/\s+/g, " ").trim();
			rest = rest.slice(line[0].length).trimStart();
		}
	}
	const report = rest || summary;
	const words = report.split(/\r?\n\s*\r?\n/).find((part) => !/^\s*(#|!\[)/.test(part) && part.trim());
	const questions = QUESTIONS.exec(report);
	return {
		report,
		summary: summary || brief(plain(words ?? report), 300),
		preview: brief(plain(report), 300),
		urgent,
		questions: questions !== null && !NONE.test(questions[1]),
	};
}

/** The local images `report` shows, by the address it gives them. */
export function pictures(report: string): string[] {
	const found = [...report.matchAll(/!\[[^\]]*\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+["'][^)]*)?\s*\)/g)].map(
		(m) => (m[1] ?? m[2])!,
	);
	return [...new Set(found)].filter((path) => !/^([a-z][a-z0-9+.-]+:|\/\/|#)/i.test(path));
}

/** `path` as its file is named: Markdown may have it percent-encoded. */
export function decoded(path: string): string {
	try {
		return decodeURIComponent(path);
	} catch {
		return path;
	}
}

type Told = Pick<Report, "summary" | "urgent" | "questions"> & { id: string; title: string };

const flags = ({ urgent }: Told) => (urgent === undefined ? "" : ` [URGENT: ${urgent}]`);

/** The report as the main chat's memory keeps it. */
export function remembered(told: Told & { prompt: string; report: string }): string {
	return [
		`Report "${told.title}" (item ${told.id})${flags(told)}`,
		`Summary: ${told.summary}`,
		`Task: ${told.prompt.trim() || "(images only)"}`,
		"",
		told.report,
	].join("\n");
}

/** What wakes the main chat. */
export function pinged(told: Told): string {
	return [
		`"${told.title}" (item ${told.id}) is done.${flags(told)}`,
		`Summary: ${told.summary}`,
		...(told.questions ? ["It has open questions."] : []),
		'The whole report is in this chat\'s memory, as `plugin: [Night Shift] Report "…"`.',
	].join("\n");
}

export function failing({ id, title }: { id: string; title: string }, error: string): string {
	return `"${title}" (item ${id}) failed: ${error}`;
}
