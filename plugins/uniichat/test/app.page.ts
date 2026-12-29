// Full-page browser smoke test for UniiChat (`openPage`):
// Why full-page: verifies the `/?app=vikash.uniichat.app` app route in Pi Roam's real chrome, `ViewEntry` rendering
// with zero height, inline `HintsEntry` rendering and click-to-peek inside the real transcript, and persistence across
// a full browser reload via `HomeChat`.
// Fine-grained UI controls, roles, faults, and StrictMode behavior are covered by `panel.test.tsx`, `app.test.tsx`,
// and `hints-row.test.tsx`.
import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	BROWSER_SKIP,
	DESKTOP,
	openPage,
	owner,
	TEST_MODEL_PROVIDER,
	testModelProvider,
} from "@earendil-works/pi-roam/v1/testing";
import {
	replyProbabilities,
	replyText,
	startProviderHub,
	TEST_HTTP_PROVIDER,
} from "../../../test/provider/controller.ts";
import { NODE } from "../tree.ts";
import { isCompaction } from "./session-helpers.ts";

const UNIICHAT = fileURLToPath(new URL("../", import.meta.url));

it(
	"opens UniiChat via app route, hides ViewEntry in the real transcript, and restores across browser reload",
	{ skip: BROWSER_SKIP },
	async () => {
		const page = await openPage(
			{
				plugins: [UNIICHAT, TEST_MODEL_PROVIDER],
				viewport: DESKTOP,
				as: async (server, ctx) => {
					const by = await owner(server, ctx);
					const workspace = await server.host.root(async (c) => (await c.get(Things, {})).pi({}, c), ctx);
					await testModelProvider(server, { workspace, by }, ctx);
					return by;
				},
			},
			context,
		);
		const b = page.browser;
		try {
			await page.open("/?app=vikash.uniichat.app");
			await b.wait(
				`document.querySelector('[data-unii-create]:enabled')?.checkVisibility({ visibilityProperty: true, opacityProperty: true })`,
			);
			await b.click("[data-unii-create]");
			await b.wait(`document.querySelector('[data-unii-toggle]') && !document.querySelector('[data-unii-panel]')`);
			await b.click("[data-unii-toggle]");
			await b.wait(`document.querySelector('[data-unii-panel][data-enabled="true"]')`);

			await b.type('[data-composer] [contenteditable="true"]', "I collect cacti.");
			await b.click("[data-composer-send]");
			await b.wait(`document.querySelector('[data-unii-panel]')?.textContent.includes('2 of 2 pages')`);

			// ViewEntry written after idle sits in the transcript list with zero rendered height.
			await b.wait(`document.querySelector('[data-transcript-entry="vikash.uniichat.view"]') !== null`);
			assert.equal(
				await b.evaluate<number>(
					`document.querySelector('[data-transcript-entry="vikash.uniichat.view"]').getBoundingClientRect().height`,
				),
				0,
			);

			// Reload restores the pinned session and its memory tree.
			await b.reload();
			await b.wait(
				`document.querySelector('[data-unii-toggle]')?.checkVisibility({ visibilityProperty: true, opacityProperty: true })`,
			);
			await b.click("[data-unii-toggle]");
			await b.wait(
				`document.querySelector('[data-unii-hints]') !== null && document.querySelector('[data-unii-line="0"]') !== null`,
			);
			await b.click('[data-unii-line="0"]');
			await b.wait(`document.querySelector('[data-unii-original]') !== null`);
			assert.match(await b.text("[data-unii-original]"), /I collect cacti/);

			await b.leave();
			assert.deepEqual(b.errors, [], "zero browser errors or warnings");
			assert.deepEqual(page.server.errors, [], "zero server errors");
		} finally {
			await page.close(context);
		}
	},
);

