// Server, access, contract, and lifecycle tests for Night Shift on a shared real `testServer` using only built-in
// `TEST_MODEL_PROVIDER` and `TEST_PLACES` (allow-listed built-ins, zero custom HTTP provider, zero source-patching):
// - `Inbox` RBAC matrix (Owner, Editor, Participant, Viewer, Outsider, non-session Place, live downgrade/revocation,
//   other-session agent, and downgraded own agent — Bug A3)
// - `Inbox` cross-session isolation, memory-off guard, and SVG task rejection (Q1)
// - `Job` admission and non-running fencing
// - `Past` server-only admission and idempotent ended-item import
// - `SessionRemoved` (archive/restore persistence, main session delete cleanup, running work session delete — Bug A4)
//   and `PersonsRemoved` (`shifts.by` cleared so future runs fall back cleanly to owner — Bug A5).
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	AllPeople,
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	type SessionId,
	sessionOf,
	sleep,
	until,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { ModelId, ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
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
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { onlyBuiltIns, UNIICHAT_BUILT_INS } from "../../../test/built-ins.ts";
import { Memory } from "../../uniichat/contract.ts";
import { Inbox, Job, Past } from "../contract.ts";
import { Store } from "../store.ts";

const NIGHT_SHIFT = fileURLToPath(new URL("../", import.meta.url));
const UNIICHAT = fileURLToPath(new URL("../../uniichat/", import.meta.url));
const FAUX_1 = "faux-1" as ModelId;
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const SVG_B64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString("base64");

let t: TestServer;
let pi: WorkspaceId;
let boss: PagePerson;
let sharedProvider: ProviderId;

before(async () => {
	t = await testServer(
		{
			plugins: [UNIICHAT, NIGHT_SHIFT, TEST_MODEL_PROVIDER, TEST_PLACES],
			leaveOut: onlyBuiltIns(...UNIICHAT_BUILT_INS),
		},
		context,
	);
	boss = await machineOwner(t, context);
	pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	sharedProvider = await testModelProvider(
		t,
		{ workspace: pi, by: boss, name: "Shared Faux", script: ["Summary: Done.\n\nReport text."] },
		context,
	);
});

afterEach(() => {
	assert.deepEqual(t.errors, [], "no unexpected server errors");
});

after(async () => {
	await t?.close(context);
});

async function makeSession(name = "Chat", provider: ProviderId = sharedProvider): Promise<SessionId> {
	return t.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: pi,
				name,
				input: { model: { provider, model: FAUX_1, thinking: "off" }, shared: false },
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

async function enableMemory(session: SessionId, who: PagePerson = boss): Promise<void> {
	await as(who, async (ctx) => {
		const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
		await mem.setMemory({ enabled: true, summarizer: null }, ctx);
		await until(mem.status, (s) => s.enabled, within("memory enabled", ctx));
	});
}

describe("Inbox RBAC and admission", () => {
	it("grants edit to Owner and Editor, read-only to Participant and Viewer, and denies Outsider and plain Places", async () => {
		const session = await makeSession("RbacRoles");
		await enableMemory(session);
		const ed = await person(t, { name: "Ed", in: [session], role: "editor" }, context);
		const part = await person(t, { name: "Pa", in: [session], role: "participant" }, context);
		const vi = await person(t, { name: "Vi", in: [session], role: "viewer" }, context);
		const out = await person(t, { name: "Out" }, context);
		const place = await t.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const { workspace } = await makeWorkspace(
				things,
				Place,
				{ workspace: pi, name: "Plain", input: {}, by: { kind: "person", person: boss.person } },
				ctx,
			);
			return workspace;
		}, context);

		const added = await as(ed, async (ctx) => {
			const inbox = withTicks(await ctx.get(Inbox, { session }), "edit");
			assert.ok(inbox !== undefined, "Editor gets edit tick");
			await inbox.putImage({ id: "rbac-img", at: 0, mimeType: "image/png", data: PNG_B64, last: true }, ctx);
			return inbox.add({ prompt: "Check", images: ["rbac-img"], zone: "UTC" }, ctx);
		});

		for (const reader of [part, vi]) {
			await as(reader, async (ctx) => {
				const inbox = await ctx.get(Inbox, { session });
				assert.equal(withTicks(inbox, "edit"), undefined, `${reader.name} gets no edit tick`);
				assert.equal(inbox.items.value.length, 1);
				assert.equal((await inbox.full({ id: added.id }, ctx)).prompt, "Check");
				assert.equal((await inbox.image({ id: "rbac-img" }, ctx)).mimeType, "image/png");
				assert.deepEqual((await inbox.archived({}, ctx)).items, []);
			});
		}

		await refused(
			as(out, (ctx) => ctx.get(Inbox, { session })),
			"forbidden",
		);
		await refused(
			as(boss, (ctx) => ctx.get(Inbox, { session: sessionOf(place) })),
			"forbidden",
		);
	});

	it("downgrades edit live on role drop to viewer and fails the hold on revocation to none", async () => {
		const session = await makeSession("LiveDowngrade");
		const alice = await person(t, { name: "Alice", in: [session], role: "editor" }, context);
		const setRole = (role: "viewer" | "none") =>
			as(boss, async (ctx) => {
				const ws = await ctx.get(Workspace, { workspace: session });
				await ws.setRole!({ party: { kind: "person", person: alice.person }, role }, ctx);
			});

		await as(alice, async (ctx) => {
			const inbox = await ctx.get(Inbox, { session });
			assert.ok(withTicks(inbox, "edit") !== undefined);
			await setRole("viewer");
			await until(inbox.state, () => withTicks(inbox, "edit") === undefined, within("edit downgraded", ctx));
			await setRole("none");
			await until(
				inbox.state,
				(s) => s.kind === "failed" && s.cause.kind === "denied",
				within("access revoked", ctx),
			);
		});
	});

	it("denies another session's agent and downgrades the session's own agent when its role drops to viewer (Bug A3)", async () => {
		const session = await makeSession("AgentRbac");
		const other = await makeSession("OtherSession");

		// Another session's worker is always refused.
		await refused(
			t.host.root((ctx) => ctx.get(Inbox, { session }), context, { principal: { kind: "worker", session: other } }),
			"forbidden",
		);

		// Session's own worker starts as Editor (has edit) and drops to read-only when downgraded to Viewer.
		await t.host.root(
			async (ctx) => {
				const inbox = await ctx.get(Inbox, { session });
				assert.ok(withTicks(inbox, "edit") !== undefined, "own agent has edit as Editor");
				await as(boss, async (ownerCtx) => {
					const ws = await ownerCtx.get(Workspace, { workspace: session });
					await ws.setRole!({ party: { kind: "agent", session }, role: "viewer" }, ownerCtx);
				});
				await until(
					inbox.state,
					() => withTicks(inbox, "edit") === undefined,
					within("own agent downgraded to read-only", ctx),
				);
			},
			context,
			{ principal: { kind: "worker", session } },
		);
	});
});

