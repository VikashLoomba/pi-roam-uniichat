// Per-provider-instance HTTP controller for `vikash.test-provider`:
// - Routes requests strictly by each provider thing's unique `tag` (zero shared global mutable handlers or logs).
// - Aborts in-flight HTTP requests on `dispose()` and `close()` so nothing leaks across cases.
// - Requires `ctx: Context` (use `within("...", ctx)`) on every `waitChat`/`waitClassify`/`gate.wait` call.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { type Context, type PiRoamPrincipal, uuidv7, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import type { TestServer } from "@earendil-works/pi-roam/v1/testing";
import type {
	ClassifierAnswer,
	ClassifierQuestion,
	ClassifierStopReason,
	JsonObject,
	Message,
	StopReason,
	TextContent,
	ToolCall,
	Usage,
} from "@earendil-works/pi-roam/v1/worker";
import { TestHttpProvider } from "./contract.ts";

/** Directory of the static `vikash.test-provider` plugin, for `testServer({ plugins: [TEST_HTTP_PROVIDER] })`. */
export const TEST_HTTP_PROVIDER = fileURLToPath(new URL(".", import.meta.url));

export type ChatRequest = {
	readonly tag: string;
	readonly model: string;
	readonly api: string;
	readonly messages: readonly Message[];
	readonly reasoning?: string;
	readonly sessionId?: string;
};

export type ChatReply = {
	readonly status?: number;
	readonly headers?: Readonly<Record<string, string>>;
	readonly content?: readonly (TextContent | ToolCall)[];
	readonly stopReason?: StopReason;
	readonly rawStopReason?: string;
	readonly errorMessage?: string;
	readonly usage?: Usage;
};

export type ClassifyRequest = {
	readonly tag: string;
	readonly model: string;
	readonly state: Readonly<Record<string, unknown>>;
	readonly questions: Readonly<Record<string, ClassifierQuestion>>;
	readonly headers?: Readonly<Record<string, string | null>>;
};

export type ClassifyReply = {
	readonly status?: number;
	readonly answers?: Readonly<Record<string, ClassifierAnswer>>;
	readonly stopReason?: ClassifierStopReason;
	readonly errorMessage?: string;
	readonly usage?: Usage;
};

export type ChatHandler = (request: ChatRequest, signal: AbortSignal) => ChatReply | Promise<ChatReply>;
export type ClassifyHandler = (request: ClassifyRequest, signal: AbortSignal) => ClassifyReply | Promise<ClassifyReply>;

/** Builds a plain-text chat reply. */
export function replyText(text: string, extra: Partial<ChatReply> = {}): ChatReply {
	return { content: [{ type: "text", text }], stopReason: "stop", ...extra };
}

/** Builds a tool-call chat reply (one or more parallel calls). */
export function replyTools(
	calls: readonly { readonly id?: string; readonly name: string; readonly arguments: JsonObject }[],
	extra: Partial<ChatReply> = {},
): ChatReply {
	return {
		content: calls.map((call, index) => ({
			type: "toolCall" as const,
			id: call.id ?? `call-${index + 1}-${uuidv7()}`,
			name: call.name,
			arguments: call.arguments,
		})),
		stopReason: "toolUse",
		...extra,
	};
}

/** Builds an HTTP error chat reply (sets `status`, optional `headers`, and `errorMessage`). */
export function replyError(status: number, extra: Omit<ChatReply, "status"> = {}): ChatReply {
	return {
		status,
		stopReason: "error",
		errorMessage: extra.errorMessage ?? `${status} error`,
		...extra,
	};
}

/** Builds a boolean-probability classifier reply from a `{ [questionId]: probability }` map. */
export function replyProbabilities(scores: Readonly<Record<string, number>>): ClassifyReply {
	return {
		answers: Object.fromEntries(
			Object.entries(scores).map(([id, probability]) => [id, { type: "bool" as const, probability }]),
		),
	};
}

/** A reusable synchronization gate with context-bounded `wait(ctx)` and abort-aware `enter(signal)`. */
export type Gate<T = void> = {
	/** Waits until `enter` has been called, respecting `ctx.abortSignal` (use with `within("...", ctx)`). */
	wait(ctx: Context): Promise<void>;
	/** Marks the gate entered and waits for `release`/`reject` or `signal` abort. */
	enter(signal?: AbortSignal): Promise<T>;
	release(value: T): void;
	reject(error: unknown): void;
};

