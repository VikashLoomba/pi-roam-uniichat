// Focused real-worker integration tests for Night Shift's core job execution (`testServer` + stateless
// `vikash.test-provider`, zero source-patching, zero fixed sleeps):
// - Private work session with `<memory>`, classifier zoom hints (`Recall.look`), `unii_zoom`, `unii_date`, and silent
//   `ReportEntry`/`ViewEntry` delivery
// - Item agent tool restrictions (`night_shift__*` and `ask` withheld, `subagents` available) and `viewed`/`read` marks
// - Task PNG image delivery + report PNG/SVG capture (both stored, PNG sent to `Recall.note`, SVG skipped)
// - Parallel queue execution & busy-chat deferral (real `BUSY = 3_000` reactive wait; Urgent/Asked/Broken pings, Quiet silent)
// - Main-agent `night_shift__add` (workspace PNG + bad-model failure) and `night_shift__run` end-to-end.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	type FolderPath,
	until,
	uuidv7,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	owner as machineOwner,
	type PagePerson,
	type TestServer,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { onlyBuiltIns, UNIICHAT_BUILT_INS } from "../../../test/built-ins.ts";
import {
	type ChatRequest,
	gate,
	type ProviderHandle,
	type ProviderHub,
	replyError,
	replyProbabilities,
	replyText,
	replyTools,
	startProviderHub,
	TEST_HTTP_PROVIDER,
} from "../../../test/provider/controller.ts";
import { Memory, ViewEntry } from "../../uniichat/contract.ts";
import { isCompaction, userTextOf } from "../../uniichat/test/session-helpers.ts";
import { NODE } from "../../uniichat/tree.ts";
import { Inbox, PingEntry, ReportEntry } from "../contract.ts";
import {
	asPerson,
	entriesOf,
	imageCount,
	isArchived,
	isJobRequest,
	lastToolResultText,
	mainConv,
	makeSession,
	PNG,
	PNG_B64,
	SVG_B64,
	setMemory,
	waitItem,
} from "./job-helpers.ts";

const NIGHT_SHIFT = fileURLToPath(new URL("../", import.meta.url));
const UNIICHAT = fileURLToPath(new URL("../../uniichat/", import.meta.url));

