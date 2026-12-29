// Native subagent transcripts: read only that conversation's visible words, never inherited fork history or thinking.
import { type Context, invalid } from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationId, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { CompactionEntry, type EntryId } from "@earendil-works/pi-roam/v1/worker";
import type { KnownSettings, OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { describe } from "./context.ts";
import { CAP, spans } from "./tree.ts";

export async function agentChat(
	open: OpenHarness,
	settings: KnownSettings,
	profile: ConversationKey | null,
	name: string,
	at: number,
	page: number,
	ctx: Context,
) {
	const matches = [...settings.conversations].filter(
		([key, row]) => key !== profile && key !== settings.main && row.name === name,
	);
	const found = matches.find(([, row]) => !row.archived) ?? matches.at(-1);
	if (!found) throw invalid("args", "No such subagent");
	const id = conversationId(found[0]);
	const chat = await open.durable.conversation(id, ctx);
	if (!chat) throw invalid("args", "Subagent unavailable");
	const out: string[] = [];
	let left = CAP;
	const more = (at: number, page: number) =>
		[...out, `Continue with unii_zoom(${JSON.stringify({ name, at, page })})`].join("\n");
	while (true) {
		const { items, next } = await chat.entries({ order: "ascending", minEntryId: at as EntryId }, 64, undefined, ctx);
		for (const entry of items) {
			if (entry.conversationId !== id || CompactionEntry.is(entry)) continue;
			const said = (entry.model ?? [])
				.map((m) => describe(m, inputAuthor(entry)))
				.filter(Boolean)
				.join("\n");
			if (!said) continue;
			const chunks = spans(said).map(({ start, end }) => said.slice(start, end));
			for (let i = entry.id === at ? page : 0; i < chunks.length; i++) {
				const cost = chunks[i].length + 1;
				if (out.length && cost > left) return more(entry.id, i);
				out.push(chunks[i]);
				left -= cost;
			}
		}
		if (next === undefined || !items.length) return out.join("\n");
		at = items.at(-1)!.id + 1;
		page = 0;
		if (left <= 0) return more(at, 0);
	}
}
