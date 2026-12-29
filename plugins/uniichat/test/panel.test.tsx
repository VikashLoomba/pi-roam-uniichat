// roam-test: server plugins/uniichat/test/component-server.ts
// Browser component tests for UniiChat's `Panel` (`Settings`, `Name`, `SummaryPicker`, `HintPicker`, `Tree`) in real
// Chromium under `<StrictMode>` against a real server (`componentPage`, kept servers):
// - Enable/pause lifecycle, Viewer read-only + live downgrade/revocation
// - Bug A6: `HintPicker` clean `<StrictMode>` mount, choice switching, and refused call error
// - Bug A7: `Name` invalid error + draft preservation during held `setName`; `SummaryPicker` `sameChoice` dirty reset;
//   `HomeChat` Pin action + refused save error
// - `Tree` multi-level zoom, Back/All lines navigation, image count, and refused zoom error
// - Busy-session guard and HTTP 401 fault + Retry now recovery
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { Hinting, Memory, Naming } from "../contract.ts";
import { Panel } from "../web.tsx";
import {
	closeFixture,
	fixFixture,
	makeBusySession,
	makeFailedSession,
	makeFauxProvider,
	makeSession,
	releaseFixture,
	waitSessionIdle,
} from "./panel-setup.node.ts";

describe("Panel controls and access", () => {
	it("enables and pauses memory, reflecting state in the panel", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		page.render(<Panel session={session} />);
		await page.loaded();

		await page.user.click(await page.screen.findByRole("button", { name: "Enable memory" }));
		await waitFor(() =>
			assert.equal(document.querySelector("[data-unii-panel]")?.getAttribute("data-enabled"), "true"),
		);
		await page.user.click(await page.screen.findByRole("button", { name: "Pause" }));
		await waitFor(() =>
			assert.equal(document.querySelector("[data-unii-panel]")?.getAttribute("data-enabled"), "false"),
		);
		await page.screen.findByRole("button", { name: "Enable memory" });
	});

	it("renders read-only for a Viewer, removes edit controls on live downgrade, and denies on revocation", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: true });
		page.render(<Panel session={session} />);
		await page.loaded();
		await page.screen.findByRole("button", { name: "Pause" });

		await page.setRole("viewer");
		await page.screen.findByText(/Only people who can configure this session/);
		await page.loaded();
		assert.ok(page.screen.queryByRole("button", { name: "Pause" }) === null, "no Pause button for Viewer");
		assert.ok(document.querySelector('input[name="agent-name"]') === null, "no Name input for Viewer");

		await page.setRole("none");
		await waitFor(() => assert.ok(document.querySelector("[data-unii-panel]") === null, "panel gone after revoke"));
		await page.screen.findByText(/isn’t available|denied/i);
	});
});

