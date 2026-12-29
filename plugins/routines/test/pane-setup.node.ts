// Node-side setup helpers for Routines browser component tests (`pane.test.tsx`), run against the case's own real
// server via `caseServer()`.
import {
	BACKGROUND_CONTEXT as context,
	type SessionId,
	sessionOf,
	until,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { caseServer, owner, testModelProvider, within } from "@earendil-works/pi-roam/v1/testing";
import { Memory } from "../../uniichat/contract.ts";
import { type Draft, type Routine, Routines } from "../contract.ts";
import { Store } from "../store.ts";

const FAUX_1 = "faux-1" as ModelId;

/** Creates a session in `workspace` with a built-in `TEST_MODEL_PROVIDER`, optionally enabling UniiChat memory. */
export async function makeSession(
	workspace: WorkspaceId,
	options: { readonly enabled?: boolean; readonly name?: string } = {},
): Promise<SessionId> {
	const server = caseServer();
	const boss = await owner(server, context);
	const provider = await testModelProvider(server, { workspace, by: boss, name: "Faux", script: ["ok"] }, context);
	const session = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace,
				name: options.name ?? "RoutinesChat",
				input: { model: { provider, model: FAUX_1, thinking: "off" } },
				by: { kind: "person", person: boss.person },
			},
			ctx,
		);
		return sessionOf(made.workspace);
	}, context);

	if (options.enabled ?? true) {
		const client = await server.client(boss, context);
		try {
			await client.root(async (ctx) => {
				const mem = withTicks(await ctx.get(Memory, { session }), "configure")!;
				await mem.setMemory({ enabled: true, summarizer: null }, ctx);
				await until(mem.status, (s) => s.enabled, within("memory enabled", ctx));
			}, context);
		} finally {
			await client.close(context);
		}
	}
	return session;
}

/** Creates a routine in `session` as the machine owner through the real `Routines` contract. */
export async function createRoutine(session: SessionId, draft: Draft): Promise<Routine> {
	const server = caseServer();
	const boss = await owner(server, context);
	const client = await server.client(boss, context);
	try {
		return await client.root(async (ctx) => {
			const routines = withTicks(await ctx.get(Routines, { session }), "edit")!;
			return routines.create(draft, ctx);
		}, context);
	} finally {
		await client.close(context);
	}
}

/** Transitions a routine in `session` into `paused`, `held`, or `retrying` via the server `Store` for UI state tests. */
export async function setRoutineState(
	session: SessionId,
	routine: Pick<Routine, "id" | "next">,
	state: "paused" | "held" | "retrying",
): Promise<void> {
	const server = caseServer();
	await server.host.root(async (ctx) => {
		const store = await ctx.get(Store, {});
		if (state === "paused") {
			await store.setPaused({ session, id: routine.id, paused: true }, ctx);
			return;
		}
		await store.failed(
			{
				id: routine.id,
				dueAt: routine.next,
				// Push wakeAt far enough ahead for `retrying` so the live server clock stays quiet during the UI assertion.
				now: Date.now() + 3_600_000,
				held: state === "held",
			},
			ctx,
		);
	}, context);
}
