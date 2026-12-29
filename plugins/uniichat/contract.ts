// A personal shortcut to a session; the memory itself is owned by that session's worker.
import {
	arr,
	bool,
	evolve,
	int,
	method,
	nul,
	obj,
	oneOf,
	opt,
	PersonId,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
	unknown,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ModelId, ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { ModelChoiceOrNull } from "@earendil-works/pi-roam/v1/sessions";
import { uniichatPlugin as plugin } from "./plugin.ts";

export const UniiApp = plugin.app("app");
export const HomeChat = plugin.preference("home-chat", {
	version: 1,
	schema: union([SessionId, nul()]),
	default: null,
});

/** The main chat's view as the model reads it. Each starts the context anew; the transcript doesn't show it. */
export const ViewEntry = plugin.entry<null>("view");

export const Part = obj({ id: int({ min: 0 }), n: int({ min: 1 }) });
export type Part = Static<typeof Part>;
export const Line = obj({ id: int(), n: int(), text: str() });
export type Line = Static<typeof Line>;
/** Zoom hints injected on a turn; display-only (no model message), rendered inline beneath the turn. */
export const HintsData = obj({ lines: arr(Line), at: int({ min: 0 }) });
export type HintsData = Static<typeof HintsData>;
export const HintsEntry = plugin.entry<HintsData>("hints");
export const Fault = oneOf("none", "unavailable", "failed", "storage", "retrying");
export const Status = obj({
	enabled: bool(),
	conversation: union([ConversationKey, nul()]),
	summarizer: ModelChoiceOrNull,
	count: int(),
	built: int(),
	calls: int(),
	bytes: int(),
	fault: Fault,
	lines: arr(Line),
});
export type Status = Static<typeof Status>;
export const Detail = obj({ lines: arr(Line), original: opt(obj({ time: int(), text: str(), images: int() })) });
export type Detail = Static<typeof Detail>;
export const operations = {
	status: Status,
	setMemory: method(obj({ enabled: bool(), summarizer: ModelChoiceOrNull })),
	zoom: method(Part, Detail),
};
export const Memory = plugin.remote("memory", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: { status: Status },
	methods: { setMemory: operations.setMemory, zoom: operations.zoom },
	ticks: { read: { gives: ["status", "zoom"] }, configure: { gives: ["read", "setMemory"] } },
});

export const DEFAULT_NAME = "Unii";
/** What the chat's agent is called, and the person it works for (`null`: not known yet). */
export const AgentName = obj({ name: str(), user: union([str(), nul()]) });
export type AgentName = Static<typeof AgentName>;
const NameArgs = obj({ name: str({ min: 1 }) });
export const setName = method(NameArgs);
/** Apart from `Memory`, which other plugins use: a change there would turn their versions away. */
const NamingV1 = plugin.remote("naming", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: { naming: AgentName },
	methods: { setName: method(obj({ name: str({ min: 1, max: 40 }) })) },
	ticks: { read: { gives: ["naming"] }, configure: { gives: ["read", "setName"] } },
});
/** Version 2: a name of any length. A page still open from before an update asks for version 1 (`NamingBefore`). */
export const Naming = evolve(NamingV1, (e) => e.args("setName", NameArgs));
export const NamingBefore = { 1: { methods: { setName: { args: (old: { name: string }) => old } } } };
/**
 * How the last search for zoom hints went. `off`: the session has no classifier, or none is wanted; `ready`: it has one,
 * not asked yet; `failed`: `reason` says why.
 */
export const HintStatus = obj({
	state: oneOf("unknown", "off", "ready", "on", "failed"),
	classifier: str(),
	reason: str(),
});
export type HintStatus = Static<typeof HintStatus>;
/** What finds the zoom hints. `auto`: the nearest provider's own first classifier; `off`: nothing; or this one. */
export const HintChoice = union([oneOf("auto", "off"), obj({ provider: ProviderId, model: ModelId })]);
export type HintChoice = Static<typeof HintChoice>;
/** A classifier this session can use. `auto`: the one `auto` takes. */
export const HintOption = obj({ provider: ProviderId, model: ModelId, name: str(), from: str(), auto: bool() });
export type HintOption = Static<typeof HintOption>;
export const hintChoices = {
	hintOptions: method(obj({}), arr(HintOption)),
	chooseHints: method(obj({ choice: HintChoice })),
};
const HintingV2 = plugin.remote("hinting", {
	version: 2,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: { hinting: HintStatus },
	methods: {},
	ticks: { read: { gives: ["hinting"] } },
});
/** Apart from `Memory` for the same reason as `Naming`. Version 3: which classifier is a choice. */
export const Hinting = evolve(HintingV2, (e) =>
	e
		.addMembers({ state: { choice: HintChoice }, methods: hintChoices })
		.changeTick("read", { gives: ["hinting", "choice", "hintOptions"] })
		.addTick("configure", { gives: ["read", "chooseHints"] }),
);
/** For the session's own worker: person `person`'s display name, or this Roam's owner's for `null`. */
export const Owner = plugin.remote("owner", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: { displayName: method(obj({ person: union([PersonId, nul()]) }), str()) },
});

/** An image as models take it: `data` in base64. */
export const Picture = obj({ data: str(), mimeType: str() });
export type Picture = Static<typeof Picture>;
/** The view as the agent reads it and the zoom hints for `message` (`""`: none). */
const Look = method(obj({ message: str() }), obj({ view: arr(str()), hints: str() }));
/** What `unii_zoom` answers for a line or a message, its time (`null` for a line) and its images. */
const Open = method(Part, obj({ text: str(), time: union([int(), nul()]), images: arr(Picture) }));
/**
 * Puts `text`, said by plugin `plugin` under `name`, into the chat and its memory, starting no reply; the transcript
 * draws it as `entry`. False: the chat is busy, so nothing was written. The same `id` again adds nothing.
 */
export const NoteArgs = obj({
	id: str({ min: 1 }),
	plugin: str({ min: 1 }),
	name: str({ min: 1 }),
	text: str({ min: 1 }),
	images: arr(Picture),
	entry: obj({ kind: str({ min: 1 }), data: unknown() }),
});
export type NoteArgs = Static<typeof NoteArgs>;
export const recall = { look: Look, open: Open, note: method(NoteArgs, bool()) };
/**
 * The memory for other plugins' server code, which decides whom it reads and writes for: never for a person or an
 * agent. Refused while the memory is off.
 */
export const Recall = plugin.remote("recall", {
	version: 2,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	methods: recall,
});

/**
 * A message from elsewhere: its `text` labelled as this memory labels its own (`user: …`, see context.ts), and the
 * line it had there, if one was written.
 */
export const Moved = obj({ text: str({ min: 1 }), time: int(), images: arr(Picture), line: opt(str()) });
export type Moved = Static<typeof Moved>;
const View = arr(Part);
/** The lines that make up the agent's view and the summaries' own, from the first message on. */
export const Views = obj({ view: View, seen: View });
export type Views = Static<typeof Views>;
export const moving = {
	/** Adds messages, the first at `at`: those here already stay as they are. Answers how many are here now. */
	bring: method(obj({ at: int({ min: 0 }), messages: arr(Moved) }), int()),
	/** Lines over two messages or more. */
	lines: method(obj({ lines: arr(Line) })),
	/** All is in. What has no line yet is summarized once the memory is on. */
	arrived: method(Views),
};
/**
 * Takes in a chat that began in another app, with its message numbers and its lines, for other plugins' server code:
 * into a memory that is empty but for it, before it is turned on. Every call may be made again.
 */
export const Arrival = plugin.remote("arrival", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	methods: moving,
});
