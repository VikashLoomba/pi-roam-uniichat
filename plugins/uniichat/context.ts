// Project only the model-facing history, never the transcript. Keep live tool calls paired with their results.
import type { InputAuthor } from "@earendil-works/pi-roam/v1/harness";
import type { ImageContent, Message, SystemMessage, Tool, UserMessage } from "@earendil-works/pi-roam/v1/worker";
import type { Line } from "./contract.ts";
import { blocks, pages, type Span, spans } from "./tree.ts";

/** Who a user message is from, by what Roam recorded, not by its text. A report that isn't an answer says so. */
function sender(author: InputAuthor | undefined): string {
	switch (author?.kind) {
		case "subagent":
			return `work: [${author.name}]${author.outcome === "answered" ? "" : ` (${author.outcome})`}`;
		case "agent":
		case "conversation":
			return `agent: [${author.name}]`;
		case "plugin":
			return `plugin: [${author.name}]`;
		default:
			return "user:";
	}
}

/**
 * Each visible answer and each individual call is a source; hide thinking and provider internals. `lead`: what stood
 * before `text` when pages were first counted (see `paged`).
 */
function split(message: Message, author?: InputAuthor): { label: string; lead: string; text: string }[] {
	if (message.role === "system") return [];
	const text: string[] = [];
	const calls: { label: string; lead: string; text: string }[] = [];
	let label = message.role === "user" ? sender(author) : `${message.role}:`;
	if (message.role === "toolResult") label = `echo (${message.toolName}${message.isError ? ", failed" : ""}):`;
	let lead = `${label} `;
	let content =
		typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
	// Roam puts its sender block first in every input. Only that one goes: a chat digest and expanded mentions stay.
	if (message.role === "user" && author && content[0]?.type === "text") {
		lead = `${author.kind === "subagent" ? `work: [${author.name}]` : "user:"} ${content[0].text}\n`;
		content = content.slice(1) as typeof content;
	}
	for (const part of content) {
		if (part.type === "text" && part.text) text.push(part.text);
		if (part.type === "image") text.push(`[image ${part.mimeType}]`);
		if (part.type === "toolCall") {
			const label = `tool: ${part.name}`;
			calls.push({ label, lead: `${label} `, text: JSON.stringify(part.arguments) });
		}
	}
	// An input with nothing in it still had its place in the memory.
	const out = text.length || lead !== `${label} ` ? [{ label, lead, text: text.join("\n") }, ...calls] : calls;
	if (
		out.length &&
		message.role === "assistant" &&
		["aborted", "error", "length", "deferred"].includes(message.stopReason)
	)
		out[out.length - 1].text += ` [cut off: ${message.stopReason}]`;
	return out.map((p) => ({ label: p.label.toWellFormed(), lead: p.lead.toWellFormed(), text: p.text.toWellFormed() }));
}

/** A message's sources, each whole and labelled. */
export function sources(message: Message, author?: InputAuthor): string[] {
	return split(message, author).map(({ label, text }) => `${label} ${text}`);
}

const headed = (label: string, first: boolean, text: string) => `${label} ${first ? "" : "[continued] "}${text}`;
/** Where the pages of each source of a message start and end in it. A book stores these, so a cut never moves. */
export function cuts(message: Message, author?: InputAuthor): Span[][] {
	return split(message, author).map(({ text }) => spans(text));
}
/** One page of source `part`, with its label. */
export function pageOf(message: Message, author: InputAuthor | undefined, part: number, { start, end }: Span) {
	const source = split(message, author)[part];
	return source && headed(source.label, start === 0, source.text.slice(start, end));
}
/**
 * The pages of a message that a book stored by their numbers alone, before `cuts`: the sender block and the label of
 * then are counted in.
 */
export function paged(message: Message, author?: InputAuthor): string[][] {
	return split(message, author).map(({ label, lead, text }) =>
		pages(lead + text).map((page, i) => headed(label, i === 0, i ? page : page.slice(lead.length))),
	);
}

/** The calls whose results can come. Roam runs none of an answer that was stopped or failed. */
function calls(message: Message): string[] {
	if (message.role !== "assistant" || ["aborted", "error", "deferred"].includes(message.stopReason)) return [];
	return message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []));
}

/**
 * The stored messages' sources (`part`: as in `paged`) in the order memory holds them. Roam stores an answer with all
 * its calls, then each result as it finishes: here each result follows its own call. A round still running waits, with
 * all after it, so `read` counts the entries that are done. `over`: no more results come for this entry's calls.
 */
