// Inline transcript indicator for zoom hints injected on a turn (Option A: Elanor Disclosure Rail).
// Arrives expanded on a fresh turn with a hairline countdown rail, pauses on hover/focus, smoothly collapses into a
// single quiet line, and lets the user toggle or click any summary row to peek the original message via `Memory.zoom`.

import { checkValue, type SessionId } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	ExpandMoreIcon,
	HistoryIcon,
	useAction,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import type { EntryRendererProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useEffectEvent, useId, useMemo, useRef, useState } from "react";
import { type Detail, HintsData, type Line, Memory, type Part } from "./contract.ts";
import { type HintRole, parseHintLine } from "./hints.ts";
import styles from "./hints-row.module.css";
import { messages } from "./messages.ts";

/** How long freshly arrived zoom hints stay expanded before auto-collapsing. */
export const AUTO_COLLAPSE_MS = 7_000;
/** Minimum grace period remaining after the pointer/focus leaves an expanded fresh hints block. */
const LEAVE_GRACE_MS = 1_800;

const NO_READ = [] as const;
const MAX_SETTLED = 500;
/** Entries whose initial fresh auto-collapse has finished or been dismissed by the user in this page session. */
const settledEntries = new Set<string>();

function markSettled(key: string): void {
	if (settledEntries.has(key)) return;
	if (settledEntries.size >= MAX_SETTLED) {
		const oldest = settledEntries.values().next().value;
		if (oldest !== undefined) settledEntries.delete(oldest);
	}
	settledEntries.add(key);
}

function roleMessageKey(role: HintRole) {
	switch (role) {
		case "user":
			return "roleUser" as const;
		case "assistant":
			return "roleAssistant" as const;
		case "tool":
			return "roleTool" as const;
		case "work":
			return "roleWork" as const;
		case "agent":
			return "roleAgent" as const;
		case "plugin":
			return "rolePlugin" as const;
	}
}

function lineKey(part: Part): string {
	return `${part.id}+${part.n}`;
}

function formatTime(epoch: number): string {
	try {
		return new Date(epoch).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
	} catch {
		return "";
	}
}

/** Transcript entry renderer for `HintsEntry` (`vikash.uniichat.hints`). */
export function HintsRow({ entry, committed, session, conversation }: EntryRendererProps<HintsData>) {
	const data = checkValue(HintsData, entry.data) === undefined ? (entry.data as HintsData) : undefined;
	if (!data || data.lines.length === 0) return null;
	const entryKey = committed ? `${session}:${conversation}:${committed.id}` : undefined;
	return <HintsDisclosure key={entryKey} session={session} lines={data.lines} at={data.at} entryKey={entryKey} />;
}

