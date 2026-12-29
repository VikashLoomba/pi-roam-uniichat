// Compactions, after UniiChat's Memory.build. No provider code or secrets here.
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import type { AssistantMessage, Models, Usage } from "@earendil-works/pi-roam/v1/worker";
import type { SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { limits, markHistory } from "./cache.ts";
import type { Line, Part, Status } from "./contract.ts";
import { createFlight, type FlightPool, keys } from "./flight.ts";
import { MASTER, over, task } from "./prompts.ts";
import { blocks, bytes, clip, flat, NODE } from "./tree.ts";

/** Faults caused by the selected model or provider, which switching the chat model may clear immediately. */
export const MODEL_FAULTS: readonly Status["fault"][] = ["retrying", "failed", "unavailable"];

/** The main chat's active model choice from session settings, or `null` when unknown, ended, or unset. */
export function chatModelOf(settings: SessionSettings | null | undefined): ModelChoice | null {
	if (!settings?.known || settings.ended) return null;
	return settings.conversations.get(settings.main)?.model ?? settings.model;
}

/** Whether two model choices pick the exact same provider, model, and thinking level. */
export function sameModel(a: ModelChoice | null, b: ModelChoice | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.provider === b.provider && a.model === b.model && a.thinking === b.thinking;
}

/**
 * Whether a follow-chat summarizer stuck in a model fault should wake and retry now that the main chat model changed
 * from `was` to `now`.
 */
export function shouldWakeFollowChat(state: {
	readonly enabled: boolean;
	readonly summarizer: ModelChoice | null;
	readonly fault: Status["fault"];
	readonly was: ModelChoice | null;
	readonly now: ModelChoice | null;
}): boolean {
	return (
		state.enabled &&
		state.summarizer === null &&
		state.now !== null &&
		MODEL_FAULTS.includes(state.fault) &&
		!sameModel(state.was, state.now)
	);
}

export class MissingModel extends Error {}
/** A passing failure: worth asking again soon, after `after` ms when the provider said so. */
export class ProviderBusy extends Error {
	readonly after: number | undefined;
	constructor(after?: number) {
		super("The provider is busy");
		this.after = after;
	}
}
/** The provider turned the request down, or it could not be sent: a person may have to act. */
export class ProviderFailure extends Error {}

export type Response = { status: number; headers: Record<string, string> };

/** The HTTP status an error starts with, as pi-ai writes it ("429 {…}", "429: …", "OpenAI API error (429): …"). */
export function leadingStatus(error: string): number | undefined {
	const found = /^(?:([45]\d\d)(?=[:\s]|$)|[\w .-]{1,60} error \(([45]\d\d)\):)/i.exec(error);
	return found ? Number(found[1] ?? found[2]) : undefined;
}

/** pi-ai's own errors for a request it never sent: no key, or a sign-in that no longer works. */
const UNSENT = /^(No API key|Provider is not configured|Unknown provider|OAuth |API key auth |Credential store )/;

/** `response`: the last one of this call, if its adapter reports them. A number inside an error's text says nothing. */
export function classify(reason: string, raw = "", error = "", response?: Response) {
	if (reason === "stop") return "ok";
	if (/^(refusal|sensitive|content_filter|safety|blocked|prohibited_content)$/i.test(raw)) return "refusal";
	if (reason === "length") return "length";
	const status = response?.status ?? leadingStatus(error);
	const answered = status === undefined || status < 400;
	if (
		(answered &&
			/\b(refused to complete|model refused|content[_ ]filter|safety filter|stopped with: sensitive)\b/i.test(
				error,
			)) ||
		(status === 400 && /\bcontent[_ ]filter\b/i.test(error))
	)
		return "refusal";
	if (answered) return UNSENT.test(error) ? "rejected" : "passing";
	const should = response?.headers["x-should-retry"];
	const busy = [408, 409, 429].includes(status) || status >= 500;
	return should === "true" || (should !== "false" && busy) ? "passing" : "rejected";
}

/** How long the provider asked to be left alone, in ms: seconds or an HTTP date. */
export function retryAfter(response: Response | undefined, now = Date.now()): number | undefined {
	const text = response?.headers["retry-after"];
	if (!text) return undefined;
	const seconds = Number(text);
	const ms = Number.isNaN(seconds) ? Date.parse(text) - now : seconds * 1000;
	return ms > 0 ? ms : undefined;
}

/** OpenAI's refusals arrive as ordinary text with a normal stop; only the raw stream event names them. */
export function refused(event: unknown): boolean {
	if (!event || typeof event !== "object") return false;
	const { type, item, choices } = event as {
		type?: unknown;
		item?: { content?: unknown };
		choices?: unknown;
	};
	if (typeof type === "string" && type.startsWith("response.refusal.")) return true;
	if (Array.isArray(item?.content) && item.content.some((part) => part?.type === "refusal")) return true;
	return Array.isArray(choices) && choices.some((choice) => Boolean(choice?.delta?.refusal));
}

/**
 * Five tries for the length, as upstream. A refused, cut-off or empty answer ("") ends them: the shortest line an
 * earlier try gave is kept, else the clipped source.
 */
export async function compress(source: string, ask: (note: string) => Promise<string>): Promise<string> {
	const input = flat(source);
	if (bytes(input) <= NODE) return input;
	let best = "";
	let note = "";
	for (let attempt = 0; attempt < 5; attempt++) {
		const line = flat(await ask(note));
		if (!line) break;
		if (bytes(line) <= NODE) return line;
		if (!best || bytes(line) < bytes(best)) best = line;
		note = over(line);
	}
	return clip(best || input, NODE);
}

export type Writer = (part: Part, source: string, context: Line[]) => Promise<string>;
/** `again` wraps each request, so asking again never repeats the ones already answered. `choose` is read each time. */
export function writer(
	models: () => Models,
	choose: () => Promise<ModelChoice | null>,
	signal: AbortSignal,
	used: (choice: ModelChoice, usage: Usage) => Promise<void>,
	again: (request: () => Promise<string>) => Promise<string> = (request) => request(),
	prompt: () => string = () => MASTER,
	runFlight: FlightPool = createFlight(),
): Writer {
	return (part, source, context) =>
		compress(source, (note) =>
			again(async () => {
				const choice = await choose();
				signal.throwIfAborted();
				const model = choice && models().getModel(choice.provider, choice.model);
				if (!model || !choice) throw new MissingModel();
				const history = blocks(context);
				const content = [...history, `${task(part)}${source}\n</input>`, ...(note ? [note] : [])].map((text) => ({
					type: "text" as const,
					text,
				}));
				const systemPrompt = prompt();
				const { idle, ttl } = limits(model.api);
				let refusal = false;
				let response: Response | undefined;
				const failure = (kind: "passing" | "rejected") =>
					kind === "rejected" ? new ProviderFailure() : new ProviderBusy(retryAfter(response));
				// The history up to the mark `markHistory` makes. The rest is this request's own.
				const own = await runFlight(
					keys([choice.provider, choice.model, choice.thinking, systemPrompt], history.slice(0, -1)),
					ttl,
					signal,
				);
				const silent = new AbortController();
				const timer = setTimeout(() => silent.abort(new Error("No word from the provider")), idle);
				let reply: AssistantMessage;
				try {
					signal.throwIfAborted();
					const stream = models().streamSimple(
						model,
						{ systemPrompt, messages: [{ role: "user", content, timestamp: 0 }] },
						{
							signal: AbortSignal.any([signal, silent.signal]),
							// Else the adapter's own, shorter limit on silence comes first.
							timeoutMs: idle,
							maxTokens: Math.min(128000, model.maxTokens),
							// Asking again is `again`'s: the adapter's own tries would multiply it.
							maxRetries: 0,
							...(choice.thinking === "off" ? {} : { reasoning: choice.thinking }),
							onPayload: (payload) => markHistory(model.api, payload, true),
							onResponse: ({ status, headers }) => {
								response = { status, headers };
							},
							onProviderStreamEvent: (event) => {
								timer.refresh();
								if (refused(event)) refusal = true;
							},
						},
					);
					for await (const { type } of stream) {
						timer.refresh();
						// "start" comes before the request is even sent.
						if (type !== "start" && type !== "error") own.begun();
					}
					reply = await stream.result();
				} catch (error) {
					signal.throwIfAborted();
					const message = error instanceof Error ? error.message : String(error);
					throw failure(classify("error", "", message, response) === "rejected" ? "rejected" : "passing");
				} finally {
					clearTimeout(timer);
					own.end();
				}
				if (reply.usage && (reply.usage.totalTokens > 0 || reply.stopReason === "stop"))
					await used(choice, reply.usage);
				signal.throwIfAborted();
				if (refusal) return "";
				const kind = classify(reply.stopReason, reply.rawStopReason, reply.errorMessage, response);
				switch (kind) {
					case "refusal":
					case "length":
						return "";
					case "ok":
						return reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
					default:
						throw failure(kind);
				}
			}),
		);
}
