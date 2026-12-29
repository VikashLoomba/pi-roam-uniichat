// The inboxes on the server: the page's and the agent's way to them, each item's session's way to its task, and the
// clock that starts what is due and brings the reports back, while Roam runs.
// roam-test: keeps no state
import {
	type Admission,
	type Admit,
	allow,
	constant,
	contribute,
	defineFacet,
	deny,
	invalid,
	type PiRoamPrincipal,
	reportError,
	type SessionId,
} from "@earendil-works/pi-roam/v1";
import {
	callerOfPrincipal,
	givesTo,
	PersonsRemoved,
	ServerRuntime,
	WorkspaceKindOf,
} from "@earendil-works/pi-roam/v1/server";
import { CheckSchedule } from "@earendil-works/pi-roam/v1/server/providers";
import { SessionRemoved } from "@earendil-works/pi-roam/v1/server/sessions";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { Recall } from "../uniichat/contract.ts";
import { Inbox, Job, Past } from "./contract.ts";
import { nightPlugin as plugin } from "./plugin.ts";
import { read } from "./report.ts";
import { archive, attend, chatOf, putAway } from "./run.ts";
import { ALL, NEVER, Store, serveStore, untouched } from "./store.ts";

/** The clock looks at least this often: a timer can't be trusted over the computer's sleep or a changed clock. */
const LOOK = 30_000;

const READ = allow({});
const EDIT = allow({ granted: ["edit"] });
const NOT_HERE: Admission<never> = deny("night shift: no session of yours there");
const NOT_SERVER = deny("night shift: only the server's own code may use this");

/** Whoever is in the session sees its inbox; its Editors, its own agent (while Editor) and other plugins' server code change it. */
const admit: Admit<typeof Inbox, PiRoamPrincipal> = ({ session }, principal, self) => {
	const caller = callerOfPrincipal(principal);
	const kind = self.get(WorkspaceKindOf, { workspace: session }).kind;
	return self.derive([kind, givesTo(self, session, caller)], ([of, answers]) => {
		if (of !== SessionWorkspace.name) return NOT_HERE;
		if (caller.kind === "server") return EDIT;
		if (!Object.hasOwn(answers, session)) return NOT_HERE;
		if (caller.kind === "agent" && caller.session !== session) return NOT_HERE;
		return answers[session]!.ticks.includes("rename") ? EDIT : READ;
	});
};
/** A session's own worker alone. */
const admitJob: Admit<typeof Job, PiRoamPrincipal> = ({ session }, principal, self) => {
	const caller = callerOfPrincipal(principal);
	const kind = self.get(WorkspaceKindOf, { workspace: session }).kind;
	return self.derive([kind], ([of]) =>
		of === SessionWorkspace.name && caller.kind === "agent" && caller.session === session ? READ : NOT_HERE,
	);
};