describe("Inbox validation and cross-session isolation", () => {
	it("refuses add/run while memory is off, rejects SVG task uploads (Q1), and isolates items/images across sessions", async () => {
		const s1 = await makeSession("Iso1");
		const s2 = await makeSession("Iso2");

		await as(boss, async (ctx) => {
			const i1 = withTicks(await ctx.get(Inbox, { session: s1 }), "edit")!;
			await refused(i1.add({ prompt: "Too early", zone: "UTC" }, ctx), "invalid");
			await refused(i1.run({}, ctx), "invalid");
			await refused(i1.setShift({ zone: "Mars/Base" }, ctx), "invalid");
			await refused(
				i1.putImage({ id: "bad-svg", at: 0, mimeType: "image/svg+xml", data: SVG_B64, last: true }, ctx),
				"invalid",
			);
		});

		await enableMemory(s1);
		await enableMemory(s2);

		await as(boss, async (ctx) => {
			const i1 = withTicks(await ctx.get(Inbox, { session: s1 }), "edit")!;
			const i2 = withTicks(await ctx.get(Inbox, { session: s2 }), "edit")!;
			await i1.putImage({ id: "s1-img", at: 0, mimeType: "image/png", data: PNG_B64, last: true }, ctx);
			const item1 = await i1.add({ prompt: "Mine", images: ["s1-img"], zone: "UTC" }, ctx);

			await refused(i2.full({ id: item1.id }, ctx), "invalid");
			await refused(i2.image({ id: "s1-img" }, ctx), "invalid");
			await refused(i2.change({ id: item1.id, prompt: "Hijack" }, ctx), "invalid");
			await refused(i2.remove({ id: item1.id }, ctx), "invalid");
			await refused(
				i2.putImage({ id: "s1-img", at: 0, mimeType: "image/png", data: PNG_B64, last: true }, ctx),
				"invalid",
			);
		});
	});
});

