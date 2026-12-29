// The Routines pane of a session: the list, and a form to add or change one.
import { Button, Input, TextArea } from "@earendil-works/elanor-react";
import { defineFacet, type SessionId, Translations, uuidv7 } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	type Held,
	HistoryIcon,
	plugin,
	useAction,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { entryRenderer, SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { type FormEvent, useId, useState } from "react";
import { type Routine, RoutineEntry, Routines, type Schedule, UNITS, type Unit } from "./contract.ts";
import { messages } from "./messages.ts";
import { routinesPlugin } from "./plugin.ts";
import styles from "./routines.module.css";

const token = plugin(routinesPlugin.name).sidePart<undefined>("pane");
export default defineFacet((_host, self) => {
	self.contribute(SessionParts, [
		sidePart({ token, title: messages.message("title"), icon: HistoryIcon, component: Pane }),
	]);
	entryRenderer(self, RoutineEntry, ({ entry }) => (
		<div className={styles.fired} data-routine-fired="">
			<span className={styles.muted}>{entry.data.note}</span>
			<span>{entry.data.prompt}</span>
		</div>
	));
	self.contribute(Translations, messages.translations);
});

const READ = ["routines"] as const;
type Access = Held<typeof Routines, typeof READ>;

export function Pane({ session }: { session: SessionId }) {
	const { t } = useMessages(messages);
	const hold = useHeld(Routines, { session }, READ);
	if (hold.kind === "ready") return <List held={hold.held} />;
	if (hold.kind === "failed") {
		return (
			<div className={styles.pane}>
				<ErrorLine text={hold.error} />
			</div>
		);
	}
	return <p className={styles.pane}>{t(hold.kind === "loading" ? "loading" : "denied")}</p>;
}

function List({ held }: { held: Access }) {
	const { t } = useMessages(messages);
	const [open, setOpen] = useState<string>();
	const { routines } = held.data;
	const edit = held.can.edit;
	const close = () => setOpen(undefined);
	return (
		<div className={styles.pane} data-routines="">
			<p className={styles.muted}>{t("intro")}</p>
			{edit &&
				(open === "new" ? (
					<Editor held={held} close={close} />
				) : (
					<Button hierarchy="secondary" data-routines-add="" onClick={() => setOpen("new")}>
						{t("add")}
					</Button>
				))}
			{routines.length === 0 && <p>{t("none")}</p>}
			{routines.map((routine) =>
				edit && open === routine.id ? (
					<Editor key={routine.id} held={held} routine={routine} close={close} />
				) : (
					<Row key={routine.id} held={held} routine={routine} edit={() => setOpen(routine.id)} />
				),
			)}
		</div>
	);
}

const shown = (at: number, zone: string) =>
	new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: zone });

function Row({ held, routine, edit }: { held: Access; routine: Routine; edit: () => void }) {
	const { t } = useMessages(messages);
	const can = held.can.edit;
	const action = useAction(can);
	const [sure, setSure] = useState(false);
	const { id, state, zone } = routine;
	return (
		<section className={styles.routine} data-routine={routine.name} data-state={state}>
			<strong>{routine.name}</strong>
			<span className={styles.prompt}>{routine.prompt}</span>
			<span className={styles.muted}>
				{routine.when} · {zone}
			</span>
			<span className={styles.muted}>
				{state === "scheduled" ? t("next", shown(routine.next, zone)) : t(state)}
				{routine.last !== null && ` · ${t("last", shown(routine.last, zone))}`}
			</span>
			{can && (
				<div className={styles.row}>
					<Button
						hierarchy="tertiary"
						disabled={action.pending}
						data-routine-run=""
						onClick={() => void action.run((ctx) => can.runNow({ id, call: uuidv7() }, ctx))}
					>
						{t("run")}
					</Button>
					<Button
						hierarchy="tertiary"
						disabled={action.pending}
						data-routine-pause=""
						onClick={() => void action.run((ctx) => can.setPaused({ id, paused: state !== "paused" }, ctx))}
					>
						{t(state === "paused" ? "resume" : "pause")}
					</Button>
					<Button hierarchy="tertiary" disabled={action.pending} data-routine-edit="" onClick={edit}>
						{t("edit")}
					</Button>
					<Button
						hierarchy="tertiary"
						semantic="negative"
						disabled={action.pending}
						data-routine-delete=""
						onBlur={() => setSure(false)}
						onClick={() => {
							if (sure) {
								setSure(false);
								void action.run((ctx) => can.remove({ id }, ctx));
							} else setSure(true);
						}}
					>
						{t(sure ? "sure" : "remove")}
					</Button>
				</div>
			)}
			<ErrorLine text={action.error} />
		</section>
	);
}