export function gate<T = void>(): Gate<T> {
	const entered = Promise.withResolvers<void>();
	const done = Promise.withResolvers<T>();
	done.promise.catch(() => {});
	return {
		wait: (ctx) => raceAbort(entered.promise, ctx.abortSignal),
		enter: (signal) => {
			entered.resolve();
			return raceAbort(done.promise, signal);
		},
		release: (value) => done.resolve(value),
		reject: (error) => done.reject(error),
	};
}

/** Isolated controller handle for one `TestHttpProvider` thing instance. */
export type ProviderHandle = {
	readonly tag: string;
	readonly provider: ProviderId;
	readonly chats: readonly ChatRequest[];
	readonly classifications: readonly ClassifyRequest[];
	onChat(handler: ChatHandler): void;
	onClassify(handler: ClassifyHandler): void;
	waitChat(predicate: (request: ChatRequest, index: number) => boolean, ctx: Context): Promise<ChatRequest>;
	waitClassify(
		predicate: (request: ClassifyRequest, index: number) => boolean,
		ctx: Context,
	): Promise<ClassifyRequest>;
	/** Aborts in-flight requests for this provider, rejects open waiters, and unregisters its tag. */
	dispose(): void;
};

export type ProviderHub = {
	readonly url: string;
	createProvider(
		server: Pick<TestServer, "host">,
		args: {
			readonly workspace: WorkspaceId;
			readonly by: Extract<PiRoamPrincipal, { readonly kind: "person" }>;
			readonly name?: string;
			readonly classifiers?: boolean;
			readonly typesafe?: boolean;
		},
		ctx: Context,
	): Promise<ProviderHandle>;
	close(): Promise<void>;
};

type Waiter<T> = {
	readonly check: (item: T, index: number) => boolean;
	readonly resolve: (item: T) => void;
	readonly reject: (error: unknown) => void;
	readonly cleanup: () => void;
};

type Scope = {
	readonly chats: ChatRequest[];
	readonly classifications: ClassifyRequest[];
	chatHandler: ChatHandler;
	classifyHandler: ClassifyHandler;
	readonly chatWaiters: Set<Waiter<ChatRequest>>;
	readonly classifyWaiters: Set<Waiter<ClassifyRequest>>;
	readonly inFlight: Set<AbortController>;
};

const defaultChat: ChatHandler = () => replyText("ok");
const defaultClassify: ClassifyHandler = ({ questions }) => ({
	answers: Object.fromEntries(
		Object.entries(questions).map(([id, question]): [string, ClassifierAnswer] => {
			if (question.type === "choice") {
				const choice = Object.keys(question.criteria)[0] ?? "";
				return [id, { type: "choice", choice, probabilities: { [choice]: 1 }, confidence: 1 }];
			}
			if (question.type === "score") return [id, { type: "score", score: 0, confidence: 1 }];
			return [id, { type: "bool", probability: 0 }];
		}),
	),
});

