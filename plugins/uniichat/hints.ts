// Zoom hints: multi-hop Beam-Zoom down the memory tree, ported from expo-pi's recall.ts + decision.ts. Not in upstream.
//
// How it works:
// - When compacted history exists (`olderEnd = compactedEndOf(view) > 0`), searches strictly `[0, olderEnd)` using a
//   uniform lossless dyadic cover (`<= targetMaxBlocks`, 256 on 262K models) and passes the entire contiguous `+1`
//   tail `[olderEnd, end)` as `recent_tail`. Each hop is a single classifier call (zero cross-batch score distortion),
//   with multi-level jumps (`L5 -> L0`, `L6 -> L4 -> L0`, ...) and no intermediate score floors, ending in one leaf
//   call with the informed `has_relevant_memory` gate and per-model calibrated thresholds.
// - When uncompacted (`olderEnd === 0`, before the view first exceeds 128 KB), scores non-whole (`> NODE` byte
//   original) built `+1` lines in a single leaf-stage call with the same `has_relevant_memory` gate, passing the
//   immediately preceding line as `recent_tail` on live chat turns (when `asked.previous` is given) and `[]` on
//   standalone `Recall.look` searches. If non-whole leaves exceed `targetMaxBlocks`, falls back to the same dyadic
//   block-hop cover before the leaf call.
import type { JsonObject } from "@earendil-works/pi-roam/v1/worker";
import type { Line, Part } from "./contract.ts";
import { children, flat, type Lookup, PENDING, ref } from "./tree.ts";

/** Target maximum candidate blocks per hop on >= 128K-context classifiers (exact expo-pi value). */
export const TARGET_MAX_BLOCKS = 256;
/** Maximum zoom hints returned for one turn. */
export const MAX_HINTS = 5;
/** Context window unlocked by direct TypeSafe's opt-in long-context header (matches OpenRouter Jev & Gemini Decision 2). */
export const LONG_CONTEXT_WINDOW = 262_144;
/** Minimum effective context window to run the uncapped 256-block expo-pi hop schedule verbatim. */
export const FULL_SCHEDULE_MIN_CONTEXT = 128_000;
/** Opt-in header enabling Jev's full 262,144-token window on direct `api.typesafe.ai` requests. */
export const TYPESAFE_LONG_CONTEXT_HEADER = "TypeSafe-Danger-Zone-Long-Context";

export const BLOCK_BOOL_RUBRIC =
	"Judge each older_history block ID: true if it contains or points to specific past facts, decisions, or details " +
	"needed to answer user_message beyond recent_tail; false if unrelated, about a different subject, superseded " +
	"earlier state (when asking for final/current state), or unnecessary. Message numbers increase chronologically " +
	"(higher = newer). If user_message compares multiple past points, mark all relevant blocks true.";

export const LEAF_BOOL_RUBRIC =
	"Judge each candidate_message ID: true if it directly provides past facts, decisions, or details needed to " +
	"answer user_message beyond recent_tail (prefer newer superseding messages when asking for final/current " +
	"state; keep all relevant messages when comparing multiple past points); false if unrelated, redundant " +
	"chatter, about a different subject, superseded earlier state, or unnecessary.";

export type Asked = { message: string; previous?: string | undefined };
export type Question = { type: "bool"; instructions: string; criteria: { true: string; false: string } };
/** One request: the probability that each question's answer is yes. Throws when the classifier fails. */
export type Judge = (
	state: JsonObject,
	questions: Record<string, Question>,
) => Promise<Readonly<Record<string, number>>>;

export type RecallThresholds = {
	readonly leafGate: number;
	readonly leafScore: number;
};

export type HintBudget = {
	readonly targetMaxBlocks: number;
	readonly maxTailLines: number;
};

export type HintsOptions = {
	readonly thresholds?: RecallThresholds;
	readonly contextWindow?: number;
};

export type BeamHop = {
	readonly level: number;
	readonly keep: number;
};

