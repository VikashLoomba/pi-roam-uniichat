// Hot-swap retention check for UniiChat (`hotSwapProbe`, full-page browser + server + session worker):
// Why full-page: applies `plugins/uniichat` repeatedly under an open page, server, and worker and inspects heap
// snapshots to prove retired plugin generations are garbage-collected with zero apply failures.
import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { BROWSER_SKIP, hotSwapProbe } from "@earendil-works/pi-roam/v1/testing";

const UNIICHAT = fileURLToPath(new URL("../", import.meta.url));

it(
	"collects retired generations across repeated hot-swap applies with zero apply failures",
	{ skip: BROWSER_SKIP },
	async () => {
		const report = await hotSwapProbe({ lane: "idle", plugins: [UNIICHAT] }, context);
		assert.deepEqual([...report.retained, ...report.applyFailures], [], report.text);
	},
);
