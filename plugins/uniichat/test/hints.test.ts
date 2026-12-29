// Pure and local-HTTP unit tests for UniiChat's Beam-Zoom hints (`hints.ts`) and Gemini Decision 2 adapter
// (`gemini.ts`). Runs without a Pi server by pointing `gemini()` at a real local `node:http` server.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { ids, within } from "@earendil-works/pi-roam/v1/testing";
import type { JsonObject, Usage } from "@earendil-works/pi-roam/v1/worker";
import { gate } from "../../../test/provider/controller.ts";
import type { Line, Part } from "../contract.ts";
import { GEMINI, type Google, gemini } from "../gemini.ts";
import {
	budgetFor,
	classifierHeaders,
	compactedEndOf,
	DEFAULT_THRESHOLDS,
	dyadicCoverParts,
	effectiveContextWindow,
	GEMINI_DECISION_2_THRESHOLDS,
	hinted,
	hints,
	hopScheduleFor,
	isDirectTypeSafe,
	JEV_THRESHOLDS,
	type Judge,
	LONG_CONTEXT_WINDOW,
	parseHintLine,
	type Question,
	TARGET_MAX_BLOCKS,
	TYPESAFE_LONG_CONTEXT_HEADER,
	thresholdsFor,
	topLevelFor,
} from "../hints.ts";
import { PENDING, ref } from "../tree.ts";

const line = (id: number, n: number, text = `line ${id}+${n}`): Line => ({ id, n, text });

/** Builds an in-memory complete binary summary tree over `[0, count)` for pure Beam-Zoom tests. */
function makeTree(count: number, custom: Readonly<Record<string, string>> = {}) {
	return async (part: Part): Promise<Line> => {
		const k = ref(part);
		if (part.id < 0 || part.id + part.n > count) return { ...part, text: PENDING };
		return { ...part, text: custom[k] ?? (part.n === 1 ? `leaf ${part.id}` : `block ${k}`) };
	};
}

describe("Beam-Zoom tree & schedule helpers (hints.ts)", () => {
	it("computes compactedEndOf as the exclusive end of the last n>=2 line, or 0 when uncompacted", () => {
		assert.equal(compactedEndOf([]), 0);
		assert.equal(compactedEndOf([line(0, 1), line(1, 1), line(2, 1)]), 0);
		assert.equal(compactedEndOf([line(0, 4), line(4, 2), line(6, 1), line(7, 1)]), 6);
		assert.equal(compactedEndOf([line(0, 64), line(64, 16)]), 80);
	});

	it("partitions [0, limit) losslessly with dyadicCoverParts and chooses topLevelFor <= targetMaxBlocks", () => {
		assert.deepEqual(dyadicCoverParts(5, 0), []);
		const parts = dyadicCoverParts(5, 4812);
		assert.equal(parts[0]!.id, 0);
		assert.equal(parts.at(-1)!.id + parts.at(-1)!.n, 4812);
		for (let i = 1; i < parts.length; i++) {
			assert.equal(parts[i]!.id, parts[i - 1]!.id + parts[i - 1]!.n, "contiguous partition");
		}
		assert.equal(topLevelFor(256), 0);
		assert.equal(topLevelFor(257), 1);
		assert.equal(topLevelFor(4812), 5);
		assert.equal(topLevelFor(10_000), 6);
	});

	it("matches expo-pi hop schedules for >=128K models and scales safely for small context windows", () => {
		assert.deepEqual(hopScheduleFor(0), []);
		assert.deepEqual(hopScheduleFor(3), [{ level: 3, keep: 16 }]);
		assert.deepEqual(hopScheduleFor(4), [{ level: 4, keep: 12 }]);
		assert.deepEqual(hopScheduleFor(5), [{ level: 5, keep: 8 }]);
		assert.deepEqual(hopScheduleFor(6), [
			{ level: 6, keep: 8 },
			{ level: 4, keep: 10 },
		]);
		assert.deepEqual(hopScheduleFor(10), [
			{ level: 10, keep: 8 },
			{ level: 6, keep: 8 },
			{ level: 4, keep: 10 },
		]);

		// Small-context safeguard: every expanded hop stays within targetMaxBlocks.
		const small = budgetFor(32_000);
		assert.ok(small.targetMaxBlocks < TARGET_MAX_BLOCKS);
		assert.ok(small.maxTailLines < 64);
		const smallTop = topLevelFor(4812, small.targetMaxBlocks);
		const smallHops = hopScheduleFor(smallTop, small.targetMaxBlocks);
		assert.ok(smallHops.length >= 2);
		for (let i = 0; i < smallHops.length; i++) {
			const hop = smallHops[i]!;
			const nextLevel = smallHops[i + 1]?.level ?? 0;
			assert.ok(hop.keep * 2 ** (hop.level - nextLevel) <= small.targetMaxBlocks);
		}
	});

	it("resolves per-model thresholds, direct TypeSafe long-context header, and effective context windows", () => {
		assert.deepEqual(thresholdsFor("jev-latest"), JEV_THRESHOLDS);
		assert.deepEqual(thresholdsFor("~typesafe/jev-1.16.0"), JEV_THRESHOLDS);
		assert.deepEqual(thresholdsFor("gemini-decision-2"), GEMINI_DECISION_2_THRESHOLDS);
		assert.deepEqual(thresholdsFor("clef-flash"), DEFAULT_THRESHOLDS);

		const directTs = { api: "typesafe-system-one", baseUrl: "https://api.typesafe.ai/v1/", contextWindow: 64_000 };
		const openRouterJev = {
			api: "typesafe-system-one",
			baseUrl: "https://openrouter.ai/api/v1",
			contextWindow: 262_144,
		};
		const cloudflare = {
			api: "cloudflare-workers-ai-system-one",
			baseUrl: "https://api.cloudflare.com",
			contextWindow: 32_000,
		};

		assert.equal(isDirectTypeSafe(directTs), true);
		assert.equal(isDirectTypeSafe(openRouterJev), false);
		assert.equal(isDirectTypeSafe(cloudflare), false);
		assert.deepEqual(classifierHeaders(directTs), { [TYPESAFE_LONG_CONTEXT_HEADER]: "true" });
		assert.equal(classifierHeaders(openRouterJev), undefined);
		assert.equal(effectiveContextWindow(directTs), LONG_CONTEXT_WINDOW);
		assert.equal(effectiveContextWindow(cloudflare), 32_000);
		assert.equal(budgetFor(effectiveContextWindow(directTs)).targetMaxBlocks, TARGET_MAX_BLOCKS);
	});
});

