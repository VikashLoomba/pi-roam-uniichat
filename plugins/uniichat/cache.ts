// pi-ai controls whether caching is enabled and for how long. Reuse its policy, never enable it ourselves.
/** The Messages API, straight or relayed via `claude-code-stream-json`. */
const APIS = ["anthropic-messages", "claude-code-stream-json"];
/** Upstream's `idle` and `TTL`, for Claude and for OpenAI, whose longer ones every other API gets too. */
export function limits(api: string) {
	return APIS.includes(api) ? { idle: 300_000, ttl: 300_000 } : { idle: 1_200_000, ttl: 1_800_000 };
}
type Row = Record<string, unknown>;
function rows(value: unknown): Row[] {
	return Array.isArray(value) ? value.filter((v) => v && typeof v === "object") : [];
}

/**
 * Mark the last complete group of four. Only the synthetic history at the start can own this mark. `once`: nothing else
 * of the messages is sent again (a summary's task), so only the history is worth caching.
 */
export function markHistory(api: string, payload: unknown, once = false): unknown | undefined {
	if (!APIS.includes(api) || !payload || typeof payload !== "object") return;
	const body = payload as Row;
	const messages = rows(body.messages);
	const first = messages[0];
	if (first?.role !== "user") return;
	const blocks = rows(first.content);
	if (blocks[0]?.text !== "<memory>\n") return;
	const end = blocks.findIndex((b) => typeof b.text === "string" && b.text.endsWith("</memory>\n"));
	if (end < 1) return;
	const chosen = blocks[end - 1];
	if (chosen.cache_control) return;
	const markers = [
		body,
		...rows(body.system),
		...rows(body.tools),
		...messages.flatMap((m) => rows(m.content)),
	].filter((b) => b.cache_control);
	if (!markers.length || (!once && markers.length >= 4)) return;
	const control = markers.at(-1)?.cache_control;
	const bare = ({ cache_control: _, ...rest }: Row): Row => rest;
	const content = blocks.map((block) =>
		block === chosen ? { ...block, cache_control: control } : once ? bare(block) : block,
	);
	// Claude Code adds a message of its own after the summary's, with a mark that would cache all before it.
	const rest = messages
		.slice(1)
		.map((m) => (once && Array.isArray(m.content) ? { ...m, content: rows(m.content).map(bare) } : m));
	return { ...(once ? bare(body) : body), messages: [{ ...first, content }, ...rest] };
}
