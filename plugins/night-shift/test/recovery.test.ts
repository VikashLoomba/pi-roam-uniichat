// Focused real-worker integration tests for Night Shift cancellation, silence, races, hold/letGo, and restart
// recovery (`testServer` + stateless `vikash.test-provider`, zero source-patching, zero fixed sleeps):
// - Subagent completion wait (`watchTaskGraph`, Bug B3) and Stop terminating subagent + child PID
// - Restored stopped work session silences with zero extra model calls (Bug B2)
// - Orphaned work session restored after item deletion silences via `Worked` doc with zero extra model calls (Bug B2b)
// - Delete-while-attending race skips ghost reports/pings (Bug A1)
// - Held while memory off -> `letGo` releases both queued and ended items
// - In-flight item continues across `t.restart()` and missed-3-nights schedule recovers once on startup.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	type FolderPath,
	sleep,
	until,
	uuidv7,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { SessionStart } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner as machineOwner,
	type PagePerson,
	refused,
	type TestServer,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { onlyBuiltIns, UNIICHAT_BUILT_INS } from "../../../test/built-ins.ts";
import {
	gate,
	type ProviderHandle,
	type ProviderHub,
	replyText,
	replyTools,
	startProviderHub,
	TEST_HTTP_PROVIDER,
} from "../../../test/provider/controller.ts";
import { isCompaction, userTextOf } from "../../uniichat/test/session-helpers.ts";
import { Inbox, PingEntry, ReportEntry } from "../contract.ts";
import { attend } from "../run.ts";
import { Store } from "../store.ts";
import {
	alive,
	asPerson,
	entriesOf,
	isArchived,
	isHelperRequest,
	isJobRequest,
	mainConv,
	makeSession,
	setMemory,
	waitItem,
} from "./job-helpers.ts";

const NIGHT_SHIFT = fileURLToPath(new URL("../", import.meta.url));
const UNIICHAT = fileURLToPath(new URL("../../uniichat/", import.meta.url));
const DAY = 24 * 3_600_000;