describe("Beam-Zoom recall algorithm (hints.ts)", () => {
	it("runs multi-hop L5->L0 search strictly over [0, olderEnd) with one call per hop, full recent_tail, and no intermediate floor", async () => {
		// Simulate a 4096-msg compacted history (olderEnd = 4096 -> topLevel 4; use 4812 -> topLevel 5, 152 blocks)
		// plus a 5-message uncompacted tail [4812..4816].
		const view: Line[] = [];
		for (let id = 0; id < 4800; id += 64) view.push(line(id, 64));
		view.push(line(4800, 8), line(4808, 4));
		for (let id = 4812; id < 4817; id++) view.push(line(id, 1, `tail ${id}`));
		assert.equal(compactedEndOf(view), 4812);

		const calls: { state: JsonObject; questions: Record<string, Question> }[] = [];
		const judge: Judge = async (state, questions) => {
			calls.push({ state, questions });
			if ("older_history" in state) {
				// Faint-scent block 5:112 (msgs 3584..3615) scores only 0.15, yet MUST survive (no intermediate floor!).
				return Object.fromEntries(Object.keys(questions).map((k) => [k, k === "b_5_112" ? 0.15 : 0.01]));
			}
			return {
				has_relevant_memory: 0.85,
				m_3606: 0.92,
				m_3605: 0.78,
			};
		};

		const found = await hints(
			{ message: "how is cacheRead mapped?" },
			view,
			makeTree(4817),
			async () => false,
			judge,
			{ thresholds: JEV_THRESHOLDS, contextWindow: LONG_CONTEXT_WINDOW },
		);

		// Exactly 2 calls: Hop 1 (L5 cover, 1 call, zero batching) -> Hop 2 (leaf stage over top-8 L5 blocks = 256 leaves).
		assert.equal(calls.length, 2);
		assert.equal(Object.keys(calls[0]!.questions).length, dyadicCoverParts(5, 4812).length);
		assert.deepEqual(
			calls[0]!.state.recent_tail,
			[4812, 4813, 4814, 4815, 4816].map((id) => `[msg ${id}] tail ${id}`),
		);
		assert.equal("m_4812" in calls[1]!.questions, false, "recent tail never competes as leaf candidate");
		assert.equal("has_relevant_memory" in calls[1]!.questions, true);
		assert.equal("m_3606" in calls[1]!.questions, true);
		assert.deepEqual(found.map(ref), ["3606+1", "3605+1"]);
	});

	it("respects has_relevant_memory gate, per-model leafScore threshold, MAX_HINTS=5 cap, and newer-first tie-breaking", async () => {
		const view = [line(0, 8), line(8, 1, "tail 8")];
		const lookup = makeTree(9);

		// Gate below threshold -> returns [] even when individual leaves score high.
		const gated = await hints(
			{ message: "check" },
			view,
			lookup,
			async () => false,
			async () => ({ has_relevant_memory: 0.69, m_0: 0.99, m_7: 0.95 }),
			{ thresholds: JEV_THRESHOLDS },
		);
		assert.deepEqual(gated, []);

		// Gate passes -> filters by leafScore, breaks ties chronologically (newer first), caps at 5.
		const matched = await hints(
			{ message: "check" },
			view,
			lookup,
			async () => false,
			async () => ({
				has_relevant_memory: 0.7,
				m_0: 0.8,
				m_1: 0.7,
				m_2: 0.8, // ties m_0 -> m_2 must rank ahead of m_0
				m_3: 0.95,
				m_4: 0.85,
				m_5: 0.75,
				m_6: 0.69, // below 0.70
			}),
			{ thresholds: JEV_THRESHOLDS },
		);
		assert.deepEqual(matched.map(ref), ["3+1", "4+1", "2+1", "0+1", "5+1"]);
	});

	it("falls back to built view nodes when top-cover dyadic blocks are PENDING and skips PENDING leaves", async () => {
		// olderEnd = 512 (topLevel 1 -> L1 cover). Suppose 0+2 is PENDING, while view has built 0+1 and 1+1 (and 2+2 built).
		const view: Line[] = [line(0, 1, "built 0"), line(1, 1, PENDING), line(2, 2, "built 2..3")];
		for (let id = 4; id < 512; id += 2) view.push(line(id, 2, `built ${id}`));
		const lookup = async (part: Part): Promise<Line> => {
			if (part.id === 0 && part.n === 2) return { ...part, text: PENDING };
			if (part.id === 1 && part.n === 1) return { ...part, text: PENDING };
			return { ...part, text: `node ${ref(part)}` };
		};
		const calls: Record<string, Question>[] = [];
		const found = await hints(
			{ message: "find built 0" },
			view,
			lookup,
			async () => false,
			async (_state, questions): Promise<Record<string, number>> => {
				calls.push(questions);
				if ("has_relevant_memory" in questions) {
					return { has_relevant_memory: 0.9, m_0: 0.95 };
				}
				return { b_0_0: 0.99 };
			},
		);
		assert.equal("b_0_0" in calls[0]!, true, "unbuilt 0+2 fell back to built 0+1 from view");
		assert.equal("b_0_1" in calls[0]!, false, "PENDING 1+1 omitted");
		assert.deepEqual(found.map(ref), ["0+1"]);
	});

	it("on uncompacted sessions (olderEnd===0), skips when all lines are whole, runs one leaf call over non-whole lines with previous tail", async () => {
		const view = [line(0, 1, "short"), line(1, 1, "long summary 1"), line(2, 1, "short prev")];
		let calls = 0;

		// All whole -> zero classifier calls.
		const allWhole = await hints(
			{ message: "hi", previous: "short prev" },
			view,
			makeTree(3),
			async () => true,
			async () => {
				calls++;
				return {};
			},
		);
		assert.equal(calls, 0);
		assert.deepEqual(allWhole, []);

		// Only 1+1 is non-whole; live chat passes previous -> recent_tail=[2+1].
		const seenStates: JsonObject[] = [];
		const seenQuestions: Record<string, Question>[] = [];
		const live = await hints(
			{ message: "details of 1", previous: "short prev" },
			view,
			makeTree(3),
			async (part) => part.id !== 1,
			async (state, questions) => {
				seenStates.push(state);
				seenQuestions.push(questions);
				return { has_relevant_memory: 0.85, m_1: 0.9 };
			},
		);
		assert.equal(seenStates.length, 1);
		assert.deepEqual(seenStates[0]!.recent_tail, ["[msg 2] short prev"]);
		assert.deepEqual(Object.keys(seenQuestions[0]!).sort(), ["has_relevant_memory", "m_1"]);
		assert.deepEqual(live.map(ref), ["1+1"]);

		// Standalone Recall.look (previous === undefined) -> recent_tail=[].
		const standaloneStates: JsonObject[] = [];
		await hints(
			{ message: "details of 1" },
			view,
			makeTree(3),
			async (part) => part.id !== 1,
			async (state) => {
				standaloneStates.push(state);
				return { has_relevant_memory: 0.85, m_1: 0.9 };
			},
		);
		assert.deepEqual(standaloneStates[0]!.recent_tail, []);
	});

	it("narrows uncompacted sessions via block hops when non-whole lines exceed targetMaxBlocks (small context)", async () => {
		// contextWindow = 8_192 -> targetMaxBlocks = 16; 32 non-whole +1 lines must trigger block-hop narrowing.
		const view = Array.from({ length: 32 }, (_, i) => line(i, 1, `long summary ${i}`));
		const callSizes: number[] = [];
		const found = await hints(
			{ message: "find 27" },
			view,
			makeTree(32),
			async () => false,
			async (state, questions) => {
				const itemKeys = Object.keys(questions).filter((k) => k !== "has_relevant_memory");
				callSizes.push(itemKeys.length);
				if ("older_history" in state) {
					return Object.fromEntries(itemKeys.map((k) => [k, k === "b_1_13" ? 0.95 : 0.1]));
				}
				return { has_relevant_memory: 0.9, m_27: 0.92 };
			},
			{ contextWindow: 8_192 },
		);
		assert.equal(callSizes.length, 2, "1 block hop + 1 leaf call");
		assert.ok(
			callSizes.every((n) => n <= 16),
			`every call stays <= targetMaxBlocks=16, got ${callSizes}`,
		);
		assert.deepEqual(found.map(ref), ["27+1"]);
	});

	it("caps recent_tail to the newest maxTailLines on small-context classifiers", async () => {
		const view: Line[] = [line(0, 4, "older")];
		for (let id = 4; id < 24; id++) view.push(line(id, 1, `tail ${id}`));
		let seenTail: unknown;
		await hints(
			{ message: "check" },
			view,
			makeTree(24),
			async () => false,
			async (state) => {
				seenTail = state.recent_tail;
				return { has_relevant_memory: 0.1 };
			},
			{ contextWindow: 8_192 },
		);
		// maxTailLines at 8_192 is 4 -> keeps newest 4 lines [20..23].
		assert.deepEqual(
			seenTail,
			[20, 21, 22, 23].map((id) => `[msg ${id}] tail ${id}`),
		);
	});

	it("formats hinted() as empty string when no lines match and as expo-pi <memory-hints> bullets otherwise", () => {
		assert.equal(hinted([]), "");
		const text = hinted([line(3, 1, "decision\nmade"), line(9, 1, "second note")]);
		assert.equal(
			text,
			"<memory-hints>\n" +
				"Potentially relevant older messages from compacted history " +
				"(call unii_zoom({id, n: 1}) to read full details before relying on them):\n" +
				"- 3+1|decision made\n" +
				"- 9+1|second note\n" +
				"</memory-hints>\n\n",
		);
	});

	it("parses leaf summary lines into role tags and clean summaries with parseHintLine()", () => {
		assert.deepEqual(parseHintLine("user: Approved Option A"), { role: "user", summary: "Approved Option A" });
		assert.deepEqual(parseHintLine("user (2561): Switch hinted() wording"), {
			role: "user",
			summary: "(2561) Switch hinted() wording",
		});
		assert.deepEqual(parseHintLine("assistant: Fixed contract_mismatch"), {
			role: "assistant",
			summary: "Fixed contract_mismatch",
		});
		assert.deepEqual(parseHintLine('tool: read {"path":"recall.ts"}'), {
			role: "tool",
			summary: 'read {"path":"recall.ts"}',
		});
		assert.deepEqual(parseHintLine("echo (bash, failed): exit 1"), {
			role: "tool",
			summary: "(bash, failed) exit 1",
		});
		assert.deepEqual(parseHintLine("work: [Helper] finished audit"), {
			role: "work",
			summary: "[Helper] finished audit",
		});
		assert.deepEqual(parseHintLine("agent: [Peer] asked for status"), {
			role: "agent",
			summary: "[Peer] asked for status",
		});
		assert.deepEqual(parseHintLine("plugin: [Routines] Daily check"), {
			role: "plugin",
			summary: "[Routines] Daily check",
		});
		assert.deepEqual(parseHintLine("Unprefixed\nmulti-line summary"), {
			role: null,
			summary: "Unprefixed multi-line summary",
		});
		assert.deepEqual(parseHintLine("user:   "), { role: null, summary: "user:" });
	});
});