/** Eval-calibrated thresholds from expo-pi's `decision.ts`, plus a balanced default for other Roam classifiers. */
export const JEV_THRESHOLDS: RecallThresholds = { leafGate: 0.7, leafScore: 0.7 };
export const GEMINI_DECISION_2_THRESHOLDS: RecallThresholds = { leafGate: 0.5, leafScore: 0.5 };
export const DEFAULT_THRESHOLDS: RecallThresholds = { leafGate: 0.6, leafScore: 0.6 };

const JEV_MODEL_PATTERN = /(?:^|[/:~-])jev(?:[-@./]|$)/i;

/** Resolves calibrated recall gate & leaf thresholds for a classifier model ID. */
export function thresholdsFor(modelId: string): RecallThresholds {
	if (JEV_MODEL_PATTERN.test(modelId)) return JEV_THRESHOLDS;
	if (modelId.toLowerCase().includes("gemini-decision-2")) return GEMINI_DECISION_2_THRESHOLDS;
	return DEFAULT_THRESHOLDS;
}

/** True when `model` targets direct `api.typesafe.ai` via `typesafe-system-one` (where 262K requires the opt-in header). */
export function isDirectTypeSafe(model: { readonly api: string; readonly baseUrl?: string }): boolean {
	if (model.api !== "typesafe-system-one" || !model.baseUrl) return false;
	try {
		return new URL(model.baseUrl).hostname.toLowerCase() === "api.typesafe.ai";
	} catch {
		return false;
	}
}

/** Extra per-request headers needed for a classifier model, if any. */
export function classifierHeaders(model: {
	readonly api: string;
	readonly baseUrl?: string;
}): Record<string, string> | undefined {
	return isDirectTypeSafe(model) ? { [TYPESAFE_LONG_CONTEXT_HEADER]: "true" } : undefined;
}

/** Effective classifier context window after accounting for direct TypeSafe's long-context header. */
export function effectiveContextWindow(model: {
	readonly api: string;
	readonly baseUrl?: string;
	readonly contextWindow: number;
}): number {
	return isDirectTypeSafe(model) ? Math.max(model.contextWindow, LONG_CONTEXT_WINDOW) : model.contextWindow;
}

/** Per-hop block & tail budget: uncapped expo-pi defaults for >= 128K models, scaled safely for smaller models. */
export function budgetFor(contextWindow?: number): HintBudget {
	if (contextWindow === undefined || contextWindow >= FULL_SCHEDULE_MIN_CONTEXT) {
		return { targetMaxBlocks: TARGET_MAX_BLOCKS, maxTailLines: Number.POSITIVE_INFINITY };
	}
	return {
		targetMaxBlocks: Math.max(16, Math.min(TARGET_MAX_BLOCKS, Math.floor(contextWindow / 512))),
		maxTailLines: Math.max(4, Math.min(64, Math.floor(contextWindow / 2_048))),
	};
}

/** Exclusive message ceiling of compacted (`n >= 2`) history in `view`, or 0 when uncompacted. */
export function compactedEndOf(view: readonly Line[]): number {
	let tailStart = view.length;
	while (tailStart > 0 && view[tailStart - 1]!.n === 1) tailStart -= 1;
	const lastCompacted = tailStart > 0 ? view[tailStart - 1] : undefined;
	return lastCompacted === undefined ? 0 : lastCompacted.id + lastCompacted.n;
}

/** Top dyadic level keeping the initial cover of `[0, spanEnd)` to at most `targetMaxBlocks` blocks. */
export function topLevelFor(spanEnd: number, targetMaxBlocks = TARGET_MAX_BLOCKS): number {
	return spanEnd <= targetMaxBlocks ? 0 : Math.ceil(Math.log2(spanEnd / targetMaxBlocks));
}

/**
 * Intermediate block hops before the final `L0` leaf hop. Uses uncapped top-K/M selection with no intermediate
 * score floors or per-parent diversity caps so faint-scent and multi-child spans survive.
 */
