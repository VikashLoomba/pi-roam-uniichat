import { Button, Dropdown, Input } from "@earendil-works/elanor-react";
import {
	defineFacet,
	PI_WORKSPACE,
	type SessionId,
	sessionOf,
	Translations,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { type SessionSummary, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	type AppProps,
	appView,
	ErrorLine,
	type Held,
	HistoryIcon,
	plugin,
	useAction,
	useHeld,
	useMessages,
	usePopup,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { SessionFrame } from "@earendil-works/pi-roam/v1/web/coding";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import {
	firstOffered,
	ModelPicker,
	type SessionModelsHold,
	useSessionModels,
} from "@earendil-works/pi-roam/v1/web/providers";
import { useNearestDefaults } from "@earendil-works/pi-roam/v1/web/sessions";
import { entryRenderer, SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import {
	DEFAULT_NAME,
	type Detail,
	type HintChoice,
	Hinting,
	type HintOption,
	type HintStatus,
	HintsEntry,
	HomeChat,
	Memory,
	Naming,
	type Part,
	type Status,
	UniiApp,
	ViewEntry,
} from "./contract.ts";
import { HintsRow } from "./hints-row.tsx";
import styles from "./memory.module.css";
import { messages } from "./messages.ts";
import { cleanAgentName } from "./name.ts";
import { uniichatPlugin } from "./plugin.ts";

const token = plugin(uniichatPlugin.name).sidePart<undefined>("panel");
export default defineFacet((_host, self) => {
	appView(self, { id: UniiApp, title: messages.message("app"), icon: HistoryIcon, component: App });
	self.contribute(SessionParts, [
		sidePart({ token, title: messages.message("panel"), icon: HistoryIcon, component: Panel }),
	]);
	entryRenderer(self, ViewEntry, () => null);
	entryRenderer(self, HintsEntry, HintsRow);
	self.contribute(Translations, messages.translations);
});
const READ = ["status"] as const;
const NAMED = ["naming"] as const;
const HINTED = ["hinting", "choice"] as const;
const ACTIVITY = ["activity"] as const;
type Access = Held<typeof Memory, typeof READ>;
type NameAccess = Held<typeof Naming, typeof NAMED>;
type HintAccess = Held<typeof Hinting, typeof HINTED>;
type Choice = ModelChoice | null;
type Start = { session: SessionId; name: string; summarizer: Choice };

/** Keep the account's shortcut separate from the session's choice. Opening a shared session never enables it. */
export function App({ root }: AppProps) {
	const { t } = useMessages(messages);
	const [home] = usePreference(HomeChat);

	const [start, setStart] = useState<Start>();
	const [show, setShow] = useState(false);
	const session = start?.session ?? home;
	return (
		<div className={styles.app} data-unii-app="">
			{session === null ? (
				<Setup workspace={root ?? PI_WORKSPACE} created={setStart} />
			) : (
				<>
					<div className={styles.bar}>
						<strong>{t("app")}</strong>
						<div className={styles.row}>
							<Indicator session={session} />
							<Button
								hierarchy={show ? "secondary" : "tertiary"}
								iconStart={<HistoryIcon />}
								data-unii-toggle=""
								onClick={() => setShow(!show)}
							>
								{t("memory")}
							</Button>
						</div>
					</div>
					<div className={styles.split} data-open={show || !!start}>
						<div className={styles.frame}>
							<SessionFrame session={session} />
						</div>
						{(show || start) && (
							<aside className={styles.aside}>
								<Panel
									key={session}
									session={session}
									start={start}
									done={(success) => {
										if (!success) setShow(true);
										setStart(undefined);
									}}
								/>
							</aside>
						)}
					</div>
				</>
			)}
		</div>
	);
}
export function Indicator({ session }: { session: SessionId }) {
	const { t } = useMessages(messages);
	const [, save] = usePreference(HomeChat);
	const action = useAction();
	const hold = useHeld(Memory, { session }, READ);
	if (hold.kind === "unavailable")
		return (
			<>
				<Button
					hierarchy="tertiary"
					disabled={action.pending}
					onClick={() => void action.run((ctx) => save(null, ctx))}
				>
					{t("reset")}
				</Button>
				{action.error && <ErrorLine text={action.error} />}
			</>
		);
	if (hold.kind !== "ready") return null;
	const s = hold.held.data.status;
	const { fault } = s;
	if (fault !== "none") return <ErrorLine text={t(fault)} />;
	return (
		<span className={styles.muted}>
			{!s.enabled ? t("off") : s.count !== s.built ? t("progress", s.built, s.count) : ""}
		</span>
	);
}
function Setup({ workspace, created }: { workspace: WorkspaceId; created: (start: Start) => void }) {
	const { t } = useMessages(messages);
	const [, save] = usePreference(HomeChat);
	const hold = useWorkspace(workspace, ["info"] as const);
	const place = hold.kind === "ready" ? hold.held.data.info.workspace : undefined;
	const make = hold.kind === "ready" ? hold.held.can.make : undefined;
	const action = useAction(hold.kind === "ready" ? hold.held : undefined);
	const catalog = useSessionModels(place, "new");
	const defaults = useNearestDefaults(workspace);
	const [model, pick] = useState<ModelChoice>();
	const [summary, select] = useState<Choice>(null);
	const [name, setName] = useState(DEFAULT_NAME);
	const rows = catalog.kind === "ready" ? catalog.rows : undefined;
	const chosen = model ?? (defaults.kind === "ready" ? defaults.defaults?.model : null) ?? firstOffered(rows);
	const start = () =>
		action.run(async (ctx) => {
			if (!make || !chosen) return;
			const cleaned = cleanAgentName(name.trim() ? name : DEFAULT_NAME);
			if (!cleaned) throw new Error(t("invalidName"));
			const made = await make.makeWorkspace(
				{ kind: SessionWorkspace.name, name: t("app"), input: { model: chosen, shared: false } },
				ctx,
			);
			const session = sessionOf(made.workspace);
			await save(session, ctx);
			created({ session, name: cleaned, summarizer: summary });
		});
	return (
		<div className={styles.welcome}>
			<div className={styles.setup}>
				<div className={styles.row}>
					<HistoryIcon />
					<strong>{t("app")}</strong>
				</div>
				<h1>{t("intro")}</h1>
				<p>{t("about")}</p>
				<NameField value={name} change={setName} />
				<section data-unii-model="chat">
					<strong>{t("chat")}</strong>
					<ModelPicker models={rows} value={chosen} onChange={pick} addProvidersAt={place} />
				</section>
				<SummaryPicker value={summary} select={select} catalog={catalog} />
				<p>{t("privacy")}</p>
				<div className={styles.row}>
					<Button
						hierarchy="primary"
						disabled={!make || !chosen || action.pending || defaults.kind === "loading"}
						data-unii-create=""
						onClick={() => void start()}
					>
						{t("create")}
					</Button>
				</div>
				{(hold.kind === "failed" || hold.kind === "unavailable" || (hold.kind === "ready" && !make)) && (
					<ErrorLine text={hold.kind === "failed" ? hold.error : t("denied")} />
				)}
				{action.error && <ErrorLine text={action.error} />}
				<p>{t("existing")}</p>
			</div>
		</div>
	);
}
function NameField({ value, change }: { value: string; change: (name: string) => void }) {
	const { t } = useMessages(messages);
	const id = useId();
	return (
		<section>
			<label className={styles.name} htmlFor={id}>
				<strong>{t("name")}</strong>
				<Input id={id} name="agent-name" value={value} onValueChange={change} />
			</label>
			<span className={styles.muted}>{t("nameAbout")}</span>
		</section>
	);
}
/** The name in the panel, saved by itself: it needs nothing from the memory's own settings. */
function Name({ held }: { held: NameAccess }) {
	const { t } = useMessages(messages);
	const edit = held.can.configure;
	const action = useAction(edit);
	const { name } = held.data.naming;
	const [draft, setDraft] = useState<string>();
	const next = draft?.trim();
	if (!edit) return null;
	return (
		<div data-unii-name={name}>
			<NameField value={draft ?? name} change={setDraft} />
			{next && next !== name && (
				<Button
					hierarchy="secondary"
					disabled={action.pending}
					data-unii-rename=""
					onClick={() => {
						const submitted = next;
						void action
							.run((ctx) => edit.setName({ name: submitted }, ctx))
							.then((result) => {
								if (result.kind === "done")
									setDraft((current) => (current?.trim() === submitted ? undefined : current));
							});
					}}
				>
					{t("rename")}
				</Button>
			)}
			{action.error && <ErrorLine text={action.error} />}
		</div>
	);
}
/** Hints are optional, so a failure is only told here. */
function Hints({ session, catalog }: { session: SessionId; catalog: SessionModelsHold }) {
	const { t } = useMessages(messages);
	const hold = useHeld(Hinting, { session }, HINTED);
	if (hold.kind !== "ready") return null;
	const { hinting, choice } = hold.held.data;
	const { state, classifier, reason } = hinting;
	const said: Record<HintStatus["state"], string> = {
		unknown: t("hintsUnknown"),
		off: choice === "off" ? t("hintsNone") : t("hintsOff"),
		ready: t("hintsReady", classifier),
		on: t("hintsOn", classifier),
		failed: t("hintsFailed", classifier),
	};
	return (
		<section data-unii-hints={state}>
			<div className={styles.bar} aria-live="polite">
				<strong>{t("hints")}</strong>
				<span className={styles.state}>{said[state]}</span>
			</div>
			<HintPicker held={hold.held} catalog={catalog} />
			<p>{reason || t("hintsAbout")}</p>
		</section>
	);
}
const keyOf = (choice: HintChoice) =>
	typeof choice === "string" ? choice : JSON.stringify([choice.provider, choice.model]);
/** The decision model, from the providers this session has now. Without one there is nothing to pick. */
function HintPicker({ held, catalog }: { held: HintAccess; catalog: SessionModelsHold }) {
	const { t } = useMessages(messages);
	const popup = usePopup();
	const { choice } = held.data;
	const { read, configure } = held.can;
	const loadAction = useAction(read);
	const pickAction = useAction(configure);
	const [options, setOptions] = useState<HintOption[]>();
	const loadSeq = useRef(0);
	const load = useEffectEvent(async (signal: AbortSignal) => {
		if (!read) return;
		const seq = ++loadSeq.current;
		const found = await loadAction.overlap(async (ctx) => {
			try {
				return await read.hintOptions({}, withAbortSignal(signal, ctx));
			} catch (error) {
				if (signal.aborted) return undefined;
				throw error;
			}
		});
		if (!signal.aborted && seq === loadSeq.current && found.kind === "done" && found.value) setOptions(found.value);
	});
	// The session's list of providers changes with them.
	useEffect(() => {
		if (catalog.kind === "loading") return;
		const controller = new AbortController();
		void load(controller.signal);
		return () => controller.abort();
	}, [catalog]);
	const auto = options?.find((option) => option.auto);
	const items = [
		{ value: "auto", label: auto ? t("hintsAuto", auto.name) : t("hintsAutoNone") },
		...(options ?? []).map((option) => ({ value: keyOf(option), label: `${option.from} · ${option.name}` })),
		{ value: "off", label: t("hintsNone") },
	];
	const value = keyOf(choice);
	if (!items.some((item) => item.value === value) && typeof choice === "object")
		items.push({ value, label: choice.model });
	const none = options?.length === 0;
	const error = pickAction.error ?? loadAction.error;
	return (
		<>
			<Dropdown.Root<string>
				items={items}
				value={value}
				open={popup.open}
				onOpenChange={popup.onOpenChange}
				disabled={!configure || !options || (none && choice === "auto")}
				onValueChange={(next) => {
					const picked = options?.find((option) => keyOf(option) === next);
					const chosen = picked
						? { provider: picked.provider, model: picked.model }
						: next === "off" || next === "auto"
							? next
							: undefined;
					if (chosen && next !== value)
						void pickAction.overlap(async (ctx) => configure?.chooseHints({ choice: chosen }, ctx));
				}}
			>
				<Dropdown.Trigger aria-label={t("hintsModel")} data-unii-hint-model={value}>
					<Dropdown.Value />
					<Dropdown.Icon />
				</Dropdown.Trigger>
				<Dropdown.Portal>
					<Dropdown.Positioner>
						<Dropdown.Popup>
							<Dropdown.List>
								{items.map((item) => (
									<Dropdown.Item key={item.value} value={item.value} data-unii-hint-option={item.value}>
										<Dropdown.ItemText>{item.label}</Dropdown.ItemText>
										<Dropdown.ItemIndicator />
									</Dropdown.Item>
								))}
							</Dropdown.List>
						</Dropdown.Popup>
					</Dropdown.Positioner>
				</Dropdown.Portal>
			</Dropdown.Root>
			{none && <p>{t("hintsAdd")}</p>}
			{error && <ErrorLine text={error} />}
		</>
	);
}
function SummaryPicker({
	value,
	select,
	catalog,
}: {
	value: Choice;
	select: (value: Choice) => void;
	catalog: SessionModelsHold;
}) {
	const { t } = useMessages(messages);
	const rows = catalog.kind === "ready" ? catalog.rows : undefined;
	const [custom, setCustom] = useState(value !== null);
	return (
		<section data-unii-model="summary">
			<strong>{t("summarizer")}</strong>
			<label>
				<input
					type="checkbox"
					checked={!custom}
					onChange={(event) => {
						const follow = event.currentTarget.checked;
						setCustom(!follow);
						select(follow ? null : firstOffered(rows));
					}}
				/>
				{t("follow")}
			</label>
			{custom && <ModelPicker models={rows} value={value} onChange={select} />}
			{catalog.kind === "failed" || catalog.kind === "unavailable" ? (
				<ErrorLine text={catalog.kind === "failed" ? catalog.error : catalog.why} />
			) : null}
		</section>
	);
}
function sameChoice(a: Choice, b: Choice): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.provider === b.provider && a.model === b.model && a.thinking === b.thinking;
}
type PanelProps = { session: SessionId; start?: Start | undefined; done?: (success: boolean) => void };
export function Panel(props: PanelProps) {
	const { t } = useMessages(messages);
	const hold = useHeld(Memory, { session: props.session }, READ);
	const naming = useHeld(Naming, { session: props.session }, NAMED);
	// The name is one field of many: only a new chat, which saves it first, waits for it.
	if (hold.kind === "loading" || (props.start && naming.kind === "loading")) return <p>{t("loading")}</p>;
	if (hold.kind !== "ready")
		return <ErrorLine text={hold.kind === "failed" ? hold.error : (hold.why ?? t("denied"))} />;
	const named = naming.kind === "ready" ? naming.held : undefined;
	return <Settings key={props.session} {...props} held={hold.held} naming={named} />;
}
function Settings({
	session,
	held,
	naming,
	start,
	done,
}: PanelProps & { held: Access; naming: NameAccess | undefined }) {
	const { t } = useMessages(messages);
	const [home, save] = usePreference(HomeChat);
	const action = useAction(held);
	const pinAction = useAction();
	const edit = held.can.configure;
	const rename = naming?.can.configure;
	const s = held.data.status;
	const { fault } = s;
	const activity = useWorkspace(session, ACTIVITY);
	const summary = activity.kind === "ready" ? (activity.held.data.activity.summary as SessionSummary | null) : null;
	const waiting = !s.enabled && (summary?.run === "busy" || (summary?.busy ?? 0) > 0);
	const catalog = useSessionModels(session, "own");
	const [draft, setDraft] = useState<Choice | undefined>(start?.summarizer);
	const choice = draft === undefined ? s.summarizer : draft;
	const dirty = draft !== undefined && !sameChoice(draft, s.summarizer);
	const called = useRef(false);
	useEffect(() => {
		if (!start || called.current || !done) return;
		called.current = true;
		if (!edit || !rename) {
			done(false);
			return;
		}
		void action
			.run(async (ctx) => {
				await rename.setName({ name: start.name }, ctx);
				await edit.setMemory({ enabled: true, summarizer: start.summarizer }, ctx);
			})
			.then((result) => {
				if (result.kind === "done") setDraft(undefined);
				done(result.kind === "done");
			});
	}, [action, done, edit, rename, start]);
	const set = (enabled: boolean) =>
		action.run(async (ctx) => {
			if (!edit) return;
			await edit.setMemory({ enabled, summarizer: choice }, ctx);
			setDraft(undefined);
		});
	return (
		<div className={styles.panel} data-unii-panel="" data-enabled={s.enabled}>
			<div className={styles.bar}>
				<strong>{t("panel")}</strong>
				{edit && s.enabled && (
					<Button
						hierarchy="tertiary"
						disabled={action.pending}
						data-unii-pause=""
						onClick={() => void set(false)}
					>
						{t("disable")}
					</Button>
				)}
			</div>
			<div className={styles.row} aria-live="polite">
				<span>{t("progress", s.built, s.count)}</span>
				<span className={styles.muted}>{t("stats", s.calls, (s.bytes / 1000).toFixed(1))}</span>
			</div>
			{s.count > s.built && <progress value={s.built} max={s.count} />}
			{!s.enabled && s.count > 0 && <p>{t("paused")}</p>}
			{edit ? (
				<>
					{naming && <Name held={naming} />}
					<SummaryPicker key={JSON.stringify(s.summarizer)} value={choice} select={setDraft} catalog={catalog} />
					{(!s.enabled || dirty) && <p>{t("privacy")}</p>}
					{fault !== "none" && <ErrorLine text={t(fault)} />}
					{waiting && <p data-unii-busy="">{t("busy")}</p>}
					{(!s.enabled || dirty || fault !== "none") && (
						<Button
							hierarchy="primary"
							data-unii-save=""
							disabled={action.pending || waiting}
							onClick={() => void set(true)}
						>
							{!s.enabled ? t("enable") : dirty ? t("update") : t("retry")}
						</Button>
					)}
				</>
			) : (
				<p>{t("readOnly")}</p>
			)}
			{s.enabled && <Hints session={session} catalog={catalog} />}
			{action.error && <ErrorLine text={action.error} />}
			{session !== home && (
				<Button
					hierarchy="secondary"
					disabled={pinAction.pending}
					onClick={() => void pinAction.run((ctx) => save(session, ctx))}
				>
					{t("pin")}
				</Button>
			)}
			{pinAction.error && <ErrorLine text={pinAction.error} />}
			<Tree held={held} status={s} />
		</div>
	);
}

function Tree({ held, status }: { held: Access; status: Status }) {
	const { t } = useMessages(messages);
	const action = useAction(held.can.read);
	const [path, push] = useState<{ part: Part; detail: Detail }[]>([]);
	const current = path.at(-1);
	const original = current?.detail.original;
	const zoom = (part: Part) =>
		action.run(async (ctx) => {
			const read = held.can.read;
			if (!read) return;
			const key = { id: part.id, n: part.n };
			const detail = await read.zoom(key, ctx);
			push([...path, { part: key, detail }]);
		});
	return (
		<section className={styles.tree}>
			<div className={styles.bar}>
				<strong>{t("tree")}</strong>
				{current && (
					<div className={styles.row}>
						<Button hierarchy="tertiary" disabled={action.pending} onClick={() => push([])}>
							{t("top")}
						</Button>
						<Button hierarchy="secondary" disabled={action.pending} onClick={() => push(path.slice(0, -1))}>
							{t("back")}
						</Button>
					</div>
				)}
			</div>
			{!current && <p>{t(status.count ? "zoom" : "empty")}</p>}
			{action.error && <ErrorLine text={action.error} />}
			{current && (
				<code>
					{current.part.id}+{current.part.n}
				</code>
			)}
			{original ? (
				<>
					<p>
						{t("original")} · {original.time ? new Date(original.time).toLocaleString() : "—"}
					</p>
					<pre data-unii-original="">{original.text}</pre>
					{original.images > 0 && <p>{t("images", original.images)}</p>}
				</>
			) : (
				(current?.detail.lines ?? status.lines).map((line) => (
					<button
						className={styles.line}
						type="button"
						data-unii-line={line.id}
						key={`${line.id}+${line.n}`}
						disabled={action.pending}
						onClick={() => void zoom(line)}
					>
						<code>
							{line.id}+{line.n}
						</code>
						<span>{line.text}</span>
					</button>
				))
			)}
		</section>
	);
}
