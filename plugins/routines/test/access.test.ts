// Server, RBAC, lifecycle, and manual-run tests for Routines on a shared real `testServer` using only built-in
// `TEST_MODEL_PROVIDER` and `TEST_PLACES` (allow-listed built-ins, zero custom HTTP provider, zero sleeps):
// - Full RBAC matrix (Admin/Editor/Participant/Viewer/Outsider/Server/Own-agent/Other-agent/Non-session)
// - Live role downgrade and revocation on held `Routines` references (Rule 4)
// - Bug A5: session's own agent loses `edit` when downgraded to Viewer/Participant and is denied when set to None
// - Bug A9: memory-off refusals, archived-session `create` guard (does not wake worker), and edit/pause/delete while memory off
// - Mandatory `SessionRemoved` cleanup vs archive preservation (`docs/plugins.md` §7)
// - `runNow` idempotency (`call` deduplication) and schedule preservation (including for one-time routines)
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	arr,
	type Ctx,
	BACKGROUND_CONTEXT as context,
	defineFacet,
	type PiRoamPrincipal,
	plugin,
	type SessionId,
	SessionId as SessionIdSchema,
	sessionOf,
	until,
	uuidv7,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { ModelId, ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, ROOT_MAIN, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner as machineOwner,
	type PagePerson,
	Place,
	person,
	refused,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	type TestServer,
	testModelProvider,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { onlyBuiltIns, UNIICHAT_BUILT_INS } from "../../../test/built-ins.ts";
import { Memory } from "../../uniichat/contract.ts";
import { type Routine, RoutineEntry, Routine as RoutineSchema, Routines } from "../contract.ts";
import { Store } from "../store.ts";

const UNIICHAT = fileURLToPath(new URL("../../uniichat/", import.meta.url));
const ROUTINES = fileURLToPath(new URL("../", import.meta.url));
const FAUX_1 = "faux-1" as ModelId;
const futureDay = () => new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);

/** Reactive test-only reader over `Store.routines.ofSession` so `SessionRemoved` assertions use `until` (zero polling). */
const StoreWatch = plugin("test.routines-watch").local("watch", {
	version: 1,
	params: { session: SessionIdSchema },
	members: { rows: arr(RoutineSchema) },
});
const watchFacet = defineFacet((host) => {
	host.serve(StoreWatch, ({ session }, self) => {
		const store = self.get(Store, {});
		const live = self.liveQuery(store.routines.ofSession, { session }, { first: 50 });
		return { rows: self.derive([live], ([{ rows }]): Routine[] => rows) };
	});
});

let t: TestServer;
let pi: WorkspaceId;
let boss: PagePerson;
let sharedProvider: ProviderId;

before(async () => {
	t = await testServer(
		{
			plugins: [UNIICHAT, ROUTINES, TEST_MODEL_PROVIDER, TEST_PLACES],
			facets: [{ name: "test.routines-watch", facet: watchFacet }],
			leaveOut: onlyBuiltIns(...UNIICHAT_BUILT_INS),
		},
		context,
	);
	boss = await machineOwner(t, context);
	pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	sharedProvider = await testModelProvider(
		t,
		{ workspace: pi, by: boss, name: "Shared Faux", script: ["ok"] },
		context,
	);
});

afterEach(() => {
	assert.deepEqual(t.errors, [], "no unexpected server errors");
});

after(async () => {
	await t?.close(context);
});

async function makeSession(name = "Chat"): Promise<SessionId> {
	return t.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: pi,
				name,
				input: { model: { provider: sharedProvider, model: FAUX_1, thinking: "off" } },
				by: { kind: "person", person: boss.person },
			},
			ctx,
		);
		return sessionOf(made.workspace);
	}, context);
}

async function as<T>(who: PagePerson, fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	const client = await t.client(who, context);
	try {
		return await client.root(fn, context);
	} finally {
		await client.close(context);
	}
}

async function setMemory(session: SessionId, enabled: boolean) {
	await as(boss, async (ctx) => {
		const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
		await mem.setMemory({ enabled, summarizer: null }, ctx);
		await until(mem.status, (s) => s.enabled === enabled, within(`memory=${enabled}`, ctx));
	});
}

