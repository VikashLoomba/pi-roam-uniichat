// Pure and local-HTTP unit tests for UniiChat's zoom-hints beam search (`hints.ts`) and Gemini Decision 2 adapter
// (`gemini.ts`). Runs without a Pi server by pointing `gemini()` at a real local `node:http` server.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { ids, within } from "@earendil-works/pi-roam/v1/testing";
import type { Usage } from "@earendil-works/pi-roam/v1/worker";
import { gate } from "../../../test/provider/controller.ts";
import type { Line, Part } from "../contract.ts";
import { GEMINI, type Google, gemini } from "../gemini.ts";
import { hinted, hints, type Judge } from "../hints.ts";
import { PENDING, ref } from "../tree.ts";

const line = (id: number, n: number, text = `line ${id}+${n}`): Line => ({ id, n, text });

describe("hints beam search (hints.ts)", () => {
	it("drills down from coarse summaries to matching leaves sorted by score and caps at 5", async () => {
		const view = [line(0, 4), line(4, 4)];
		const tree = new Map<string, string>([
			["0+2", "a"],
			["2+2", "b"],
			["4+2", "c"],
			["6+2", "d"],
			...Array.from({ length: 8 }, (_, i) => [`${i}+1`, `leaf ${i}`] as const),
		]);
		const lookup = async (part: Part): Promise<Line> => ({ ...part, text: tree.get(ref(part)) ?? PENDING });
		const scores: Record<string, number> = {
			"0+4": 0.9,
			"4+4": 0.8,
			"0+2": 0.9,
			"2+2": 0.8,
			"4+2": 0.7,
			"6+2": 0.1,
			"0+1": 0.95,
			"1+1": 0.9,
			"2+1": 0.85,
			"3+1": 0.8,
			"4+1": 0.75,
			"5+1": 0.6, // exactly SURE (0.6), but 6th -> dropped by HINTS=5 cap
			"6+1": 0.59,
		};
		const judge: Judge = async (_state, questions) =>
			Object.fromEntries(Object.keys(questions).map((k) => [k, scores[k] ?? 0]));

		const found = await hints({ message: "find facts" }, view, lookup, async () => false, judge);
		assert.deepEqual(found.map(ref), ["0+1", "1+1", "2+1", "3+1", "4+1"]);
	});

	it("omits leaves already visible in the view whose originals fit inline, and keeps summarized ones", async () => {
		const view = [line(0, 1, "short"), line(1, 1, "long summary")];
		const judge: Judge = async (_state, questions) => Object.fromEntries(Object.keys(questions).map((k) => [k, 0.9]));
		const found = await hints(
			{ message: "check" },
			view,
			async (part) => line(part.id, part.n),
			async (part) => part.id === 0,
			judge,
		);
		assert.deepEqual(found.map(ref), ["1+1"]);
	});

	it("skips PENDING lines and returns empty when all opened children are PENDING", async () => {
		const view = [line(0, 2, "merged"), line(2, 1, PENDING)];
		const seenKeys: string[][] = [];
		const judge: Judge = async (_state, questions) => {
			seenKeys.push(Object.keys(questions));
			return Object.fromEntries(Object.keys(questions).map((k) => [k, 0.9]));
		};
		const found = await hints(
			{ message: "check" },
			view,
			async (part) => line(part.id, part.n, PENDING),
			async () => false,
			judge,
		);
		assert.deepEqual(seenKeys, [["0+2"]]);
		assert.deepEqual(found, []);
	});

	it("drops scores below 0.6, batches views over 40 lines, and includes previous_message only when given", async () => {
		const view = Array.from({ length: 45 }, (_, i) => line(i, 1, `m${i}`));
		const batchSizes: number[] = [];
		const states: Record<string, unknown>[] = [];
		const judge: Judge = async (state, questions) => {
			states.push(state);
			batchSizes.push(Object.keys(questions).length);
			return Object.fromEntries(Object.keys(questions).map((k) => [k, k === "42+1" ? 0.6 : 0.59]));
		};
		const found = await hints(
			{ message: "next", previous: "prev line" },
			view,
			async (part) => line(part.id, part.n),
			async () => false,
			judge,
		);
		assert.deepEqual(batchSizes.slice(0, 2), [40, 5]);
		assert.equal(states[0]?.previous_message, "prev line");
		assert.deepEqual(found.map(ref), ["42+1"]);

		const noPrevStates: Record<string, unknown>[] = [];
		await hints(
			{ message: "next" },
			[line(0, 1, "m0")],
			async (part) => line(part.id, part.n),
			async () => false,
			async (state) => {
				noPrevStates.push(state);
				return { "0+1": 0 };
			},
		);
		assert.equal("previous_message" in noPrevStates[0]!, false);
	});

	it("formats hinted() as empty string when no lines match and as a prefixed list otherwise", () => {
		assert.equal(hinted([]), "");
		const text = hinted([line(3, 1, "decision\nmade")]);
		assert.match(text, /^Zoom hints, picked by a classifier/);
		assert.ok(text.includes("3+1|decision made\n"));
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

	it("posts noul questions with x-goog-api-key, parses probabilities, and reports usage cost", async () => {
		let receivedKey = "";
		let receivedBody: Record<string, unknown> = {};
		const url = await startHttp((req, res, raw) => {
			receivedKey = String(req.headers["x-goog-api-key"] ?? "");
			receivedBody = JSON.parse(raw) as Record<string, unknown>;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					answers: { "0+1": { noul: 0.85 }, "1+1": { noul: 0.2 } },
					usage: { total_input_tokens: 2000 },
				}),
			);
		});
		const usages: Usage[] = [];
		const judge = await gemini(googleWith("goog-secret"), async (u) => usages.push(u), context, url);
		const scores = await judge(
			{ new_message: "hello", lines: { "0+1": "a", "1+1": "b" } },
			{
				"0+1": { type: "bool", instructions: "open 0+1?", criteria: { true: "yes", false: "no" } },
				"1+1": { type: "bool", instructions: "open 1+1?", criteria: { true: "yes", false: "no" } },
			},
		);
		assert.equal(receivedKey, "goog-secret");
		assert.equal(receivedBody.model, GEMINI.model);
		assert.deepEqual((receivedBody.questions as Record<string, unknown>)["0+1"], {
			type: "noul",
			instructions: "open 0+1?",
			criteria: { true_description: "yes", false_description: "no" },
		});
		assert.deepEqual(scores, { "0+1": 0.85, "1+1": 0.2 });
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
		await assert.rejects(judge({ new_message: "x" }, {}), /API key invalid/);
		reply = { status: 502, body: "bad gateway" };
		await assert.rejects(judge({ new_message: "x" }, {}), /Google answered 502/);
		reply = { status: 200, body: JSON.stringify({ unexpected: true }) };
		await assert.rejects(judge({ new_message: "x" }, {}), /isn't one to these questions/);
	});

	it("aborts in-flight fetch promptly when ctx.abortSignal fires", async () => {
		const started = gate<void>();
		const url = await startHttp(() => {
			void started.enter();
			// Intentionally left open until client aborts.
		});
		const abort = new AbortController();
		const judge = await gemini(googleWith("k"), async () => {}, withAbortSignal(abort.signal, context), url);
		const pending = judge({ new_message: "x" }, {});
		await started.wait(within("gemini request started", context));
		abort.abort(new Error("stopped"));
		await assert.rejects(pending, /stopped|abort/i);
		started.release();
	});
});
