// Server, access, and contract tests for UniiChat on a shared real `testServer` using only built-in
// `TEST_MODEL_PROVIDER` and `TEST_PLACES` (allow-listed built-ins, zero custom HTTP provider):
// - `Owner` admission and display-name lookup/fallback
// - `HomeChat` preference persistence per person
// - `Memory`, `Naming`, `Hinting` RBAC across roles plus live downgrade and revocation
// - `Naming` validation and v1/v2 (`NamingBefore`) wire compatibility
// - `Recall` and `Arrival` server-only admission, validation, idempotency, and post-enable refusal
// - `Memory.setMemory` summarizer switching (including `thinking` and `null`), Bug A5, and `MissingModel` -> `unavailable`
// - `Hinting` options, off/pick/auto, and refusal against built-in `faux-classifier`
// - `Recall.note` (idle + dedup) and `Recall.open` (with images)
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	idOf,
	method,
	obj,
	type PiRoamPrincipal,
	Session,
	SessionId,
	sessionOf,
	str,
	ThingsList,
	until,
	uuidv7,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { MyPreferences, readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import type { ModelId, ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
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
import { AgentName, Arrival, Hinting, HomeChat, Memory, Naming, Owner, Recall } from "../contract.ts";
import { uniichatPlugin } from "../plugin.ts";
import { NODE } from "../tree.ts";

const UNIICHAT = fileURLToPath(new URL("../", import.meta.url));
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const FAUX_1 = "faux-1" as ModelId;
const FAUX_THINKING = "faux-thinking" as ModelId;
const FAUX_CLASSIFIER = "faux-classifier" as ModelId;

/** Version-1 Naming contract matching pre-upgrade clients accepted through `NamingBefore`. */
const NamingV1 = uniichatPlugin.remote("naming", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: { naming: AgentName },
	methods: { setName: method(obj({ name: str({ min: 1, max: 40 }) })) },
	ticks: { read: { gives: ["naming"] }, configure: { gives: ["read", "setName"] } },
});

let t: TestServer;
let pi: WorkspaceId;
let boss: PagePerson;
let sharedProvider: ProviderId;

before(async () => {
	t = await testServer(
		{
			plugins: [UNIICHAT, TEST_MODEL_PROVIDER, TEST_PLACES],
			leaveOut: onlyBuiltIns(...UNIICHAT_BUILT_INS),
		},
		context,
	);
	boss = await machineOwner(t, context);
	pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	sharedProvider = await testModelProvider(
		t,
		{ workspace: pi, by: boss, name: "Shared Faux", script: ["summary line"] },
		context,
	);
});

afterEach(() => {
	assert.deepEqual(t.errors, [], "no unexpected server errors");
});

after(async () => {
	await t?.close(context);
});

async function makeSession(
	provider: ProviderId = sharedProvider,
	workspace: WorkspaceId = pi,
	name = "Chat",
): Promise<SessionId> {
	return t.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace,
				name,
				input: { model: { provider, model: FAUX_1, thinking: "off" } },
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

async function agentOf(session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
	const list = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
	const [row] = (await until(list.list, (l) => l.rows.length > 0, within("agent row", ctx))).rows;
	return ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
}

describe("Owner admission and display names", () => {
	it("returns owner and named person display names to the session's own worker, falling back to owner", async () => {
		const session = await makeSession();
		const bob = await person(t, { name: "Bob" }, context);
		const own = { kind: "worker", session } as const;
		const names = await t.host.root(
			async (ctx) => {
				const ref = await ctx.get(Owner, { session });
				return {
					ownerName: await ref.displayName({ person: null }, ctx),
					bobName: await ref.displayName({ person: bob.person }, ctx),
					missingName: await ref.displayName({ person: ids.person("missing") }, ctx),
				};
			},
			context,
			{ principal: own },
		);
		assert.deepEqual(names, { ownerName: boss.name, bobName: "Bob", missingName: boss.name });
	});

	it("refuses people, another session's worker, and non-session workspaces on Owner", async () => {
		const session = await makeSession();
		const other = await makeSession();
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

		await refused(
			as(boss, async (ctx) => (await ctx.get(Owner, { session })).displayName({ person: null }, ctx)),
			"forbidden",
		);
		await refused(
			t.host.root(async (ctx) => (await ctx.get(Owner, { session })).displayName({ person: null }, ctx), context, {
				principal: { kind: "worker", session: other },
			}),
			"forbidden",
		);
		await refused(
			t.host.root(
				async (ctx) => (await ctx.get(Owner, { session: sessionOf(place) })).displayName({ person: null }, ctx),
				context,
				{ principal: { kind: "worker", session: sessionOf(place) } },
			),
			"forbidden",
		);
	});
});

describe("HomeChat preference", () => {
	it("defaults to null, persists a pinned session per person, and clears back to null", async () => {
		const session = await makeSession();
		const alice = await person(t, { name: "Alice", in: [session], role: "editor" }, context);
		const bob = await person(t, { name: "Bob", in: [session], role: "viewer" }, context);

		await as(alice, async (ctx) => {
			const pref = await ctx.get(MyPreferences, { key: HomeChat.name });
			assert.equal(readPreferenceValue(HomeChat, pref.current.value), null);
			await pref.set({ version: HomeChat.version, value: session }, ctx);
			await until(pref.current, (v) => readPreferenceValue(HomeChat, v) === session, within("pinned", ctx));
		});
		await as(bob, async (ctx) => {
			const pref = await ctx.get(MyPreferences, { key: HomeChat.name });
			assert.equal(readPreferenceValue(HomeChat, pref.current.value), null);
		});
		await as(alice, async (ctx) => {
			const pref = await ctx.get(MyPreferences, { key: HomeChat.name });
			await pref.set({ version: HomeChat.version, value: null }, ctx);
			await until(pref.current, (v) => readPreferenceValue(HomeChat, v) === null, within("cleared", ctx));
		});
	});
});

describe("Memory, Naming, and Hinting RBAC", () => {
	it("grants read+configure to Editor, read-only to Viewer, and denies Outsider", async () => {
		const session = await makeSession();
		const editorUser = await person(t, { name: "Ed", in: [session], role: "editor" }, context);
		const viewerUser = await person(t, { name: "Vi", in: [session], role: "viewer" }, context);
		const outsider = await person(t, { name: "Out" }, context);

		await as(editorUser, async (ctx) => {
			const mem = await ctx.get(Memory, { session });
			const nam = await ctx.get(Naming, { session });
			const hint = await ctx.get(Hinting, { session });
			assert.ok(withTicks(mem, "configure") !== undefined);
			assert.ok(withTicks(nam, "configure") !== undefined);
			assert.ok(withTicks(hint, "configure") !== undefined);
		});

		await as(viewerUser, async (ctx) => {
			const mem = await ctx.get(Memory, { session });
			const nam = await ctx.get(Naming, { session });
			const hint = await ctx.get(Hinting, { session });
			assert.ok(withTicks(mem, "read") !== undefined);
			assert.equal(withTicks(mem, "configure"), undefined);
			assert.ok(withTicks(nam, "read") !== undefined);
			assert.equal(withTicks(nam, "configure"), undefined);
			assert.ok(withTicks(hint, "read") !== undefined);
			assert.equal(withTicks(hint, "configure"), undefined);
		});

		await refused(
			as(outsider, (ctx) => ctx.get(Memory, { session })),
			"forbidden",
		);
	});

	it("downgrades configure live on role drop to viewer and fails the hold on revocation to none", async () => {
		const session = await makeSession();
		const alice = await person(t, { name: "Alice", in: [session], role: "editor" }, context);
		const setAliceRole = (role: "viewer" | "none") =>
			as(boss, async (ctx) => {
				const ws = await ctx.get(Workspace, { workspace: session });
				await ws.setRole!({ party: { kind: "person", person: alice.person }, role }, ctx);
			});

		await as(alice, async (ctx) => {
			const mem = await ctx.get(Memory, { session });
			const nam = await ctx.get(Naming, { session });
			const hint = await ctx.get(Hinting, { session });
			assert.ok(withTicks(mem, "configure") !== undefined);
			await setAliceRole("viewer");
			await until(mem.state, () => withTicks(mem, "configure") === undefined, within("mem downgraded", ctx));
			await until(nam.state, () => withTicks(nam, "configure") === undefined, within("nam downgraded", ctx));
			await until(hint.state, () => withTicks(hint, "configure") === undefined, within("hint downgraded", ctx));
			await setAliceRole("none");
			await until(mem.state, (s) => s.kind === "failed" && s.cause.kind === "denied", within("mem revoked", ctx));
		});
	});
});

describe("Naming validation and v1/v2 compatibility", () => {
	it("normalizes valid names, rejects empty or markup characters, and allows names over 40 chars on v2", async () => {
		const session = await makeSession();
		await as(boss, async (ctx) => {
			const nam = withTicks(await ctx.get(Naming, { session }), "configure")!;
			const longName = `  ${"Nova ".repeat(10).trim()}  `;
			assert.ok(longName.trim().length > 40);
			await nam.setName({ name: longName }, ctx);
			await until(nam.naming, (n) => n.name === longName.trim().replace(/\s+/g, " "), within("long name", ctx));
			for (const bad of ["   ", "a<b", "a>b", "a*b", "a`b"]) {
				await refused(nam.setName({ name: bad }, ctx), "invalid");
			}
		});
	});

	it("accepts v1 Naming wire clients through NamingBefore", async () => {
		const session = await makeSession();
		await as(boss, async (ctx) => {
			const v1 = withTicks(await ctx.get(NamingV1, { session }), "configure")!;
			await v1.setName({ name: "Legacy" }, ctx);
			await until(v1.naming, (n) => n.name === "Legacy", within("v1 rename", ctx));
		});
	});
});

describe("Recall and Arrival admission", () => {
	it("denies people and workers on Recall and Arrival, and refuses Recall while memory is disabled", async () => {
		const session = await makeSession();
		await refused(
			as(boss, async (ctx) => (await ctx.get(Recall, { session })).look({ message: "hi" }, ctx)),
			"forbidden",
		);
		await refused(
			as(boss, async (ctx) => (await ctx.get(Arrival, { session })).bring({ at: 0, messages: [] }, ctx)),
			"forbidden",
		);
		await refused(
			t.host.root(async (ctx) => (await ctx.get(Recall, { session })).look({ message: "hi" }, ctx), context, {
				principal: { kind: "worker", session },
			}),
			"forbidden",
		);
		await refused(
			t.host.root(async (ctx) => (await ctx.get(Recall, { session })).look({ message: "hi" }, ctx), context),
			"invalid",
		);
	});
});

describe("Memory configuration, Bug A5, separate summarizer, and MissingModel", () => {
	it("leaves conversation unpinned when disabling a never-enabled session (Bug A5)", async () => {
		const session = await makeSession();
		await as(boss, async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
			await mem.setMemory({ enabled: false, summarizer: null }, ctx);
			assert.equal(mem.status.value.conversation, null);
			await mem.setMemory({ enabled: true, summarizer: null }, ctx);
			const pinned = (
				await until(mem.status, (s) => s.enabled && s.conversation !== null, within("pinned main", ctx))
			).conversation;
			assert.ok(pinned !== null);
		});
	});

	it("switches separate summarizer models (including thinking level) and returns cleanly to null", async () => {
		const session = await makeSession();
		await as(boss, async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
			const agent = await agentOf(session, ctx);
			const low = { provider: sharedProvider, model: FAUX_THINKING, thinking: "low" as const };
			await mem.setMemory({ enabled: true, summarizer: low }, ctx);
			await until(
				agent.archivedSubagents,
				(list) => list.rows.some((row) => row.name === "UniiChat Memory"),
				within("archived summarizer profile", ctx),
			);
			const high = { provider: sharedProvider, model: FAUX_THINKING, thinking: "high" as const };
			await mem.setMemory({ enabled: true, summarizer: high }, ctx);
			await until(
				mem.status,
				(s) => s.summarizer?.thinking === "high" && s.summarizer.model === FAUX_THINKING,
				within("thinking updated", ctx),
			);
			await mem.setMemory({ enabled: true, summarizer: null }, ctx);
			await until(mem.status, (s) => s.summarizer === null, within("summarizer cleared", ctx));
		});
	});

	it("sets fault to unavailable when the configured summarizer model is missing", async () => {
		const place = await t.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const { workspace } = await makeWorkspace(
				things,
				Place,
				{ workspace: pi, name: "Isolated", input: {}, by: { kind: "person", person: boss.person } },
				ctx,
			);
			return workspace;
		}, context);
		const tempProvider = await testModelProvider(t, { workspace: place, by: boss, name: "Temp" }, context);
		const session = await makeSession(sharedProvider, place, "MissingSum");
		const store = await thingsStore(t.host, context);
		await as(boss, async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
			await mem.setMemory(
				{ enabled: true, summarizer: { provider: tempProvider, model: FAUX_1, thinking: "off" } },
				ctx,
			);
			// Remove the summarizer provider thing so `models().getModel(...)` returns undefined -> MissingModel.
			await store.remove({ workspace: place, thing: tempProvider }, ctx);
			const agent = await agentOf(session, ctx);
			const main = (await until(agent.main, (k) => k !== null, within("main", ctx)))!;
			const conv = withTicks(await ctx.get(AgentConversation, { session, conversation: main }), "send")!;
			await conv.submit({ parts: ["long ".repeat(150)], whenBusy: "steer", requestId: uuidv7() }, ctx);
			await until(mem.status, (s) => s.fault === "unavailable", within("unavailable fault", ctx));
		});
	});
});

