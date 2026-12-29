// Worker facet for `vikash.test-provider`: forwards `stream`/`streamSimple` and `classify` over HTTP to the test
// process's controller, keyed by each provider thing's unique `tag` and honoring `options.signal` and `onResponse`.
import { defineFacet, type Provider } from "@earendil-works/pi-roam/v1";
import {
	type Api,
	type AssistantMessage,
	type ClassifierAnswer,
	type ClassifierResult,
	type ClassifierStopReason,
	createAssistantMessageEventStream,
	fauxProvider,
	type Model,
	type StopReason,
	type StreamOptions,
	type TextContent,
	type ToolCall,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-roam/v1/worker";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { TAG_ENV, TEST_HTTP_PROVIDER_TYPE, TestHttpProvider, URL_ENV } from "./contract.ts";

type WireChatReply = {
	readonly content?: readonly (TextContent | ToolCall)[];
	readonly stopReason?: StopReason;
	readonly rawStopReason?: string;
	readonly errorMessage?: string;
	readonly usage?: Usage;
};

type WireClassifyReply = {
	readonly answers?: Record<string, ClassifierAnswer>;
	readonly stopReason?: ClassifierStopReason;
	readonly errorMessage?: string;
	readonly usage?: Usage;
};

const ZERO_USAGE: Usage = {
	input: 10,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 20,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export default defineFacet((_host, self) => {
	thingHarness(self, TestHttpProvider);
	self.contribute(ModelProviderCode, [{ kind: TestHttpProvider.name, load: async () => httpProvider() }]);
});

function httpProvider(): Provider {
	const runStream = (
		model: Model<Api>,
		context: TranscriptContext,
		options?: StreamOptions & { readonly reasoning?: string },
	) => {
		const stream = createAssistantMessageEventStream();
		const url = options?.env?.[URL_ENV] ?? "";
		const tag = options?.env?.[TAG_ENV] ?? "";
		void (async () => {
			try {
				if (!url || !tag) throw new Error("vikash.test-provider: missing controller URL or tag");
				const response = await fetch(`${url}/chat`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						tag,
						model: model.id,
						api: model.api,
						messages: context.messages,
						reasoning: options?.reasoning,
						sessionId: options?.sessionId,
					}),
					signal: options?.signal ?? null,
				});
				const headers = Object.fromEntries(response.headers.entries());
				await options?.onResponse?.({ status: response.status, headers }, model);
				const body = (await response.json().catch(() => ({}))) as WireChatReply;
				const usage = body.usage ?? ZERO_USAGE;
				if (!response.ok || body.stopReason === "error" || body.stopReason === "aborted") {
					const stopReason =
						body.stopReason === "aborted" || options?.signal?.aborted ? ("aborted" as const) : ("error" as const);
					const error: AssistantMessage = {
						role: "assistant",
						content: [],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage,
						stopReason,
						...(body.rawStopReason === undefined ? {} : { rawStopReason: body.rawStopReason }),
						errorMessage: body.errorMessage ?? `${response.status} ${response.statusText}`,
						timestamp: Date.now(),
					};
					stream.push({ type: "error", reason: stopReason, error });
					stream.end(error);
					return;
				}
				const content = [...(body.content ?? [])];
				const reason = (body.stopReason ??
					(content.some((part) => part.type === "toolCall") ? "toolUse" : "stop")) as Extract<
					StopReason,
					"stop" | "length" | "toolUse" | "deferred"
				>;
				const message: AssistantMessage = {
					role: "assistant",
					content,
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage,
					stopReason: reason,
					...(body.rawStopReason === undefined ? {} : { rawStopReason: body.rawStopReason }),
					timestamp: Date.now(),
				};
				stream.push({ type: "start", partial: { ...message, content: [] } });
				for (const [index, part] of content.entries()) {
					if (part.type === "text") {
						stream.push({ type: "text_start", contentIndex: index, partial: message });
						stream.push({ type: "text_delta", contentIndex: index, delta: part.text, partial: message });
						stream.push({ type: "text_end", contentIndex: index, content: part.text, partial: message });
					} else if (part.type === "toolCall") {
						stream.push({ type: "toolcall_start", contentIndex: index, partial: message });
						stream.push({ type: "toolcall_end", contentIndex: index, toolCall: part, partial: message });
					}
				}
				stream.push({ type: "done", reason, message });
				stream.end(message);
			} catch (error) {
				const stopReason = options?.signal?.aborted ? ("aborted" as const) : ("error" as const);
				const failed: AssistantMessage = {
					role: "assistant",
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: ZERO_USAGE,
					stopReason,
					errorMessage: error instanceof Error ? error.message : String(error),
					timestamp: Date.now(),
				};
				stream.push({ type: "error", reason: stopReason, error: failed });
				stream.end(failed);
			}
		})();
		return stream;
	};

	const classify: NonNullable<Provider["classify"]> = async (model, context, options) => {
		const url = options?.env?.[URL_ENV] ?? "";
		const tag = options?.env?.[TAG_ENV] ?? "";
		if (!url || !tag) throw new Error("vikash.test-provider: missing controller URL or tag");
		const response = await fetch(`${url}/classify`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				tag,
				model: model.id,
				state: context.state,
				questions: context.questions,
				...(options?.headers === undefined ? {} : { headers: options.headers }),
			}),
			signal: options?.signal ?? null,
		});
		const body = (await response.json().catch(() => ({}))) as WireClassifyReply;
		const stopReason: ClassifierStopReason = !response.ok ? "error" : (body.stopReason ?? "stop");
		const result: ClassifierResult = {
			api: model.api,
			provider: model.provider,
			model: model.id,
			answers: body.answers ?? {},
			stopReason,
			...(body.usage === undefined ? {} : { usage: body.usage }),
			...(body.errorMessage === undefined
				? !response.ok
					? { errorMessage: `${response.status} ${response.statusText}` }
					: {}
				: { errorMessage: body.errorMessage }),
			timestamp: Date.now(),
		};
		return result;
	};

	const base = fauxProvider({ provider: TEST_HTTP_PROVIDER_TYPE }).provider;
	return {
		...base,
		stream: (model, context, options) => runStream(model, context, options),
		streamSimple: (model, context, options) => runStream(model, context, options),
		classify,
	};
}