/** Starts a local HTTP controller hub serving tag-isolated `TestHttpProvider` instances. */
export async function startProviderHub(): Promise<ProviderHub> {
	const scopes = new Map<string, Scope>();

	const server = createServer((req, res) => {
		void handleHttp(req, res, scopes);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	const { port } = server.address() as AddressInfo;
	const url = `http://127.0.0.1:${port}`;

	const disposeTag = (tag: string) => {
		const scope = scopes.get(tag);
		if (!scope) return;
		scopes.delete(tag);
		const error = new Error(`vikash.test-provider: provider ${tag} disposed`);
		for (const controller of scope.inFlight) controller.abort(error);
		scope.inFlight.clear();
		for (const waiter of scope.chatWaiters) {
			waiter.cleanup();
			waiter.reject(error);
		}
		scope.chatWaiters.clear();
		for (const waiter of scope.classifyWaiters) {
			waiter.cleanup();
			waiter.reject(error);
		}
		scope.classifyWaiters.clear();
	};

	return {
		url,
		createProvider: async (
			testSrv,
			{ workspace, by, name = "Test HTTP", classifiers = false, typesafe = false },
			ctx,
		) => {
			const tag = uuidv7();
			const scope: Scope = {
				chats: [],
				classifications: [],
				chatHandler: defaultChat,
				classifyHandler: defaultClassify,
				chatWaiters: new Set(),
				classifyWaiters: new Set(),
				inFlight: new Set(),
			};
			scopes.set(tag, scope);
			try {
				const provider = await testSrv.host.root(async (rootCtx) => {
					const things = await rootCtx.get(Things, {});
					const { thing } = await makeThing(
						things,
						TestHttpProvider,
						{
							workspace,
							name,
							input: { url, tag, classifiers, typesafe },
							by: { kind: "person", person: by.person },
						},
						rootCtx,
					);
					return thing;
				}, ctx);
				return {
					tag,
					provider,
					get chats() {
						return scope.chats;
					},
					get classifications() {
						return scope.classifications;
					},
					onChat: (handler) => {
						scope.chatHandler = handler;
					},
					onClassify: (handler) => {
						scope.classifyHandler = handler;
					},
					waitChat: (predicate, waitCtx) => waitForItem(scope.chats, scope.chatWaiters, predicate, waitCtx),
					waitClassify: (predicate, waitCtx) =>
						waitForItem(scope.classifications, scope.classifyWaiters, predicate, waitCtx),
					dispose: () => disposeTag(tag),
				};
			} catch (error) {
				disposeTag(tag);
				throw error;
			}
		},
		close: async () => {
			for (const tag of [...scopes.keys()]) disposeTag(tag);
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
		},
	};
}

function waitForItem<T>(
	items: readonly T[],
	waiters: Set<Waiter<T>>,
	check: (item: T, index: number) => boolean,
	ctx: Context,
): Promise<T> {
	for (let i = 0; i < items.length; i++) {
		if (check(items[i]!, i)) return Promise.resolve(items[i]!);
	}
	const signal = ctx.abortSignal;
	signal?.throwIfAborted();
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			waiters.delete(waiter);
			reject(signal?.reason ?? new Error("aborted"));
		};
		const cleanup = () => signal?.removeEventListener("abort", onAbort);
		const waiter: Waiter<T> = { check, resolve, reject, cleanup };
		waiters.add(waiter);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function notifyWaiters<T>(items: readonly T[], waiters: Set<Waiter<T>>, item: T): void {
	const index = items.length - 1;
	for (const waiter of [...waiters]) {
		if (!waiter.check(item, index)) continue;
		waiters.delete(waiter);
		waiter.cleanup();
		waiter.resolve(item);
	}
}

async function handleHttp(req: IncomingMessage, res: ServerResponse, scopes: Map<string, Scope>): Promise<void> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	const raw = Buffer.concat(chunks).toString("utf8");
	const payload = JSON.parse(raw || "{}") as { tag?: string };
	const scope = payload.tag ? scopes.get(payload.tag) : undefined;
	if (!scope) {
		sendJson(res, 410, {}, { stopReason: "error", errorMessage: `unknown or disposed provider tag ${payload.tag}` });
		return;
	}
	const controller = new AbortController();
	scope.inFlight.add(controller);
	const onClose = () => {
		if (!res.writableEnded) controller.abort(new Error("client closed request"));
	};
	res.once("close", onClose);
	try {
		if (req.url === "/chat") {
			const chatReq = payload as ChatRequest;
			scope.chats.push(chatReq);
			notifyWaiters(scope.chats, scope.chatWaiters, chatReq);
			const reply = await scope.chatHandler(chatReq, controller.signal);
			if (!res.writableEnded && !res.destroyed) {
				sendJson(res, reply.status ?? 200, reply.headers ?? {}, reply);
			}
			return;
		}
		if (req.url === "/classify") {
			const classifyReq = payload as ClassifyRequest;
			scope.classifications.push(classifyReq);
			notifyWaiters(scope.classifications, scope.classifyWaiters, classifyReq);
			const reply = await scope.classifyHandler(classifyReq, controller.signal);
			if (!res.writableEnded && !res.destroyed) {
				sendJson(res, reply.status ?? 200, {}, reply);
			}
			return;
		}
		sendJson(res, 404, {}, { stopReason: "error", errorMessage: `unknown route ${req.url}` });
	} catch (error) {
		if (!res.writableEnded && !res.destroyed) {
			sendJson(
				res,
				controller.signal.aborted ? 499 : 500,
				{},
				{ stopReason: controller.signal.aborted ? "aborted" : "error", errorMessage: String(error) },
			);
		}
	} finally {
		res.off("close", onClose);
		scope.inFlight.delete(controller);
	}
}

function sendJson(res: ServerResponse, status: number, headers: Readonly<Record<string, string>>, body: unknown): void {
	res.writeHead(status, { "content-type": "application/json", ...headers });
	res.end(JSON.stringify(body));
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	signal.throwIfAborted();
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}