describe("Arrival contract validation and idempotency", () => {
	it("imports messages idempotently, validates lines/views, and refuses once memory is enabled", async () => {
		const session = await makeSession();
		await t.host.root(async (ctx) => {
			const arr = await ctx.get(Arrival, { session });
			assert.equal(
				await arr.bring(
					{
						at: 0,
						messages: [
							{ text: "user: one", time: 1000, images: [], line: "user: one" },
							{ text: "assistant: two", time: 2000, images: [], line: "assistant: two" },
						],
					},
					ctx,
				),
				2,
			);
			// Replaying overlapping `at: 1` adds only new messages past count.
			assert.equal(
				await arr.bring(
					{
						at: 1,
						messages: [
							{ text: "assistant: duplicate", time: 2000, images: [], line: "dup" },
							{ text: "user: three", time: 3000, images: [] },
						],
					},
					ctx,
				),
				3,
			);
			await refused(arr.bring({ at: 5, messages: [] }, ctx), "invalid");
			await refused(arr.lines({ lines: [{ id: 0, n: 1, text: "leaf" }] }, ctx), "invalid");
			await arr.lines({ lines: [{ id: 0, n: 2, text: "one+two" }] }, ctx);
			await refused(arr.arrived({ view: [{ id: 1, n: 1 }], seen: [{ id: 0, n: 2 }] }, ctx), "invalid");
			await arr.arrived({ view: [{ id: 0, n: 2 }], seen: [{ id: 0, n: 2 }] }, ctx);
		}, context);

		await as(boss, async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
			await mem.setMemory({ enabled: true, summarizer: null }, ctx);
			await until(mem.status, (s) => s.enabled && s.built === 3, within("imported leaf summarized", ctx));
		});

		await refused(
			t.host.root(async (ctx) => (await ctx.get(Arrival, { session })).bring({ at: 3, messages: [] }, ctx), context),
			"invalid",
		);
	});
});