export function hopScheduleFor(topLevel: number, targetMaxBlocks = TARGET_MAX_BLOCKS): readonly BeamHop[] {
	if (topLevel <= 0) return [];
	if (targetMaxBlocks >= TARGET_MAX_BLOCKS) {
		if (topLevel <= 3) return [{ level: topLevel, keep: 16 }];
		if (topLevel === 4) return [{ level: 4, keep: 12 }];
		if (topLevel === 5) return [{ level: 5, keep: 8 }];
		const hops: BeamHop[] = [{ level: topLevel, keep: 8 }];
		let current = topLevel;
		// Step down by at most 4 levels (<= 128 candidates/hop); stop once at L5 (<= 256 leaves) or L4 (<= 160 leaves).
		while (current > 5) {
			const next = Math.max(4, current - 4);
			hops.push({ level: next, keep: next === 4 ? 10 : 8 });
			current = next;
		}
		return hops;
	}
	// Small-context safeguard: guarantee every expanded hop stays <= targetMaxBlocks candidates.
	const maxStep = Math.max(1, Math.min(4, Math.floor(Math.log2(Math.max(2, targetMaxBlocks / 8)))));
	const hops: BeamHop[] = [];
	let current = topLevel;
	while (current > 0) {
		const next = Math.max(0, current - maxStep);
		const fanout = 2 ** (current - next);
		const baseKeep = next === 0 && current <= 3 ? 16 : current === 4 ? 12 : 8;
		const keep = Math.max(2, Math.min(baseKeep, Math.floor(targetMaxBlocks / fanout)));
		hops.push({ level: current, keep });
		current = next;
	}
	return hops;
}

/** Lossless dyadic partition of `[0, limit)` at `2 ** maxLevel` plus greedy aligned power-of-2 remainder blocks. */
export function dyadicCoverParts(maxLevel: number, limit: number): Part[] {
	if (limit <= 0) return [];
	const parts: Part[] = [];
	const step = 2 ** maxLevel;
	const fullCount = Math.floor(limit / step);
	for (let i = 0; i < fullCount; i += 1) parts.push({ id: i * step, n: step });
	let cursor = fullCount * step;
	while (cursor < limit) {
		const remaining = limit - cursor;
		let level = maxLevel - 1;
		while (level > 0 && (2 ** level > remaining || cursor % 2 ** level !== 0)) level -= 1;
		const width = 2 ** level;
		parts.push({ id: cursor, n: width });
		cursor += width;
	}
	return parts;
}

const levelOf = (part: Part) => Math.round(Math.log2(part.n));
const indexOf = (part: Part) => part.id / part.n;
const blockKey = (part: Part) => `${levelOf(part)}:${indexOf(part)}`;

/** Clips built (non-PENDING) lines from `view` to `[0, limit)`, splitting straddling lines along built children. */
async function clipBuiltView(view: readonly Line[], limit: number, lookup: Lookup): Promise<Line[]> {
	const out: Line[] = [];
	const visit = async (line: Line): Promise<void> => {
		if (line.id >= limit || line.text === PENDING) return;
		if (line.id + line.n <= limit) {
			out.push(line);
			return;
		}
		if (line.n === 1) return;
		const halves = await Promise.all(children(line).map(lookup));
		for (const half of halves) await visit(half);
	};
	for (const line of view) await visit(line);
	return out;
}

/**
 * Loads the lossless top cover for `[0, limit)` strictly from built nodes: fetches the dyadic target cover once,
 * then replaces any unbuilt (`PENDING`) target block with built `view` lines covering its span.
 */
async function loadTopCover(topLevel: number, limit: number, view: readonly Line[], lookup: Lookup): Promise<Line[]> {
	const targetParts = dyadicCoverParts(topLevel, limit);
	if (targetParts.length === 0) return [];
	const fetched = await Promise.all(targetParts.map(lookup));

	const resolved = new Map<string, Line>();
	const unbuiltSpans: Part[] = [];
	for (const line of fetched) {
		if (line.text !== PENDING) resolved.set(ref(line), line);
		else unbuiltSpans.push({ id: line.id, n: line.n });
	}

	if (unbuiltSpans.length > 0) {
		const baseLines = await clipBuiltView(view, limit, lookup);
		for (const span of unbuiltSpans) {
			const spanFirst = span.id;
			const spanEnd = span.id + span.n;
			for (const base of baseLines) {
				if (base.id >= spanFirst && base.id + base.n <= spanEnd) resolved.set(ref(base), base);
			}
		}
	}

	return [...resolved.values()].sort((a, b) => a.id - b.id || a.n - b.n);
}