describe("Night Shift job execution and delivery", () => {
	let t: TestServer;
	let hub: ProviderHub;
	let pi: WorkspaceId;
	let boss: PagePerson;
	const handles: ProviderHandle[] = [];
	const tempDirs: string[] = [];

	before(async () => {
		hub = await startProviderHub();
		t = await testServer(
			{
				plugins: [UNIICHAT, NIGHT_SHIFT, TEST_HTTP_PROVIDER],
				leaveOut: onlyBuiltIns(...UNIICHAT_BUILT_INS),
			},
			context,
		);
		boss = await machineOwner(t, context);
		pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	});

	afterEach(async () => {
		for (const handle of handles.splice(0)) handle.dispose();
		for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
		assert.deepEqual(t.errors, [], "no unexpected server errors");
	});

	after(async () => {
		try {
			await t?.close(context);
		} finally {
			await hub?.close();
		}
	});

	async function newProvider(name: string, classifiers = false): Promise<ProviderHandle> {
		const handle = await hub.createProvider(t, { workspace: pi, by: boss, name, classifiers }, context);
		handles.push(handle);
		return handle;
	}

	async function newTempDir(prefix: string): Promise<FolderPath> {
		const dir = (await mkdtemp(join(tmpdir(), prefix))) as FolderPath;
		tempDirs.push(dir);
		return dir;
	}

	it("runs in a private session with chat memory, classifier zoom hints, unii_zoom/unii_date, and silent delivery", async () => {
		const chat = await newProvider("TeaChat", true);
		const sum = await newProvider("TeaSum");
		let jobStep = 0;
		let mainZoomStep = 0;
		const mainReqs: ChatRequest[] = [];
		const jobReqs: ChatRequest[] = [];

		sum.onChat(() => replyText("user: favourite tea is lapsang"));
		chat.onClassify(({ questions }) =>
			replyProbabilities(
				Object.fromEntries(
					Object.keys(questions).map((k) => [k, k === "has_relevant_memory" ? 0.92 : k === "m_0" ? 0.94 : 0.05]),
				),
			),
		);
		chat.onChat((req) => {
			if (isCompaction(req)) return replyText("summary");
			if (isJobRequest(req)) {
				jobReqs.push(req);
				if (++jobStep === 1) {
					return replyTools([
						{ id: "z1", name: "unii_zoom", arguments: { id: 0, n: 1 } },
						{ id: "d1", name: "unii_date", arguments: { id: 0 } },
					]);
				}
				return replyText(
					"Summary: Lapsang is **smoked**.\n\n# Tea\n\nIt is dried over pine.\n\n## Open Questions\n\n- Which brand?",
				);
			}
			mainReqs.push(req);
			if (userTextOf(req.messages).includes("open the report")) {
				if (++mainZoomStep === 1) return replyTools([{ name: "unii_zoom", arguments: { id: 2, n: 1 } }]);
				return replyText("Read the pine report.");
			}
			return replyText("Noted your tea.");
		});

		const session = await makeSession(t, pi, boss, chat.provider, "TeaMain");
		await setMemory(t, boss, session, true, sum.provider);

		await asPerson(t, boss, async (ctx) => {
			const { conv, agent, main } = await mainConv(session, ctx);
			await withTicks(conv, "send")!.submit(
				{
					parts: [`My favourite tea is lapsang. ${"t".repeat(NODE + 60)}`],
					whenBusy: "steer",
					requestId: uuidv7(),
				},
				ctx,
			);
			await until(
				agent.conversations,
				(c) => c.rows.find((r) => r.conversation === main)?.run.kind !== "busy",
				within("seed turn idle", ctx),
			);
			const mem = withTicks(await ctx.get(Memory, { session }), "read")!;
			await until(mem.status, (s) => s.built >= 2, within("seed summarized", ctx));
			await until(
				withTicks(conv, "read")!.view,
				(raw) => ((raw as ConversationView | null)?.entries ?? []).at(-1)?.kind === ViewEntry.kind,
				within("seed view written", ctx),
			);
		});
		const mainCountBefore = mainReqs.length;

		const [added, done] = await asPerson(t, boss, async (ctx) => {
			const inbox = withTicks(await ctx.get(Inbox, { session }), "edit")!;
			const made = await inbox.add({ title: "Tea", prompt: "What tea do I like?", run: true, zone: "UTC" }, ctx);
			const rows = await until(
				inbox.items,
				(list) => list.find((r) => r.id === made.id)?.remembered === true,
				within("Tea done and remembered", ctx),
			);
			return [made, rows.find((r) => r.id === made.id)!] as const;
		});

		assert.equal(done.state, "done");
		assert.equal(done.summary, "Lapsang is smoked.");
		assert.equal(done.questions, true);
		assert.equal(done.urgent, null);
		assert.notEqual(done.session, session);
		assert.equal(await isArchived(t, done.session!), true, "child work session archived");

		assert.equal(jobReqs.length, 2);
		const firstJobText = userTextOf(jobReqs[0]!.messages);
		assert.ok(firstJobText.includes("<memory>") && firstJobText.includes("0+1|user: favourite tea is lapsang"));
		assert.ok(firstJobText.includes("<memory-hints>"), "classifier zoom hints from Recall.look injected");
		assert.ok(firstJobText.includes("- 0+1|user: favourite tea is lapsang"), "recalled leaf bullet included");
		const secondJobRaw = JSON.stringify(jobReqs[1]!.messages);
		assert.ok(secondJobRaw.includes("My favourite tea is lapsang."), "unii_zoom opened message 0");
		assert.match(secondJobRaw, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/, "unii_date returned ISO date");

		await asPerson(t, boss, async (ctx) => {
			const { conv, agent, main } = await mainConv(session, ctx);
			await until(
				withTicks(conv, "read")!.view,
				(raw) => {
					const entries = (raw as ConversationView | null)?.entries ?? [];
					return entries.some((e) => e.kind === ReportEntry.kind) && entries.at(-1)?.kind === ViewEntry.kind;
				},
				within("ReportEntry and trailing ViewEntry written", ctx),
			);
			assert.equal(mainReqs.length, mainCountBefore, "main chat agent was NOT woken by quiet report");

			await withTicks(conv, "send")!.submit(
				{ parts: ["open the report"], whenBusy: "steer", requestId: uuidv7() },
				ctx,
			);
			await until(
				agent.conversations,
				(c) => c.rows.find((r) => r.conversation === main)?.run.kind !== "busy",
				within("main zoom turn idle", ctx),
			);
		});
		assert.ok(userTextOf(mainReqs.at(-2)!.messages).includes('2+1|plugin: [Night Shift] Report "Tea"'));
		assert.match(lastToolResultText(mainReqs.at(-1)!) ?? "", /It is dried over pine\./);
		assert.ok(added.id.length > 0);
	});

	it("withholds night_shift__* and ask tools from item agents while allowing subagents, and updates viewed/read marks", async () => {
		const chat = await newProvider("RestrictChat");
		const sum = await newProvider("RestrictSum");
		let step = 0;
		const jobReqs: ChatRequest[] = [];

		sum.onChat(() => replyText("summary"));
		chat.onChat((req) => {
			if (isCompaction(req)) return replyText("summary");
			if (!isJobRequest(req)) return replyText("ok");
			jobReqs.push(req);
			if (++step === 1) {
				return replyTools([
					{
						name: "codemode",
						arguments: {
							code: `
								const check = async (name) => {
									try { await tools[name]({}); return "ok"; } catch (e) { return String(e); }
								};
								return {
									night: await check("night_shift__list"),
									ask: await check("pi__things__workspace__ask"),
									sub: await check("pi__subagents__tools__list"),
								};
							`,
						},
					},
				]);
			}
			return replyText("Summary: Checked.\n\nAll checked.");
		});

		const session = await makeSession(t, pi, boss, chat.provider, "RestrictMain");
		await setMemory(t, boss, session, true, sum.provider);

		const item = await asPerson(t, boss, async (ctx) =>
			withTicks(await ctx.get(Inbox, { session }), "edit")!.add(
				{ title: "Alone", prompt: "Check", run: true, zone: "UTC" },
				ctx,
			),
		);
		const done = await waitItem(t, boss, session, item.id, (i) => i.remembered, "Alone done");
		assert.deepEqual([done.viewed, done.read], [false, false]);

		const secondJobRaw = JSON.stringify(jobReqs[1]!.messages);
		assert.match(secondJobRaw, /night_shift__list does not exist/, "item agent has no night_shift tools");
		assert.match(secondJobRaw, /ask does not exist/, "item agent has ask tools withheld");
		assert.match(secondJobRaw, /sub\\?":\s*\\?"ok/, "item agent can use subagents");

		await asPerson(t, boss, async (ctx) => {
			const inbox = withTicks(await ctx.get(Inbox, { session }), "edit")!;
			await inbox.viewed({}, ctx);
			await until(
				inbox.items,
				(rows) => {
					const found = rows.find((r) => r.id === item.id);
					return found?.viewed === true && found?.read === false;
				},
				within("marked viewed", ctx),
			);
			await inbox.read({ id: item.id }, ctx);
			await until(
				inbox.items,
				(rows) => rows.find((r) => r.id === item.id)?.read === true,
				within("marked read", ctx),
			);
		});
	});

	it("delivers multi-piece task images to the job, keeps PNG and SVG report images, and omits SVG from Recall.note", async () => {
		const chat = await newProvider("ImgChat");
		const sum = await newProvider("ImgSum");
		const jobReqs: ChatRequest[] = [];
		let drawnStep = 0;

		sum.onChat(() => replyText("summary line"));
		chat.onChat((req) => {
			if (isCompaction(req)) return replyText("summary");
			if (!isJobRequest(req)) return replyText("ok");
			jobReqs.push(req);
			if (userTextOf(req.messages).includes("Draw charts")) {
				if (++drawnStep === 1) {
					const cmd = `printf '%s' ${PNG_B64} | base64 -d > 'my chart.png' && printf '%s' ${SVG_B64} | base64 -d > diagram.svg`;
					return replyTools([{ name: "bash", arguments: { command: cmd } }]);
				}
				return replyText(
					"Summary: Drawn.\n\n![Chart](my%20chart.png) ![Diagram](diagram.svg) ![Gone](gone.png) ![Web](https://a.b/c.png)",
				);
			}
			return replyText("Summary: Saw image.\n\nLooked good.");
		});

		const session = await makeSession(t, pi, boss, chat.provider, "ImgMain");
		await setMemory(t, boss, session, true, sum.provider);

		const imgOnly = await asPerson(t, boss, async (ctx) => {
			const inbox = withTicks(await ctx.get(Inbox, { session }), "edit")!;
			await inbox.putImage(
				{ id: "task-img", at: 0, mimeType: "image/png", data: PNG_B64.slice(0, 40), last: false },
				ctx,
			);
			await inbox.putImage(
				{ id: "task-img", at: 1, mimeType: "image/png", data: PNG_B64.slice(40), last: true },
				ctx,
			);
			return inbox.add({ prompt: "", images: ["task-img"], run: true, zone: "UTC" }, ctx);
		});
		assert.equal(imgOnly.title, "Images");
		await waitItem(t, boss, session, imgOnly.id, (i) => i.remembered, "image-only item remembered");
		assert.equal(imageCount(jobReqs[0]!), 1, "job received attached task PNG");

		const drawn = await asPerson(t, boss, async (ctx) =>
			withTicks(await ctx.get(Inbox, { session }), "edit")!.add(
				{ title: "Drawn", prompt: "Draw charts", run: true, zone: "UTC" },
				ctx,
			),
		);
		await waitItem(t, boss, session, drawn.id, (i) => i.remembered, "drawn item remembered");

		await asPerson(t, boss, async (ctx) => {
			const inbox = await ctx.get(Inbox, { session });
			const full = await inbox.full({ id: drawn.id }, ctx);
			assert.deepEqual(
				full.shown.map((s) => s.path),
				["my%20chart.png", "diagram.svg"],
			);
			const pngRead = await inbox.image({ id: full.shown[0]!.id }, ctx);
			assert.equal(pngRead.mimeType, "image/png");
			assert.deepEqual(Buffer.from(pngRead.data), PNG);
			assert.equal((await inbox.image({ id: full.shown[1]!.id }, ctx)).mimeType, "image/svg+xml");

			const mem = withTicks(await ctx.get(Memory, { session }), "read")!;
			const status = await until(
				mem.status,
				(s) => s.built === s.count && s.lines.some((l) => l.text.includes('Report "Drawn"')),
				within("Drawn report in memory", ctx),
			);
			const line = status.lines.find((l) => l.text.includes('Report "Drawn"'))!;
			assert.equal((await mem.zoom({ id: line.id, n: 1 }, ctx)).original?.images, 1, "PNG stored, SVG skipped");
		});
	});

	it("runs parallel items while main chat is busy and delivers reports + urgent/asked/failed pings once idle", async () => {
		const chat = await newProvider("BusyChat");
		const sum = await newProvider("BusySum");
		const mainGate = gate<void>();
		let mainHits = 0;

		sum.onChat(() => replyText("summary"));
		chat.onChat(async (req, signal) => {
			if (isCompaction(req)) return replyText("summary");
			if (!isJobRequest(req)) {
				if (++mainHits === 1) {
					await mainGate.enter(signal);
					return replyText("Main finished.");
				}
				return replyText("Acknowledged ping.");
			}
			const text = userTextOf(req.messages);
			if (text.includes("QUIET_JOB")) return replyText("Summary: Quiet one.\n\nAll well.");
			if (text.includes("URGENT_JOB")) return replyText("[URGENT: site down]\nSummary: Down.\n\nSince noon.");
			if (text.includes("ASKED_JOB")) return replyText("Just words.");
			if (text.includes("BROKEN_JOB")) return replyError(400, { errorMessage: "invalid model: broken" });
			return replyText("Fallback");
		});

		const session = await makeSession(t, pi, boss, chat.provider, "ParallelMain");
		await setMemory(t, boss, session, true, sum.provider);

		await asPerson(t, boss, async (ctx) => {
			const { conv } = await mainConv(session, ctx);
			await withTicks(conv, "send")!.submit({ parts: ["Hold main"], whenBusy: "steer", requestId: uuidv7() }, ctx);
		});
		await mainGate.wait(within("main chat busy", context));

		const [quiet, urgent, asked, broken] = await asPerson(t, boss, async (ctx) => {
			const inbox = withTicks(await ctx.get(Inbox, { session }), "edit")!;
			const q = await inbox.add({ title: "Quiet", prompt: "QUIET_JOB", zone: "UTC" }, ctx);
			const u = await inbox.add({ title: "Urgent", prompt: "URGENT_JOB", zone: "UTC" }, ctx);
			const a = await inbox.add({ title: "Asked", prompt: "ASKED_JOB", ping: true, zone: "UTC" }, ctx);
			const b = await inbox.add({ title: "Broken", prompt: "BROKEN_JOB", ping: true, zone: "UTC" }, ctx);
			assert.equal((await inbox.run({}, ctx)).started, 4);
			return [q, u, a, b] as const;
		});

		for (const item of [quiet, urgent, asked]) {
			await waitItem(t, boss, session, item.id, (i) => i.state === "done", `${item.title} done`);
		}
		assert.match(
			(await waitItem(t, boss, session, broken.id, (i) => i.state === "failed", "Broken failed")).error,
			/broken/,
		);

		await asPerson(t, boss, async (ctx) => {
			const inbox = await ctx.get(Inbox, { session });
			for (const item of [quiet, urgent, asked]) {
				assert.equal(inbox.items.value.find((r) => r.id === item.id)!.remembered, false);
			}
		});
		assert.equal(mainHits, 1, "busy main chat was not interrupted");

		mainGate.release();
		for (const item of [quiet, urgent, asked]) {
			await waitItem(t, boss, session, item.id, (i) => i.remembered, `${item.title} remembered after idle`);
		}
		await asPerson(t, boss, async (ctx) => {
			const { conv, agent, main } = await mainConv(session, ctx);
			await until(
				withTicks(conv, "read")!.view,
				(raw) =>
					((raw as ConversationView | null)?.entries ?? []).filter((e) => e.kind === PingEntry.kind).length === 3,
				within("three PingEntry messages delivered", ctx),
			);
			await until(
				agent.conversations,
				(c) => c.rows.find((r) => r.conversation === main)?.run.kind !== "busy",
				within("main idle after pings", ctx),
			);
		});

		const entries = await entriesOf(t, boss, session);
		const pings = entries.filter((e) => e.kind === PingEntry.kind).map((e) => JSON.stringify(e.data));
		assert.equal(entries.filter((e) => e.kind === ReportEntry.kind).length, 3);
		assert.equal(pings.length, 3);
		const joined = pings.join("\n");
		assert.match(joined, /Urgent.*is done\. \[URGENT: site down\]/);
		assert.match(joined, /Asked.*is done/);
		assert.match(joined, /Broken.*failed: .*broken/);
		assert.doesNotMatch(joined, /Quiet/);
	});

	it("runs main-agent night_shift__add (with workspace image + bad-model failure) and night_shift__run end-to-end", async () => {
		const chat = await newProvider("AgentToolsChat");
		const sum = await newProvider("AgentToolsSum");
		const dir = await newTempDir("night-shift-agent-");
		await writeFile(join(dir, "input.png"), PNG);
		const jobReqs: ChatRequest[] = [];

		sum.onChat(() => replyText("summary"));
		chat.onChat((req) => {
			if (isCompaction(req)) return replyText("summary");
			if (isJobRequest(req)) {
				jobReqs.push(req);
				return replyText("Summary: Inspected picture.\n\nLooks great.");
			}
			const lastRes = lastToolResultText(req);
			if (lastRes !== undefined) return replyText(`Ran: ${lastRes}`);
			if (userTextOf(req.messages).includes("queue via tools")) {
				return replyTools([
					{
						name: "codemode",
						arguments: {
							code: `
								const pic = await tools.night_shift__add({ title: "Picture", prompt: "Look.", images: ["input.png"], ping: true });
								const bad = await tools.night_shift__add({
									title: "BadModel",
									prompt: "x",
									model: { provider: ${JSON.stringify(chat.provider)}, model: "no-such-model", thinking: "off" },
									run: true,
								});
								const started = await tools.night_shift__run({});
								return { picId: pic.id, badId: bad.id, started: started.started };
							`,
						},
					},
				]);
			}
			return replyText("Heard ping.");
		});

		const session = await makeSession(t, pi, boss, chat.provider, "AgentToolsMain", dir);
		await setMemory(t, boss, session, true, sum.provider);

		await asPerson(t, boss, async (ctx) => {
			const { conv } = await mainConv(session, ctx);
			await withTicks(conv, "send")!.submit(
				{ parts: ["queue via tools"], whenBusy: "steer", requestId: uuidv7() },
				ctx,
			);
		});

		await asPerson(t, boss, async (ctx) => {
			const inbox = await ctx.get(Inbox, { session });
			const rows = await until(
				inbox.items,
				(list) =>
					list.some((r) => r.title === "BadModel" && r.state === "failed") &&
					list.some((r) => r.title === "Picture" && r.remembered),
				within("BadModel failed and Picture remembered", ctx),
			);
			assert.match(rows.find((r) => r.title === "BadModel")!.error, /couldn't start/);
		});
		assert.equal(jobReqs.length, 1);
		assert.equal(imageCount(jobReqs[0]!), 1, "agent-uploaded PNG reached job model");
		await chat.waitChat(
			(req) => !isJobRequest(req) && !isCompaction(req) && userTextOf(req.messages).includes('"Picture"'),
			within("Picture ping woke main chat", context),
		);
	});
});
