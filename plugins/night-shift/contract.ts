// A session's Night Shift inbox: held on the server, where its clock runs, and shown and changed by the page and the
// agent. `Job` is the same for the session an item runs in: its task, the main chat's memory to read, and its report.
import {
	arr,
	bool,
	bytes,
	described,
	int,
	method,
	nul,
	obj,
	oneOf,
	opt,
	Server,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { ModelChoiceOrNull } from "@earendil-works/pi-roam/v1/sessions";
import { Part, Picture } from "../uniichat/contract.ts";
import { nightPlugin as plugin } from "./plugin.ts";

/** Images travel to the server in pieces of this many base64 characters: Roam takes 1 MiB in one message of a page. */
export const PIECE = 600_000;

export const UNITS = ["minutes", "hours", "days", "weekdays", "weeks", "months"] as const;
export const Unit = oneOf(...UNITS);
export type Unit = Static<typeof Unit>;
/** As asked for: what is left out has a default. */
export const Schedule = obj({
	every: described(Unit, "The unit. weekdays: Monday to Friday."),
	n: opt(described(int({ min: 1 }), "Every n units. Default 1.")),
	time: described(str(), "Local time, HH:MM (24 h). For minutes and hours: the time of the first one."),
	from: opt(
		described(
			str(),
			"First day, YYYY-MM-DD, which n counts from. For weeks it sets the day of the week, for months the day of the month. Default today.",
		),
	),
});
export type Schedule = Static<typeof Schedule>;
/** The same, filled in. */
export const Stored = obj({ every: Unit, n: int(), time: str(), from: str() });
export type Stored = Static<typeof Stored>;
export const Shift = obj({
	on: described(bool(), "Off: items run only when started by hand."),
	schedule: Stored,
	zone: described(str(), "The IANA time zone it is in."),
	when: described(str(), "The schedule in words."),
	next: described(union([int(), nul()]), "When the queue runs next, in epoch ms."),
});
export type Shift = Static<typeof Shift>;
export const ShiftChange = obj({
	on: opt(bool()),
	schedule: opt(Schedule),
	zone: opt(described(str(), "IANA time zone, such as Europe/Berlin.")),
});
export type ShiftChange = Static<typeof ShiftChange>;

export const State = oneOf("queued", "running", "done", "failed", "stopped");
export type State = Static<typeof State>;
export const Item = obj({
	id: str(),
	title: str(),
	about: described(str(), "The start of its prompt."),
	images: described(int(), "How many images it came with."),
	model: described(ModelChoiceOrNull, "Its own model. null: the chat's."),
	ping: described(bool(), "Whether the chat is told when it is done."),
	state: State,
	held: described(bool(), "It waits for UniiChat's memory to be on."),
	archived: bool(),
	session: described(union([SessionId, nul()]), "The session it runs or ran in."),
	created: int(),
	started: described(union([int(), nul()]), "Epoch ms, as the others."),
	ended: union([int(), nul()]),
	summary: str(),
	preview: described(str(), "The start of its report."),
	urgent: described(union([str(), nul()]), "Why its report is urgent."),
	questions: described(bool(), "Whether its report has open questions."),
	error: described(str(), "Why it failed."),
	remembered: described(bool(), "Whether its report is in the chat's memory yet."),
	viewed: described(bool(), "Whether a person saw it in the list since it ended."),
	read: described(bool(), "Whether a person opened its report."),
});
export type Item = Static<typeof Item>;
/** An image of a report, under the address its Markdown has. */
export const Shown = obj({ id: str(), path: str() });
export type Shown = Static<typeof Shown>;
export const Full = obj({ item: Item, prompt: str(), images: arr(str()), report: str(), shown: arr(Shown) });
export type Full = Static<typeof Full>;

const Images = arr(str());
export const Draft = obj({
	title: opt(str()),
	prompt: str(),
	images: opt(Images),
	model: opt(ModelChoiceOrNull),
	ping: opt(bool()),
	run: opt(bool()),
	zone: opt(str()),
});
export type Draft = Static<typeof Draft>;
export const Change = obj({
	id: str(),
	title: opt(str()),
	prompt: opt(str()),
	images: opt(Images),
	model: opt(ModelChoiceOrNull),
	ping: opt(bool()),
});
export type Change = Static<typeof Change>;
export const ById = obj({ id: described(str(), "An item's id, from list or add.") });
export const Piece = obj({
	id: str({ min: 1 }),
	at: int({ min: 0 }),
	data: str(),
	mimeType: str(),
	last: bool(),
});
export type Piece = Static<typeof Piece>;

export const Inbox = plugin.remote("inbox", {
	version: 2,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	/** `items`: those not archived, the newest first; the others come by pages. */
	state: { items: arr(Item), shift: Shift },
	methods: {
		// Whoever is in the session reads the reports, as they read its chat: no tick.
		full: method(ById, Full),
		image: method(obj({ id: str() }), obj({ mimeType: str(), data: bytes() })),
		archived: method(obj({ before: opt(str()) }), obj({ items: arr(Item), more: bool() })),
		add: method(Draft, Item),
		change: method(Change, Item),
		/** Runs one now, or without `id` all that are queued; an ended one again, from the start. */
		run: method(obj({ id: opt(str()) }), obj({ started: int() })),
		stop: method(ById),
		remove: method(ById),
		setArchived: method(obj({ id: str(), archived: bool() }), Item),
		setShift: method(ShiftChange, Shift),
		/** A piece of an image: the page and the agent send one before they name it in an item. */
		putImage: method(Piece),
		viewed: method(obj({})),
		read: method(ById),
		/** The session's memory is on: what was held for it may go. */
		letGo: method(obj({})),
	},
	ticks: {
		edit: {
			gives: [
				"add",
				"change",
				"run",
				"stop",
				"remove",
				"setArchived",
				"setShift",
				"putImage",
				"viewed",
				"read",
				"letGo",
			],
		},
	},
});

/** What a run came to. `images`: those its report names, already sent. */
export const Outcome = union([
	obj({ kind: oneOf("answered"), text: str(), images: arr(Shown) }),
	obj({ kind: oneOf("failed"), error: str() }),
	obj({ kind: oneOf("stopped") }),
]);
export type Outcome = Static<typeof Outcome>;
export const Job = plugin.remote("job", {
	version: 2,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	/** `over`: the item stopped or ended, so nothing here may go on. */
	state: { job: union([obj({ sent: bool(), over: bool() }), nul()]) },
	methods: {
		brief: method(
			obj({}),
			obj({ id: str(), title: str(), prompt: str(), images: arr(Picture), view: arr(str()), hints: str() }),
		),
		sent: method(obj({})),
		open: method(Part, obj({ text: str(), time: union([int(), nul()]), images: arr(Picture) })),
		putImage: method(Piece),
		finish: method(Outcome),
	},
});

/** An item that ended in another app: its `report` as its agent wrote it, or why it failed. */
export const Ended = obj({
	/** Its name there: the same one again adds nothing. */
	key: str({ min: 1 }),
	title: str(),
	prompt: str(),
	images: arr(Picture),
	report: str(),
	error: str(),
	urgent: union([str(), nul()]),
	questions: bool(),
	archived: bool(),
	created: int(),
	started: int(),
	ended: int(),
});
export type Ended = Static<typeof Ended>;
/** Takes in what an inbox elsewhere had done, for other plugins' server code. The chat's memory isn't told again. */
export const Past = plugin.remote("past", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: { bring: method(obj({ items: arr(Ended) })) },
});

/** An item's task, in its own session's transcript. */
export const TaskEntry = plugin.entry<{ title: string; prompt: string }>("task");
/** Its report in the main chat, and the word that it is done. Their author is this plugin: `plugin: [Night Shift]`. */
export const ReportEntry = plugin.entry<{ item: string; title: string; summary: string }>("report");
export const PingEntry = plugin.entry<{ item: string; title: string; text: string }>("ping");