describe("Hinting with built-in faux-classifier", () => {
	it("lists faux-classifier as auto, switches between off/explicit/auto, and refuses unknown models", async () => {
		const session = await makeSession();
		await as(boss, async (ctx) => {
			const hint = withTicks(await ctx.get(Hinting, { session }), "configure")!;
			const options = await hint.hintOptions({}, ctx);
			const faux = options.find((o) => o.provider === sharedProvider && o.model === FAUX_CLASSIFIER);
			assert.ok(faux !== undefined && faux.auto === true, "faux-classifier offered as auto");
			await hint.chooseHints({ choice: "off" }, ctx);
			await until(hint.choice, (c) => c === "off", within("choice off", ctx));
			await until(hint.hinting, (h) => h.state === "off", within("hinting off", ctx));
			await hint.chooseHints({ choice: { provider: sharedProvider, model: FAUX_CLASSIFIER } }, ctx);
			await until(hint.hinting, (h) => h.state === "ready" && h.classifier === faux.name, within("ready", ctx));
			await hint.chooseHints({ choice: "auto" }, ctx);
			await until(hint.choice, (c) => c === "auto", within("choice auto", ctx));
			await refused(
				hint.chooseHints({ choice: { provider: sharedProvider, model: "no-such-model" as ModelId } }, ctx),
				"invalid",
			);
		});
	});
});