describe("Routines RBAC and admission", () => {
	it("grants edit to Admin/Editor/Server, read-only to Participant/Viewer, and denies Outsider and non-session workspaces", async () => {
		const session = await makeSession("RBAC");
		const adminUser = await person(t, { name: "Ad", in: [session], role: "admin" }, context);
		const editorUser = await person(t, { name: "Ed", in: [session], role: "editor" }, context);
		const participantUser = await person(t, { name: "Pa", in: [session], role: "participant" }, context);
		const viewerUser = await person(t, { name: "Vi", in: [session], role: "viewer" }, context);
		const outsider = await person(t, { name: "Out" }, context);
		const plainPlace = await t.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const { workspace } = await makeWorkspace(
				things,
				Place,
				{ workspace: pi, name: "Plain", input: {}, by: { kind: "person", person: boss.person } },
				ctx,
			);
			return workspace;
		}, context);

		for (const who of [adminUser, editorUser]) {
			await as(who, async (ctx) => {
				assert.ok(withTicks(await ctx.get(Routines, { session }), "edit") !== undefined);
			});
		}
		await t.host.root(async (ctx) => {
			assert.ok(withTicks(await ctx.get(Routines, { session }), "edit") !== undefined);
		}, context);

		for (const who of [participantUser, viewerUser]) {
			await as(who, async (ctx) => {
				const ref = await ctx.get(Routines, { session });
				assert.deepEqual(ref.routines.value, []);
				assert.equal(withTicks(ref, "edit"), undefined);
			});
		}

		await refused(
			as(outsider, (ctx) => ctx.get(Routines, { session })),
			"forbidden",
		);
		await refused(
			as(boss, (ctx) => ctx.get(Routines, { session: sessionOf(pi) })),
			"forbidden",
		);
		await refused(
			t.host.root((ctx) => ctx.get(Routines, { session: sessionOf(plainPlace) }), context),
			"forbidden",
		);
	});

	it("downgrades edit live when a person drops to Viewer and fails the hold on revocation to None (Rule 4)", async () => {
		const session = await makeSession("LiveRBAC");
		const alice = await person(t, { name: "Alice", in: [session], role: "editor" }, context);
		const setRole = (role: "viewer" | "none") =>
			as(boss, async (ctx) => {
				const ws = await ctx.get(Workspace, { workspace: session });
				await ws.setRole!({ party: { kind: "person", person: alice.person }, role }, ctx);
			});

		await as(alice, async (ctx) => {
			const ref = await ctx.get(Routines, { session });
			assert.ok(withTicks(ref, "edit") !== undefined);
			await setRole("viewer");
			await until(ref.state, () => withTicks(ref, "edit") === undefined, within("downgraded to viewer", ctx));
			await setRole("none");
			await until(ref.state, (s) => s.kind === "failed" && s.cause.kind === "denied", within("revoked", ctx));
		});
	});

	it("enforces own-agent role downgrades to read-only, denies revoked own agent, and denies other sessions' agents (Bug A5)", async () => {
		const session = await makeSession("AgentRBAC");
		const other = await makeSession("OtherAgent");
		const ownPrincipal = { kind: "worker", session } as const;
		const otherPrincipal = { kind: "worker", session: other } as const;

		// Default Editor agent gets `edit`; another session's worker is denied.
		await t.host.root(
			async (ctx) => {
				assert.ok(withTicks(await ctx.get(Routines, { session }), "edit") !== undefined);
			},
			context,
			{ principal: ownPrincipal },
		);
		await refused(
			t.host.root((ctx) => ctx.get(Routines, { session }), context, { principal: otherPrincipal }),
			"forbidden",
		);

		const setOwnAgentRole = (role: "viewer" | "participant" | "none") =>
			as(boss, async (ctx) => {
				const ws = await ctx.get(Workspace, { workspace: session });
				await ws.setRole!({ party: { kind: "agent", session }, role }, ctx);
			});

		for (const role of ["viewer", "participant"] as const) {
			await setOwnAgentRole(role);
			await t.host.root(
				async (ctx) => {
					const ref = await ctx.get(Routines, { session });
					assert.deepEqual(ref.routines.value, []);
					assert.equal(withTicks(ref, "edit"), undefined, `downgraded ${role} agent must not have edit`);
				},
				context,
				{ principal: ownPrincipal },
			);
		}

		await setOwnAgentRole("none");
		await refused(
			t.host.root((ctx) => ctx.get(Routines, { session }), context, { principal: ownPrincipal }),
			"forbidden",
		);
	});
});