/** `minutes` from now on the clock of `zone`, as `YYYY-MM-DDTHH:MM` for date and datetime-local inputs. */
function soon(minutes: number, zone: string): string {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(new Date(Date.now() + minutes * 60_000));
	const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
	const hour = part("hour") === "24" ? "00" : part("hour");
	return `${part("year")}-${part("month")}-${part("day")}T${hour}:${part("minute")}`;
}

function Editor({ held, routine, close }: { held: Access; routine?: Routine; close: () => void }) {
	const { t } = useMessages(messages);
	const can = held.can.edit;
	const action = useAction(can);
	const key = useId();
	const was = routine?.schedule;
	const zone = routine?.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	const [name, setName] = useState(routine?.name ?? "");
	const [prompt, setPrompt] = useState(routine?.prompt ?? "");
	const [steer, setSteer] = useState(routine?.steer ?? false);
	const [every, setEvery] = useState<Unit | "once">(was === undefined ? "days" : "at" in was ? "once" : was.every);
	const [at, setAt] = useState(was && "at" in was ? was.at : soon(60, zone));
	const [n, setN] = useState(String((was && "every" in was && was.n) || 1));
	const [time, setTime] = useState(was && "every" in was ? was.time : "09:00");
	const [from, setFrom] = useState((was && "every" in was && was.from) || soon(0, zone).slice(0, 10));
	const schedule: Schedule = every === "once" ? { at } : { every, n: Number(n), time, from };
	const save = (event: FormEvent) => {
		event.preventDefault();
		if (!can || action.pending) return;
		void action
			.run(async (ctx) => {
				if (!routine) return can.create({ name, prompt, steer, schedule, zone }, ctx);
				// An unchanged schedule stays out: sending it again would move a routine that is due or held.
				const moved =
					JSON.stringify(schedule) !==
					JSON.stringify(
						"at" in routine.schedule
							? { at: routine.schedule.at }
							: {
									every: routine.schedule.every,
									n: routine.schedule.n,
									time: routine.schedule.time,
									from: routine.schedule.from,
								},
					);
				return can.change({ id: routine.id, name, prompt, steer, ...(moved ? { schedule } : {}) }, ctx);
			})
			.then((result) => {
				if (result.kind === "done") close();
			});
	};
	return (
		<form className={styles.routine} data-routine-form="" onSubmit={save}>
			<label htmlFor={`${key}-name`}>
				{t("name")}
				<Input id={`${key}-name`} name="name" required value={name} onValueChange={setName} />
			</label>
			<label htmlFor={`${key}-prompt`}>
				{t("prompt")}
				<TextArea id={`${key}-prompt`} name="prompt" required rows={4} value={prompt} onValueChange={setPrompt} />
			</label>
			<label>
				{t("repeats")}
				<select name="every" value={every} onChange={(event) => setEvery(event.target.value as Unit | "once")}>
					{(["once", ...UNITS] as const).map((unit) => (
						<option key={unit} value={unit}>
							{t(unit)}
						</option>
					))}
				</select>
			</label>
			{every === "once" ? (
				<label>
					{t("at")}
					<input
						name="at"
						type="datetime-local"
						required
						value={at}
						onChange={(event) => setAt(event.target.value)}
					/>
				</label>
			) : (
				<>
					<label>
						{t("every")}
						<input
							name="n"
							type="number"
							required
							min={1}
							step={1}
							value={n}
							onChange={(event) => setN(event.target.value)}
						/>
					</label>
					<label>
						{t("time")}
						<input
							name="time"
							type="time"
							required
							value={time}
							onChange={(event) => setTime(event.target.value)}
						/>
					</label>
					<label>
						{t("from")}
						<input
							name="from"
							type="date"
							required
							value={from}
							onChange={(event) => setFrom(event.target.value)}
						/>
					</label>
				</>
			)}
			<span className={styles.muted}>{t("zone", zone)}</span>
			<label className={styles.check}>
				<input name="steer" type="checkbox" checked={steer} onChange={(event) => setSteer(event.target.checked)} />
				{t("steer")}
			</label>
			<ErrorLine text={action.error} />
			<div className={styles.row}>
				<Button type="submit" hierarchy="primary" pending={action.pending} data-routine-save="">
					{t("save")}
				</Button>
				<Button hierarchy="tertiary" onClick={close}>
					{t("cancel")}
				</Button>
			</div>
		</form>
	);
}