export function ordered<E extends { model?: readonly Message[]; author?: InputAuthor }>(
	entries: readonly E[],
	over: (entry: E) => boolean,
) {
	const all = entries.flatMap((entry, at) =>
		(entry.model ?? []).map((message, index) => ({ entry, at, index, message })),
	);
	const placed = new Set<(typeof all)[number]>();
	const found: { entry: E; index: number; message: Message; part: number }[] = [];
	const add = ({ entry, index, message }: (typeof all)[number], part: number) =>
		found.push({ entry, index, message, part });
	for (const [i, one] of all.entries()) {
		if (placed.has(one)) continue;
		const ids = calls(one.message);
		const next = all.findIndex((m, j) => j > i && m.message.role === "assistant");
		const round = all.slice(i + 1, next < 0 ? undefined : next);
		const results = ids.map((id) => {
			const result = round.find(
				(m) => m.message.role === "toolResult" && m.message.toolCallId === id && !placed.has(m),
			);
			if (result) placed.add(result);
			return result;
		});
		if (next < 0 && results.includes(undefined) && !over(one.entry))
			return { found: found.filter((f) => f.entry !== one.entry), read: one.at };
		const parts = split(one.message, one.entry.author).length;
		for (let part = 0; part < parts; part++) {
			add(one, part);
			// The calls are the last parts.
			const result = results[part - (parts - ids.length)];
			if (result) for (let p = 0; p < split(result.message).length; p++) add(result, p);
		}
	}
	return { found, read: entries.length };
}

/** A user message from character `start` of its text on: the start of one too long to be sent whole is in the view. */
export function rest(message: UserMessage, author: InputAuthor | undefined, start: number): UserMessage {
	if (start === 0) return message;
	const text = split(message, author)[0].text.slice(start);
	const first = author && typeof message.content !== "string" ? message.content[0] : undefined;
	const head = first?.type === "text" ? [first] : [];
	return { ...message, content: [...head, { type: "text", text }, ...images(message)] };
}

export function describe(message: Message, author?: InputAuthor): string {
	return sources(message, author).join("\n");
}

export function images(message: Message): ImageContent[] {
	if (message.role === "assistant" || message.role === "system" || typeof message.content === "string") return [];
	return message.content.filter((p) => p.type === "image");
}

/** Replay Roam's system deltas, including tool withdrawals. Never summarize a system message. `prompt`: who the agent is. */
export function baseline(messages: readonly Message[], prompt: string): SystemMessage {
	const sections = new Map<string, string>();
	const tools = new Map<string, Tool>();
	const content: string[] = [];
	for (const message of messages) {
		if (message.role !== "system") continue;
		const text =
			typeof message.content === "string" ? message.content : message.content.map((block) => block.text).join("\n");
		if (text) content.push(text);
		for (const [key, value] of Object.entries(message.sections ?? {})) {
			if (value === null) sections.delete(key);
			else sections.set(key, value);
		}
		for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
		for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
	}
	// Normally there already, in place of Roam's own (worker.ts): not when nothing of Roam gives that section. First,
	// as upstream: the person's instructions come after it.
	const identity = sections.get("identity") ?? `<identity>\n${prompt}\n</identity>`;
	sections.delete("identity");
	return {
		role: "system",
		content: content.join("\n\n"),
		sections: { identity, ...Object.fromEntries(sections) },
		toolsAdded: [...tools.values()],
		timestamp: messages[0]?.timestamp ?? 0,
	};
}

/**
 * A subagent's own messages, all as they are. The first `systems` system messages are in the baseline; Roam's later ones
 * stay in place, so each request only adds to the one before.
 */
export function turn(messages: readonly Message[], systems: number): Message[] {
	let seen = 0;
	return messages.filter((m) => m.role !== "system" || ++seen > systems);
}

/** The view as the message the model reads. */
export function chat(lines: readonly Line[], timestamp: number): UserMessage {
	return { role: "user", timestamp, content: blocks(lines).map((text) => ({ type: "text", text })) };
}

export function isView({ role, content }: Message): boolean {
	const [first] = role === "user" && typeof content !== "string" ? content : [];
	return first?.type === "text" && first.text === blocks([])[0];
}

export function request(system: SystemMessage, lines: Line[], tail: Message[]): Message[] {
	return [system, ...(lines.length === 0 ? [] : [chat(lines, 0)]), ...tail];
}
