// Pure and local-HTTP tests for UniiChat's summarizer retry policy (`again.ts`, `retry.ts`, `summarize.ts`):
// error classification, `Retry-After` parsing, OpenAI refusal detection, 5-try compression loop, `patient` backoff
// transitions (with injected `nap` — zero real sleeps), follow-chat model-switch wake rules, and `writer` + `patient`
// driving pi-ai's real Anthropic Messages adapter against a local `node:http` server.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import type { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import type { ModelId, ProviderId } from "@earendil-works/pi-roam/v1/providers";
import {
	anthropicMessagesApi,
	createAssistantMessageEventStream,
	createModels,
	createProvider,
	fauxAssistantMessage,
	type Model,
	type Usage,
} from "@earendil-works/pi-roam/v1/worker";
import type { SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { AGAIN, pause, TRIES } from "../again.ts";
import { type Hold, patient } from "../retry.ts";
import {
	chatModelOf,
	classify,
	compress,
	leadingStatus,
	MissingModel,
	ProviderBusy,
	ProviderFailure,
	refused,
	retryAfter,
	sameModel,
	shouldWakeFollowChat,
	writer,
} from "../summarize.ts";
import { bytes, NODE } from "../tree.ts";

describe("backoff schedule and error classification", () => {
	it("doubles backoff across TRIES attempts and cycles back to AGAIN", () => {
		const waits = Array.from({ length: TRIES + 2 }, (_, i) => pause(i + 1));
		assert.deepEqual(waits, [2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, AGAIN, 2_000, 4_000]);
	});

	it("extracts leading HTTP status codes without matching numbers buried in body text", () => {
		assert.equal(leadingStatus('429 {"error":"rate"}'), 429);
		assert.equal(leadingStatus("503: unavailable"), 503);
		assert.equal(leadingStatus("OpenAI API error (401): bad key"), 401);
		assert.equal(leadingStatus("Request failed because item 404 was missing"), undefined);
	});

	it("classifies stop reasons, refusals, HTTP status codes, unsent auth errors, and x-should-retry", () => {
		assert.equal(classify("stop"), "ok");
		assert.equal(classify("length"), "length");
		assert.equal(classify("error", "content_filter"), "refusal");
		assert.equal(classify("error", "", "model refused to complete"), "refusal");
		assert.equal(classify("error", "", "blocked", { status: 400, headers: {} }), "rejected");
		assert.equal(classify("error", "", "content_filter violation", { status: 400, headers: {} }), "refusal");
		assert.equal(classify("error", "", "No API key configured"), "rejected");
		assert.equal(classify("error", "", "socket closed"), "passing");
		assert.equal(classify("error", "", "", { status: 429, headers: {} }), "passing");
		assert.equal(classify("error", "", "", { status: 503, headers: { "x-should-retry": "false" } }), "rejected");
		assert.equal(classify("error", "", "", { status: 400, headers: { "x-should-retry": "true" } }), "passing");
		assert.equal(classify("error", "", "", { status: 401, headers: {} }), "rejected");
	});

	it("parses Retry-After seconds and HTTP dates, ignoring zero or past values", () => {
		const now = Date.UTC(2026, 0, 1, 0, 0, 0);
		assert.equal(retryAfter({ status: 429, headers: { "retry-after": "5" } }, now), 5_000);
		assert.equal(
			retryAfter({ status: 429, headers: { "retry-after": "Thu, 01 Jan 2026 00:00:10 GMT" } }, now),
			10_000,
		);
		assert.equal(retryAfter({ status: 429, headers: { "retry-after": "0" } }, now), undefined);
		assert.equal(retryAfter({ status: 429, headers: {} }, now), undefined);
	});

	it("detects OpenAI Responses and Chat Completions refusal stream events", () => {
		assert.equal(refused({ type: "response.refusal.delta" }), true);
		assert.equal(refused({ item: { content: [{ type: "refusal" }] } }), true);
		assert.equal(refused({ choices: [{ delta: { refusal: "cannot" } }] }), true);
		assert.equal(refused({ type: "response.output_text.delta" }), false);
		assert.equal(refused(null), false);
	});
});

describe("compress() and patient() loop", () => {
	it("returns short input directly and retries over-limit outputs up to 5 times keeping the shortest", async () => {
		let calls = 0;
		assert.equal(
			await compress("short\nline", async () => {
				calls++;
				return "unused";
			}),
			"short line",
		);
		assert.equal(calls, 0);

		const notes: string[] = [];
		const replies = [
			"x".repeat(NODE + 50),
			"y".repeat(NODE + 10),
			"z".repeat(NODE + 30),
			"w".repeat(NODE + 20),
			"v".repeat(NODE + 40),
		];
		const out = await compress("a".repeat(NODE + 100), async (note) => {
			notes.push(note);
			return replies[notes.length - 1]!;
		});
		assert.equal(notes.length, 5);
		assert.equal(notes[0], "");
		assert.match(notes[1]!, /LIMIT/);
		assert.equal(out, "y".repeat(NODE));
		assert.equal(bytes(out), NODE);
	});

	it("stops early on an empty refusal answer and falls back to the best earlier try or clipped source", async () => {
		let attempts = 0;
		const fallback = await compress("hello ".repeat(150), async () => {
			attempts++;
			return attempts === 1 ? "b".repeat(NODE + 5) : "";
		});
		assert.equal(attempts, 2);
		assert.equal(fallback, "b".repeat(NODE));
	});

	it("transitions retrying -> failed -> none in patient() with exact waits and rethrows non-provider errors", async () => {
		const holds: [Hold, Hold][] = [];
		const waits: number[] = [];
		let step = 0;
		const result = await patient(
			async () => {
				step++;
				if (step === 1) throw new ProviderBusy(7_500);
				if (step === 2) throw new ProviderBusy();
				if (step === 3) throw new ProviderFailure();
				return "done";
			},
			new AbortController().signal,
			async (now, was) => void holds.push([now, was]),
			async (ms) => void waits.push(ms),
		);
		assert.equal(result, "done");
		assert.deepEqual(holds, [
			["retrying", "none"],
			["failed", "retrying"],
			["none", "failed"],
		]);
		assert.deepEqual(waits, [7_500, 4_000, AGAIN]);

		await assert.rejects(
			patient(
				async () => {
					throw new MissingModel();
				},
				new AbortController().signal,
				async () => {},
				async () => {},
			),
			MissingModel,
		);
	});
});

describe("writer() + patient() over local HTTP via pi-ai Anthropic adapter", () => {
	let closeServer: (() => Promise<void>) | undefined;
	afterEach(async () => {
		await closeServer?.();
		closeServer = undefined;
	});

	async function anthropicFixture(
		handler: (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>) => void,
	) {
		const server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => handler(req, res, JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		closeServer = () => {
			server.closeAllConnections();
			return new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
		};
		const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const model: Model<"anthropic-messages"> = {
			id: "claude-test",
			name: "Claude Test",
			api: "anthropic-messages",
			provider: "anthropic-test",
			baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 1024,
		};
		const models = createModels();
		models.setProvider(
			createProvider({
				id: "anthropic-test",
				name: "Anthropic Test",
				baseUrl,
				auth: {
					apiKey: {
						name: "Test key",
						resolve: async () => ({ auth: { apiKey: "sk-test" } }),
					},
				},
				models: [model],
				api: anthropicMessagesApi(),
			}),
		);
		const choice = {
			provider: "anthropic-test" as ProviderId,
			model: "claude-test" as ModelId,
			thinking: "off" as const,
		};
		return { models, choice };
	}

	function boundedNap(waits: number[], limit = 10) {
		return async (ms: number) => {
			waits.push(ms);
			if (waits.length > limit) throw new Error(`too many retries (${waits.length})`);
		};
	}

	function sendAnthropicSse(res: ServerResponse, text: string) {
		res.writeHead(200, { "content-type": "text/event-stream" });
		const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
		res.write(
			event("message_start", {
				type: "message_start",
				message: {
					id: "msg_1",
					type: "message",
					role: "assistant",
					model: "claude-test",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 12, output_tokens: 1 },
				},
			}),
		);
		res.write(
			event("content_block_start", {
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			}),
		);
		res.write(
			event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
		);
		res.write(event("content_block_stop", { type: "content_block_stop", index: 0 }));
		res.write(
			event("message_delta", {
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 5 },
			}),
		);
		res.write(event("message_stop", { type: "message_stop" }));
		res.end();
	}

	it("retries HTTP 429 honoring Retry-After and records usage on success", async () => {
		let hits = 0;
		const { models, choice } = await anthropicFixture((_req, res) => {
			if (++hits === 1) {
				res.writeHead(429, { "content-type": "application/json", "retry-after": "3" });
				res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }));
				return;
			}
			sendAnthropicSse(res, "summarized line");
		});
		const holds: Hold[] = [];
		const waits: number[] = [];
		const usages: Usage[] = [];
		const signal = new AbortController().signal;
		const write = writer(
			() => models,
			async () => choice,
			signal,
			async (_c, u) => void usages.push(u),
			(req) => patient(req, signal, async (now) => void holds.push(now), boundedNap(waits)),
		);
		const summary = await write({ id: 0, n: 1 }, "a".repeat(NODE + 50), []);
		assert.equal(summary, "summarized line");
		assert.deepEqual(holds, ["retrying", "none"]);
		assert.deepEqual(waits, [3_000]);
		assert.equal(usages.length, 1);
	});

	it("reports failed on HTTP 401 and recovers when the server answers 200", async () => {
		let hits = 0;
		const { models, choice } = await anthropicFixture((_req, res) => {
			if (++hits === 1) {
				res.writeHead(401, { "content-type": "application/json" });
				res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "bad key" } }));
				return;
			}
			sendAnthropicSse(res, "recovered summary");
		});
		const holds: Hold[] = [];
		const waits: number[] = [];
		const signal = new AbortController().signal;
		const write = writer(
			() => models,
			async () => choice,
			signal,
			async () => {},
			(req) => patient(req, signal, async (now) => void holds.push(now), boundedNap(waits)),
		);
		assert.equal(await write({ id: 0, n: 1 }, "b".repeat(NODE + 50), []), "recovered summary");
		assert.deepEqual(holds, ["failed", "none"]);
		assert.deepEqual(waits, [AGAIN]);
	});

	it("honors x-should-retry headers on HTTP 503 (false -> failed) and HTTP 400 (true -> retrying)", async () => {
		let hits = 0;
		const { models, choice } = await anthropicFixture((_req, res) => {
			hits++;
			if (hits === 1) {
				res.writeHead(503, { "content-type": "application/json", "x-should-retry": "false" });
				res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "down" } }));
				return;
			}
			if (hits === 2) {
				res.writeHead(400, { "content-type": "application/json", "x-should-retry": "true" });
				res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "retry me" } }));
				return;
			}
			sendAnthropicSse(res, "header guided");
		});
		const holds: Hold[] = [];
		const waits: number[] = [];
		const signal = new AbortController().signal;
		const write = writer(
			() => models,
			async () => choice,
			signal,
			async () => {},
			(req) => patient(req, signal, async (now) => void holds.push(now), boundedNap(waits)),
		);
		assert.equal(await write({ id: 0, n: 1 }, "e".repeat(NODE + 50), []), "header guided");
		assert.deepEqual(holds, ["failed", "retrying", "none"]);
		assert.deepEqual(waits, [AGAIN, 2_000]);
	});

	it("retries mid-stream socket cutoffs and marks the last complete 4-line memory block in outgoing payloads", async () => {
		let hits = 0;
		let capturedBody: Record<string, unknown> | undefined;
		const { models, choice } = await anthropicFixture((_req, res, body) => {
			capturedBody = body;
			if (++hits === 1) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write("event: message_start\ndata: {}\n\n");
				res.destroy();
				return;
			}
			sendAnthropicSse(res, "after cutoff");
		});
		const holds: Hold[] = [];
		const waits: number[] = [];
		const signal = new AbortController().signal;
		const write = writer(
			() => models,
			async () => choice,
			signal,
			async () => {},
			(req) => patient(req, signal, async (now) => void holds.push(now), boundedNap(waits)),
		);
		const ctxLines = [0, 1, 2, 3].map((id) => ({ id, n: 1, text: `line ${id}` }));
		assert.equal(await write({ id: 4, n: 1 }, "c".repeat(NODE + 50), ctxLines), "after cutoff");
		assert.deepEqual(holds, ["retrying", "none"]);
		const firstMsg = (capturedBody?.messages as { content: { cache_control?: unknown }[] }[])[0]!;
		assert.ok(firstMsg.content[1]?.cache_control !== undefined, "last complete 4-line block has cache_control");
	});

	it("falls back to clipped source without retrying when a stream emits an OpenAI refusal event", async () => {
		const refusalModel: Model<"openai-responses"> = {
			id: "oai-test",
			name: "OAI Test",
			api: "openai-responses",
			provider: "oai-test",
			baseUrl: "http://127.0.0.1:0",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 1024,
		};
		let calls = 0;
		const models = createModels();
		models.setProvider(
			createProvider({
				id: "oai-test",
				name: "OAI Test",
				auth: { apiKey: { name: "key", resolve: async () => ({ auth: { apiKey: "k" } }) } },
				models: [refusalModel],
				api: {
					stream: (model, _ctx, options) => {
						calls++;
						const stream = createAssistantMessageEventStream();
						void options?.onProviderStreamEvent?.({ type: "response.refusal.delta" }, model);
						const msg = fauxAssistantMessage("I cannot assist with that.");
						stream.push({ type: "start", partial: { ...msg, content: [] } });
						stream.push({
							type: "text_delta",
							contentIndex: 0,
							delta: "I cannot assist with that.",
							partial: msg,
						});
						stream.push({ type: "done", reason: "stop", message: msg });
						stream.end(msg);
						return stream;
					},
					streamSimple: (model, _ctx, options) => {
						calls++;
						const stream = createAssistantMessageEventStream();
						void options?.onProviderStreamEvent?.({ type: "response.refusal.delta" }, model);
						const msg = fauxAssistantMessage("I cannot assist with that.");
						stream.push({ type: "start", partial: { ...msg, content: [] } });
						stream.push({
							type: "text_delta",
							contentIndex: 0,
							delta: "I cannot assist with that.",
							partial: msg,
						});
						stream.push({ type: "done", reason: "stop", message: msg });
						stream.end(msg);
						return stream;
					},
				},
			}),
		);
		const write = writer(
			() => models,
			async () => ({ provider: "oai-test" as ProviderId, model: "oai-test" as ModelId, thinking: "off" }),
			new AbortController().signal,
			async () => {},
		);
		const raw = `SOURCE_PREFIX ${"z".repeat(NODE + 50)}`;
		const out = await write({ id: 0, n: 1 }, raw, []);
		assert.equal(calls, 1, "refusal stops immediately without retrying");
		assert.ok(out.startsWith("SOURCE_PREFIX "));
		assert.equal(bytes(out), NODE);
	});

	it("throws MissingModel when the chosen model cannot be resolved", async () => {
		const models = createModels();
		const write = writer(
			() => models,
			async () => ({ provider: "gone" as ProviderId, model: "none" as ModelId, thinking: "off" }),
			new AbortController().signal,
			async () => {},
		);
		await assert.rejects(write({ id: 0, n: 1 }, "d".repeat(NODE + 50), []), MissingModel);
	});
});

