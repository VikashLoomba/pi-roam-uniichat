// A session-local memory service. No global model/settings changes; the extension is opt-in.
import { isDeepStrictEqual } from "node:util";
import {
	allow,
	bool,
	type Context,
	constant,
	contribute,
	defineFacet,
	deny,
	forbidden,
	int,
	invalid,
	method,
	nul,
	obj,
	opt,
	PersonId,
	type PiRoamPrincipal,
	PluginError,
	type PluginName,
	type StoreSelf,
	sleep,
	str,
	union,
	until,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import {
	type ConversationKey,
	conversationId,
	conversationKey,
	type DrawnEntry,
	inputAuthor,
	inputDraft,
	type ModelChoice,
	saidParts,
} from "@earendil-works/pi-roam/v1/harness";
import { builtInKindOf, ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { ModelChoiceOrNull } from "@earendil-works/pi-roam/v1/sessions";
import {
	admitBySessionAccess,
	CompactionTask,
	type Conversation,
	type ConversationId,
	defineDoc,
	defineExtension,
	defineTask,
	type EntryId,
	type EntryRecord,
	type Extension,
	fitImages,
	GenerationTask,
	hook,
	imageLimits,
	LiveDoc,
	type Message,
	type Models,
	recordUsage,
	type TaskId,
	type Usage,
	WorkerRuntime,
	type Wrap,
} from "@earendil-works/pi-roam/v1/worker";
import {
	defineTool,
	HarnessPlugins,
	type OpenHarness,
	SessionHarness,
	SessionSettings,
	shownText,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { TypedModels } from "@earendil-works/pi-roam/v1/worker/providers";
import { agentChat } from "./agents.ts";
import { type Book, openBook } from "./book.ts";
import { markHistory } from "./cache.ts";
import { baseline, chat as chatMessage, isView, request, rest, turn } from "./context.ts";
import {
	AgentName as AgentNameSchema,
	Arrival,
	HintChoice,
	Hinting,
	type HintOption,
	HintStatus,
	HintsEntry,
	hintChoices,
	type Line,
	Memory,
	type Moved,
	moving,
	Naming,
	NamingBefore,
	type NoteArgs,
	Owner,
	operations,
	type Part,
	Recall,
	recall,
	setName,
	ViewEntry,
	type Views,
} from "./contract.ts";
import { createFlight } from "./flight.ts";
import { GEMINI, type Google, gemini } from "./gemini.ts";
import {
	type Asked,
	classifierHeaders,
	effectiveContextWindow,
	hinted,
	hints,
	type Judge,
	LONG_CONTEXT_WINDOW,
	type RecallThresholds,
	thresholdsFor,
} from "./hints.ts";
import { jobs, rolling, unsettled } from "./jobs.ts";
import { cleanAgentName } from "./name.ts";
import { uniichatPlugin as plugin } from "./plugin.ts";
import { atWork, DATE, introduced, MASTER, named, roamIdentity, SEND, SPAWN, SUB, ZOOM } from "./prompts.ts";
import { type Hold, patient } from "./retry.ts";
import { chatModelOf, MissingModel, MODEL_FAULTS, shouldWakeFollowChat, writer } from "./summarize.ts";
import { blocks, HIGH, PENDING, projection, render, size } from "./tree.ts";

/** Roam's own ways through a conversation's past, off while UniiChat is on. */
const WITHDRAWN = ["pi__context__tools__search", "pi__context__tools__read", "handoff"];
/** Upstream's subagents can't message or watch agents: Roam already keeps spawn, update and stop to the main one. */
const MAIN_ONLY = ["pi__subagents__tools__send", "pi__subagents__tools__answer", "pi__subagents__tools__list"];

/** `base` told as `description` and without the arguments `drop`: Roam then refuses a call that gives one. */
function narrowed(tool: string, description: string, drop: readonly string[]): Wrap {
	return {
		kind: "tool",
		tool,
		wrap: (base) => {
			const given = base.parameters as { properties: Record<string, unknown> };
			const properties = Object.fromEntries(Object.entries(given.properties).filter(([key]) => !drop.includes(key)));
			return { ...base, description, parameters: { ...given, properties } };
		},
	};
}

/** Plugins whose messages don't get zoom hints (inclusive by default). */
const HINT_EXCLUDED_PLUGINS: ReadonlySet<string> = new Set();
const GOOGLE_KIND = builtInKindOf("google")?.name;
const Store = plugin.local("store", {
	version: 1,
	params: {},
	members: {
		status: operations.status,
		zoom: operations.zoom,
		setMemory: method(obj({ enabled: bool(), summarizer: ModelChoiceOrNull, owner: opt(PersonId) })),
		...recall,
		...moving,
		naming: AgentNameSchema,
		hinting: HintStatus,
		choice: HintChoice,
		...hintChoices,
		/** Whose name the agent is told: see `Named` in book.ts. */
		person: union([PersonId, nul()]),
		setName,
		called: method(obj({ user: str() })),
	},
});
const SERVER = allow({});
const NOT_SERVER = deny("uniichat: only the server's own code may use this");

// The worker already knows the reader's rights on the session. Only Configure can change where history goes.
export default defineFacet((host) => {
	host.serve(Store, (_params, self) => service(self));
	host.serve(
		Memory,
		(_params, caller, _granted, self) => {
			const store = self.get(Store, {});
			return {
				status: () => store.status,
				zoom: (part, ctx) => store.zoom(part, ctx),
				setMemory: (args, ctx) =>
					store.setMemory(
						args.enabled && caller.kind === "person" ? { ...args, owner: caller.person } : args,
						ctx,
					),
			};
		},
		{ admit: admitBySessionAccess(Memory) },
	);
	host.serve(
		Naming,
		(_params, _caller, _granted, self) => {
			const store = self.get(Store, {});
			return { naming: () => store.naming, setName: (args, ctx) => store.setName(args, ctx) };
		},
		{ admit: admitBySessionAccess(Naming), accepts: NamingBefore },
	);
	host.serve(
		Hinting,
		(_params, _caller, _granted, self) => {
			const store = self.get(Store, {});
			return {
				hinting: () => store.hinting,
				choice: () => store.choice,
				hintOptions: (args, ctx) => store.hintOptions(args, ctx),
				chooseHints: (args, ctx) => store.chooseHints(args, ctx),
			};
		},
		{ admit: admitBySessionAccess(Hinting) },
	);
	// Asked again whenever a worker starts, so a person's new display name reaches the agent.
	contribute(host, plugin.id("owner"), (self) => {
		const store = self.get(Store, {});
		const worker = self.registry(WorkerRuntime);
		self.onLive(async (ctx) => {
			await until(store.status, (now) => now.enabled, ctx);
			const owner = await ctx.get(Owner, { session: worker.value.session });
			for (;;) {
				const person = store.person.value;
				await store.called({ user: await owner.displayName({ person }, ctx) }, ctx);
				await until(store.person, (now) => now !== person, ctx);
			}
		});
	});
	host.serve(
		Recall,
		(_params, _caller, _granted, self) => {
			const store = self.get(Store, {});
			return {
				look: (args, ctx) => store.look(args, ctx),
				open: (args, ctx) => store.open(args, ctx),
				note: (args, ctx) => store.note(args, ctx),
			};
		},
		{ admit: (_params, principal) => constant(principal.kind === "server" ? SERVER : NOT_SERVER) },
	);
	host.serve(
		Arrival,
		(_params, _caller, _granted, self) => {
			const store = self.get(Store, {});
			return {
				bring: (args, ctx) => store.bring(args, ctx),
				lines: (args, ctx) => store.lines(args, ctx),
				arrived: (args, ctx) => store.arrived(args, ctx),
			};
		},
		{ admit: (_params, principal) => constant(principal.kind === "server" ? SERVER : NOT_SERVER) },
	);
});

// One Durable builder, even after restart. `importFault` was the import's own: a task it left only ends.
type Lane = "fault" | "importFault";
/** The faults with which summaries are still asked for. */
const ASKING: readonly string[] = ["none", "retrying", "failed"];
const Driver = defineDoc<Record<Lane, TaskId | null>>({
	kind: plugin.id("driver"),
	version: 1,
	scope: "session",
	initial: () => ({ fault: null, importFault: null }),
	checkpointWhen: () => true,
});

// A separate model selection must be a real session choice for Roam to load its definition.
// Like a native subagent this conversation has a task owner. It never receives chat submissions.
const Anchor = defineTask<null, { phase: "done" }, null>({
	name: plugin.id("owner"),
	version: 1,
	initial: () => ({ phase: "done" }),
	phases: {
		done: (_t, r, ctx) =>
			r.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx),
	},
	abort: (_t, r, ctx) => r.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

async function profile(open: OpenHarness, book: Book, main: ConversationKey, model: ModelChoice, ctx: Context) {
	const agent = open.objects?.agent;
	if (!agent) throw forbidden("Session not available");
	let conversation = book.config.value.profile;
	if (conversation === null) {
		const spawn = withTicks(agent, "spawn");
		if (!spawn) throw forbidden("Cannot make a memory worker");
		conversation = conversationKey(
			await open.durable.commit(async (tx) => {
				const taskId = await tx.createTask(Anchor, null, {
					ownership: { kind: "conversation" },
					conversationId: conversationId(main),
					background: true,
				});
				return (await tx.createConversation({ ownership: { kind: "task", taskId } })).id;
			}, ctx),
		);
		await spawn.addAgent({ conversation, name: "UniiChat Memory", model, tools: [], location: null }, ctx);
		await book.config.change((s) => {
			s.profile = conversation;
		}, ctx);
		open.durable.resume();
	} else {
		const configure = withTicks(agent, "configure");
		if (!configure) throw forbidden("Cannot select this model");
		await configure.setModel({ conversation, model }, ctx);
	}
	return conversation;
}

function service(self: StoreSelf<PiRoamPrincipal>) {
	const book = openBook(self);
	const runFlight = createFlight();
	const { chosen, config, hinting, journal, naming } = book;
	const harness = self.registry(SessionHarness),
		settings = self.registry(SessionSettings),
		typed = self.registry(TypedModels),
		worker = self.registry(WorkerRuntime);
	/** The Google providers this session's agents may use, the nearest last. */
	let googles: readonly Google[] = [];
	thingHarness(self, ModelProvider, (things) => {
		googles = things.filter(
			(held) => GOOGLE_KIND !== undefined && held.kind === GOOGLE_KIND && held.granted.has("use"),
		);
		return {};
	});
	const opened = async (ctx: Context) => (await until(harness, (o) => o !== undefined, ctx))!;
	const active = (id: ConversationId) => config.value.enabled && config.value.conversation === conversationKey(id);
	const conversation = async (open: OpenHarness, ctx: Context) => {
		const key = config.value.conversation;
		const chat = key && (await open.durable.conversation(conversationId(key), ctx));
		if (!chat) throw invalid("args", "No UniiChat conversation here");
		return chat;
	};
	const waiting = () => {
		const s = journal.value;
		return config.value.enabled && ASKING.includes(s.fault) && jobs(s).length > 0;
	};
	let cancel = new AbortController();
	self.open(
		async () => ({}),
		() => cancel.abort(),
	);
	const progress = self.derive([config, journal], ([config, journal]) => ({
		enabled: config.enabled,
		pending: journal.pending,
		fault: journal.fault,
		compact: size(journal.view) <= HIGH || journal.ready.length === 0,
	}));
	// A turn waits until its lines are written, as upstream, also while a provider rejects them: they are asked for again
	// and the panel says why. Without a model or storage none are, and it goes ahead. Roam's Stop cancels the context.
	async function settle(end: number, ctx: Context, compact = false) {
		await until(
			progress,
			(s) => !s.enabled || (!unsettled(s, end) && (!compact || s.compact)) || !ASKING.includes(s.fault),
			ctx,
		);
	}
	/** The view of the messages before `end`, once their lines are there. */
	async function look(chat: Conversation, ctx: Context, end = journal.value.count, compact = false) {
		await settle(end, ctx, compact);
		const now = journal.value;
		return projection(now.view, now.count, end, book.reader(chat, ctx).lookup);
	}
	/** The subagents whose run is under way. An archived one's was stopped. */
	async function working(live: (id: ConversationId) => Promise<{ run?: unknown } | undefined>, ctx: Context) {
		const now = await until(settings, (s) => s !== undefined, ctx);
		if (!now?.known) return [];
		const named = [...now.conversations].filter(
			([key, own]) => own.name !== undefined && !own.archived && key !== config.value.profile,
		);
		const runs = await Promise.all(named.map(([key]) => live(conversationId(key))));
		return named.flatMap(([, own], i) => (runs[i]?.run === undefined ? [] : [own.name!]));
	}
	/** Where in the memory to look for what a person's message or a routine needs. */
	async function hint(open: OpenHarness, chat: Conversation, models: Models, first: EntryRecord, ctx: Context) {
		const author = inputAuthor(first);
		const said = first.model?.[0];
		// Inclusive by default: person, peer agent, and non-excluded plugin messages get zoom hints.
		const asked =
			author?.kind === "person" ||
			author?.kind === "agent" ||
			(author?.kind === "plugin" && !HINT_EXCLUDED_PLUGINS.has(author.plugin));
		if (!asked || said?.role !== "user" || typeof said.content === "string") return [];
		const message = saidParts(said.content, first)
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n");
		const end = await book.until(first.id, ctx);
		const before = end === 0 ? PENDING : (await book.reader(chat, ctx).lookup({ id: end - 1, n: 1 })).text;
		return search(open, chat, models, { message, previous: before === PENDING ? undefined : before }, end, ctx);
	}
	/** What this session's providers offer as classifiers, once a worker that just started has them. */
	async function listed(ctx: Context) {
		for (;;) {
			try {
				return (await typed.value?.list("classifier", undefined, ctx)) ?? [];
			} catch (error) {
				if (!(error instanceof PluginError) || error.code !== "pi.providers.loading") throw error;
				await sleep(200, ctx);
			}
		}
	}
	/**
	 * The classifiers of this session's providers, the nearest provider last: what they offer as such, and Google's, which
	 * Roam's Google provider doesn't list. That one is only ever used when it is chosen.
	 */
	async function classifiers(ctx: Context): Promise<(HintOption & { google?: Google })[]> {
		const rows = await listed(ctx);
		const nearest = rows.findLast((row) => row.models.length > 0);
		return [
			...rows.flatMap((row) =>
				row.models.map(({ model, name }, i) => ({
					provider: row.provider,
					model,
					name,
					from: row.name,
					auto: row === nearest && i === 0,
				})),
			),
			...googles.flatMap((google) => {
				if (google.ref.state.value.kind !== "live") return [];
				let from: string;
				try {
					from = google.ref.info.value.providerName;
				} catch {
					return [];
				}
				return [{ provider: google.thing, ...GEMINI, from, auto: false, google }];
			}),
		];
	}
	const wanted = (choice: HintChoice) => (option: HintOption) =>
		typeof choice === "object"
			? option.provider === choice.provider && option.model === choice.model
			: choice === "auto" && option.auto;
	/**
	 * The zoom hints for a message that came after the first `end` messages (see `hints`), when this session has a
	 * classifier. Only a help: without one, or when it fails, there are none, and only the panel says so.
	 */
	async function search(
		open: OpenHarness,
		chat: Conversation,
		models: Models,
		asked: Asked,
		end: number,
		ctx: Context,
	): Promise<Line[]> {
		let classifier = "";
		const report = async (state: HintStatus["state"], reason = "") => {
			const was = hinting.value;
			if (was.state === state && was.classifier === classifier && was.reason === reason) return;
			// Not worth failing the turn for.
			await hinting.change((s) => void Object.assign(s, { state, classifier, reason }), ctx).catch(() => {});
		};
		try {
			const access = typed.value;
			if (!access) return [];
			const { choice } = chosen.value;
			const one = (await classifiers(ctx)).find(wanted(choice));
			if (!one && typeof choice === "object") {
				classifier = choice.model;
				throw new Error("This session no longer has the provider of the chosen model");
			}
			if (!one) {
				await report("off");
				return [];
			}
			classifier = one.name;
			if (hinting.value.classifier !== classifier) await report("ready");
			if (!asked.message.trim() || end === 0) return [];
			let judged = false;
			const pay = (usage: Usage) =>
				open.durable.commit((tx) => recordUsage(tx, chat.id, "models", `${one.provider}/${one.model}`, usage), ctx);
			let judge: Judge;
			let thresholds: RecallThresholds;
			let contextWindow: number;
			if (one.google) {
				judge = await gemini(one.google, pay, ctx);
				thresholds = thresholdsFor(GEMINI.model);
				contextWindow = LONG_CONTEXT_WINDOW;
			} else {
				const model = await access.model(one.provider, one.model, "classifier", ctx);
				const headers = classifierHeaders(model);
				thresholds = thresholdsFor(model.id);
				contextWindow = effectiveContextWindow(model);
				judge = async (state, questions) => {
					const result = await models.classify(
						model,
						{ state, questions },
						{ signal: ctx.abortSignal, ...(headers ? { headers } : {}) },
					);
					if (result.usage) await pay(result.usage);
					if (result.stopReason !== "stop") throw new Error(result.errorMessage ?? result.stopReason);
					return Object.fromEntries(
						Object.entries(result.answers).map(([id, a]) => [id, a.type === "bool" ? a.probability : 0]),
					);
				};
			}
			const { lookup, isWhole } = book.reader(chat, ctx);
			const { view, count } = journal.value;
			const found = await hints(
				asked,
				await projection(view, count, end, lookup),
				lookup,
				isWhole,
				async (state, questions) => {
					const answers = await judge(state, questions);
					judged = true;
					return answers;
				},
				{ thresholds, contextWindow },
			);
			if (judged) await report("on");
			return found;
		} catch (error) {
			ctx.abortSignal?.throwIfAborted();
			await report("failed", error instanceof Error ? error.message : String(error));
			return [];
		}
	}
	/** `search` for another plugin's task: only a task has the session's models. */
	const Search = defineTask<{ message: string }, { phase: "search" }, string>({
		name: plugin.id("search"),
		version: 1,
		initial: () => ({ phase: "search" }),
		phases: {
			search: async (task, runtime, ctx) => {
				const open = await opened(ctx);
				const chat = await conversation(open, ctx);
				const found = await search(open, chat, runtime.models, task.input, journal.value.count, ctx);
				await runtime.commit(
					() => ({ status: "terminal", outcome: { status: "completed", result: hinted(found) } }),
					ctx,
				);
			},
		},
		abort: (_task, runtime, ctx) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
	});
	const wakes = new Set<() => void>();
	const Build = defineTask<Lane, { phase: "build"; step: number }, null>({
		name: plugin.id("summarize"),
		version: 1,
		initial: () => ({ phase: "build", step: 0 }),
		phases: {
			build: async (task, runtime, ctx) => {
				const current = task.input === "fault";
				const signal = AbortSignal.any([runtime.signal, cancel.signal]);
				if (current && waiting() && active(runtime.conversationId)) {
					try {
						const lane = new AbortController();
						const running = AbortSignal.any([signal, lane.signal]);
						const context = withAbortSignal(running, ctx);
						const held = { retrying: 0, failed: 0 };
						const standing = () => (held.failed ? "failed" : held.retrying ? "retrying" : "none");
						const report = async (now: Hold, was: Hold) => {
							if (was !== "none") held[was]--;
							if (now !== "none") held[now]++;
							if (journal.value.fault !== standing())
								await journal.change((s) => {
									s.fault = standing();
								}, context);
						};
						if (journal.value.fault !== "none")
							await journal.change((s) => {
								s.fault = "none";
							}, context);
						const open = await opened(context);
						const chat = await conversation(open, context);
						const write = writer(
							() => runtime.models,
							async () => config.value.summarizer ?? chatModelOf(settings.value),
							running,
							async (choice, usage) => {
								await runtime.commit(async (tx) => {
									await recordUsage(
										tx,
										runtime.conversationId,
										"models",
										`${choice.provider}/${choice.model}`,
										usage,
									);
								}, ctx);
								await journal.change((s) => {
									s.calls++;
								}, ctx);
							},
							(request) => patient(request, running, report),
							() => named(MASTER, naming.value.name),
							runFlight,
						);
						await rolling(
							() => journal.value,
							running,
							async (job) => {
								try {
									await book.grow(chat, write, job, context);
								} catch (error) {
									// A missing model or a storage error terminates the lane promptly, including any other calls in backoff.
									lane.abort(error);
									throw running.reason;
								}
							},
							wakes,
						);
					} catch (error) {
						if (runtime.signal.aborted) throw error;
						if (!signal.aborted)
							await journal.change((s) => {
								s.fault = error instanceof MissingModel ? "unavailable" : "storage";
							}, ctx);
					}
				}
				await runtime.commit(async (tx) => {
					if (current && waiting() && active(runtime.conversationId))
						return { status: "running", checkpoint: { phase: "build", step: task.state.checkpoint.step + 1 } };
					(await tx.doc(Driver))[task.input] = null;
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}, ctx);
			},
		},
		abort: (task, runtime, ctx) =>
			runtime.commit(async (tx) => {
				(await tx.doc(Driver))[task.input] = null;
				return { status: "terminal", outcome: { status: "aborted" } };
			}, ctx),
	});

	// Writes the main chat's view into its context after a run, as the new start of it, so what Roam keeps of the chat stays
	// small and a paused memory leaves it there. Nothing waits for it: each turn is sent a view of its own (`beforeRequest`),
	// and once something else came in, that turn's end brings the next. An earlier version held the run for it ("answered").
	const Refresh = defineTask<"answered" | "idle", { phase: "write" }, null>({
		name: plugin.id("refresh"),
		version: 1,
		initial: () => ({ phase: "write" }),
		phases: {
			write: async (_task, runtime, ctx) => {
				const id = runtime.conversationId;
				let lines: Line[] = [];
				let last = 0;
				if (active(id)) {
					const chat = await sync(await opened(ctx), ctx);
					last = journal.value.last;
					lines = await look(chat, ctx, undefined, true);
				}
				await runtime.commit(async (tx) => {
					const current =
						(await tx.doc(LiveDoc, id)).run === undefined && ((await tx.latestEntryId(id)) ?? 0) === last;
					if (active(id) && lines.length > 0 && current)
						await tx.appendEntry(id, {
							kind: ViewEntry.kind,
							data: null,
							head: "self",
							model: [chatMessage(lines, runtime.now())],
						});
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}, ctx);
			},
		},
		abort: (_task, runtime, ctx) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
	});
	async function refresh(open: OpenHarness, id: ConversationId, ctx: Context) {
		await open.durable.commit(
			(tx) =>
				tx.createTask(Refresh, "idle", {
					ownership: { kind: "conversation" },
					conversationId: id,
					background: true,
				}),
			ctx,
		);
		open.durable.resume();
	}

	async function pump(open: OpenHarness, ctx: Context) {
		for (const fill of wakes) fill();
		const key = config.value.conversation;
		if (!key || open.closing || !waiting()) return;
		await open.durable.commit(async (tx) => {
			const job = await tx.doc(Driver);
			const old = job.fault !== null ? await tx.task(job.fault) : undefined;
			if (old && old.state.status !== "terminal") return;
			job.fault = await tx.createTask(Build, "fault", {
				ownership: { kind: "conversation" },
				conversationId: conversationId(key),
				background: true,
			});
		}, ctx);
		open.durable.resume();
	}
	async function sync(open: OpenHarness, ctx: Context) {
		const chat = await conversation(open, ctx);
		// Without a run, a call with no result yet never gets one.
		const over = await open.durable.commit(
			async (tx) =>
				(await tx.doc(LiveDoc, chat.id)).run === undefined ? ((await tx.latestEntryId(chat.id)) ?? 0) : 0,
			ctx,
		);
		await book.index(chat, over, ctx);
		await pump(open, ctx);
		return chat;
	}

	const subagent = (id: ConversationId) => {
		const current = settings.value;
		const key = conversationKey(id);
		return (
			config.value.enabled &&
			key !== config.value.profile &&
			current?.known &&
			current.conversations.get(key)?.name !== undefined
		);
	};
	/** Line or message `part` as `unii_zoom` answers it. */
	async function zoomed(chat: Conversation, part: Part, ctx: Context) {
		const { detail, images } = await book.reader(chat, ctx).zoom(part);
		const { original } = detail;
		const text = original
			? `${part.id}+0|${new Date(original.time).toISOString()} ${original.text}`
			: detail.lines.map(render).join("");
		return { text, time: original?.time ?? null, images };
	}
	const zoom = defineTool({
		name: "unii_zoom",
		direct: true,
		replay: "safe",
		description: ZOOM,
		parameters: obj({
			id: opt(int({ min: 0 })),
			n: opt(int({ min: 1 })),
			name: opt(str({ min: 1 })),
			at: opt(int({ min: 1 })),
			page: opt(int({ min: 0 })),
		}),
		execute: async (part, api, ctx) => {
			if (!active(api.conversationId) && !subagent(api.conversationId))
				throw forbidden("Memory is not enabled here");
			const open = await opened(ctx);
			if (part.name) {
				const current = settings.value;
				if (!current?.known) throw forbidden("Session unavailable");
				const text = await agentChat(
					open,
					current,
					config.value.profile,
					part.name,
					part.at ?? 1,
					part.page ?? 0,
					ctx,
				);
				return { output: [{ type: "text", text: text }] };
			}
			if (part.id === undefined || part.n === undefined) throw invalid("args", "Supply {id,n} or {name}");
			const chat = await conversation(open, ctx);
			const { text, images } = await zoomed(chat, { id: part.id, n: part.n }, ctx);
			return { output: [{ type: "text", text }, ...images] };
		},
	});
	const date = defineTool({
		name: "unii_date",
		direct: true,
		replay: "safe",
		description: DATE,
		parameters: obj({ id: int({ min: 0 }) }),
		execute: async ({ id }, api, ctx) => {
			if (!active(api.conversationId) && !subagent(api.conversationId))
				throw forbidden("Memory is not enabled here");
			const chat = await conversation(await opened(ctx), ctx);
			const { detail } = await book.reader(chat, ctx).zoom({ id, n: 1 });
			return {
				output: [
					{
						type: "text",
						text: detail.original?.time ? new Date(detail.original.time).toISOString() : "Unknown date",
					},
				],
			};
		},
	});
	const memory = defineExtension({
		name: plugin.id("memory"),
		tools: [zoom, date],
		hooks: [
			hook(GenerationTask, {
				beforeProviderRequest: ({ model, payload }, api) => {
					if (!active(api.conversationId) && !subagent(api.conversationId)) return;
					const marked = markHistory(model.api, payload);
					return marked ? { payload: marked } : undefined;
				},
				beforeRequest: async ({ messages }, api, ctx) => {
					const id = api.conversationId;
					const child = subagent(id);
					if (!active(id) && !child) return;
					const open = await opened(ctx);
					const chat = await sync(open, ctx);
					const run = (await api.snapshot(LiveDoc, id, ctx))?.run?.first;
					const saved = await book.snapshots.get(String(id), ctx);
					const save = async (taken: NonNullable<typeof saved>) => {
						await book.snapshots.change(
							String(id),
							(s) => {
								delete s.whole;
								Object.assign(s, taken);
							},
							ctx,
						);
						return taken;
					};
					if (!child) {
						// As upstream: the view of all before the turn's first message, made once that message is in and their
						// lines are written, then the agents at work and the zoom hints. The same for the whole turn.
						if (run === undefined) return;
						const entry = await api.entry(run, ctx);
						const first = entry?.model?.[0];
						const at = first ? messages.findIndex((m) => isDeepStrictEqual(m, first)) : -1;
						const startAt =
							at >= 0
								? at
								: messages.findIndex(
										(m) => !isView(m) && m.role === first?.role && m.timestamp === first.timestamp,
									);
						if (!entry || startAt < 0) return;
						const past = messages.slice(0, startAt);
						const begin = async () => {
							const { from, first } = await book.whole(chat, await book.until(entry.id, ctx), ctx);
							const lines =
								from > 0 ? await look(chat, ctx, from, saved === undefined && !past.some(isView)) : [];
							// Paused while it waited: the request is Roam's.
							if (!active(id)) return;
							const [names, found] = await Promise.all([
								working((id) => api.snapshot(LiveDoc, id, ctx), ctx),
								hint(open, chat, api.models, entry, ctx),
							]);
							// Paused while waiting for hints: do not record a hints indicator.
							if (!active(id)) return;
							if (found.length > 0) {
								try {
									await chat.submit(
										{
											type: "write",
											requestId: `${HintsEntry.kind}:${run}`,
											entry: { kind: HintsEntry.kind, data: { lines: found, at: api.now() } },
										},
										ctx,
									);
								} catch {
									ctx.abortSignal?.throwIfAborted();
								}
							}
							const whole = first && { entry: first.entry, index: first.index, start: first.start ?? 0 };
							return save({
								run,
								lines,
								systems: 0,
								working: atWork(names) + hinted(found),
								...(whole && { whole }),
							});
						};
						const now = saved?.run === run ? saved : await begin();
						if (!now) return;
						const told: Message[] =
							now.working === undefined ? [] : [{ role: "user", timestamp: 0, content: now.working }];
						if (now.lines.length === 0) return { messages: messages.toSpliced(startAt, 0, ...told) };
						let own = messages.slice(startAt);
						if (now.whole) {
							const { entry, index, start } = now.whole;
							const from = await api.entry(entry as EntryId, ctx);
							const message = from?.model?.[index];
							const k = own.findIndex((m) => m.role === "user" && isDeepStrictEqual(m, message));
							// Edited since: whole, then.
							if (from && message?.role === "user" && k >= 0) {
								past.push(...own.slice(0, k));
								own = [rest(message, inputAuthor(from), start), ...own.slice(k + 1)];
							}
						}
						const systems = past.filter((m) => m.role === "system");
						return { messages: [...systems, chatMessage([...now.lines], 0), ...told, ...own] };
					}
					// A subagent's view goes before its own history, which is always sent whole.
					const prompt = named(SUB, naming.value.name);
					let now = saved;
					if (now?.run !== (run ?? 0)) {
						const lines = await look(chat, ctx);
						// Paused while it waited: the request is Roam's.
						if (!subagent(id)) return;
						now = await save({
							run: run ?? 0,
							lines,
							systems: messages.filter((m) => m.role === "system").length,
						});
					}
					const system = baseline(messages.filter((m) => m.role === "system").slice(0, now.systems), prompt);
					return { messages: request(system, [...now.lines], turn(messages, now.systems)) };
				},
				onRunEnd: async (_end, api, ctx) => {
					if (active(api.conversationId)) await refresh(await opened(ctx), api.conversationId, ctx);
				},
			}),
			hook(CompactionTask, {
				// Roam compacts nothing by itself while UniiChat is on, subagents included: a turn that outgrows the model ends
				// with the provider's error, and the main chat's next has a fresh view. Compacting by hand stays Roam's.
				beforeCompact: ({ reason }, api) =>
					reason !== "manual" && (active(api.conversationId) || subagent(api.conversationId))
						? { kind: "decline" }
						: undefined,
			}),
		],
	});
	/** Section `key` with Roam's own text as `text` makes it for the main chat and its subagents (`child`). */
	const told = (key: string, text: (roam: string | undefined, child: boolean) => string | undefined): Wrap => ({
		kind: "section",
		section: key,
		wrap: (base) => ({
			...base,
			render: async (input, ctx) => {
				const id = input.conversationId;
				// A worker just started doesn't know its subagents yet: keep what this one was told, if anything.
				if (
					!active(id) &&
					config.value.enabled &&
					!settings.value?.known &&
					shownText(input.shown, "identity") !== undefined
				)
					return shownText(input.shown, key);
				const roam = await base.render(input, ctx);
				if (active(id)) return text(roam, false);
				if (subagent(id)) return text(roam, true);
				return roam === undefined || key !== "identity" ? roam : roamIdentity(roam);
			},
		}),
	});
	const unii = defineExtension({
		name: plugin.id("unii"),
		wraps: [
			// Zoom is the only way into the past: nobody may call Roam's own (its "history" section goes with them).
			...WITHDRAWN.map((tool): Wrap => ({ kind: "tool", tool, wrap: (base) => ({ ...base, callers: [] }) })),
			// A wrap can't hide a tool from some conversations only, so a subagent's call is refused.
			...MAIN_ONLY.map(
				(tool): Wrap => ({
					kind: "tool",
					tool,
					wrap: (base) => ({
						...base,
						execute: (args, api, ctx) => {
							if (subagent(api.conversationId))
								throw forbidden("Only the main agent may use this. Your final reply is your report.");
							return base.execute(args, api, ctx);
						},
					}),
				}),
			),
			// A subagent always starts from the view and its task, and nothing waits for one.
			narrowed("pi__subagents__tools__spawn", SPAWN, ["context", "wait", "once", "schema"]),
			narrowed("pi__subagents__tools__send", SEND, ["wait"]),
			told("identity", (roam, child) => {
				const { name, user } = naming.value;
				return child ? named(SUB, name) : introduced(roam ?? "", name, user);
			}),
			// Its line says there is a search of earlier messages: what is left there only switches Roam's own on and off.
			told("codemode", (roam) =>
				roam
					?.split("\n")
					.filter((line) => !line.startsWith("- pi__context__tools:"))
					.join("\n"),
			),
			// It tells a subagent to ask with a tool that is the main agent's alone here.
			told("senders", (roam, child) => (child ? undefined : roam)),
		],
	});
	const tasks = defineExtension({ name: plugin.id("tasks"), tasks: [Anchor, Build, Refresh, Search] });
	const off: readonly Extension[] = [tasks];
	const on: readonly Extension[] = [tasks, memory, unii];
	const extensions = self.writable<readonly Extension[]>(off);
	self.contribute(HarnessPlugins, extensions);
	self.on(config, ({ value }) => {
		const next = value.enabled ? on : off;
		if (extensions.value !== next) extensions.set(next);
	});
	/** Takes in what the chat has, and sees that the agent's context starts with a view of it. */
	async function start(open: OpenHarness, ctx: Context) {
		const { id } = await sync(open, ctx);
		// None is written yet in a chat that came from another app, from an existing session just imported, or from the
		// version that built its view for each request. One from before pausing may be older than what came after it,
		// and one from before the `<memory>` tag has it under another, which the prompt no longer names.
		const head = await open.durable.commit((tx) => tx.latestHeadMarker(id), ctx);
		const current =
			head?.kind === ViewEntry.kind &&
			head.id >= journal.value.last &&
			JSON.stringify(head.model?.[0]?.content).includes(JSON.stringify(blocks([])[0]));
		if (!current && journal.value.count > 0) await refresh(open, id, ctx);
	}
	self.on(harness, async ({ value }, ctx) => {
		if (value && !value.closing && config.value.enabled) {
			await value.ready(ctx);
			await start(value, ctx);
		}
	});

	/** The open harness, for other plugins' reads and notes: only while the memory is on. */
	const reading = async (ctx: Context) => {
		if (!config.value.enabled) throw invalid("args", "UniiChat's memory is off in this chat");
		return opened(ctx);
	};
	let saving = false;
	// When following the chat's own model, switching the chat model wakes a summarizer stuck in a model fault right away
	// instead of waiting out retry backoff or staying permanently unavailable.
	let seenSettings = false;
	let seenChatModel: ModelChoice | null = null;
	self.on(settings, async ({ value }, ctx) => {
		if (!value?.known || value.ended) return;
		const next = chatModelOf(value);
		if (!seenSettings) {
			seenSettings = true;
			seenChatModel = next;
			return;
		}
		const prev = seenChatModel;
		seenChatModel = next;
		if (
			saving ||
			!shouldWakeFollowChat({
				enabled: config.value.enabled,
				summarizer: config.value.summarizer,
				fault: journal.value.fault,
				was: prev,
				now: next,
			})
		)
			return;
		const open = await opened(ctx);
		await open.ready(ctx);
		if (
			open.closing ||
			saving ||
			!config.value.enabled ||
			config.value.summarizer !== null ||
			!MODEL_FAULTS.includes(journal.value.fault)
		)
			return;
		await journal.change((s) => {
			s.fault = "none";
		}, ctx);
		cancel.abort();
		cancel = new AbortController();
		await pump(open, ctx);
	});
	return {
		status: book.status,
		naming: self.derive([naming], ([{ name, user }]) => ({ name, user })),
		hinting: self.derive([hinting], ([now]) => now),
		choice: self.derive([chosen], ([{ choice }]) => choice),
		hintOptions: async (_args: Record<never, never>, ctx: Context) =>
			(await classifiers(ctx)).map(({ google: _, ...option }) => option),
		chooseHints: async ({ choice }: { choice: HintChoice }, ctx: Context) => {
			const one = (await classifiers(ctx)).find(wanted(choice));
			if (!one && typeof choice === "object") throw invalid("args", "This session can't use that model");
			await chosen.change((s) => {
				s.choice = choice;
			}, ctx);
			await hinting.change((s) => {
				Object.assign(s, { state: one ? "ready" : "off", classifier: one?.name ?? "", reason: "" });
			}, ctx);
			return null;
		},
		person: self.derive([naming], ([{ person }]) => person),
		setName: async ({ name }: { name: string }, ctx: Context) => {
			const plain = cleanAgentName(name);
			// They would read as markup in the agent's prompt.
			if (!plain) throw invalid("args", "Use a name without < > * or `");
			await naming.change((s) => {
				s.name = plain;
			}, ctx);
			return null;
		},
		called: async ({ user }: { user: string }, ctx: Context) => {
			const plain = user.replace(/\s+/g, " ").trim();
			// Empty: a person without a name. Known, so nothing waits for one.
			if (plain !== naming.value.user && (plain || naming.value.user === null))
				await naming.change((s) => {
					s.user = plain;
				}, ctx);
			return null;
		},
		setMemory: async (
			{ enabled, summarizer, owner }: { enabled: boolean; summarizer: ModelChoice | null; owner?: PersonId },
			ctx: Context,
		) => {
			if (saving) throw invalid("args", "Another change is in progress");
			saving = true;
			try {
				const open = await opened(ctx);
				await open.ready(ctx);
				const current = settings.value;
				if (!current?.known || current.ended) throw forbidden("Session unavailable");
				const main = config.value.conversation ?? current.main;
				if (enabled && main !== current.main)
					throw invalid("args", "This session has a different main conversation");
				const wasEnabled = config.value.enabled;
				if (enabled && !wasEnabled) {
					const busy = await open.durable.commit(async (tx) => {
						if ((await tx.doc(LiveDoc, conversationId(main))).run !== undefined) return true;
						for (const [key, own] of current.conversations)
							if (
								own.name !== undefined &&
								!own.archived &&
								key !== config.value.profile &&
								(await tx.doc(LiveDoc, conversationId(key))).run !== undefined
							)
								return true;
						return false;
					}, ctx);
					if (busy) throw invalid("args", "Wait for the agent to finish before enabling UniiChat memory");
				}
				if (enabled && summarizer) {
					const key = await profile(open, book, main, summarizer, ctx);
					await until(
						settings,
						(now) => {
							const chosen = now?.known ? now.conversations.get(key)?.model : null;
							return (
								chosen?.model === summarizer.model &&
								chosen.provider === summarizer.provider &&
								chosen.thinking === summarizer.thinking
							);
						},
						ctx,
					);
					await open.ready(ctx);
					// The model selection stays in session settings, but is not a running helper.
					const archive = open.objects && withTicks(open.objects.agent, "archive");
					if (archive) await archive.archiveAgent({ conversation: key, archived: true }, ctx);
				}
				cancel.abort();
				cancel = new AbortController();
				if (enabled && owner !== undefined && naming.value.person === null && !wasEnabled)
					await naming.change((s) => {
						s.person = owner;
						s.user = null;
					}, ctx);
				await config.change((draft) => {
					draft.enabled = enabled;
					if (enabled) {
						draft.conversation = main;
						draft.summarizer = summarizer;
					}
				}, ctx);
				await journal.change((s) => {
					s.fault = "none";
				}, ctx);
				if (enabled) {
					await (!wasEnabled ? start : sync)(open, ctx);
					// So the first turn already says whom it works for.
					await until(naming, (now) => now.user !== null, ctx);
				}
				return null;
			} finally {
				saving = false;
			}
		},
		zoom: async (part: Parameters<ReturnType<Book["reader"]>["zoom"]>[0], ctx: Context) => {
			const chat = await conversation(await opened(ctx), ctx);
			return (await book.reader(chat, ctx).zoom(part)).detail;
		},
		bring: ({ at, messages }: { at: number; messages: Moved[] }, ctx: Context) => book.bring(at, messages, ctx),
		lines: async ({ lines }: { lines: Line[] }, ctx: Context) => {
			await book.lines(lines, ctx);
			return null;
		},
		arrived: async (views: Views, ctx: Context) => {
			await book.arrived(views, ctx);
			return null;
		},
		look: async ({ message }: { message: string }, ctx: Context) => {
			const open = await reading(ctx);
			await open.ready(ctx);
			const chat = await sync(open, ctx);
			// Settle pending summaries before asking the classifier, so newly written lines are not skipped as PENDING.
			const lines = await look(chat, ctx);
			const task = await open.durable.commit(
				(tx) =>
					tx.createTask(
						Search,
						{ message },
						{
							ownership: { kind: "conversation" },
							conversationId: chat.id,
							background: true,
						},
					),
				ctx,
			);
			open.durable.resume();
			const { state } = await open.durable.waitForTask(task, ctx);
			return { view: blocks(lines), hints: state.outcome.status === "completed" ? state.outcome.result : "" };
		},
		open: async (part: Part, ctx: Context) => {
			const open = await reading(ctx);
			await open.ready(ctx);
			const chat = await conversation(open, ctx);
			const { text, time, images } = await zoomed(chat, part, ctx);
			return { text, time, images: images.map(({ data, mimeType }) => ({ data, mimeType })) };
		},
		note: async (note: NoteArgs, ctx: Context) => {
			const open = await reading(ctx);
			await open.ready(ctx);
			const chat = await conversation(open, ctx);
			const author = { kind: "plugin", plugin: note.plugin as PluginName, name: note.name } as const;
			// Cast: the entry's data came through the schema's `unknown`, which is JSON on the wire.
			const draft = inputDraft(author, note.text, [], note.entry as DrawnEntry);
			const pictures = note.images.map((image) => ({ type: "image" as const, ...image }));
			const fitted = await fitImages(pictures, imageLimits(undefined), worker.value.images);
			const content = [...draft.content, ...(fitted.kind === "unchanged" ? pictures : fitted.content)];
			const kept = await open.durable.commit(async (tx) => {
				// Into a run it would reach the agent at its next step.
				if ((await tx.doc(LiveDoc, chat.id)).run !== undefined) return false;
				await chat.admit(tx, {
					type: "write",
					requestId: `notes:${note.plugin}:${note.id}`,
					entry: { ...draft.entry, model: [{ role: "user", content, timestamp: Date.now() }] },
				});
				return true;
			}, ctx);
			if (kept) {
				await sync(open, ctx);
				await refresh(open, chat.id, ctx);
			}
			return kept;
		},
	};
}
