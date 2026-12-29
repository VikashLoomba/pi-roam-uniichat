// Full-page browser E2E test for Night Shift (`openPage`):
// Why full-page: verifies Night Shift integrated into the real UniiChat app chrome (`/?app=vikash.uniichat.app`),
// opening via the `+` side-pane menu, live `Told` report card in the transcript, report Markdown & generated PNG
// rendering (`naturalWidth === 1`), `Discuss` posting into the live transcript, and `browser.leave()` unused-read
// verification with unmodified plugins and built-in `TEST_MODEL_PROVIDER` (zero source-patching).
// Fine-grained UI controls, RBAC, blob cleanup, archived reloads, and StrictMode checks live in `pane.test.tsx`.
import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	BROWSER_SKIP,
	callAnswer,
	DESKTOP,
	openPage,
	owner,
	TEST_MODEL_PROVIDER,
	testModelProvider,
} from "@earendil-works/pi-roam/v1/testing";
import { onlyBuiltIns, UNIICHAT_BUILT_INS } from "../../../test/built-ins.ts";

const NIGHT_SHIFT = fileURLToPath(new URL("../", import.meta.url));
const UNIICHAT = fileURLToPath(new URL("../../uniichat/", import.meta.url));
const PAGE_BUILT_INS = [
	...UNIICHAT_BUILT_INS,
	"chrome",
	"coding",
	"commands",
	"layout",
	"transcript",
	"translations",
] as const;

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const CHART = `printf '%s' ${PNG_B64} | base64 -d > chart.png`;
const REPORT =
	"[URGENT: prices change tonight]\nSummary: Book the morning train.\n\n# Trains\n\nThe **morning** one is cheaper.\n\n![Prices](chart.png)\n\n## Open Questions\n\n- One way or return?";

it(
	"opens Night Shift from the UniiChat app menu, runs an item with a report image, discusses it, and leaves cleanly",
	{ skip: BROWSER_SKIP },
	async () => {
		const page = await openPage(
			{
				plugins: [UNIICHAT, NIGHT_SHIFT, TEST_MODEL_PROVIDER],
				leaveOut: onlyBuiltIns(...PAGE_BUILT_INS),
				viewport: DESKTOP,
				as: async (server, ctx) => {
					const by = await owner(server, ctx);
					const workspace = await server.host.root(async (c) => (await c.get(Things, {})).pi({}, c), ctx);
					await testModelProvider(
						server,
						{ workspace, by, script: [callAnswer("bash", { command: CHART }), REPORT] },
						ctx,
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
			await b.wait(`document.querySelector('[data-unii-panel][data-enabled="true"]') !== null`);
			await b.click("[data-unii-toggle]");
			await b.wait(
				`document.querySelector('[data-coding-add]')?.checkVisibility({ visibilityProperty: true, opacityProperty: true })`,
			);
			await b.click("[data-coding-add]");
			const menuEntry = `[...document.querySelectorAll('[role="menuitem"]')].find((x) => x.textContent?.includes('Night Shift'))`;
			await b.wait(`${menuEntry}?.checkVisibility({ visibilityProperty: true, opacityProperty: true })`);
			const point = await b.evaluate<{ x: number; y: number }>(
				`(() => { const el = ${menuEntry}; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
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
				`document.querySelector('[data-night-add]')?.checkVisibility({ visibilityProperty: true, opacityProperty: true })`,
			);
			assert.match(await b.text("[data-night-next]"), /every day at 02:00/);

			await b.click("[data-night-add]");
			await b.wait(`document.querySelector('[data-night-form]') !== null`);
			await b.type('[data-night-form] [name="title"]', "Trains");
			await b.type('[data-night-form] [name="prompt"]', "Find the best train to Rome.");
			await b.click("[data-night-save-run]");

			await b.wait(`document.querySelector('[data-night-item="Trains"][data-state="done"]') !== null`);
			assert.match(await b.text('[data-night-item="Trains"]'), /Urgent: prices change tonight/);
			// Urgent report also renders a live Told card in the main transcript.
			await b.wait(`document.querySelector('[data-night-told]') !== null`);

			await b.click('[data-night-item="Trains"] [data-night-do="open"]');
			await b.wait(`document.querySelector('[data-night-markdown] h1') !== null`);
			await b.wait(`document.querySelector('[data-night-markdown] [data-night-image]')?.naturalWidth === 1`);
			assert.equal(await b.text("[data-night-markdown] strong"), "morning");

			await b.click("[data-night-discuss]");
			await b.type('[data-night-discussion] [name="message"]', "Book it?");
			await b.click("[data-night-send]");
			await b.wait(`document.querySelector('[data-night-discussion]') === null`);
			await b.wait(`document.body.textContent.includes('About the Night Shift report “Trains”')`);

			await b.click("[data-night-back]");
			await b.wait(`document.querySelector('[data-night-item="Trains"][data-read="true"]') !== null`);

			await b.leave();
			assert.deepEqual(b.errors, [], "zero browser errors or ReadTracker/useAction warnings");
			assert.deepEqual(page.server.errors, [], "zero server errors");
		} finally {
			await page.close(context);
		}
	},
);