describe("Job admission and fencing", () => {
	it("admits only the session's own worker on Job and refuses calls when no running item owns that session", async () => {
		const s1 = await makeSession("JobOwn");
		const s2 = await makeSession("JobOther");

		await refused(
			as(boss, (ctx) => ctx.get(Job, { session: s1 })),
			"forbidden",
		);
		await refused(
			t.host.root((ctx) => ctx.get(Job, { session: s1 }), context),
			"forbidden",
		);
		await refused(
			t.host.root((ctx) => ctx.get(Job, { session: s1 }), context, { principal: { kind: "worker", session: s2 } }),
			"forbidden",
		);

		await t.host.root(
			async (ctx) => {
				const job = await ctx.get(Job, { session: s1 });
				assert.equal(job.job.value, null);
				await refused(job.brief({}, ctx), "invalid");
				await refused(job.sent({}, ctx), "invalid");
				await refused(job.finish({ kind: "stopped" }, ctx), "invalid");
			},
			context,
			{ principal: { kind: "worker", session: s1 } },
		);
	});
});

describe("Past admission and ended-item import", () => {
	it("denies people and workers on Past and imports ended items idempotently for server code", async () => {
		const session = await makeSession("PastImport");

		await refused(
			as(boss, (ctx) => ctx.get(Past, { session })),
			"forbidden",
		);
		await refused(
			t.host.root((ctx) => ctx.get(Past, { session }), context, { principal: { kind: "worker", session } }),
			"forbidden",
		);

		const ended = [
			{
				key: "old-active",
				title: "Past Active",
				prompt: "Do active",
				images: [{ data: PNG_B64, mimeType: "image/png" }],
				report: "Summary: Past done.\n\nBody.",
				error: "",
				urgent: null,
				questions: false,
				archived: false,
				created: 1_700_000_000_000,
				started: 1_700_000_001_000,
				ended: 1_700_000_002_000,
			},
			{
				key: "old-archived",
				title: "Past Failed",
				prompt: "Do fail",
				images: [],
				report: "",
				error: "timeout",
				urgent: null,
				questions: false,
				archived: true,
				created: 1_700_000_003_000,
				started: 1_700_000_004_000,
				ended: 1_700_000_005_000,
			},
		];

		await t.host.root(async (ctx) => {
			const past = await ctx.get(Past, { session });
			await past.bring({ items: ended }, ctx);
			await past.bring({ items: ended }, ctx); // idempotent
		}, context);

		await as(boss, async (ctx) => {
			const inbox = await ctx.get(Inbox, { session });
			assert.equal(inbox.items.value.length, 1);
			assert.equal(inbox.items.value[0]!.title, "Past Active");
			const full = await inbox.full({ id: inbox.items.value[0]!.id }, ctx);
			assert.equal(full.images.length, 1);
			const img = await inbox.image({ id: full.images[0]! }, ctx);
			assert.deepEqual(Buffer.from(img.data), Buffer.from(PNG_B64, "base64"));

			const arch = await inbox.archived({}, ctx);
			assert.equal(arch.items.length, 1);
			assert.equal(arch.items[0]!.title, "Past Failed");
			assert.equal(arch.items[0]!.state, "failed");
			assert.equal(arch.items[0]!.error, "timeout");
		});
	});
});

