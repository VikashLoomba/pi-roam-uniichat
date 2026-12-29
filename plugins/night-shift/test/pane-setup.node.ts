// Node-side setup helpers for Night Shift browser component tests (`pane.test.tsx`), run against the case's own
// real server via `caseServer()`.
import assert from "node:assert/strict";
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
import type { Item } from "../contract.ts";
import { read as readReport } from "../report.ts";
import { Store } from "../store.ts";

const FAUX_1 = "faux-1" as ModelId;
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const SVG_B64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"></svg>').toString("base64");

/** Creates a session in `workspace` with built-in `TEST_MODEL_PROVIDER`, optionally enabling UniiChat memory. */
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
				name: options.name ?? "Chat",
				input: { model: { provider, model: FAUX_1, thinking: "off" } },
				by: { kind: "person", person: boss.person },
			},
			ctx,
		);
		return sessionOf(made.workspace);
	}, context);

	if (options.enabled) {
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

/** Seeds a queued item via `Store` directly (no worker spawn). */
export async function seedQueued(
	session: SessionId,
	draft: { readonly title?: string; readonly prompt: string; readonly archived?: boolean },
): Promise<Item> {
	const server = caseServer();
	return server.host.root(async (ctx) => {
		const store = await ctx.get(Store, {});
		const item = await store.add(
			{
				session,
				draft: {
					prompt: draft.prompt,
					...(draft.title === undefined ? {} : { title: draft.title }),
					zone: "UTC",
				},
			},
			ctx,
		);
		if (draft.archived) return store.setArchived({ session, id: item.id, archived: true }, ctx);
		return item;
	}, context);
}

/** Seeds a completed report item (with optional task PNG, report PNG + SVG, urgent/questions/viewed/read/remembered). */
export async function seedDone(
	session: SessionId,
	options: {
		readonly title: string;
		readonly prompt: string;
		readonly report: string;
		readonly taskImage?: boolean;
		readonly reportImages?: boolean;
		readonly archived?: boolean;
		readonly remembered?: boolean;
		readonly viewed?: boolean;
		readonly read?: boolean;
	},
): Promise<Item> {
	const server = caseServer();
	return server.host.root(async (ctx) => {
		const store = await ctx.get(Store, {});
		const taskImages: string[] = [];
		if (options.taskImage) {
			const id = `task-${Date.now()}-${Math.random().toString(36).slice(2)}`;
			await store.putImage(
				{ session, piece: { id, at: 0, mimeType: "image/png", data: PNG_B64, last: true }, allowSvg: false },
				ctx,
			);
			taskImages.push(id);
		}
		const shown: { id: string; path: string }[] = [];
		if (options.reportImages) {
			const pngId = `rep-png-${Date.now()}-${Math.random().toString(36).slice(2)}`;
			const svgId = `rep-svg-${Date.now()}-${Math.random().toString(36).slice(2)}`;
			await store.putImage(
				{ session, piece: { id: pngId, at: 0, mimeType: "image/png", data: PNG_B64, last: true }, allowSvg: true },
				ctx,
			);
			await store.putImage(
				{
					session,
					piece: { id: svgId, at: 0, mimeType: "image/svg+xml", data: SVG_B64, last: true },
					allowSvg: true,
				},
				ctx,
			);
			shown.push({ id: pngId, path: "chart.png" }, { id: svgId, path: "diagram.svg" });
		}
		const item = await store.add(
			{
				session,
				draft: { title: options.title, prompt: options.prompt, images: taskImages, run: true, zone: "UTC" },
			},
			ctx,
		);
		const parsed = readReport(options.report);
		const end = {
			state: "done" as const,
			report: parsed.report,
			summary: parsed.summary,
			preview: parsed.preview,
			questions: parsed.questions,
			shown,
			...(parsed.urgent === undefined ? {} : { urgent: parsed.urgent }),
		};
		assert.equal(await store.end({ id: item.id, attempt: 1, end }, ctx), true, "seeded item ended cleanly");
		if (options.remembered) await store.remembered({ id: item.id, attempt: 1 }, ctx);
		await store.told({ id: item.id, attempt: 1 }, ctx);
		if (options.viewed) await store.viewed({ session }, ctx);
		if (options.read) await store.read({ session, id: item.id }, ctx);
		if (options.archived) await store.setArchived({ session, id: item.id, archived: true }, ctx);
		return store.item({ session, id: item.id }, ctx);
	}, context);
}