describe("Memory-off and archived-session guards (Bug A9)", () => {
	it("refuses create and runNow while memory is off, but still allows editing, pausing, and deleting existing routines", async () => {
		const session = await makeSession("MemOff");
		await as(boss, async (ctx) => {
			const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
			await refused(
				routines.create(
					{ name: "Brief", prompt: "Write.", schedule: { every: "days", time: "09:00" }, zone: "UTC" },
					ctx,
				),
				"invalid",
			);
		});

		await setMemory(session, true);
		const created = await as(boss, async (ctx) => {
			const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
			return routines.create(
				{
					name: "Brief",
					prompt: "Write.",
					schedule: { every: "days", time: "09:00", from: futureDay() },
					zone: "UTC",
				},
				ctx,
			);
		});

		await setMemory(session, false);
		await as(boss, async (ctx) => {
			const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
			await refused(routines.runNow({ id: created.id, call: uuidv7() }, ctx), "invalid");
			const edited = await routines.change({ id: created.id, name: "Edited while off" }, ctx);
			assert.equal(edited.name, "Edited while off");
			const paused = await routines.setPaused({ id: created.id, paused: true }, ctx);
			assert.equal(paused.state, "paused");
			await routines.remove({ id: created.id }, ctx);
			await until(routines.routines, (rows) => rows.length === 0, within("deleted while off", ctx));
		});
	});

	it("refuses server create on an archived session without starting its worker (Bug A9)", async () => {
		const session = await makeSession("ArchivedCreate");
		await as(boss, async (ctx) => {
			const ws = withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!;
			await ws.archiveWorkspace({ workspace: session, archived: true }, ctx);
		});
		assert.equal((await t.workers(context))[session], undefined, "worker not running before create");

		await refused(
			t.host.root(async (ctx) => {
				const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
				await routines.create(
					{ name: "Ghost", prompt: "No.", schedule: { every: "days", time: "09:00" }, zone: "UTC" },
					ctx,
				);
			}, context),
			"invalid",
		);
		assert.equal((await t.workers(context))[session], undefined, "archived worker was not woken by create");
	});
});

describe("SessionRemoved vs archive preservation (plugins.md §7)", () => {
	it("preserves rows across archive/restore and removes them when a session is deleted for good", async () => {
		const doomed = await makeSession("Doomed");
		const kept = await makeSession("Kept");
		await setMemory(doomed, true);
		await setMemory(kept, true);

		for (const session of [doomed, kept]) {
			await as(boss, async (ctx) => {
				const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
				await routines.create(
					{
						name: "Check",
						prompt: "Ping.",
						schedule: { every: "days", time: "09:00", from: futureDay() },
						zone: "UTC",
					},
					ctx,
				);
			});
		}

		const countRows = (session: SessionId) =>
			t.host.root(async (ctx) => {
				const store = await ctx.get(Store, {});
				return (await store.routines.ofSession.page({ session }, 10, ctx)).items.length;
			}, context);

		// Archive and restore: rows remain untouched.
		const store = await thingsStore(t.host, context);
		await store.setArchived({ parent: pi, workspace: doomed, archived: true }, context);
		assert.equal(await countRows(doomed), 1, "archived session keeps its rows");
		await store.setArchived({ parent: pi, workspace: doomed, archived: false }, context);
		assert.equal(await countRows(doomed), 1, "restored session still has its rows");

		// Permanent removal triggers SessionRemoved -> rows forgotten for doomed, intact for kept.
		await store.removeWorkspace({ workspace: doomed }, context);
		await t.host.root(async (ctx) => {
			const doomedWatch = await ctx.get(StoreWatch, { session: doomed });
			await until(doomedWatch.rows, (rows) => rows.length === 0, within("SessionRemoved forgot doomed rows", ctx));
			assert.equal(await countRows(kept), 1, "other session's rows preserved");
		}, context);
	});
});

describe("runNow manual firing", () => {
	it("deduplicates repeated calls with the same call id and leaves a one-time routine's schedule intact", async () => {
		const session = await makeSession("RunNow");
		await setMemory(session, true);
		const callId = uuidv7();
		await as(boss, async (ctx) => {
			const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
			const once = await routines.create(
				{ name: "Manual", prompt: "Say hi.", schedule: { at: "2029-06-01T09:00" }, zone: "UTC" },
				ctx,
			);
			await routines.runNow({ id: once.id, call: callId }, ctx);
			await routines.runNow({ id: once.id, call: callId }, ctx);

			const feed = withTicks(await ctx.get(AgentConversation, { session, conversation: ROOT_MAIN }), "read")!;
			await until(
				feed.view,
				(view) =>
					((view as { entries?: { kind: string }[] } | null)?.entries ?? []).some(
						(e) => e.kind === RoutineEntry.kind,
					),
				within("routine entry written", ctx),
			);
			const entries = (await feed.entries({ order: "ascending", limit: 50 }, ctx)).items as {
				kind: string;
				data?: { author?: unknown; drawn?: { name?: string; note?: string; prompt?: string } };
			}[];
			const fired = entries.filter((e) => e.kind === RoutineEntry.kind);
			assert.equal(fired.length, 1, "duplicate call id delivered once");
			assert.deepEqual(fired[0]!.data?.author, {
				kind: "plugin",
				plugin: "vikash.uniichat-routines",
				name: "Routines",
			});
			assert.equal(fired[0]!.data?.drawn?.name, "Manual");
			assert.match(fired[0]!.data?.drawn?.note ?? "", /run by hand\./);
			assert.equal(fired[0]!.data?.drawn?.prompt, "Say hi.");

			await until(
				routines.routines,
				(rows) => rows.length === 1 && rows[0]!.last !== null && rows[0]!.next === once.next,
				within("one-time schedule preserved with last updated", ctx),
			);
		});
	});
});