describe("cancellation, silence, races, and hold/letGo", () => {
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

	async function newProvider(name: string): Promise<ProviderHandle> {
		const handle = await hub.createProvider(t, { workspace: pi, by: boss, name }, context);
		handles.push(handle);
		return handle;
	}

	it("waits for subagents via watchTaskGraph (Bug B3) and terminates subagent + child PID on Stop", async () => {
		const chat = await newProvider("SubStopChat");
		const sum = await newProvider("SubStopSum");
		const dir = (await mkdtemp(join(tmpdir(), "night-shift-pid-"))) as FolderPath;
		tempDirs.push(dir);
		const pidFile = join(dir, "child.pid");
		let mainJobCalls = 0;
		let helperCalls = 0;

		sum.onChat(() => replyText("summary"));
		chat.onChat((req) => {
			if (isCompaction(req)) return replyText("summary");
			if (isHelperRequest(req)) {
				if (++helperCalls === 1) {
					return replyTools([{ name: "bash", arguments: { command: `echo $$ > ${pidFile}; sleep 600` } }]);
				}
				return replyText("Helper done.");
			}
			if (isJobRequest(req)) {
				if (++mainJobCalls === 1) {
					return replyTools([
						{
							name: "codemode",
							arguments: {
								code: `return await tools.pi__subagents__tools__spawn({ name: "Helper", task: "Run sleeper" });`,
							},
						},
					]);
				}
				return replyText("Started a helper.");
			}
			return replyText("ok");
		});

		const session = await makeSession(t, pi, boss, chat.provider, "SubStopMain");
		await setMemory(t, boss, session, true, sum.provider);

		const item = await asPerson(t, boss, async (ctx) =>
			withTicks(await ctx.get(Inbox, { session }), "edit")!.add(
				{ title: "SubTask", prompt: "Spawn helper", run: true, zone: "UTC" },
				ctx,
			),
		);

		const waitPid = within("subagent child PID written", context);
		let pid = 0;
		while (!pid) {
			const text = await readFile(pidFile, "utf8").catch(() => "");
			if (text.trim()) pid = Number(text.trim());
			else await sleep(20, waitPid);
		}
		await chat.waitChat((req) => isJobRequest(req) && mainJobCalls >= 2, within("main job replied early", context));
		assert.equal(alive(pid), true, "child process running");

		await asPerson(t, boss, async (ctx) => {
			const inbox = withTicks(await ctx.get(Inbox, { session }), "edit")!;
			assert.equal(inbox.items.value.find((r) => r.id === item.id)!.state, "running");
			await refused(inbox.change({ id: item.id, prompt: "Nope" }, ctx), "invalid");
			await inbox.stop({ id: item.id }, ctx);
		});

		const stopped = await waitItem(t, boss, session, item.id, (i) => i.state === "stopped", "item stopped");
		assert.deepEqual([stopped.viewed, stopped.read], [true, true]);
		assert.equal(await isArchived(t, stopped.session!), true, "stopped work session archived");

		const waitDead = within("child PID terminated after Stop", context);
		while (alive(pid)) await sleep(20, waitDead);
	});

	it("silences a restored stopped work session with zero extra model calls (Bug B2)", async () => {
		const chat = await newProvider("SilenceB2Chat");
		const sum = await newProvider("SilenceB2Sum");
		const turnGate = gate<void>();
		let jobCalls = 0;

		sum.onChat(() => replyText("summary"));
		chat.onChat(async (req, signal) => {
			if (isCompaction(req)) return replyText("summary");
			if (!isJobRequest(req)) return replyText("ok");
			jobCalls++;
			await turnGate.enter(signal);
			return replyText("Should not finish");
		});

		const session = await makeSession(t, pi, boss, chat.provider, "SilenceB2Main");
		await setMemory(t, boss, session, true, sum.provider);

		const item = await asPerson(t, boss, async (ctx) =>
			withTicks(await ctx.get(Inbox, { session }), "edit")!.add(
				{ title: "Stop1", prompt: "Hold", run: true, zone: "UTC" },
				ctx,
			),
		);
		await turnGate.wait(within("item mid-turn", context));
		await asPerson(t, boss, async (ctx) =>
			withTicks(await ctx.get(Inbox, { session }), "edit")!.stop({ id: item.id }, ctx),
		);
		const work = (await waitItem(t, boss, session, item.id, (i) => i.state === "stopped", "item stopped")).session!;
		const callsAfterStop = jobCalls;
		turnGate.release();

		await asPerson(t, boss, async (ctx) => {
			const parent = withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!;
			await parent.archiveWorkspace({ workspace: work, archived: false }, ctx);
		});
		await t.host.root(async (ctx) => void (await ctx.get(SessionStart, { session: work })), context);
		const waitIdle = within("restored work silenced and idled out", context);
		while (work in (await t.workers(waitIdle))) await sleep(25, waitIdle);
		assert.equal(jobCalls, callsAfterStop, "Bug B2: zero extra model calls when stopped work session restored");
	});

	it("silences an orphaned work session restored after item deletion via Worked doc (Bug B2b)", async () => {
		const chat = await newProvider("SilenceB2bChat");
		const sum = await newProvider("SilenceB2bSum");
		const turnGate = gate<void>();
		let jobCalls = 0;

		sum.onChat(() => replyText("summary"));
		chat.onChat(async (req, signal) => {
			if (isCompaction(req)) return replyText("summary");
			if (!isJobRequest(req)) return replyText("ok");
			jobCalls++;
			await turnGate.enter(signal);
			return replyText("Should not finish");
		});

		const session = await makeSession(t, pi, boss, chat.provider, "SilenceB2bMain");
		await setMemory(t, boss, session, true, sum.provider);

		const item = await asPerson(t, boss, async (ctx) =>
			withTicks(await ctx.get(Inbox, { session }), "edit")!.add(
				{ title: "StopDel", prompt: "Hold", run: true, zone: "UTC" },
				ctx,
			),
		);
		await turnGate.wait(within("item mid-turn", context));
		const work = (await waitItem(t, boss, session, item.id, (i) => i.session !== null, "work session created"))
			.session!;
		await asPerson(t, boss, async (ctx) =>
			withTicks(await ctx.get(Inbox, { session }), "edit")!.remove({ id: item.id }, ctx),
		);
		const callsAfterDelete = jobCalls;
		turnGate.release();

		await asPerson(t, boss, async (ctx) => {
			const parent = withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!;
			await parent.archiveWorkspace({ workspace: work, archived: false }, ctx);
		});
		await t.host.root(async (ctx) => void (await ctx.get(SessionStart, { session: work })), context);
		const waitIdle = within("orphaned work silenced and idled out", context);
		while (work in (await t.workers(waitIdle))) await sleep(25, waitIdle);
		assert.equal(jobCalls, callsAfterDelete, "Bug B2b: zero extra model calls on orphaned restored work session");
	});

	it("skips ghost reports/pings if an item is deleted before attend() delivers (Bug A1)", async () => {
		const chat = await newProvider("GhostChat");
		const sum = await newProvider("GhostSum");
		const mainGate = gate<void>();
		let blockedMain = false;

		sum.onChat(() => replyText("summary"));
		chat.onChat(async (req, signal) => {
			if (isCompaction(req)) return replyText("summary");
			if (!isJobRequest(req) && !blockedMain) {
				blockedMain = true;
				await mainGate.enter(signal);
				return replyText("main done");
			}
			if (isJobRequest(req)) return replyText("[URGENT: ghost]\nSummary: Ghost report.\n\nNo images here.");
			return replyText("main follow-up");
		});

		const session = await makeSession(t, pi, boss, chat.provider, "GhostMain");
		await setMemory(t, boss, session, true, sum.provider);

		await asPerson(t, boss, async (ctx) => {
			const { conv } = await mainConv(session, ctx);
			await withTicks(conv, "send")!.submit({ parts: ["Hold busy"], whenBusy: "steer", requestId: uuidv7() }, ctx);
		});
		await mainGate.wait(within("main busy", context));

		const item = await asPerson(t, boss, async (ctx) =>
			withTicks(await ctx.get(Inbox, { session }), "edit")!.add(
				{ title: "Ghost", prompt: "Write ghost report", ping: true, run: true, zone: "UTC" },
				ctx,
			),
		);
		await waitItem(t, boss, session, item.id, (i) => i.state === "done", "Ghost finished while main busy");

		// Wait until clock's first attend() closes the work session and backs off to BUSY (~3s) so no Recall.note is in flight.
		const waitBackoff = within("clock closed work session and backed off on busy main", context);
		let staleWork = await t.host.root(
			async (ctx) => (await ctx.get(Store, {})).one({ session, id: item.id }, ctx),
			waitBackoff,
		);
		while (!staleWork.closed || staleWork.wakeAt <= Date.now() || staleWork.wakeAt - Date.now() > 5_000) {
			await sleep(20, waitBackoff);
			staleWork = await t.host.root(
				async (ctx) => (await ctx.get(Store, {})).one({ session, id: item.id }, ctx),
				waitBackoff,
			);
		}
		assert.equal(staleWork.remembered, false);

		await asPerson(t, boss, async (ctx) =>
			withTicks(await ctx.get(Inbox, { session }), "edit")!.remove({ id: item.id }, ctx),
		);
		mainGate.release();
		await asPerson(t, boss, async (ctx) => {
			const { agent, main } = await mainConv(session, ctx);
			await until(
				agent.conversations,
				(c) => c.rows.find((r) => r.conversation === main)?.run.kind !== "busy",
				within("main idle", ctx),
			);
		});

		await t.host.root(async (ctx) => attend(t.host, await ctx.get(Store, {}), staleWork, ctx), context);
		const entries = await entriesOf(t, boss, session);
		assert.equal(entries.filter((e) => e.kind === ReportEntry.kind).length, 0, "no ghost ReportEntry");
		assert.equal(entries.filter((e) => e.kind === PingEntry.kind).length, 0, "no ghost PingEntry");
	});

	it("holds queued and ended items while memory is off and lets both go when memory turns back on", async () => {
		const chat = await newProvider("HoldChat");
		const sum = await newProvider("HoldSum");
		const runGate = gate<void>();

		sum.onChat(() => replyText("summary"));
		chat.onChat(async (req, signal) => {
			if (isCompaction(req)) return replyText("summary");
			if (isJobRequest(req) && userTextOf(req.messages).includes("HOLD_ENDED")) {
				await runGate.enter(signal);
				return replyText("Summary: Finished while off.\n\nHeld report.");
			}
			return replyText("Summary: Ran after letGo.\n\nQueued report.");
		});

		const session = await makeSession(t, pi, boss, chat.provider, "HoldMain");
		await setMemory(t, boss, session, true, sum.provider);

		const [queuedItem, endedItem] = await asPerson(t, boss, async (ctx) => {
			const inbox = withTicks(await ctx.get(Inbox, { session }), "edit")!;
			return [
				await inbox.add({ title: "HeldQueued", prompt: "HOLD_QUEUED", zone: "UTC" }, ctx),
				await inbox.add({ title: "HeldEnded", prompt: "HOLD_ENDED", run: true, zone: "UTC" }, ctx),
			] as const;
		});
		await runGate.wait(within("endedItem mid-run", context));

		await setMemory(t, boss, session, false);
		await t.host.root(async (ctx) => (await ctx.get(Store, {})).run({ session, id: queuedItem.id }, ctx), context);
		await waitItem(t, boss, session, queuedItem.id, (i) => i.held && i.state === "queued", "queued item held");

		runGate.release();
		const heldEnded = await waitItem(
			t,
			boss,
			session,
			endedItem.id,
			(i) => i.state === "done" && i.held && !i.remembered,
			"ended item held while memory off",
		);
		assert.equal(heldEnded.remembered, false);

		await setMemory(t, boss, session, true, sum.provider);
		await waitItem(
			t,
			boss,
			session,
			queuedItem.id,
			(i) => i.remembered && !i.held,
			"queued item released & remembered",
		);
		await waitItem(
			t,
			boss,
			session,
			endedItem.id,
			(i) => i.remembered && !i.held,
			"ended item released & remembered",
		);
	});
});

