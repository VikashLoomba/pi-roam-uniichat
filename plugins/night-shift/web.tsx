// The Night Shift pane of a session: the inbox, a form to add or change an item, and its report.
import type { UrlTransform } from "@earendil-works/elanor-markdown/core";
import { Markdown, type MarkdownImageProps, markdownComponents } from "@earendil-works/elanor-markdown/react";
import { Button, Input, TextArea } from "@earendil-works/elanor-react";
import {
	BACKGROUND_CONTEXT as CTX,
	defineFacet,
	type SessionId,
	Translations,
	uuidv7,
} from "@earendil-works/pi-roam/v1";
import { AgentConversation, type ModelChoiceOrNull, ROOT_MAIN } from "@earendil-works/pi-roam/v1/sessions";
import {
	ErrorLine,
	type Held,
	HistoryIcon,
	plugin,
	type RouteShape,
	useAction,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { firstOffered, ModelPicker, useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { useMainConversation } from "@earendil-works/pi-roam/v1/web/sessions";
import {
	entryRenderer,
	SessionParts,
	type SidePartProps,
	sidePart,
	useSessionSide,
} from "@earendil-works/pi-roam/v1/web/transcript";
import {
	type ClipboardEvent,
	createContext,
	type FormEvent,
	use,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	type Full,
	Inbox,
	type Item,
	PIECE,
	PingEntry,
	ReportEntry,
	type Schedule,
	TaskEntry,
	UNITS,
	type Unit,
} from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./night.module.css";

type Spot = string | undefined;
const token = plugin("vikash.uniichat-nightshift").sidePart<Spot>("pane");
const route: RouteShape<Spot> = {
	parse: ([id, ...inner]) => ({ value: id, inner }),
	format: (id) => (id === undefined ? [] : [id]),
};
export default defineFacet((_host, self) => {
	self.contribute(SessionParts, [
		sidePart({
			token,
			title: messages.message("title"),
			icon: HistoryIcon,
			component: Pane,
			route,
			tabName: TabName,
		}),
		{ slot: "header", part: plugin("vikash.uniichat-nightshift").id("news"), component: News },
	]);
	entryRenderer(self, ReportEntry, ({ entry }) => (
		<Told item={entry.data.item} title={entry.data.title} text={entry.data.summary} />
	));
	entryRenderer(self, PingEntry, ({ entry }) => (
		<Told item={entry.data.item} title={entry.data.title} text={entry.data.text} />
	));
	entryRenderer(self, TaskEntry, ({ entry }) => (
		<div className={styles.told}>
			<strong>{entry.data.title}</strong>
			<span>{entry.data.prompt}</span>
		</div>
	));
	self.contribute(Translations, messages.translations);
});

const ITEMS = ["items"] as const;
const LIST_READ = ["items", "shift"] as const;
type ItemsAccess = Held<typeof Inbox, typeof ITEMS>;
type ListAccess = Held<typeof Inbox, typeof LIST_READ>;
const fresh = (items: readonly Item[]) => items.filter((item) => item.ended !== null && !item.viewed).length;
const unread = (items: readonly Item[]) => items.filter((item) => item.ended !== null && !item.read).length;

/** The tab's name, with how many reports nobody opened yet. */
export function TabName({ session, onName }: { session: SessionId; onName: (name: string | undefined) => void }) {
	const { t } = useMessages(messages);
	const hold = useHeld(Inbox, { session }, ITEMS);
	const n = hold.kind === "ready" ? unread(hold.held.data.items) : 0;
	const name = n ? t("count", n) : undefined;
	useEffect(() => {
		onName(name);
	}, [name, onName]);
	return null;
}

/** In the session's header while something ended that nobody saw. */
export function News({ session }: { session: SessionId }) {
	const { t } = useMessages(messages);
	const side = useSessionSide();
	const hold = useHeld(Inbox, { session }, ITEMS);
	const n = hold.kind === "ready" ? fresh(hold.held.data.items) : 0;
	if (!side || !n) return null;
	return (
		<Button hierarchy="tertiary" data-night-news={n} onClick={() => side.open(token, undefined)}>
			{t("fresh", n)}
		</Button>
	);
}

/** A report or a ping in the chat. */
export function Told({ item, title, text }: { item: string; title: string; text: string }) {
	const { t } = useMessages(messages);
	const side = useSessionSide();
	return (
		<div className={styles.told} data-night-told="">
			<strong>
				{t("title")}: {title}
			</strong>
			<span>{text}</span>
			{side && (
				<div className={styles.row}>
					<Button hierarchy="tertiary" onClick={() => side.open(token, item)}>
						{t("open")}
					</Button>
				</div>
			)}
		</div>
	);
}

export function Pane({ session, route }: SidePartProps<Spot>) {
	return route.value === undefined ? (
		<ListView session={session} open={(id) => route.go(id)} />
	) : (
		<ReportView key={route.value} session={session} id={route.value} back={() => route.go(undefined)} />
	);
}

function ListView({ session, open }: { session: SessionId; open: (id: string) => void }) {
	const { t } = useMessages(messages);
	const hold = useHeld(Inbox, { session }, LIST_READ);
	if (hold.kind === "ready") return <List session={session} held={hold.held} open={open} />;
	if (hold.kind === "failed") {
		return (
			<div className={styles.pane}>
				<ErrorLine text={hold.error} />
			</div>
		);
	}
	return <p className={styles.pane}>{t(hold.kind === "loading" ? "loading" : "denied")}</p>;
}

function ReportView({ session, id, back }: { session: SessionId; id: string; back: () => void }) {
	const { t } = useMessages(messages);
	const hold = useHeld(Inbox, { session }, ITEMS);
	if (hold.kind === "ready") return <Report session={session} held={hold.held} id={id} back={back} />;
	if (hold.kind === "failed") {
		return (
			<div className={styles.pane}>
				<ErrorLine text={hold.error} />
			</div>
		);
	}
	return <p className={styles.pane}>{t(hold.kind === "loading" ? "loading" : "denied")}</p>;
}

const clock = (at: number, zone?: string) =>
	new Date(at).toLocaleString(undefined, {
		dateStyle: "medium",
		timeStyle: "short",
		...(zone === undefined ? {} : { timeZone: zone }),
	});

function List({ session, held, open }: { session: SessionId; held: ListAccess; open: (id: string) => void }) {
	const { t } = useMessages(messages);
	const action = useAction(held);
	const archivedAction = useAction(held);
	const pageSeq = useRef(0);
	const [form, setForm] = useState<string>();
	const [old, setOld] = useState<{ items: Item[]; more: boolean }>();
	const { items, shift } = held.data;
	const edit = held.can.edit;
	const { overlap: markViewed } = useAction(edit);
	const close = () => setForm(undefined);
	const queued = items.some((item) => item.state === "queued");
	const news = fresh(items);
	// Seen by being listed.
	useEffect(() => {
		if (!edit || !news || old) return;
		// What is new stays marked for a moment, for whoever just came.
		const timer = setTimeout(() => void markViewed((ctx) => edit.viewed({}, ctx)), 1500);
		return () => clearTimeout(timer);
	}, [edit, markViewed, news, old]);
	const page = (before?: string) => {
		const seq = ++pageSeq.current;
		return archivedAction.overlap(async (ctx) => {
			const next = await held.plain.archived(before === undefined ? {} : { before }, ctx);
			if (pageSeq.current !== seq) return;
			setOld((prev) => ({
				items: [...(before === undefined ? [] : (prev?.items ?? [])), ...next.items],
				more: next.more,
			}));
		});
	};
	const rows = old?.items ?? items;
	return (
		<div className={styles.pane} data-night="">
			<p className={styles.muted}>{t("intro")}</p>
			<p className={styles.muted} data-night-next="">
				{shift.next === null ? t("off") : t("next", shift.when, clock(shift.next, shift.zone))}
			</p>
			<div className={styles.row}>
				{edit && !old && (
					<>
						<Button hierarchy="secondary" data-night-add="" onClick={() => setForm("new")}>
							{t("add")}
						</Button>
						<Button
							hierarchy="tertiary"
							data-night-all=""
							disabled={!queued || action.pending}
							onClick={() => void action.run((ctx) => edit.run({}, ctx))}
						>
							{t("all")}
						</Button>
						<Button hierarchy="tertiary" data-night-schedule="" onClick={() => setForm("schedule")}>
							{t("schedule")}
						</Button>
					</>
				)}
				<Button
					hierarchy="tertiary"
					data-night-archived=""
					disabled={archivedAction.pending}
					onClick={() => (old ? setOld(undefined) : void page())}
				>
					{t(old ? "activeOnes" : "archivedOnes")}
				</Button>
			</div>
			<ErrorLine text={action.error ?? archivedAction.error} />
			{form === "new" && <Editor session={session} held={held} close={close} />}
			{form === "schedule" && <Timing held={held} close={close} />}
			{rows.length === 0 && <p>{t(old ? "noneArchived" : "none")}</p>}
			{rows.map((item) =>
				form === item.id ? (
					<Editor
						key={item.id}
						session={session}
						held={held}
						item={item}
						close={close}
						saved={() => {
							close();
							if (old) void page();
						}}
					/>
				) : (
					<Row
						key={item.id}
						held={held}
						item={item}
						open={() => open(item.id)}
						edit={() => setForm(item.id)}
						changed={old && (() => void page())}
					/>
				),
			)}
			{old?.more && (
				<Button hierarchy="tertiary" disabled={archivedAction.pending} onClick={() => void page(rows.at(-1)?.id)}>
					{t("more")}
				</Button>
			)}
		</div>
	);
}

function Marks({ item }: { item: Item }) {
	const { t } = useMessages(messages);
	const { state, started, ended } = item;
	const time = state === "running" ? started && t("since", clock(started)) : ended && t("at", clock(ended));
	return (
		<span className={styles.muted}>
			{item.held ? t("held") : t(state)}
			{time && ` · ${time}`}
			{item.ended !== null && !item.read && <b> · {t(item.viewed ? "unread" : "isNew")}</b>}
			{item.questions && ` · ${t("questions")}`}
			{item.ping && ` · ${t("pinging")}`}
		</span>
	);
}

type RowProps = {
	held: ItemsAccess;
	item: Item;
	open?: () => void;
	edit?: () => void;
	changed?: (() => void) | undefined;
	deleted?: (() => void) | undefined;
};
function Row({ held, item, open, edit, changed }: RowProps) {
	const { t } = useMessages(messages);
	return (
		<section className={styles.item} data-night-item={item.title} data-state={item.state} data-read={item.read}>
			<strong>{item.title}</strong>
			<Marks item={item} />
			{item.urgent !== null && <span className={styles.urgent}>{t("urgent", item.urgent)}</span>}
			<span className={styles.about}>{item.summary || item.about}</span>
			{item.summary && item.preview !== item.summary && <span className={styles.preview}>{item.preview}</span>}
			{item.error && <ErrorLine text={item.error} />}
			<Actions held={held} item={item} open={open} edit={edit} changed={changed} />
		</section>
	);
}

function Actions({ held, item, open, edit, changed, deleted }: RowProps) {
	const { t } = useMessages(messages);
	const action = useAction(held);
	const [sure, setSure] = useState(false);
	const can = held.can.edit;
	const { id, state, archived } = item;
	type Can = NonNullable<typeof can>;
	const does = (key: string, label: string, run: (can: Can, ctx: Parameters<Can["viewed"]>[1]) => Promise<unknown>) =>
		can && (
			<Button
				hierarchy="tertiary"
				disabled={action.pending}
				data-night-do={key}
				onClick={() => void action.run((ctx) => run(can, ctx)).then((done) => done.kind === "done" && changed?.())}
			>
				{label}
			</Button>
		);
	return (
		<>
			<div className={styles.row}>
				{open && (
					<Button hierarchy="secondary" data-night-do="open" onClick={open}>
						{t("open")}
					</Button>
				)}
				{state === "running"
					? does("stop", t("stop"), (can, ctx) => can.stop({ id }, ctx))
					: does("run", t(state === "queued" ? "now" : state === "done" ? "again" : "retry"), (can, ctx) =>
							can.run({ id }, ctx),
						)}
				{can && edit && state !== "running" && (
					<Button hierarchy="tertiary" data-night-do="edit" onClick={edit}>
						{t("edit")}
					</Button>
				)}
				{does("archive", t(archived ? "unarchive" : "archive"), (can, ctx) =>
					can.setArchived({ id, archived: !archived }, ctx),
				)}
				{can && (
					<Button
						hierarchy="tertiary"
						semantic="negative"
						disabled={action.pending}
						data-night-do="delete"
						onBlur={() => setSure(false)}
						onClick={() => {
							if (!sure) setSure(true);
							else
								void action
									.run((ctx) => can.remove({ id }, ctx))
									.then((done) => {
										if (done.kind !== "done") return;
										if (deleted) deleted();
										else changed?.();
									});
						}}
					>
						{t(sure ? "sure" : "remove")}
					</Button>
				)}
			</div>
			<ErrorLine text={action.error} />
		</>
	);
}

/** An image of the inbox by its id, shown from the page's own memory. */
function Picture({ held, id, alt }: { held: ItemsAccess; id: string; alt: string }) {
	const { t } = useMessages(messages);
	const [url, setUrl] = useState<string>();
	const [failed, setFailed] = useState(false);
	const { plain } = held;
	useEffect(() => {
		let made: string | undefined;
		let gone = false;
		setFailed(false);
		plain.image({ id }, CTX).then(
			({ mimeType, data }) => {
				if (gone) return;
				made = URL.createObjectURL(new Blob([data as BlobPart], { type: mimeType }));
				setUrl(made);
			},
			() => {
				if (!gone) setFailed(true);
			},
		);
		return () => {
			gone = true;
			if (made) URL.revokeObjectURL(made);
		};
	}, [plain, id]);
	return url ? (
		<a href={url} target="_blank" rel="noreferrer">
			<img className={styles.picture} src={url} alt={alt} data-night-image="" />
		</a>
	) : (
		<span className={styles.muted}>{failed ? alt || t("image") : alt || t("loadingImage")}</span>
	);
}

/** A report's own images, by the address its text gives them, as a path only this page reads. */
const PLACE = "/~night-shift/";
const Pictures = createContext<ItemsAccess | undefined>(undefined);
function ReportImage(props: MarkdownImageProps) {
	const held = use(Pictures);
	const { src, alt } = props;
	const Usual = markdownComponents.image;
	return held && src.startsWith(PLACE) ? (
		<Picture held={held} id={src.slice(PLACE.length)} alt={alt} />
	) : (
		<Usual {...props} />
	);
}
const COMPONENTS = { image: ReportImage };

function Report({ session, held, id, back }: { session: SessionId; held: ItemsAccess; id: string; back: () => void }) {
	const { t } = useMessages(messages);
	const [full, setFull] = useState<Full>();
	const [error, setError] = useState<string>();
	const [form, setForm] = useState(false);
	const [reload, setReload] = useState(0);
	const item = held.data.items.find((one) => one.id === id) ?? full?.item;
	const { plain } = held;
	const edit = held.can.edit;
	const { overlap: markRead } = useAction(edit);
	// Read again when it changed (or after local archive/unarchive/edit on an archived item).
	const version =
		item &&
		JSON.stringify([
			item.state,
			item.ended,
			item.title,
			item.about,
			item.images,
			item.archived,
			item.ping,
			item.model,
			item.remembered,
		]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `version` and `reload` say when to read again.
	useEffect(() => {
		let gone = false;
		plain.full({ id }, CTX).then(
			(found) => {
				if (gone) return;
				setFull(found);
				setError(undefined);
			},
			(failure: unknown) => {
				if (!gone) setError(failure instanceof Error ? failure.message : String(failure));
			},
		);
		return () => {
			gone = true;
		};
	}, [plain, id, version, reload]);
	const opened = item !== undefined && item.ended !== null && !item.read;
	useEffect(() => {
		if (edit && opened) void markRead((ctx) => edit.read({ id }, ctx));
	}, [edit, markRead, opened, id]);
	const shown = full?.shown;
	const place = useMemo((): UrlTransform => {
		const where = new Map(shown?.map((image) => [image.path, image.id]));
		return (url, kind, usual) => {
			const image = kind === "image" ? where.get(url) : undefined;
			return image === undefined ? usual : PLACE + image;
		};
	}, [shown]);
	const refresh = () => setReload((n) => n + 1);
	return (
		<div className={styles.pane} data-night-report={item?.title ?? ""}>
			<div className={styles.row}>
				<Button hierarchy="tertiary" data-night-back="" onClick={back}>
					{t("back")}
				</Button>
			</div>
			<ErrorLine text={error} />
			{item && form && (
				<Editor
					session={session}
					held={held}
					item={item}
					close={() => setForm(false)}
					saved={() => {
						setForm(false);
						refresh();
					}}
				/>
			)}
			{item && !form && (
				<section className={styles.item}>
					<strong>{item.title}</strong>
					<Marks item={item} />
					{item.urgent !== null && <span className={styles.urgent}>{t("urgent", item.urgent)}</span>}
					{item.error && <ErrorLine text={item.error} />}
					<Actions held={held} item={item} edit={() => setForm(true)} changed={refresh} deleted={back} />
				</section>
			)}
			{full && (
				<Pictures value={held}>
					{full.report && (
						<>
							{full.item.state === "done" && <Discuss session={session} item={full.item} />}
							{full.item.summary && <p>{full.item.summary}</p>}
							<div className={styles.report} data-night-markdown="">
								<Markdown text={full.report} components={COMPONENTS} urlTransform={place} />
							</div>
						</>
					)}
					<details open={!full.report}>
						<summary>{t("task")}</summary>
						<p className={styles.prompt}>{full.prompt}</p>
						<div className={styles.row}>
							{full.images.map((image) => (
								<Picture key={image} held={held} id={image} alt={t("image")} />
							))}
						</div>
					</details>
					{/* Last: it goes by itself, and must move nothing a person is about to press. */}
					{item?.state === "done" && !item.remembered && <p className={styles.muted}>{t("notYet")}</p>}
				</Pictures>
			)}
		</div>
	);
}

/** A message to the main chat, as the person, that names the report. */
function Discuss({ session, item }: { session: SessionId; item: Item }) {
	const { t } = useMessages(messages);
	const main = useMainConversation(session);
	const conversation = main.kind === "ready" ? main.main : ROOT_MAIN;
	const feed = useHeld(AgentConversation, { session, conversation }, []);
	const action = useAction(feed.kind === "ready" ? feed.held : undefined);
	const key = useId();
	const [open, setOpen] = useState(false);
	const [text, setText] = useState("");
	const [sent, setSent] = useState(false);
	const send = feed.kind === "ready" ? feed.held.can.send : undefined;
	if (!send) return null;
	if (!open)
		return (
			<div className={styles.row}>
				<Button
					hierarchy="secondary"
					data-night-discuss=""
					onClick={() => {
						setOpen(true);
						setSent(false);
					}}
				>
					{t("discuss")}
				</Button>
				{sent && <span className={styles.muted}>{t("sent")}</span>}
			</div>
		);
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (!text.trim()) return;
		const said = `${t("discussing", item.title, item.id)}\n\n${text.trim()}`;
		void action
			.run((ctx) => send.submit({ parts: [said], whenBusy: "steer", requestId: uuidv7() }, ctx))
			.then((done) => {
				if (done.kind !== "done") return;
				setOpen(false);
				setText("");
				setSent(true);
			});
	};
	return (
		<form className={styles.item} data-night-discussion="" onSubmit={submit}>
			<label htmlFor={key}>
				{t("about")}
				<TextArea id={key} name="message" rows={3} autoFocus required value={text} onValueChange={setText} />
			</label>
			<ErrorLine text={action.error} />
			<div className={styles.row}>
				<Button type="submit" hierarchy="primary" pending={action.pending} data-night-send="">
					{t("send")}
				</Button>
				<Button hierarchy="tertiary" onClick={() => setOpen(false)}>
					{t("cancel")}
				</Button>
			</div>
		</form>
	);
}

const TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
/** `file` in base64. */
const encoded = (file: File) =>
	new Promise<string>((done, fail) => {
		const reader = new FileReader();
		reader.onload = () => done(String(reader.result).replace(/^[^,]*,/, ""));
		reader.onerror = () => fail(reader.error);
		reader.readAsDataURL(file);
	});

type EditorProps = { session: SessionId; held: ItemsAccess; item?: Item; close: () => void; saved?: () => void };
/** An item to change is read whole first: the list holds the start of its prompt. */
function Editor(props: EditorProps) {
	const { t } = useMessages(messages);
	const { item, held, close } = props;
	const [loaded, setLoaded] = useState<{ id: string; full: Full }>();
	const [error, setError] = useState<string>();
	const { plain } = held;
	const id = item?.id;
	useEffect(() => {
		if (id === undefined) return;
		let gone = false;
		setError(undefined);
		plain.full({ id }, CTX).then(
			(full) => {
				if (!gone) setLoaded({ id, full });
			},
			(failure: unknown) => {
				if (!gone) setError(failure instanceof Error ? failure.message : String(failure));
			},
		);
		return () => {
			gone = true;
		};
	}, [plain, id]);
	if (item && error !== undefined) {
		return (
			<div className={styles.item} data-night-form-error="">
				<ErrorLine text={error} />
				<div className={styles.row}>
					<Button hierarchy="tertiary" onClick={close}>
						{t("cancel")}
					</Button>
				</div>
			</div>
		);
	}
	const full = id !== undefined && loaded?.id === id ? loaded.full : undefined;
	return item && !full ? <p>{t("loading")}</p> : <Fields {...props} full={full} />;
}

function Fields({ session, held, item, full, close, saved }: EditorProps & { full: Full | undefined }) {
	const { t } = useMessages(messages);
	const action = useAction(held);
	const key = useId();
	const catalog = useSessionModels(session, "own");
	const offered = catalog.kind === "ready" ? catalog.rows : undefined;
	const [title, setTitle] = useState(item?.title ?? "");
	const [prompt, setPrompt] = useState(full?.prompt ?? "");
	const [images, setImages] = useState<string[]>(full?.images ?? []);
	const [files, setFiles] = useState<{ id: string; file: File; url: string }[]>([]);
	const [model, setModel] = useState<ModelChoiceOrNull>(item?.model ?? null);
	const [ping, setPing] = useState(item?.ping ?? false);
	const [refused, setRefused] = useState(false);
	const urls = useRef<Set<string>>(new Set());
	useEffect(
		() => () => {
			for (const url of urls.current) URL.revokeObjectURL(url);
			urls.current.clear();
		},
		[],
	);
	const dropUrl = (url: string) => {
		if (urls.current.delete(url)) URL.revokeObjectURL(url);
	};
	const take = (given: Iterable<File>) => {
		const all = [...given];
		const good = all.filter((file) => TYPES.includes(file.type));
		setRefused(good.length < all.length);
		const added = good.map((file) => {
			const url = URL.createObjectURL(file);
			urls.current.add(url);
			return { id: uuidv7(), file, url };
		});
		setFiles((now) => [...now, ...added]);
	};
	const paste = (event: ClipboardEvent) => {
		if (action.pending || event.clipboardData.files.length === 0) return;
		event.preventDefault();
		take(event.clipboardData.files);
	};
	const empty = !prompt.trim() && images.length + files.length === 0;
	const save = (run: boolean) => {
		if (empty) return;
		void action
			.run(async (ctx) => {
				const can = held.can.edit;
				if (!can) throw new Error(t("denied"));
				for (const { id, file, url } of files) {
					const data = await encoded(file);
					for (let at = 0, start = 0; start === 0 || start < data.length; at++, start += PIECE)
						await can.putImage(
							{
								id,
								at,
								mimeType: file.type,
								data: data.slice(start, start + PIECE),
								last: start + PIECE >= data.length,
							},
							ctx,
						);
					// There now: a try after a failure doesn't send it again.
					dropUrl(url);
					setImages((now) => [...now, id]);
					setFiles((now) => now.filter((each) => each.id !== id));
				}
				const said = { title, prompt, images: [...images, ...files.map((each) => each.id)], model, ping };
				if (item) await can.change({ id: item.id, ...said }, ctx);
				else await can.add({ ...said, run, zone: Intl.DateTimeFormat().resolvedOptions().timeZone }, ctx);
				if (item && run) await can.run({ id: item.id }, ctx);
			})
			.then((done) => {
				if (done.kind !== "done") return;
				if (saved) saved();
				else close();
			});
	};
	return (
		<form
			className={styles.item}
			data-night-form=""
			onPaste={paste}
			onSubmit={(event) => {
				event.preventDefault();
				save(false);
			}}
		>
			<label htmlFor={`${key}-title`}>
				{t("name")}
				<Input id={`${key}-title`} name="title" value={title} onValueChange={setTitle} />
			</label>
			<label htmlFor={`${key}-prompt`}>
				{t("prompt")}
				<TextArea id={`${key}-prompt`} name="prompt" rows={5} value={prompt} onValueChange={setPrompt} />
			</label>
			<label>
				{t("images")}
				<input
					name="images"
					type="file"
					multiple
					disabled={action.pending}
					accept={TYPES.join(",")}
					onChange={(event) => {
						take(event.target.files ?? []);
						event.target.value = "";
					}}
				/>
			</label>
			{refused && <ErrorLine text={t("notImage")} />}
			<div className={styles.row}>
				{images.map((id) => (
					<Thumb
						key={id}
						disabled={action.pending}
						remove={() => setImages((now) => now.filter((each) => each !== id))}
					>
						<Picture held={held} id={id} alt={t("image")} />
					</Thumb>
				))}
				{files.map(({ id, url, file }) => (
					<Thumb
						key={id}
						disabled={action.pending}
						remove={() => {
							dropUrl(url);
							setFiles((now) => now.filter((each) => each.id !== id));
						}}
					>
						<img className={styles.picture} src={url} alt={file.name} />
					</Thumb>
				))}
			</div>
			<label className={styles.check}>
				<input
					name="own"
					type="checkbox"
					disabled={action.pending}
					checked={model !== null}
					onChange={(event) => setModel(event.target.checked ? firstOffered(offered) : null)}
				/>
				{t("own")}
			</label>
			{model !== null && <ModelPicker models={offered} value={model} onChange={setModel} />}
			<label className={styles.check}>
				<input
					name="ping"
					type="checkbox"
					disabled={action.pending}
					checked={ping}
					onChange={(event) => setPing(event.target.checked)}
				/>
				{t("ping")}
			</label>
			<ErrorLine text={action.error} />
			<div className={styles.row}>
				<Button type="submit" hierarchy="primary" pending={action.pending} disabled={empty} data-night-save="">
					{t(item ? "save" : "queue")}
				</Button>
				<Button
					hierarchy="secondary"
					disabled={empty || action.pending}
					data-night-save-run=""
					onClick={() => save(true)}
				>
					{t("now")}
				</Button>
				<Button hierarchy="tertiary" onClick={close}>
					{t("cancel")}
				</Button>
			</div>
		</form>
	);
}

function Thumb({ remove, disabled, children }: { remove: () => void; disabled?: boolean; children: React.ReactNode }) {
	const { t } = useMessages(messages);
	return (
		<span className={styles.thumb}>
			{children}
			<Button hierarchy="tertiary" disabled={disabled} onClick={remove}>
				{t("dropImage")}
			</Button>
		</span>
	);
}

function Timing({ held, close }: { held: ListAccess; close: () => void }) {
	const { t } = useMessages(messages);
	const action = useAction(held);
	const { shift } = held.data;
	const [on, setOn] = useState(shift.on);
	const [every, setEvery] = useState<Unit>(shift.schedule.every);
	const [n, setN] = useState(String(shift.schedule.n));
	const [time, setTime] = useState(shift.schedule.time);
	const [from, setFrom] = useState(shift.schedule.from);
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const save = (event: FormEvent) => {
		event.preventDefault();
		const schedule: Schedule = { every, n: Number(n), time, from };
		void action
			.run((ctx) => {
				const can = held.can.edit;
				if (!can) throw new Error(t("denied"));
				return can.setShift({ on, schedule, zone }, ctx);
			})
			.then((done) => {
				if (done.kind === "done") close();
			});
	};
	return (
		<form className={styles.item} data-night-timing="" onSubmit={save}>
			<label className={styles.check}>
				<input name="on" type="checkbox" checked={on} onChange={(event) => setOn(event.target.checked)} />
				{t("on")}
			</label>
			<label>
				{t("repeats")}
				<select name="every" value={every} onChange={(event) => setEvery(event.target.value as Unit)}>
					{UNITS.map((unit) => (
						<option key={unit} value={unit}>
							{t(unit)}
						</option>
					))}
				</select>
			</label>
			<label>
				{t("every")}
				<input name="n" type="number" required min={1} value={n} onChange={(e) => setN(e.target.value)} />
			</label>
			<label>
				{t("time")}
				<input name="time" type="time" required value={time} onChange={(e) => setTime(e.target.value)} />
			</label>
			<label>
				{t("from")}
				<input name="from" type="date" required value={from} onChange={(e) => setFrom(e.target.value)} />
			</label>
			<span className={styles.muted}>{t("zone", zone)}</span>
			<ErrorLine text={action.error} />
			<div className={styles.row}>
				<Button type="submit" hierarchy="primary" pending={action.pending} data-night-timing-save="">
					{t("save")}
				</Button>
				<Button hierarchy="tertiary" onClick={close}>
					{t("cancel")}
				</Button>
			</div>
		</form>
	);
}
