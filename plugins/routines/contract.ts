// A session's routines: held on the server, where their clock runs, and shown and changed by the page and the agent.
import {
	arr,
	bool,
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
import { routinesPlugin as plugin } from "./plugin.ts";

export const Once = obj({
	at: described(str(), "Local date and minute, YYYY-MM-DDTHH:MM. The routine deletes itself after it fires."),
});
export const UNITS = ["minutes", "hours", "days", "weekdays", "weeks", "months"] as const;
export const Unit = oneOf(...UNITS);
export type Unit = Static<typeof Unit>;
/** As asked for: what is left out has a default. */
export const Repeat = obj({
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
export const Schedule = union([Once, Repeat]);
export type Schedule = Static<typeof Schedule>;

/** `held`: due, but UniiChat's memory is off or its session can't be reached. `retrying`: a try failed. */
export const State = oneOf("scheduled", "paused", "held", "retrying");
export type State = Static<typeof State>;

export const Routine = obj({
	id: str(),
	name: str(),
	prompt: str(),
	schedule: Schedule,
	zone: described(str(), "The IANA time zone its schedule is in."),
	when: described(str(), "The schedule in words."),
	steer: described(bool(), "Whether it joins a run under way at its next step, instead of waiting for its end."),
	state: State,
	next: described(int(), "When it is due, in epoch ms."),
	last: described(union([int(), nul()]), "When it last fired, in epoch ms."),
});
export type Routine = Static<typeof Routine>;

const Name = str({ min: 1 });
const Prompt = str({ min: 1 });
export const Draft = obj({
	name: Name,
	prompt: described(Prompt, "What the chat's agent is told each time, written to stand on its own."),
	schedule: Schedule,
	zone: opt(
		described(
			str(),
			"IANA time zone, such as Europe/Berlin. Default: the newest routine's here, else this computer's.",
		),
	),
	steer: opt(described(bool(), "true: joins a run under way at its next step. Default: waits for its end.")),
});
export type Draft = Static<typeof Draft>;
export const Change = obj({
	id: str(),
	name: opt(Name),
	prompt: opt(Prompt),
	schedule: opt(Schedule),
	zone: opt(str()),
	steer: opt(bool()),
});
export type Change = Static<typeof Change>;
export const ById = obj({ id: described(str(), "A routine's id, from list or create.") });

export const Routines = plugin.remote("routines", {
	version: 2,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: { routines: arr(Routine) },
	methods: {
		create: method(Draft, Routine),
		change: method(Change, Routine),
		setPaused: method(obj({ id: str(), paused: bool() }), Routine),
		remove: method(ById),
		/** `call`: the same one again fires nothing new. */
		runNow: method(obj({ id: str(), call: str({ min: 1 }) })),
		/** The session's memory is on: what was held for it may go. */
		letGo: method(obj({})),
	},
	ticks: { edit: { gives: ["create", "change", "setPaused", "remove", "runNow", "letGo"] } },
});

/** A routine's prompt in the transcript. Its author is this plugin, so UniiChat's memory calls it `plugin: [Routines]`. */
export const RoutineEntry = plugin.entry<{ name: string; prompt: string; note: string }>("fired");
