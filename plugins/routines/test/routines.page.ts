// Full-page browser smoke test for Routines (`openPage`, zero `fixture.ts`, zero DOM mutation):
// Why full-page: verifies Routines' `SessionParts` side-part registration inside UniiChat's real app shell
// (`+` menu -> Routines pane), `RoutineEntry` live transcript rendering (`[data-routine-fired]`), and persistence
// across a real browser reload. Fine-grained form/role/state/error rules live in `pane.test.tsx`.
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

const UNIICHAT = fileURLToPath(new URL("../../uniichat/", import.meta.url));
const ROUTINES = fileURLToPath(new URL("../", import.meta.url));

it(
	"opens Routines from UniiChat's + menu, renders RoutineEntry in the live transcript, and persists across reload",
	{ skip: BROWSER_SKIP },
	async () => {
		const page = await openPage(
			{
				plugins: [UNIICHAT, ROUTINES, TEST_MODEL_PROVIDER],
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
			await b.wait(`document.querySelector('[data-unii-panel][data-enabled="true"]') !== null`);
			await b.click("[data-unii-toggle]");
			await b.wait(`document.querySelector('[data-unii-panel]') === null`);

			// Open Routines side pane through the real `+` menu (clicking the menuitem's screen coordinates, zero DOM mutation).
			await b.wait(
				`document.querySelector('[data-coding-add]')?.checkVisibility({ visibilityProperty: true, opacityProperty: true })`,
			);
			await b.click("[data-coding-add]");
			await b.wait(
				`[...document.querySelectorAll('[role="menuitem"]')].some((el) => el.textContent?.includes('Routines') && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }))`,
			);
			const point = await b.evaluate<{ x: number; y: number }>(
				`(() => { const el = [...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.includes('Routines')); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
			);
			await b.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
			await b.call("Input.dispatchMouseEvent", {
				type: "mousePressed",
				x: point.x,
				y: point.y,
				button: "left",
				clickCount: 1,
			});
			await b.call("Input.dispatchMouseEvent", {
				type: "mouseReleased",
				x: point.x,
				y: point.y,
				button: "left",
				clickCount: 1,
			});

			await b.wait(
				`document.querySelector('[data-routines-add]')?.checkVisibility({ visibilityProperty: true, opacityProperty: true })`,
			);
			await b.click("[data-routines-add]");
			await b.type('[data-routine-form] [name="name"]', "Morning brief");
			await b.type('[data-routine-form] [name="prompt"]', "Write the brief.");
			await b.click("[data-routine-save]");
			await b.wait(`document.querySelector('[data-routine="Morning brief"][data-state="scheduled"]') !== null`);

			// Trigger manual run and verify `RoutineEntry` draws in the live transcript.
			await b.click("[data-routine-run]");
			await b.wait(`document.querySelector('[data-routine-fired]') !== null`);
			assert.match(await b.text("[data-routine-fired]"), /run by hand\.\s*Write the brief\./);

			// Reload the browser and confirm both the routine and its fired transcript entry persist.
			await b.reload();
			await b.wait(
				`document.querySelector('[data-routine-fired]')?.checkVisibility({ visibilityProperty: true, opacityProperty: true })`,
			);
			assert.match(await b.text("[data-routine-fired]"), /Write the brief\./);

			await b.leave();
			assert.deepEqual(b.errors, [], "zero browser errors or warnings");
			assert.deepEqual(page.server.errors, [], "zero server errors");
		} finally {
			await page.close(context);
		}
	},
);