describe("Gemini Decision 2 adapter (gemini.ts)", () => {
	let closeServer: (() => Promise<void>) | undefined;
	afterEach(async () => {
		await closeServer?.();
		closeServer = undefined;
	});

	async function startHttp(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void) {
		const server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => handler(req, res, Buffer.concat(chunks).toString("utf8")));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		closeServer = () => {
			server.closeAllConnections();
			return new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
		};
		return `http://127.0.0.1:${(server.address() as AddressInfo).port}/decisions`;
	}

	const googleWith = (apiKey: string | undefined): Google => ({
		thing: ids.thing("g1", ModelProvider),
		ref: {
			authorize: async () => ({ auth: apiKey === undefined ? {} : { apiKey }, env: {} }),
		} as unknown as Google["ref"],
	});

	it("posts noul questions with x-goog-api-key, omits empty criteria, preserves non-empty criteria, and reports cost", async () => {
		let receivedKey = "";
		let receivedBody: Record<string, unknown> = {};
		const url = await startHttp((req, res, raw) => {
			receivedKey = String(req.headers["x-goog-api-key"] ?? "");
			receivedBody = JSON.parse(raw) as Record<string, unknown>;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					answers: { has_relevant_memory: { noul: 0.85 }, m_0: { noul: 0.82 } },
					usage: { total_input_tokens: 2000 },
				}),
			);
		});
		const usages: Usage[] = [];
		const judge = await gemini(googleWith("goog-secret"), async (u) => usages.push(u), context, url);
		const scores = await judge(
			{ user_message: "hello", candidate_messages: ["[msg 0] a"] },
			{
				has_relevant_memory: {
					type: "bool",
					instructions: "any relevant?",
					criteria: { true: "yes", false: "no" },
				},
				m_0: { type: "bool", instructions: "Is msg 0 relevant?", criteria: { true: "", false: "" } },
			},
		);
		assert.equal(receivedKey, "goog-secret");
		assert.equal(receivedBody.model, GEMINI.model);
		const wireQs = receivedBody.questions as Record<string, Record<string, unknown>>;
		assert.deepEqual(wireQs.has_relevant_memory, {
			type: "noul",
			instructions: "any relevant?",
			criteria: { true_description: "yes", false_description: "no" },
		});
		assert.deepEqual(wireQs.m_0, { type: "noul", instructions: "Is msg 0 relevant?" });
		assert.equal("criteria" in wireQs.m_0!, false, "empty criteria omitted from wire payload");
		assert.deepEqual(scores, { has_relevant_memory: 0.85, m_0: 0.82 });
		assert.equal(usages.length, 1);
		assert.equal(usages[0]!.input, 2000);
		assert.ok(Math.abs(usages[0]!.cost.total - 0.0002) < 1e-12);
	});

	it("propagates API error messages, HTTP status fallbacks, schema mismatches, and missing keys", async () => {
		await assert.rejects(
			gemini(googleWith(undefined), async () => {}, context, "http://127.0.0.1:1"),
			/no key/,
		);
		let reply: { status: number; body: string } = {
			status: 403,
			body: JSON.stringify({ error: { message: "API key invalid" } }),
		};
		const url = await startHttp((_req, res) => {
			res.writeHead(reply.status, { "content-type": "application/json" });
			res.end(reply.body);
		});
		const judge = await gemini(googleWith("k"), async () => {}, context, url);
		await assert.rejects(judge({ user_message: "x" }, {}), /API key invalid/);
		reply = { status: 502, body: "bad gateway" };
		await assert.rejects(judge({ user_message: "x" }, {}), /Google answered 502/);
		reply = { status: 200, body: JSON.stringify({ unexpected: true }) };
		await assert.rejects(judge({ user_message: "x" }, {}), /isn't one to these questions/);
	});

	it("aborts in-flight fetch promptly when ctx.abortSignal fires", async () => {
		const started = gate<void>();
		const url = await startHttp(() => {
			void started.enter();
		});
		const abort = new AbortController();
		const judge = await gemini(googleWith("k"), async () => {}, withAbortSignal(abort.signal, context), url);
		const pending = judge({ user_message: "x" }, {});
		await started.wait(within("gemini request started", context));
		abort.abort(new Error("stopped"));
		await assert.rejects(pending, /stopped|abort/i);
		started.release();
	});
});