describe("Name and SummaryPicker (Bug A7)", () => {
	it("shows validation errors on bad names and preserves newer drafts typed while setName is in flight", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: true });
		page.render(<Panel session={session} />);
		await page.loaded();

		const input = () => document.querySelector<HTMLInputElement>('input[name="agent-name"]')!;
		await waitFor(() => assert.ok(input() !== null, "agent-name input rendered"));
		await page.user.clear(input());
		await page.user.type(input(), "Bad<Name>");
		await page.user.click(await page.screen.findByRole("button", { name: "Save name" }));
		await page.screen.findByText(/without < > \* or `/);

		// Hold the first valid save, edit the field to a newer draft while it is in flight, then release.
		await page.user.clear(input());
		await page.user.type(input(), "Nova");
		const held = page.calls.hold(Naming, "setName");
		await page.user.click(await page.screen.findByRole("button", { name: "Save name" }));
		await held.made;
		await page.user.type(input(), " Prime");
		held.release();
		await page.loaded();
		assert.equal(input().value, "Nova Prime", "newer draft typed in flight is preserved");
		assert.ok(page.screen.queryByRole("button", { name: "Save name" }) !== null, "Save name remains for newer draft");
	});

	it("clears dirty state and hides privacy/Save changes when toggling 'Use the chat model' off and back on", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: true });
		page.render(<Panel session={session} />);
		await page.loaded();

		const follow = () => page.screen.getByRole("checkbox", { name: "Use the chat model" }) as HTMLInputElement;
		await page.screen.findByRole("checkbox", { name: "Use the chat model" });
		assert.equal(follow().checked, true);
		assert.ok(page.screen.queryByRole("button", { name: "Save changes" }) === null, "clean initially");

		await page.user.click(follow());
		await page.screen.findByRole("button", { name: "Save changes" });
		await page.screen.findByText(/sends chat history/);

		await page.user.click(follow());
		await page.loaded();
		assert.equal(follow().checked, true);
		assert.ok(page.screen.queryByRole("button", { name: "Save changes" }) === null, "dirty cleared on revert");
		assert.ok(page.screen.queryByText(/sends chat history/) === null, "privacy notice hidden on revert");
	});
});

describe("HintPicker under StrictMode (Bug A6)", () => {
	it("reloads hintOptions cleanly across overlapping catalog changes, switches to off, and displays refused chooseHints errors", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: true });
		const firstLoad = page.calls.hold(Hinting, "hintOptions");
		page.render(<Panel session={session} />);
		await firstLoad.made;
		// Adding a second provider while the first hintOptions load is in flight triggers an overlapping reload.
		await makeFauxProvider(page.team, "Second Faux");
		firstLoad.release();
		await page.loaded();

		const trigger = await waitFor(() => {
			const el = document.querySelector<HTMLButtonElement>("[data-unii-hint-model]");
			assert.ok(el !== null && !el.disabled, "hint model trigger ready");
			return el;
		});
		assert.equal(trigger.getAttribute("data-unii-hint-model"), "auto");

		// Switch to Off via dropdown (verifying Second Faux also arrived from the overlapping reload).
		await page.user.click(trigger);
		await page.screen.findByText(/Second Faux/);
		await page.user.click(
			await waitFor(() => {
				const opt = document.querySelector<HTMLElement>('[data-unii-hint-option="off"]');
				assert.ok(opt !== null, "off option visible");
				return opt;
			}),
		);
		await waitFor(() =>
			assert.equal(document.querySelector("[data-unii-hint-model]")?.getAttribute("data-unii-hint-model"), "off"),
		);

		// Refuse switching back to auto and verify error line renders.
		page.calls.refuse(Hinting, "chooseHints", new Error("Hints service declined"));
		await page.user.click(document.querySelector<HTMLButtonElement>("[data-unii-hint-model]")!);
		await page.user.click(
			await waitFor(() => {
				const opt = document.querySelector<HTMLElement>('[data-unii-hint-option="auto"]');
				assert.ok(opt !== null, "auto option visible");
				return opt;
			}),
		);
		await page.screen.findByText(/Hints service declined/);
	});
});

describe("Tree navigation and Pin (HomeChat)", () => {
	it("zooms from merged line to halves to original with image count, navigates Back/All lines, and reports zoom errors", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: true, seededTree: true });
		page.render(<Panel session={session} />);
		await page.loaded();

		await page.user.click(await page.screen.findByText("Picture exchange summary"));
		await page.screen.findByText("user: Hello with picture");
		await page.screen.findByText("assistant: Nice picture");

		await page.user.click(await page.screen.findByText("user: Hello with picture"));
		await waitFor(() =>
			assert.match(document.querySelector("[data-unii-original]")?.textContent ?? "", /Hello with picture/),
		);
		await page.screen.findByText("1 image(s) in the transcript");

		await page.user.click(await page.screen.findByRole("button", { name: "Back" }));
		await page.screen.findByText("assistant: Nice picture");
		await page.user.click(await page.screen.findByRole("button", { name: "All lines" }));
		await page.screen.findByText("Picture exchange summary");

		page.calls.refuse(Memory, "zoom", new Error("Tree node unreadable"));
		await page.user.click(await page.screen.findByText("Picture exchange summary"));
		await page.screen.findByText(/Tree node unreadable/);
	});

	it("pins the session to HomeChat and shows an error when the preference write is refused (Bug A7)", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: true });
		page.render(<Panel session={session} />);
		await page.loaded();

		page.calls.refuse(MyPreferences, "set", new Error("Pin failed"));
		await page.user.click(
			await page.screen.findByRole("button", { name: "Open this session by default in UniiChat" }),
		);
		await page.screen.findByText(/Pin failed/);

		await page.user.click(
			await page.screen.findByRole("button", { name: "Open this session by default in UniiChat" }),
		);
		await waitFor(() =>
			assert.ok(
				page.screen.queryByRole("button", { name: "Open this session by default in UniiChat" }) === null,
				"Pin button hidden once pinned",
			),
		);
	});
});

describe("Busy guard and fault recovery", () => {
	it("shows busy notice and disables Enable while the session is mid-turn", async () => {
		const page = await componentPage({ as: "editor" });
		const busy = await makeBusySession(page.team);
		try {
			page.render(<Panel session={busy.session} />);
			await page.screen.findByText(/Wait for the agent to finish/);
			const enableBtn = document.querySelector<HTMLButtonElement>("[data-unii-save]")!;
			assert.equal(enableBtn.disabled, true, "Enable button disabled while busy");
		} finally {
			await releaseFixture(busy.id);
			await waitSessionIdle(busy.session);
			await closeFixture(busy.id);
		}
	});

	it("shows failed fault banner and clears it when clicking Retry now after recovery", async () => {
		const page = await componentPage({ as: "editor" });
		const faulty = await makeFailedSession(page.team);
		try {
			page.render(<Panel session={faulty.session} />);
			await page.screen.findByText(/provider rejected a summary request/i);
			await fixFixture(faulty.id);
			await page.user.click(await page.screen.findByRole("button", { name: "Retry now" }));
			await waitFor(() =>
				assert.ok(
					page.screen.queryByText(/provider rejected a summary request/i) === null,
					"fault banner cleared after Retry now",
				),
			);
			await page.screen.findByText("2 of 2 pages");
		} finally {
			await closeFixture(faulty.id);
		}
	});
});