function HintsDisclosure({
	session,
	lines,
	at,
	entryKey,
}: {
	readonly session: SessionId;
	readonly lines: readonly Line[];
	readonly at: number;
	readonly entryKey: string | undefined;
}) {
	const { t } = useMessages(messages);
	const panelId = useId();
	const parsed = useMemo(() => lines.map((line) => ({ line, ...parseHintLine(line.text) })), [lines]);

	const initialRemaining = useRef<number | null>(null);
	if (initialRemaining.current === null) {
		if (entryKey && settledEntries.has(entryKey)) {
			initialRemaining.current = 0;
		} else {
			const age = Date.now() - at;
			initialRemaining.current =
				age >= AUTO_COLLAPSE_MS ? 0 : Math.min(AUTO_COLLAPSE_MS, Math.max(0, AUTO_COLLAPSE_MS - Math.max(0, age)));
		}
	}

	const startsFresh = initialRemaining.current > 0;
	const [open, setOpen] = useState(startsFresh);
	const [fresh, setFresh] = useState(startsFresh);
	const [countdownActive, setCountdownActive] = useState(startsFresh);
	const [paused, setPaused] = useState(false);
	const [seconds, setSeconds] = useState(() => Math.ceil((initialRemaining.current ?? 0) / 1000));
	const [peekKey, setPeekKey] = useState<string | null>(null);
	const [originals, setOriginals] = useState<Record<string, Detail>>({});
	const [peekErrors, setPeekErrors] = useState<Record<string, string>>({});

	// Hold Memory (with no state subscriptions) only while expanded so clicking any hint zooms immediately in the
	// click handler without a useEffect round-trip or StrictMode double-fire.
	const memoryHold = useHeld(Memory, open ? { session } : undefined, NO_READ);
	const memoryRead = memoryHold.kind === "ready" ? memoryHold.held.can.read : undefined;
	const zoomAction = useAction(memoryRead);
	const pendingPartRef = useRef<Part | null>(null);

	const rootRef = useRef<HTMLDivElement>(null);
	const remainingRef = useRef(initialRemaining.current);
	const hoveredRef = useRef(false);
	const focusedRef = useRef(false);

	const fetchOriginal = useEffectEvent(async (part: Part) => {
		if (!memoryRead) return;
		const key = lineKey(part);
		const result = await zoomAction.overlap((ctx) => memoryRead.zoom({ id: part.id, n: part.n }, ctx));
		if (result.kind === "done") {
			setOriginals((prev) => ({ ...prev, [key]: result.value }));
			setPeekErrors((prev) => {
				if (!(key in prev)) return prev;
				const { [key]: _, ...rest } = prev;
				return rest;
			});
		} else if (result.kind === "failed") {
			setPeekErrors((prev) => ({ ...prev, [key]: result.error }));
		}
	});

	// If a user clicked a hint while the Memory hold was still loading, run the pending zoom once ready.
	useEffect(() => {
		const part = pendingPartRef.current;
		if (!part || !memoryRead) return;
		pendingPartRef.current = null;
		void fetchOriginal(part);
	}, [memoryRead]);

	const syncPause = useEffectEvent(() => {
		if (!countdownActive || !open) return;
		const shouldPause = hoveredRef.current || focusedRef.current;
		setPaused((was) => {
			if (was && !shouldPause && remainingRef.current < LEAVE_GRACE_MS) {
				remainingRef.current = LEAVE_GRACE_MS;
				const graceSecs = Math.ceil(LEAVE_GRACE_MS / 1000);
				setSeconds((prev) => (prev === graceSecs ? prev : graceSecs));
				rootRef.current?.style.setProperty("--progress", (LEAVE_GRACE_MS / AUTO_COLLAPSE_MS).toFixed(4));
			}
			return shouldPause;
		});
	});

	useEffect(() => {
		const el = rootRef.current;
		if (!el || !countdownActive || !open) return;
		const onEnter = () => {
			hoveredRef.current = true;
			syncPause();
		};
		const onLeave = () => {
			hoveredRef.current = false;
			syncPause();
		};
		const onFocusIn = () => {
			focusedRef.current = true;
			syncPause();
		};
		const onFocusOut = (event: FocusEvent) => {
			if (!el.contains(event.relatedTarget as Node | null)) {
				focusedRef.current = false;
				syncPause();
			}
		};
		el.addEventListener("mouseenter", onEnter);
		el.addEventListener("mouseleave", onLeave);
		el.addEventListener("focusin", onFocusIn);
		el.addEventListener("focusout", onFocusOut);
		if (el.matches(":hover")) hoveredRef.current = true;
		if (el.contains(document.activeElement)) focusedRef.current = true;
		if (hoveredRef.current || focusedRef.current) syncPause();
		return () => {
			el.removeEventListener("mouseenter", onEnter);
			el.removeEventListener("mouseleave", onLeave);
			el.removeEventListener("focusin", onFocusIn);
			el.removeEventListener("focusout", onFocusOut);
			hoveredRef.current = false;
			focusedRef.current = false;
		};
	}, [countdownActive, open]);

	useEffect(() => {
		const el = rootRef.current;
		if (!countdownActive || !open) {
			el?.style.setProperty("--progress", "0");
			return;
		}
		el?.style.setProperty("--progress", Math.max(0, remainingRef.current / AUTO_COLLAPSE_MS).toFixed(4));
		if (paused) return;
		let raf = 0;
		let last = performance.now();
		const step = (now: number) => {
			const dt = Math.min(250, Math.max(0, now - last));
			last = now;
			const next = remainingRef.current - dt;
			if (next <= 0) {
				remainingRef.current = 0;
				if (entryKey) markSettled(entryKey);
				rootRef.current?.style.setProperty("--progress", "0");
				setCountdownActive(false);
				setPaused(false);
				setOpen(false);
				setFresh(false);
				setPeekKey(null);
				return;
			}
			remainingRef.current = next;
			rootRef.current?.style.setProperty("--progress", (next / AUTO_COLLAPSE_MS).toFixed(4));
			const nextSecs = Math.ceil(next / 1000);
			setSeconds((prev) => (prev === nextSecs ? prev : nextSecs));
			raf = requestAnimationFrame(step);
		};
		raf = requestAnimationFrame(step);
		return () => cancelAnimationFrame(raf);
	}, [countdownActive, open, paused, entryKey]);

	const cancelAutoCollapse = () => {
		if (entryKey) markSettled(entryKey);
		remainingRef.current = 0;
		setCountdownActive(false);
		setPaused(false);
	};

	const handleToggle = () => {
		const nextOpen = !open;
		cancelAutoCollapse();
		setOpen(nextOpen);
		if (!nextOpen) {
			setFresh(false);
			setPeekKey(null);
		}
	};

	const handlePeekToggle = (part: Part) => {
		const key = lineKey(part);
		const opening = peekKey !== key;
		if (opening) cancelAutoCollapse();
		setPeekKey(opening ? key : null);
		if (!opening) {
			pendingPartRef.current = null;
			return;
		}
		if (originals[key]) return;
		setPeekErrors((prev) => {
			if (!(key in prev)) return prev;
			const { [key]: _, ...rest } = prev;
			return rest;
		});
		if (memoryRead) {
			pendingPartRef.current = null;
			void fetchOriginal(part);
		} else {
			pendingPartRef.current = part;
		}
	};

	const showCountdown = countdownActive && open;
	const previewText = parsed[0]?.summary ?? "";

	return (
		<div
			ref={rootRef}
			className={startsFresh ? `${styles.root} ${styles.arriving}` : styles.root}
			data-unii-hint-row=""
			data-open={String(open)}
			data-fresh={String(fresh)}
			data-countdown={String(showCountdown)}
			data-paused={String(showCountdown && paused)}
		>
			<button
				type="button"
				className={styles.trigger}
				aria-expanded={open}
				aria-controls={panelId}
				data-unii-hint-trigger=""
				onClick={handleToggle}
			>
				<span className={styles.icon} aria-hidden="true">
					<HistoryIcon />
				</span>
				<span className={styles.title}>{t("recalled", parsed.length)}</span>
				{previewText && (
					<span className={styles.preview} aria-hidden={open}>
						· {previewText}
					</span>
				)}
				<span className={styles.end}>
					{showCountdown &&
						(paused ? (
							<span className={styles.paused} data-unii-hint-paused="">
								{t("hintsPaused")}
							</span>
						) : (
							<span className={styles.countdown} data-unii-hint-countdown="">
								{t("hintsCountdown", seconds)}
							</span>
						))}
					<span className={styles.chevron} aria-hidden="true">
						<ExpandMoreIcon />
					</span>
				</span>
			</button>

			<div id={panelId} className={styles.collapse} data-open={String(open)} aria-hidden={!open}>
				<div className={styles.collapseInner}>
					<div className={styles.body}>
						<div className={styles.railProgress} aria-hidden="true" />
						{parsed.map(({ line, role, summary }) => {
							const key = lineKey(line);
							const peeking = peekKey === key;
							return (
								<div key={key} className={styles.item}>
									<button
										type="button"
										className={styles.itemTrigger}
										aria-expanded={peeking}
										tabIndex={open ? 0 : -1}
										data-unii-hint-item={line.id}
										onClick={() => handlePeekToggle(line)}
									>
										{role && (
											<span
												className={
													role === "user" ? `${styles.roleTag} ${styles.roleUser}` : styles.roleTag
												}
												data-unii-hint-role={role}
											>
												{t(roleMessageKey(role))}
											</span>
										)}
										<span className={styles.summary}>{summary}</span>
										<span className={styles.refTag}>#{line.id}</span>
									</button>
									{peeking && (
										<HintPeek part={line} cached={originals[key]} error={peekErrors[key]} hold={memoryHold} />
									)}
								</div>
							);
						})}
					</div>
				</div>
			</div>
		</div>
	);
}