describe("SessionRemoved and PersonsRemoved lifecycle", () => {
	it("preserves inbox rows across archive and restore, and purges only the removed session and its unclosed work on delete", async () => {
		const victim = await makeSession("Victim");
		const victimWork = await makeSession("VictimWork");
		const keeper = await makeSession("Keeper");
		await enableMemory(victim);
		await enableMemory(keeper);

		let victimImg = "";
		await as(boss, async (ctx) => {
			const iv = withTicks(await ctx.get(Inbox, { session: victim }), "edit")!;
			const ik = withTicks(await ctx.get(Inbox, { session: keeper }), "edit")!;
			victimImg = "vic-img";
			await iv.putImage({ id: victimImg, at: 0, mimeType: "image/png", data: PNG_B64, last: true }, ctx);
			await iv.add({ prompt: "Victim task", images: [victimImg], zone: "UTC" }, ctx);
			await ik.add({ prompt: "Keeper task", zone: "UTC" }, ctx);

			// Archive and restore victim: rows and images remain intact.
			const parent = withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!;
			await parent.archiveWorkspace({ workspace: victim, archived: true }, ctx);
			await parent.archiveWorkspace({ workspace: victim, archived: false }, ctx);
			const afterRestore = await ctx.get(Inbox, { session: victim });
			assert.equal(afterRestore.items.value.length, 1);
			assert.equal((await afterRestore.image({ id: victimImg }, ctx)).mimeType, "image/png");
		});

		// Attach an unclosed ended work session to victim to verify `unclosedWorks` archives it on delete (Bug A4).
		await t.host.root(async (ctx) => {
			const store = await ctx.get(Store, {});
			const item = await store.add({ session: victim, draft: { prompt: "Unclosed", run: true, zone: "UTC" } }, ctx);
			assert.equal(await store.begun({ id: item.id, attempt: 1, work: victimWork }, ctx), true);
			assert.equal(
				await store.end({ id: item.id, attempt: 1, end: { state: "done", report: "R", summary: "S" } }, ctx),
				true,
			);
			await store.told({ id: item.id, attempt: 1 }, ctx);
		}, context);

		await as(boss, async (ctx) => {
			const parent = withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!;
			await parent.removeWorkspace({ workspace: victim }, ctx);
		});

		// `SessionRemoved` runs asynchronously after `removeWorkspace` commits (`docs/plugins.md` §7).
		await t.host.root(async (ctx) => {
			const store = await ctx.get(Store, {});
			const waitCtx = within("SessionRemoved purges victim rows", ctx);
			while ((await store.items.active.page({ session: victim }, 1, waitCtx)).items.length > 0) {
				await sleep(20, waitCtx);
			}
			const [workArchived] = await (await ctx.get(Things, {})).archivedOf({ workspaces: [victimWork] }, ctx);
			assert.equal(workArchived?.archived, true, "victim's unclosed work session archived");
			const shift = await store.shifts.ofSession.page({ session: victim }, 1, ctx);
			assert.deepEqual(shift.items, [], "victim shift deleted");
			await refused(store.image({ session: victim, id: victimImg }, ctx), "invalid");
			const kept = await store.items.active.page({ session: keeper }, 10, ctx);
			assert.equal(kept.items.length, 1, "keeper inbox untouched");
		}, context);
	});

	it("marks a running item stopped immediately when its own work session is permanently removed (Bug A4)", async () => {
		const main = await makeSession("MainForWorkDel");
		const work = await makeSession("FakeWork");
		await enableMemory(main);

		const itemId = await t.host.root(async (ctx) => {
			const store = await ctx.get(Store, {});
			const added = await store.add({ session: main, draft: { prompt: "Running", run: true, zone: "UTC" } }, ctx);
			assert.equal(await store.begun({ id: added.id, attempt: 1, work }, ctx), true);
			return added.id;
		}, context);

		await as(boss, async (ctx) => {
			const parent = withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!;
			await parent.removeWorkspace({ workspace: work }, ctx);
			const inbox = await ctx.get(Inbox, { session: main });
			const stopped = (
				await until(
					inbox.items,
					(rows) => rows.find((r) => r.id === itemId)?.state === "stopped",
					within("item stopped on work removal", ctx),
				)
			).find((r) => r.id === itemId)!;
			assert.match(stopped.error, /archived or removed/);
		});
	});

	it("clears shifts.by on PersonsRemoved so future runs fall back cleanly to the owner (Bug A5)", async () => {
		const session = await makeSession("PersonRemoved");
		await enableMemory(session);
		const temp = await person(t, { name: "TempEditor", in: [session], role: "editor" }, context);

		const queued = await as(temp, async (ctx) => {
			const inbox = withTicks(await ctx.get(Inbox, { session }), "edit")!;
			return inbox.add({ prompt: "Queued by temp", zone: "UTC" }, ctx);
		});

		assert.equal(
			await t.host.root(async (ctx) => (await ctx.get(Store, {})).by({ session }, ctx), context),
			temp.person,
		);

		await as(boss, async (ctx) => {
			const all = await ctx.get(AllPeople, {});
			await all.removePerson({ person: temp.person }, ctx);
		});

		assert.equal(
			await t.host.root(async (ctx) => (await ctx.get(Store, {})).by({ session }, ctx), context),
			null,
			"shifts.by cleared after person removed",
		);

		// Start the already-queued item via server `Store` (keeping `shifts.by` null) to exercise the owner fallback.
		await t.host.root(async (ctx) => (await ctx.get(Store, {})).run({ session, id: queued.id }, ctx), context);
		assert.equal(
			await t.host.root(async (ctx) => (await ctx.get(Store, {})).by({ session }, ctx), context),
			null,
			"shifts.by stayed null (owner fallback path)",
		);
		await as(boss, async (ctx) => {
			const inbox = await ctx.get(Inbox, { session });
			await until(
				inbox.items,
				(rows) => rows.find((r) => r.id === queued.id)?.state === "done",
				within("item completes via owner fallback after person removed", ctx),
			);
		});
	});
});