export default defineFacet((host, self) => {
	serveStore(host);
	self.contribute(SessionRemoved, async (session, ctx) => {
		const store = await ctx.get(Store, {});
		// If a running item's own work session was removed, stop that item immediately.
		const job = await store.ofWork({ work: session }, ctx);
		if (job?.state === "running") {
			await store.end(
				{
					id: job.id,
					attempt: job.attempt,
					end: { state: "stopped", error: "Its session was archived or removed" },
				},
				ctx,
			);
			await store.closed({ id: job.id, attempt: job.attempt }, ctx);
		}
		for (const work of await store.unclosedWorks({ session }, ctx)) await archive(work as SessionId, ctx);
		await store.forget({ session }, ctx);
	});
	contribute(host, plugin.id("forget"), (self) => {
		const store = self.get(Store, {});
		self.contribute(PersonsRemoved, async (persons, ctx) => {
			await store.forgetPersons({ persons: [...persons] }, ctx);
		});
	});

	host.serve(
		Inbox,
		({ session }, principal, _admitted, self) => {
			const store = self.get(Store, {});
			const runtime = self.registry(ServerRuntime);
			const items = self.liveQuery(store.items.active, { session }, { first: ALL });
			const shift = self.liveQuery(store.shifts.ofSession, { session }, { first: 1 });
			const caller = callerOfPrincipal(principal);
			const by = caller.kind === "person" ? caller.person : undefined;
			const used = async (zone: string | undefined, ctx: Parameters<typeof store.used>[1]) => {
				if (by !== undefined) await store.used({ session, by, ...(zone === undefined ? {} : { zone }) }, ctx);
			};
			const on = async (ctx: Parameters<typeof store.used>[1]) => {
				if ((await chatOf(runtime.value.host, session, ctx)) === undefined)
					throw invalid("args", "UniiChat's memory is off in this chat. Turn it on to use the Night Shift.");
			};
			const closeWork = async (
				id: string,
				run: { closed: boolean; work: string; attempt: number },
				ctx: Parameters<typeof store.used>[1],
			) => {
				if (run.closed) return;
				await putAway(runtime.value.host, run.work as SessionId, ctx);
				await store.closed({ id, attempt: run.attempt }, ctx);
			};
			/** Ends what runs of item `id`, if it does, and puts its session away. */
			const end = async (id: string, ctx: Parameters<typeof store.used>[1]) => {
				const item = await store.one({ session, id }, ctx);
				const run = item.state === "running" ? await store.stop({ session, id }, ctx) : item;
				await closeWork(id, run, ctx);
			};
			return {
				items: self.derive([items], ([{ rows }]) => rows),
				shift: self.derive([shift], ([{ rows }]) => rows[0] ?? untouched(Date.now())),
				full: async ({ id }, ctx) => {
					const [item, { prompt, images, report, shown }] = await Promise.all([
						store.item({ session, id }, ctx),
						store.one({ session, id }, ctx),
					]);
					return { item, prompt, images, report, shown };
				},
				image: async ({ id }, ctx) => {
					const { mimeType, data } = await store.image({ session, id }, ctx);
					return { mimeType, data: new Uint8Array(Buffer.from(data, "base64")) };
				},
				archived: ({ before }, ctx) =>
					store.archived({ session, ...(before === undefined ? {} : { before }) }, ctx),
				add: async (draft, ctx) => {
					await on(ctx);
					await used(draft.zone, ctx);
					return store.add({ session, draft }, ctx);
				},
				change: (change, ctx) => store.change({ session, change }, ctx),
				run: async ({ id }, ctx) => {
					await on(ctx);
					await used(undefined, ctx);
					return { started: await store.run({ session, ...(id === undefined ? {} : { id }) }, ctx) };
				},
				stop: async ({ id }, ctx) => {
					const run = await store.stop({ session, id }, ctx);
					await closeWork(id, run, ctx);
					return null;
				},
				remove: async ({ id }, ctx) => {
					await end(id, ctx);
					return store.remove({ session, id }, ctx);
				},
				setArchived: ({ id, archived }, ctx) => store.setArchived({ session, id, archived }, ctx),
				setShift: async (change, ctx) => {
					await used(change.zone, ctx);
					return store.setShift({ session, change }, ctx);
				},
				putImage: (piece, ctx) => store.putImage({ session, piece, allowSvg: false }, ctx),
				viewed: (_args, ctx) => store.viewed({ session }, ctx),
				read: ({ id }, ctx) => store.read({ session, id }, ctx),
				letGo: (_args, ctx) => store.letGo({ session }, ctx),
			};
		},
		{ admit },
	);

	host.serve(
		Job,
		({ session }, _principal, _admitted, self) => {
			const store = self.get(Store, {});
			const runtime = self.registry(ServerRuntime);
			const jobs = self.liveQuery(store.jobs.ofWork, { work: session }, { first: 1 });
			const mine = async (ctx: Parameters<typeof store.ofWork>[1]) => {
				const item = await store.ofWork({ work: session }, ctx);
				if (item?.state !== "running") throw invalid("args", "This item isn't running any more");
				return item;
			};
			return {
				job: self.derive([jobs], ([{ rows }]) => rows[0] ?? null),
				brief: async (_args, ctx) => {
					const item = await mine(ctx);
					const images = await Promise.all(
						item.images.map((id) => store.image({ session: item.session, id }, ctx)),
					);
					const { view, hints } = await runtime.value.host.root(
						async (root) =>
							(await root.get(Recall, { session: item.session })).look({ message: item.prompt }, root),
						ctx,
					);
					return { id: item.id, title: item.title, prompt: item.prompt, images, view, hints };
				},
				sent: async (_args, ctx) => {
					const { id, attempt } = await mine(ctx);
					return store.sent({ id, attempt }, ctx);
				},
				open: async (part, ctx) => {
					const item = await mine(ctx);
					return runtime.value.host.root(
						async (root) => (await root.get(Recall, { session: item.session })).open(part, root),
						ctx,
					);
				},
				putImage: async (piece, ctx) =>
					store.putImage({ session: (await mine(ctx)).session, piece, allowSvg: true }, ctx),
				finish: async (outcome, ctx) => {
					const { id, attempt } = await mine(ctx);
					if (outcome.kind === "stopped") await store.end({ id, attempt, end: { state: "stopped" } }, ctx);
					else if (outcome.kind === "failed")
						await store.end({ id, attempt, end: { state: "failed", error: outcome.error } }, ctx);
					else {
						const { urgent, ...rest } = read(outcome.text);
						const end = { state: "done" as const, ...rest, shown: outcome.images };
						await store.end({ id, attempt, end: urgent === undefined ? end : { ...end, urgent } }, ctx);
					}
					return null;
				},
			};
		},
		{ admit: admitJob },
	);

	host.serve(
		Past,
		({ session }, _principal, _admitted, self) => {
			const store = self.get(Store, {});
			return { bring: ({ items }, ctx) => store.bring({ session, items }, ctx) };
		},
		{ admit: (_params, principal) => constant(principal.kind === "server" ? READ : NOT_SERVER) },
	);

	contribute(host, plugin.id("clock"), (self) => {
		const store = self.get(Store, {});
		const runtime = self.registry(ServerRuntime);
		const first = self.liveQuery(store.wakes.first, {}, { first: 1 });
		const shift = self.liveQuery(store.shiftWakes.first, {}, { first: 1 });
		const schedule = new CheckSchedule();
		const arm = () => {
			const wakeAt = Math.min(first.value.rows[0]?.wakeAt ?? NEVER, shift.value.rows[0]?.wakeAt ?? NEVER);
			schedule.dueIn(wakeAt >= NEVER ? Number.POSITIVE_INFINITY : Math.min(wakeAt - Date.now(), LOOK));
		};
		self.on(first, () => arm());
		self.on(shift, () => arm());
		self.onLive(async (ctx) => {
			// The looks under way, one for each run of an item, and those whose item changed since they began. Not waited
			// for per tick so a slow session never holds up another; drained on abort for clean teardown/hot-swap.
			type InFlight = { wakeAt: number; promise: Promise<void> };
			const looks = new Map<string, InFlight>();
			const changed = new Set<string>();
			arm();
			try {
				await schedule.run(async (ctx) => {
					await store.shiftsDue({ now: Date.now() }, ctx);
					const now = Date.now();
					const again = now + LOOK;
					for (const { item, was } of await store.due({ now, again }, ctx)) {
						const { id, attempt } = item;
						const key = `${id}:${attempt}`;
						const under = looks.get(key);
						if (under) {
							if (was !== under.wakeAt) changed.add(key);
							under.wakeAt = again;
							continue;
						}
						const entry: InFlight = { wakeAt: item.wakeAt, promise: Promise.resolve() };
						entry.promise = attend(runtime.value.host, store, item, ctx)
							.finally(() => looks.delete(key))
							.then(async () => {
								if (changed.delete(key) && !ctx.abortSignal?.aborted) await store.look({ id, attempt }, ctx);
							})
							.catch((error: unknown) => {
								if (!ctx.abortSignal?.aborted) reportError(`night shift: ${id}`, error, ctx);
							});
						looks.set(key, entry);
					}
					arm();
				}, ctx);
			} finally {
				await Promise.allSettled([...looks.values()].map((entry) => entry.promise));
			}
		});
	});
});
