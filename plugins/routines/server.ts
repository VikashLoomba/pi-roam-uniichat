// The routines on the server: the page's and the agent's way to them, and the clock that fires them while Roam runs.
// roam-test: keeps no state
import {
	type Admission,
	type Admit,
	allow,
	type Context,
	contribute,
	defineFacet,
	deny,
	invalid,
	type PiRoamPrincipal,
	reportError,
	type SessionId,
} from "@earendil-works/pi-roam/v1";
import { callerOfPrincipal, givesTo, ServerRuntime, Things, WorkspaceKindOf } from "@earendil-works/pi-roam/v1/server";
import { CheckSchedule } from "@earendil-works/pi-roam/v1/server/providers";
import { SessionRemoved } from "@earendil-works/pi-roam/v1/server/sessions";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { Routines } from "./contract.ts";
import { memoryOn, refused, send } from "./fire.ts";
import { routinesPlugin as plugin } from "./plugin.ts";
import { ALL, type Due, NEVER, Store, serveStore } from "./store.ts";

/** The clock looks at least this often: a timer can't be trusted over the computer's sleep or a changed clock. */
const LOOK = 30_000;

const READ = allow({});
const EDIT = allow({ granted: ["edit"] });
const NOT_HERE: Admission<never> = deny("routines: no session of yours there");

/** Whoever is in the session sees its routines; its Editors (including its own Editor agent) change them. */
const admit: Admit<typeof Routines, PiRoamPrincipal> = ({ session }, principal, self) => {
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

export default defineFacet((host, self) => {
	serveStore(host);
	self.contribute(SessionRemoved, async (session, ctx) => {
		await (await ctx.get(Store, {})).forget({ session }, ctx);
	});

	// Facet-scoped transient coordination between `Routines.letGo` and active in-flight clock fires (empty when idle).
	const inFlight = new Map<SessionId, Set<{ released: boolean }>>();
	const markReleased = (session: SessionId) => {
		for (const run of inFlight.get(session) ?? []) run.released = true;
	};

	host.serve(
		Routines,
		({ session }, _principal, _admitted, self) => {
			const store = self.get(Store, {});
			const runtime = self.registry(ServerRuntime);
			const rows = self.liveQuery(store.routines.ofSession, { session }, { first: ALL });
			const OFF = "UniiChat's memory is off in this chat. Turn it on to use routines.";
			return {
				routines: self.derive([rows], ([{ rows }]) => rows),
				create: async (draft, ctx) => {
					if (!(await memoryOn(runtime.value.host, session, ctx))) throw invalid("args", OFF);
					const created = await store.create({ session, draft }, ctx);
					// A session removed for good while `create` was in flight must not keep an orphaned row.
					const [found] = await runtime.value.host.root(
						async (root) => (await root.get(Things, {})).archivedOf({ workspaces: [session] }, root),
						ctx,
					);
					if (!found) {
						await store.forget({ session }, ctx);
						throw invalid("args", "routines: session no longer exists");
					}
					return created;
				},
				change: (change, ctx) => store.edit({ session, change }, ctx),
				setPaused: ({ id, paused }, ctx) => store.setPaused({ session, id, paused }, ctx),
				remove: ({ id }, ctx) => store.remove({ session, id }, ctx),
				runNow: async ({ id, call }, ctx) => {
					const routine = await store.one({ session, id }, ctx);
					const now = Date.now();
					if (!(await send(runtime.value.host, routine, now, call, ctx))) throw invalid("args", OFF);
					await store.fired({ id, at: now }, ctx);
					return null;
				},
				letGo: (_args, ctx) => {
					markReleased(session);
					return store.letGo({ session }, ctx);
				},
			};
		},
		{ admit },
	);

	contribute(host, plugin.id("clock"), (self) => {
		const store = self.get(Store, {});
		const runtime = self.registry(ServerRuntime);
		const first = self.liveQuery(store.wakes.first, {}, { first: 1 });
		const schedule = new CheckSchedule();
		const arm = (floor?: number) => {
			const wakeAt = first.value.rows[0]?.wakeAt ?? NEVER;
			const target = floor === undefined ? wakeAt : Math.max(wakeAt, floor);
			schedule.dueIn(target >= NEVER ? Number.POSITIVE_INFINITY : Math.min(target - Date.now(), LOOK));
		};
		self.on(first, () => arm());
		const fire = async (routine: Due, ctx: Context) => {
			const { id, session, dueAt } = routine;
			const token = { released: false };
			let active = inFlight.get(session);
			if (!active) {
				active = new Set();
				inFlight.set(session, active);
			}
			active.add(token);
			try {
				for (;;) {
					token.released = false;
					const now = Date.now();
					try {
						if (await send(runtime.value.host, routine, now, undefined, ctx)) {
							await store.fired({ id, at: now, dueAt }, ctx);
							return;
						}
						if (token.released) continue;
						await store.failed({ id, dueAt, now, held: true }, ctx);
						if (token.released) await store.letGo({ session }, ctx);
						return;
					} catch (error) {
						// The clock itself is stopping: the next one takes it up.
						ctx.abortSignal?.throwIfAborted();
						const held = refused(error);
						if (held && token.released) continue;
						if (!held) reportError(`routines: ${id} was not sent and is tried again`, error, ctx);
						await store.failed({ id, dueAt, now: Date.now(), held }, ctx);
						if (held && token.released) await store.letGo({ session }, ctx);
						return;
					}
				}
			} finally {
				active.delete(token);
				if (active.size === 0) inFlight.delete(session);
			}
		};
		self.onLive(async (ctx) => {
			// Being sent, each for one time it was due. Not waited for: a session slow to start holds up no other.
			const sending = new Map<string, Promise<void>>();
			arm();
			try {
				await schedule.run(async (ctx) => {
					const before = first.value;
					const now = Date.now();
					const again = now + LOOK;
					const dueRows = await store.due({ now, again }, ctx);
					for (const routine of dueRows) {
						const key = `${routine.id}:${routine.dueAt}`;
						if (sending.has(key)) continue;
						const task = fire(routine, ctx)
							.catch((error: unknown) => {
								if (!ctx.abortSignal?.aborted) reportError(`routines: ${routine.id}`, error, ctx);
							})
							.finally(() => sending.delete(key));
						sending.set(key, task);
					}
					// Avoid an immediate redundant `store.due()` spin while `first.value` catches up to `again`.
					arm(dueRows.length > 0 && first.value === before ? again : undefined);
				}, ctx);
			} finally {
				await Promise.allSettled(sending.values());
			}
		});
	});
});