describe("follow-chat model switch wake rules", () => {
	const modelA: ModelChoice = { provider: "prov-a" as ProviderId, model: "m-a" as ModelId, thinking: "off" };
	const modelB: ModelChoice = { provider: "prov-b" as ProviderId, model: "m-b" as ModelId, thinking: "off" };
	const modelAHigh: ModelChoice = { provider: "prov-a" as ProviderId, model: "m-a" as ModelId, thinking: "high" };
	const mainKey = "main" as ConversationKey;

	const settingsOf = (
		mainModel: ModelChoice | null | undefined,
		sessionModel: ModelChoice | null,
		ended = false,
	): SessionSettings => ({
		known: true,
		ended,
		main: mainKey,
		model: sessionModel,
		location: null,
		conversations: new Map([[mainKey, mainModel !== undefined ? { model: mainModel } : {}]]),
	});

	it("chatModelOf resolves main conversation override, then session default, and null when unknown or ended", () => {
		assert.equal(chatModelOf(undefined), null);
		assert.equal(chatModelOf({ known: false, ended: true }), null);
		assert.equal(chatModelOf(settingsOf(modelA, modelB, true)), null);
		assert.deepEqual(chatModelOf(settingsOf(modelA, modelB)), modelA);
		assert.deepEqual(chatModelOf(settingsOf(null, modelB)), modelB);
		assert.deepEqual(chatModelOf(settingsOf(undefined, modelB)), modelB);
		assert.equal(chatModelOf(settingsOf(null, null)), null);
	});

	it("sameModel compares provider, model, and thinking level", () => {
		assert.equal(sameModel(null, null), true);
		assert.equal(sameModel(modelA, null), false);
		assert.equal(sameModel(null, modelA), false);
		assert.equal(sameModel(modelA, { ...modelA }), true);
		assert.equal(sameModel(modelA, modelB), false);
		assert.equal(sameModel(modelA, modelAHigh), false);
	});

	it("shouldWakeFollowChat wakes only when enabled, following chat, stuck in a model fault, and switched to a new model", () => {
		// Wakes on retrying, failed, and unavailable when switched to a different non-null model (including thinking change).
		for (const fault of ["retrying", "failed", "unavailable"] as const) {
			assert.equal(
				shouldWakeFollowChat({ enabled: true, summarizer: null, fault, was: modelA, now: modelB }),
				true,
				`wakes on ${fault}`,
			);
		}
		assert.equal(
			shouldWakeFollowChat({ enabled: true, summarizer: null, fault: "unavailable", was: null, now: modelB }),
			true,
			"wakes when restored from null",
		);
		assert.equal(
			shouldWakeFollowChat({ enabled: true, summarizer: null, fault: "failed", was: modelA, now: modelAHigh }),
			true,
			"wakes on thinking change",
		);

		// Does NOT wake when disabled, explicit summarizer set, healthy/storage fault, unchanged model, or cleared to null.
		assert.equal(
			shouldWakeFollowChat({ enabled: false, summarizer: null, fault: "failed", was: modelA, now: modelB }),
			false,
		);
		assert.equal(
			shouldWakeFollowChat({ enabled: true, summarizer: modelA, fault: "failed", was: modelA, now: modelB }),
			false,
		);
		assert.equal(
			shouldWakeFollowChat({ enabled: true, summarizer: null, fault: "none", was: modelA, now: modelB }),
			false,
		);
		assert.equal(
			shouldWakeFollowChat({ enabled: true, summarizer: null, fault: "storage", was: modelA, now: modelB }),
			false,
		);
		assert.equal(
			shouldWakeFollowChat({ enabled: true, summarizer: null, fault: "failed", was: modelA, now: { ...modelA } }),
			false,
		);
		assert.equal(
			shouldWakeFollowChat({ enabled: true, summarizer: null, fault: "failed", was: modelA, now: null }),
			false,
		);
	});
});