it(
	"renders inline zoom hints beneath the user turn in the real transcript and peeks originals via Memory.zoom",
	{ skip: BROWSER_SKIP },
	async () => {
		const hub = await startProviderHub();
		let handle: Awaited<ReturnType<typeof hub.createProvider>> | undefined;
		const page = await openPage(
			{
				plugins: [UNIICHAT, TEST_HTTP_PROVIDER],
				viewport: DESKTOP,
				as: async (server, ctx) => {
					const by = await owner(server, ctx);
					const workspace = await server.host.root(async (c) => (await c.get(Things, {})).pi({}, c), ctx);
					handle = await hub.createProvider(server, { workspace, by, name: "LiveCls", classifiers: true }, ctx);
					handle.onChat((req) =>
						isCompaction(req) ? replyText("user: deployment checklist summary") : replyText("Got it."),
					);
					handle.onClassify(({ questions }) =>
						replyProbabilities(
							Object.fromEntries(
								Object.keys(questions).map((k) => [
									k,
									k === "has_relevant_memory" ? 0.92 : k === "m_0" ? 0.91 : 0.05,
								]),
							),
						),
					);
					return by;
				},
			},
			context,
		);
		const b = page.browser;
		try {
			await page.open("/?app=vikash.uniichat.app");
			await b.wait(
				`document.querySelector('[data-unii-create]:enabled')?.checkVisibility({ visibilityProperty: true, opacityProperty: true })`,
			);
			await b.click("[data-unii-create]");
			await b.wait(`document.querySelector('[data-unii-toggle]') && !document.querySelector('[data-unii-panel]')`);
			await b.click("[data-unii-toggle]");
			await b.wait(`document.querySelector('[data-unii-panel][data-enabled="true"]')`);

			// Submit a long message (> NODE bytes) so line 0+1 qualifies for zoom hints on the next turn.
			const longPrompt = `Secret greenhouse watering schedule ${"w".repeat(NODE + 60)}`;
			await b.type('[data-composer] [contenteditable="true"]', longPrompt);
			await b.click("[data-composer-send]");
			await b.wait(`document.querySelector('[data-unii-panel]')?.textContent.includes('2 of 2 pages')`);

			// Submit a follow-up question that triggers zoom hints.
			await b.type('[data-composer] [contenteditable="true"]', "What was the greenhouse schedule?");
			await b.click("[data-composer-send]");

			// Inline HintsEntry renders right in the real transcript with clean summary text (no wire prefixes).
			await b.wait(
				`document.querySelector('[data-transcript-entry="vikash.uniichat.hints"] [data-unii-hint-row]') !== null`,
			);
			await b.wait(`document.querySelector('[data-unii-panel]')?.textContent.includes('4 of 4 pages')`);
			const hintText = await b.text('[data-transcript-entry="vikash.uniichat.hints"]');
			assert.match(hintText, /Recalled 1 memory/);
			assert.match(hintText, /You/);
			assert.match(hintText, /deployment checklist summary/);
			assert.match(hintText, /#0/);
			assert.ok(!hintText.includes("<memory-hints>"), "no hints XML prefix in transcript indicator");
			assert.ok(!hintText.includes("0+1|"), "no raw id+n| wire syntax in transcript indicator");

			// Click the hint row to peek the original message via Memory.zoom (cancelling auto-collapse).
			await b.click('[data-unii-hint-item="0"]');
			await b.wait(`document.querySelector('[data-unii-hint-original]') !== null`);
			assert.match(await b.text("[data-unii-hint-original]"), /Secret greenhouse watering schedule/);

			// Wait for the transcript's follow-end ResizeObserver scroll to settle after the peek box expands.
			await b.wait(
				`(() => {
					const el = document.querySelector('[data-unii-hint-trigger]');
					if (!el) return false;
					const top = Math.round(el.getBoundingClientRect().top);
					const prev = window.__hintTriggerTop;
					window.__hintTriggerTop = top;
					return prev === top;
				})()`,
			);

			// Manual toggle collapses cleanly.
			await b.click("[data-unii-hint-trigger]");
			await b.wait(`document.querySelector('[data-unii-hint-row]')?.getAttribute('data-open') === 'false'`);

			await b.leave();
			assert.deepEqual(b.errors, [], "zero browser errors or warnings");
			assert.deepEqual(page.server.errors, [], "zero server errors");
		} finally {
			handle?.dispose();
			try {
				await page.close(context);
			} finally {
				await hub.close();
			}
		}
	},
);
