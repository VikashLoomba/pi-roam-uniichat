// Zoom hints: a beam search down the memory tree, scored by a classifier (decision) model. Not in upstream.
import type { Line, Part } from "./contract.ts";
import { children, flat, type Lookup, PENDING, ref, render } from "./tree.ts";

/** Lines kept a round. */
export const BEAM = 6;
/** Below this probability a line is no hint: most messages need none. */
const SURE = 0.6;
const HINTS = 5;
/** Lines scored in one request, so that a long view fits a small classifier. */
const BATCH = 40;

const ABOUT =
	"new_message is the user's next message in a long chat; previous_message is what came just before it. The assistant " +
	"sees its past only as one-line summaries, each of a range of messages, and can open a line to read them whole.";

export type Asked = { message: string; previous?: string | undefined };
export type Question = { type: "bool"; instructions: string; criteria: { true: string; false: string } };
/** One request: the probability that each question's answer is yes. Throws when the classifier fails. */
export type Judge = (
	state: { [key: string]: string | { [line: string]: string } },
	questions: Record<string, Question>,
) => Promise<Readonly<Record<string, number>>>;

async function score(asked: Asked, lines: readonly Line[], judge: Judge) {
	const batches: Line[][] = [];
	for (let i = 0; i < lines.length; i += BATCH) batches.push(lines.slice(i, i + BATCH));
	const scored = await Promise.all(
		batches.map(async (batch) => {
			const found = await judge(
				{
					about: ABOUT,
					...(asked.previous ? { previous_message: asked.previous } : {}),
					new_message: asked.message,
					lines: Object.fromEntries(batch.map((line) => [ref(line), flat(line.text)])),
				},
				Object.fromEntries(
					batch.map((line) => [
						ref(line),
						{
							type: "bool",
							instructions: `Would opening line ${ref(line)} give details needed to answer new_message?`,
							criteria: {
								true: "It holds specific facts, decisions or text that new_message asks for or depends on",
								false: "Unrelated, or only loosely on the same subject",
							},
						},
					]),
				),
			);
			return batch.map((line) => ({ line, sure: found[ref(line)] ?? 0 }));
		}),
	);
	return scored.flat().sort((a, b) => b.sure - a.sure);
}

/**
 * The messages most likely to hold what the user's message needs, best first; usually none. From the lines the agent
 * sees, the best few are opened, then the best of what was in them, down to single messages. Scores of different
 * requests don't compare well, so the last few are always scored together. `whole`: a message its own line says in full,
 * so there is nothing to open once the view shows that line.
 */
export async function hints(
	asked: Asked,
	view: readonly Line[],
	lookup: Lookup,
	whole: (part: Part) => Promise<boolean>,
	judge: Judge,
): Promise<Line[]> {
	const seen = new Set(view.map(ref));
	let lines = view.filter((line) => line.text !== PENDING);
	while (lines.length > 0) {
		const best = (await score(asked, lines, judge)).slice(0, BEAM);
		if (lines.length <= 2 * BEAM && best.every(({ line }) => line.n === 1)) {
			const sure = best.filter((b) => b.sure >= SURE).map((b) => b.line);
			const known = await Promise.all(sure.map(async (line) => seen.has(ref(line)) && (await whole(line))));
			return sure.filter((_, i) => !known[i]).slice(0, HINTS);
		}
		const opened = best.map(({ line }) => (line.n === 1 ? [line] : Promise.all(children(line).map(lookup))));
		lines = (await Promise.all(opened)).flat().filter((line) => line.text !== PENDING);
	}
	return [];
}

/** The hints as the agent reads them, before the user's message. Their lines may be merged away in its view. */
export function hinted(lines: readonly Line[]): string {
	if (lines.length === 0) return "";
	const shown = lines.map(render).join("");
	return `Zoom hints, picked by a classifier from the summaries alone, likeliest first. Zoom those the user's message below needs; they may be wrong or incomplete:\n${shown}\n`;
}
