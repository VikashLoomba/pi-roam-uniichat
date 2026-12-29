// Static, typed HTTP-backed test ModelProvider plugin (`vikash.test-provider`), shared across `pi-roam-uniichat` tests.
//
// Why this exists alongside Pi Roam's built-in `TEST_MODEL_PROVIDER`:
// Use `TEST_MODEL_PROVIDER` and `testHarness` everywhere they suffice (access tests, harness tests, fixed-script runs).
// Use this plugin ONLY for real-worker integration tests that genuinely require:
// - gating an in-flight chat/summary request with `Promise.withResolvers()` (zero sleeps),
// - returning HTTP 401/429 (+ `Retry-After`) / 503 statuses and response headers through `onResponse`,
// - controlling classifier probabilities/errors per question,
// - inspecting exact raw `messages`/`systemPrompt`/`tools` sent by a forked worker, or
// - surviving `testServer.restart()` without copying or source-patching any plugin/SDK files.
//
// Handlers and recorded requests live in `controller.ts` scoped strictly by each provider thing's unique `tag`.
import { bool, editor, obj, opt, plugin, str } from "@earendil-works/pi-roam/v1";
import { type ModelId, ModelProvider, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";

export const testProviderPlugin = plugin("vikash.test-provider");

export const TestHttpProvider = testProviderPlugin.thing("http", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: editor, for: "people" },
	ticks: {},
	input: obj({
		url: str({ min: 1 }),
		tag: str({ min: 1 }),
		classifiers: opt(bool()),
		typesafe: opt(bool()),
	}),
});

export const TEST_HTTP_PROVIDER_TYPE = "test-http" as ProviderTypeId;

export const TEST_CHAT_MODEL = "test-chat" as ModelId;
export const TEST_THINKING_MODEL = "test-thinking" as ModelId;
export const TEST_CLASSIFIER_MODEL = "test-classifier" as ModelId;
export const TEST_TYPESAFE_MODEL = "jev-latest" as ModelId;

export const TEST_HTTP_MODELS = [TEST_CHAT_MODEL, TEST_THINKING_MODEL].map((id) => ({
	id,
	name: id,
	api: "test-http",
	provider: TEST_HTTP_PROVIDER_TYPE,
	baseUrl: "http://127.0.0.1:0",
	reasoning: id === TEST_THINKING_MODEL,
	input: ["text" as const, "image" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 16_384,
}));

export const TEST_HTTP_CLASSIFIER = {
	type: "classifier" as const,
	id: TEST_CLASSIFIER_MODEL,
	name: "Test Classifier",
	api: "test-http-classify",
	provider: TEST_HTTP_PROVIDER_TYPE,
	baseUrl: "http://127.0.0.1:0",
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8_192,
};

/** Direct-TypeSafe-shaped classifier definition matching `pi-ai`'s `typesafe.json` (64K default, 262K with header). */
export const TEST_TYPESAFE_CLASSIFIER = {
	type: "classifier" as const,
	id: TEST_TYPESAFE_MODEL,
	name: "Jev",
	api: "typesafe-system-one",
	provider: TEST_HTTP_PROVIDER_TYPE,
	baseUrl: "https://api.typesafe.ai/v1/",
	input: ["text" as const, "image" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 64_000,
};

export const URL_ENV = "VIKASH_TEST_PROVIDER_URL";
export const TAG_ENV = "VIKASH_TEST_PROVIDER_TAG";