/** Expands selected blocks down to `2 ** targetLevel` strictly within `[0, limit)`, dropping PENDING nodes. */
async function expandBlocksToLevel(
	selected: readonly Line[],
	targetLevel: number,
	limit: number,
	lookup: Lookup,
): Promise<Line[]> {
	const direct = new Map<string, Line>();
	const toFetch = new Map<string, Part>();
	const step = 2 ** targetLevel;
	for (const block of selected) {
		if (block.text === PENDING) continue;
		if (block.n <= step) {
			if (block.id + block.n <= limit) direct.set(ref(block), block);
			continue;
		}
		const ceiling = Math.min(block.id + block.n, limit);
		const startIdx = Math.floor(block.id / step);
		const endIdx = Math.floor(ceiling / step);
		for (let i = startIdx; i < endIdx; i += 1) {
			const part: Part = { id: i * step, n: step };
			toFetch.set(ref(part), part);
		}
	}
	if (toFetch.size > 0) {
		const fetched = await Promise.all([...toFetch.values()].map(lookup));
		for (const line of fetched) {
			if (line.text !== PENDING && line.id + line.n <= limit) direct.set(ref(line), line);
		}
	}
	return [...direct.values()].sort((a, b) => a.id - b.id || a.n - b.n);
}

export function buildBlockStageContext(
	queryText: string,
	recentTail: readonly Line[],
	blocks: readonly Line[],
): { state: JsonObject; questions: Record<string, Question>; qidToBlock: Map<string, Line> } {
	// Stable older history precedes tail and user_message to preserve prefix caching.
	const state: JsonObject = {
		rubric: BLOCK_BOOL_RUBRIC,
		older_history: blocks.map((b) => `[${blockKey(b)} | msgs ${b.id}-${b.id + b.n - 1}] ${flat(b.text)}`),
		recent_tail: recentTail.map((n) => `[msg ${n.id}] ${flat(n.text)}`),
		user_message: queryText,
	};
	const questions: Record<string, Question> = {};
	const qidToBlock = new Map<string, Line>();
	for (const block of blocks) {
		const qid = `b_${levelOf(block)}_${indexOf(block)}`;
		qidToBlock.set(qid, block);
		questions[qid] = {
			type: "bool",
			instructions: `Is block ${blockKey(block)} relevant?`,
			criteria: { true: "", false: "" },
		};
	}
	return { state, questions, qidToBlock };
}

export function buildLeafStageContext(
	queryText: string,
	recentTail: readonly Line[],
	candidateLeaves: readonly Line[],
): { state: JsonObject; questions: Record<string, Question>; qidToLeaf: Map<string, Line> } {
	const state: JsonObject = {
		rubric: LEAF_BOOL_RUBRIC,
		candidate_messages: candidateLeaves.map((l) => `[msg ${l.id}] ${flat(l.text)}`),
		recent_tail: recentTail.map((n) => `[msg ${n.id}] ${flat(n.text)}`),
		user_message: queryText,
	};
	const questions: Record<string, Question> = {
		has_relevant_memory: {
			type: "bool",
			instructions:
				"Do any of candidate_messages contain specific older past details genuinely needed to answer " +
				"user_message beyond recent_tail?",
			criteria: {
				true:
					"At least one candidate message provides specific past facts, decisions, or details needed for " +
					"user_message beyond recent_tail.",
				false: "None of the candidates provide older history needed to answer user_message beyond recent_tail.",
			},
		},
	};
	const qidToLeaf = new Map<string, Line>();
	for (const leaf of candidateLeaves) {
		const qid = `m_${leaf.id}`;
		qidToLeaf.set(qid, leaf);
		questions[qid] = {
			type: "bool",
			instructions: `Is msg ${leaf.id} relevant?`,
			criteria: { true: "", false: "" },
		};
	}
	return { state, questions, qidToLeaf };
}