describe("Recall.note and Recall.open on an idle enabled session", () => {
	it("writes a plugin note once per id and opens the message with its image", async () => {
		const session = await makeSession();
		await as(boss, async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
			await mem.setMemory({ enabled: true, summarizer: null }, ctx);
			await until(mem.status, (s) => s.enabled, within("enabled", ctx));
		});
		const note = {
			id: "note-1",
			plugin: "vikash.routines",
			name: "Morning",
			text: `check report ${"x".repeat(NODE + 10)}`,
			images: [{ data: PNG_1X1, mimeType: "image/png" }],
			entry: { kind: "vikash.routines.note", data: { ok: true } },
		};
		const opened = await t.host.root(async (ctx) => {
			const rec = await ctx.get(Recall, { session });
			assert.equal(await rec.note(note, ctx), true);
			// Same id is deduplicated and does not add a second message.
			assert.equal(await rec.note(note, ctx), true);
			const looked = await rec.look({ message: "morning" }, ctx);
			assert.ok(looked.view.join("").includes("0+1|"), "Recall.look view includes recorded note line");
			return rec.open({ id: 0, n: 1 }, ctx);
		}, context);
		assert.ok(opened.text.includes("plugin: [Morning] check report"));
		assert.equal(typeof opened.time, "number");
		assert.equal(opened.images.length, 1);
		assert.equal(opened.images[0]!.mimeType, "image/png");
		await as(boss, async (ctx) => {
			const mem = withTicks(await ctx.get(Memory, { session }), "read")!;
			assert.equal(mem.status.value.count, 1, "deduplicated note counted once");
		});
	});
});
