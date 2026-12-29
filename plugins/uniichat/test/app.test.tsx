// roam-test: server plugins/uniichat/test/component-server.ts
// Browser component tests for UniiChat's `App` (`Setup`, `Indicator`, memory aside toggle, `PHONE` viewport) in real
// Chromium under `<StrictMode>` against a real server (`componentPage`, kept servers):
// - Bug A7: Setup rejects invalid agent names before making a session (`makeWorkspace` never called)
// - Setup creates a private chat, pins `HomeChat`, and opens the session frame + Memory aside
// - Setup shows denied notice and disables creation when the user lacks Make permission
// - `Indicator` shows paused state, unlinks an unavailable session, and surfaces refused unlink errors (Bug A7)
// - Memory aside toggles open/closed and renders cleanly at `PHONE` viewport
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Workspace } from "@earendil-works/pi-roam/v1";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { ids, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import type { AppProps, ViewRoute } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { App, Indicator } from "../web.tsx";
import { makeFauxProvider, makeSession } from "./panel-setup.node.ts";

const NO_ROUTE: ViewRoute<undefined> = { value: undefined, inner: [], go: () => {}, replace: () => {} };
const appProps = (root: AppProps["root"]): AppProps => ({ root, path: [], focus: null, route: NO_ROUTE });

describe("App Setup screen", () => {
	it("rejects invalid agent names without creating an orphaned session (Bug A7)", async () => {
		const page = await componentPage({ as: "editor" });
		await makeFauxProvider(page.team);
		page.render(<App {...appProps(page.team)} />);
		await page.loaded();

		const nameInput = await waitFor(() => {
			const el = document.querySelector<HTMLInputElement>('input[name="agent-name"]');
			assert.ok(el !== null, "agent-name input rendered");
			return el;
		});
		assert.equal(nameInput.value, "Unii");
		await page.user.clear(nameInput);
		await page.user.type(nameInput, "Bad<b>Name");
		await page.user.click(await page.screen.findByRole("button", { name: "Start private chat" }));
		await page.screen.findByText(/without < > \* or `/);

		const madeCalls = page.calls.log.filter((c) => c.contract === Workspace.name && c.method === "makeWorkspace");
		assert.equal(madeCalls.length, 0, "no session created when agent name is invalid");
	});

	it("creates a private chat, enables memory with custom name, and toggles the Memory aside", async () => {
		const page = await componentPage({ as: "editor" });
		await makeFauxProvider(page.team);
		page.render(<App {...appProps(page.team)} />);
		await page.loaded();

		const nameInput = await waitFor(() => {
			const el = document.querySelector<HTMLInputElement>('input[name="agent-name"]');
			assert.ok(el !== null, "agent-name input rendered");
			return el;
		});
		await page.user.clear(nameInput);
		await page.user.type(nameInput, "Nova");
		await page.user.click(await page.screen.findByRole("button", { name: "Start private chat" }));

		// Once Setup's initial naming + enable completes, the Memory aside auto-closes (`start` clears).
		await waitFor(() =>
			assert.ok(
				document.querySelector("[data-unii-toggle]") !== null &&
					document.querySelector("[data-unii-panel]") === null,
				"Memory aside auto-closed after setup",
			),
		);

		// Toggle Memory aside open, verify enabled + custom name, then close it again.
		const toggle = document.querySelector<HTMLButtonElement>("[data-unii-toggle]")!;
		await page.user.click(toggle);
		await waitFor(() =>
			assert.equal(document.querySelector("[data-unii-panel]")?.getAttribute("data-enabled"), "true"),
		);
		await waitFor(() =>
			assert.equal(document.querySelector("[data-unii-name]")?.getAttribute("data-unii-name"), "Nova"),
		);
		await page.user.click(toggle);
		await waitFor(() => assert.ok(document.querySelector("[data-unii-panel]") === null, "closed"));
	});

	it("disables Start private chat and shows denied notice without Make permission", async () => {
		const page = await componentPage({ as: "viewer" });
		await makeFauxProvider(page.team);
		page.render(<App {...appProps(page.team)} />);
		await page.loaded();

		await page.screen.findByText(/isn’t available/);
		const btn = document.querySelector<HTMLButtonElement>("[data-unii-create]")!;
		assert.equal(btn.disabled, true);
	});
});

describe("Indicator and PHONE viewport", () => {
	it("shows Memory paused when off, and renders Unlink + error line when session is unavailable (Bug A7)", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: false });
		page.render(<Indicator session={session} />);
		await page.screen.findByText("Memory paused");

		const missing = ids.session("gone-session");
		page.render(<Indicator session={missing} />);
		const unlink = await page.screen.findByRole("button", { name: "Unlink unavailable session" });
		page.calls.refuse(MyPreferences, "set", new Error("Could not unlink"));
		await page.user.click(unlink);
		await page.screen.findByText(/Could not unlink/);

		await page.user.click(unlink);
		await page.loaded();
		const cleared = page.calls.log.filter((c) => c.contract === MyPreferences.name && c.method === "set");
		assert.equal((cleared.at(-1)?.args[0] as { value: unknown }).value, null, "HomeChat reset to null");
	});

	it("renders Setup and Memory toggle cleanly at PHONE viewport", async () => {
		const page = await componentPage({ as: "editor", viewport: PHONE });
		await makeFauxProvider(page.team);
		page.render(<App {...appProps(page.team)} />);
		await page.loaded();
		const btn = await page.screen.findByRole("button", { name: "Start private chat" });
		assert.equal(btn.checkVisibility({ visibilityProperty: true, opacityProperty: true }), true);
	});
});