function rankByBoolScore(
	qidToLine: ReadonlyMap<string, Line>,
	answers: Readonly<Record<string, number>>,
): { readonly line: Line; readonly score: number }[] {
	const scored: { readonly line: Line; readonly score: number }[] = [];
	for (const [qid, line] of qidToLine) scored.push({ line, score: answers[qid] ?? 0 });
	return scored.sort((a, b) => {
		const diff = b.score - a.score;
		if (Math.abs(diff) > 1e-12) return diff;
		return b.line.id + b.line.n - (a.line.id + a.line.n);
	});
}

/** Runs intermediate block hops from `topCover` down to unique L0 leaves strictly inside `[0, limit)`. */
async function narrowToLeaves(
	queryText: string,
	recentTail: readonly Line[],
	limit: number,
	view: readonly Line[],
	lookup: Lookup,
	judge: Judge,
	targetMaxBlocks: number,
): Promise<Line[]> {
	const topLevel = topLevelFor(limit, targetMaxBlocks);
	const hops = hopScheduleFor(topLevel, targetMaxBlocks);
	let currentNodes = await loadTopCover(topLevel, limit, view, lookup);
	if (currentNodes.length === 0) return [];

	for (let hopIdx = 0; hopIdx < hops.length; hopIdx += 1) {
		const hop = hops[hopIdx]!;
		const { state, questions, qidToBlock } = buildBlockStageContext(queryText, recentTail, currentNodes);
		const answers = await judge(state, questions);
		const selected = rankByBoolScore(qidToBlock, answers)
			.slice(0, hop.keep)
			.map((entry) => entry.line);
		if (selected.length === 0) return [];
		if (selected.every((line) => line.n === 1)) {
			currentNodes = [...selected].sort((a, b) => a.id - b.id);
			break;
		}
		const nextLevel = hops[hopIdx + 1]?.level ?? 0;
		currentNodes = await expandBlocksToLevel(selected, nextLevel, limit, lookup);
		if (currentNodes.length === 0) return [];
	}

	return currentNodes.every((line) => line.n === 1 && line.id + line.n <= limit)
		? currentNodes
		: expandBlocksToLevel(currentNodes, 0, limit, lookup);
}

/** Runs the final leaf-stage classification with informed `has_relevant_memory` gate and threshold filtering. */
async function judgeLeaves(
	queryText: string,
	recentTail: readonly Line[],
	candidateLeaves: readonly Line[],
	judge: Judge,
	thresholds: RecallThresholds,
	limit: number,
): Promise<Line[]> {
	if (candidateLeaves.length === 0) return [];
	const { state, questions, qidToLeaf } = buildLeafStageContext(queryText, recentTail, candidateLeaves);
	const answers = await judge(state, questions);
	const hasRelevant = answers.has_relevant_memory ?? 0;
	if (hasRelevant < thresholds.leafGate) return [];
	return rankByBoolScore(qidToLeaf, answers)
		.filter((entry) => entry.score >= thresholds.leafScore && entry.line.id < limit)
		.slice(0, MAX_HINTS)
		.map((entry) => entry.line);
}

/**
 * The messages most likely to hold what the user's message needs, likeliest first; usually none.
 * - Compacted sessions (`olderEnd > 0`): exact expo-pi multi-hop Beam-Zoom over `[0, olderEnd)` with the
 *   uncompacted `+1` tail `[olderEnd, end)` as `recent_tail`.
 * - Uncompacted sessions (`olderEnd === 0`): single leaf-stage call (with `has_relevant_memory` gate) over built
 *   non-`whole` (`> NODE` byte) `+1` lines, passing the immediately preceding line as `recent_tail` when
 *   `asked.previous` is given, and falling back to dyadic block hops if candidates exceed `targetMaxBlocks`.
 */
