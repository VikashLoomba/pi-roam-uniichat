// Full-page browser smoke test for UniiChat (`openPage`):
// Why full-page: verifies the `/?app=vikash.uniichat.app` app route in Pi Roam's real chrome, `ViewEntry` rendering
// with zero height inside the live transcript, and persistence across a full browser reload via `HomeChat`.
// Fine-grained UI controls, roles, faults, and StrictMode behavior are covered by `panel.test.tsx` and `app.test.tsx`.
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