describe("restart continuation and missed-night startup recovery", () => {
	it("continues an in-flight item cleanly across t.restart() and remembers its report once", async () => {
		const hub = await startProviderHub();
		let t = await testServer(
			{
				plugins: [UNIICHAT, NIGHT_SHIFT, TEST_HTTP_PROVIDER],
				leaveOut: onlyBuiltIns(...UNIICHAT_BUILT_INS),
			},
			context,
		);
		try {
			const boss = await machineOwner(t, context);
			const pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
			const chat = await hub.createProvider(t, { workspace: pi, by: boss, name: "RestartChat" }, context);
			const sum = await hub.createProvider(t, { workspace: pi, by: boss, name: "RestartSum" }, context);
			const turnGate = gate<void>();

			sum.onChat(() => replyText("summary"));
			chat.onChat(async (req, signal) => {
				if (isCompaction(req)) return replyText("summary");
				if (!isJobRequest(req)) return replyText("ok");
				await turnGate.enter(signal);
				return replyText("Summary: Kept across restart.\n\nWent on.");
			});

			const session = await makeSession(t, pi, boss, chat.provider, "RestartMain");
			await setMemory(t, boss, session, true, sum.provider);

			const kept = await asPerson(t, boss, async (ctx) =>
				withTicks(await ctx.get(Inbox, { session }), "edit")!.add(
					{ title: "Kept", prompt: "Go on", run: true, zone: "UTC" },
					ctx,
				),
			);
			await turnGate.wait(within("job mid-turn before restart", context));

			t = await t.restart(context);
			turnGate.release();

			const done = await waitItem(
				t,
				boss,
				session,
				kept.id,
				(i) => i.remembered,
				"kept item remembered after restart",
			);
			assert.equal(done.state, "done");
			assert.equal(done.summary, "Kept across restart.");
			assert.equal((await entriesOf(t, boss, session)).filter((e) => e.kind === ReportEntry.kind).length, 1);
			assert.deepEqual(t.errors, [], "zero server errors across restart");
		} finally {
			await t.close(context);
			await hub.close();
		}
	});

	it("recovers a 3-night missed schedule once on startup via the real unmodified server clock", async () => {
		const hub = await startProviderHub();
		let t = await testServer(
			{
				plugins: [UNIICHAT, NIGHT_SHIFT, TEST_HTTP_PROVIDER],
				leaveOut: onlyBuiltIns(...UNIICHAT_BUILT_INS),
			},
			context,
		);
		try {
			const boss = await machineOwner(t, context);
			const pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
			const chat = await hub.createProvider(t, { workspace: pi, by: boss, name: "MissedChat" }, context);
			const sum = await hub.createProvider(t, { workspace: pi, by: boss, name: "MissedSum" }, context);
			sum.onChat(() => replyText("summary"));
			chat.onChat((req) =>
				isCompaction(req) ? replyText("summary") : replyText("Summary: Ran late.\n\nRecovered."),
			);

			const session = await makeSession(t, pi, boss, chat.provider, "MissedMain");
			await setMemory(t, boss, session, true, sum.provider);

			// Use a future `from` date so the live clock cannot fire at 01:59:59 UTC before `t.stop()`.
			const futureDay = new Date(Date.now() + 2 * DAY).toISOString().slice(0, 10);
			const late = await asPerson(t, boss, async (ctx) => {
				const inbox = withTicks(await ctx.get(Inbox, { session }), "edit")!;
				await inbox.setShift(
					{ on: true, schedule: { every: "days", time: "02:00", from: futureDay }, zone: "UTC" },
					ctx,
				);
				return inbox.add({ title: "Late", prompt: "Run late", zone: "UTC" }, ctx);
			});

			// Stop server cleanly (preserving dataDir) and age persisted `shifts.wakeAt` back 3 days in SQLite.
			const dataDir = t.dataDir;
			await t.stop(context);
			const db = new DatabaseSync(join(dataDir, "server", "store.sqlite"));
			try {
				const updated = db
					.prepare(
						`UPDATE "vikash.uniichat-nightshift.store:vikash.uniichat-nightshift.shifts" SET "wakeAt" = ? WHERE "session" = ?`,
					)
					.run(Date.now() - 3 * DAY, session);
				assert.equal(updated.changes, 1, "aged persisted shift row");
			} finally {
				db.close();
			}

			t = await testServer(
				{
					dataDir,
					plugins: [UNIICHAT, NIGHT_SHIFT, TEST_HTTP_PROVIDER],
					leaveOut: onlyBuiltIns(...UNIICHAT_BUILT_INS),
				},
				context,
			);

			const done = await waitItem(t, boss, session, late.id, (i) => i.remembered, "late item ran on startup");
			assert.equal(done.state, "done");
			assert.equal(done.summary, "Ran late.");
			await asPerson(t, boss, async (ctx) => {
				const inbox = await ctx.get(Inbox, { session });
				assert.ok(inbox.shift.value.next !== null && inbox.shift.value.next > Date.now(), "next moved to future");
				assert.match(new Date(inbox.shift.value.next!).toISOString(), /T02:00:00\.000Z$/);
			});
			assert.deepEqual(t.errors, [], "zero server errors on missed-night startup");
		} finally {
			await t.close(context);
			await hub.close();
		}
	});
});