export async function hints(
	asked: Asked,
	view: readonly Line[],
	lookup: Lookup,
	whole: (part: Part) => Promise<boolean>,
	judge: Judge,
	options: HintsOptions = {},
): Promise<Line[]> {
	const queryText = asked.message.trim();
	if (!queryText || view.length === 0) return [];

	const thresholds = options.thresholds ?? DEFAULT_THRESHOLDS;
	const budget = budgetFor(options.contextWindow);
	const olderEnd = compactedEndOf(view);

	if (olderEnd > 0) {
		const rawTail = view.filter((line) => line.id >= olderEnd && line.n === 1 && line.text !== PENDING);
		const recentTail = rawTail.length > budget.maxTailLines ? rawTail.slice(-budget.maxTailLines) : rawTail;
		const candidateLeaves = await narrowToLeaves(
			asked.message,
			recentTail,
			olderEnd,
			view,
			lookup,
			judge,
			budget.targetMaxBlocks,
		);
		return judgeLeaves(asked.message, recentTail, candidateLeaves, judge, thresholds, olderEnd);
	}

	// Uncompacted session (`olderEnd === 0`): score built non-whole (`> NODE` bytes) `+1` lines.
	const builtLeaves = view.filter((line) => line.n === 1 && line.text !== PENDING);
	if (builtLeaves.length === 0) return [];
	const wholeFlags = await Promise.all(builtLeaves.map((line) => whole(line)));
	const nonWhole = builtLeaves.filter((_, i) => !wholeFlags[i]);
	if (nonWhole.length === 0) return [];

	const lastBuilt = view.at(-1);
	const recentTail =
		asked.previous !== undefined && lastBuilt !== undefined
			? [lastBuilt.text === PENDING ? { id: lastBuilt.id, n: 1, text: asked.previous } : lastBuilt]
			: [];
	const spanEnd = builtLeaves.at(-1)!.id + 1;

	let candidateLeaves = nonWhole;
	if (nonWhole.length > budget.targetMaxBlocks) {
		const nonWholeIds = new Set(nonWhole.map((line) => line.id));
		const narrowed = await narrowToLeaves(
			asked.message,
			recentTail,
			spanEnd,
			view,
			lookup,
			judge,
			budget.targetMaxBlocks,
		);
		candidateLeaves = narrowed.filter((line) => nonWholeIds.has(line.id));
	}

	return judgeLeaves(asked.message, recentTail, candidateLeaves, judge, thresholds, spanEnd);
}

/**
 * Formats recalled leaf pointers as a `<memory-hints>` block placed before the turn's message,
 * ported from expo-pi's `formatRecallHints`. Their lines may be merged away in the view.
 */
export function hinted(lines: readonly Line[]): string {
	if (lines.length === 0) return "";
	const bullets = lines.map((line) => `- ${ref(line)}|${flat(line.text)}`).join("\n");
	return (
		"<memory-hints>\n" +
		"Potentially relevant older messages from compacted history " +
		"(call unii_zoom({id, n: 1}) to read full details before relying on them):\n" +
		`${bullets}\n` +
		"</memory-hints>\n\n"
	);
}

export type HintRole = "user" | "assistant" | "tool" | "work" | "agent" | "plugin";

export type ParsedHint = {
	readonly role: HintRole | null;
	readonly summary: string;
};

const ROLE_PREFIX = /^(user|assistant|tool|echo|work|agent|plugin)(?:\s*\(([^)]+)\))?:\s*(.+)$/is;

/** Parses a stored leaf summary line into a user-friendly role tag and clean summary body (no wire prefixes). */
export function parseHintLine(raw: string): ParsedHint {
	const cleaned = flat(raw);
	const match = ROLE_PREFIX.exec(cleaned);
	if (!match) return { role: null, summary: cleaned };
	const [, rawKind, paren, body] = match;
	const cleanBody = body.trim();
	const summary = paren ? `(${paren.trim()}) ${cleanBody}` : cleanBody;
	if (!summary) return { role: null, summary: cleaned };
	const lower = rawKind.toLowerCase();
	const role: HintRole = lower === "echo" ? "tool" : (lower as HintRole);
	return { role, summary };
}