function HintPeek({
	part,
	cached,
	error,
	hold,
}: {
	readonly part: Part;
	readonly cached: Detail | undefined;
	readonly error: string | undefined;
	readonly hold: ReturnType<typeof useHeld<typeof Memory, typeof NO_READ>>;
}) {
	const { t } = useMessages(messages);
	const read = hold.kind === "ready" ? hold.held.can.read : undefined;
	const original = cached?.original;
	return (
		<div className={styles.peekBox} data-unii-hint-peek={part.id}>
			<div className={styles.peekMeta}>
				<span>{t("originalMessage", part.id)}</span>
				{original?.time ? <span>{formatTime(original.time)}</span> : null}
			</div>
			{original ? (
				<>
					<pre className={styles.peekText} data-unii-hint-original="">
						{original.text}
					</pre>
					{original.images > 0 && <div className={styles.peekImages}>{t("images", original.images)}</div>}
				</>
			) : cached && cached.lines.length > 0 ? (
				<pre className={styles.peekText} data-unii-hint-original="">
					{cached.lines.map((l) => `${l.id}+${l.n}|${l.text}`).join("\n")}
				</pre>
			) : error ? (
				<ErrorLine text={error} />
			) : hold.kind === "failed" ? (
				<ErrorLine text={hold.error} />
			) : hold.kind === "unavailable" ? (
				<p className={styles.peekMuted}>{hold.why ?? t("originalUnavailable")}</p>
			) : hold.kind === "ready" && !read ? (
				<p className={styles.peekMuted}>{t("originalUnavailable")}</p>
			) : (
				<p className={styles.peekMuted}>{t("originalLoading")}</p>
			)}
		</div>
	);
}
