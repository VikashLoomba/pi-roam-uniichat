// roam-test: server plugins/uniichat/test/component-server.ts
// Browser component tests for UniiChat's inline zoom hints indicator (`HintsRow`, Option A: Elanor Disclosure Rail)
// in real Chromium under `<StrictMode>` against a real server (`componentPage`):
// - Fresh arrival expanded state, role tags (`You` / `Tool` / `Assistant`), `#id` refs, and absence of wire prefixes
// - Smooth auto-collapse on countdown finish and settled persistence across remount
// - Hover pause (`Paused`) and leave grace period
// - Manual toggle and peek cancelling auto-collapse (user always wins)
// - Historical turns mounting collapsed and expanding on click
// - Lazy click-to-peek via real `Memory.zoom`, caching across toggle, image count, and refused/error handling
// - Defensive empty rendering on malformed or empty entry data
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { type HintsData, HintsEntry, Memory } from "../contract.ts";
import { AUTO_COLLAPSE_MS, HintsRow } from "../hints-row.tsx";
import { makeSession } from "./panel-setup.node.ts";

const MAIN = "main" as ConversationKey;

function propsFor(session: SessionId, entryId: number, data: HintsData) {
	const committed: EntryRecord = {
		id: entryId as EntryId,
		conversationId: 1 as ConversationId,
		kind: HintsEntry.kind,
		data,
	};
	return {
		entry: { kind: HintsEntry.kind, data },
		committed,
		session,
		conversation: MAIN,
	};
}

describe("HintsRow (Option A: Elanor Disclosure Rail)", () => {
	it("mounts fresh hints expanded with clean role tags, #id refs, countdown, and no wire prefixes", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: true });
		const data: HintsData = {
			at: Date.now(),
			lines: [
				{ id: 0, n: 1, text: "user: Approved Option A disclosure rail" },
				{ id: 1, n: 1, text: "echo (read): recall.ts hopScheduleFor thresholds" },
				{ id: 2, n: 1, text: "assistant: Shipped v0.3.1 with <memory-hints> wording" },
			],
		};
		page.render(<HintsRow {...propsFor(session, 101, data)} />);

		const row = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-unii-hint-row]");
			assert.ok(el !== null, "HintsRow rendered");
			return el;
		});
		assert.equal(row.dataset.open, "true");
		assert.equal(row.dataset.fresh, "true");
		assert.equal(row.dataset.countdown, "true");

		const trigger = document.querySelector<HTMLButtonElement>("[data-unii-hint-trigger]")!;
		assert.equal(trigger.getAttribute("aria-expanded"), "true");
		assert.match(trigger.textContent ?? "", /Recalled 3 memories/);
		assert.ok(document.querySelector("[data-unii-hint-countdown]") !== null, "countdown label visible");

		// Role tags and clean summaries without raw prefixes or wire syntax.
		assert.equal(
			document.querySelector('[data-unii-hint-item="0"] [data-unii-hint-role="user"]')?.textContent,
			"You",
		);
		assert.equal(
			document.querySelector('[data-unii-hint-item="1"] [data-unii-hint-role="tool"]')?.textContent,
			"Tool",
		);
		assert.equal(
			document.querySelector('[data-unii-hint-item="2"] [data-unii-hint-role="assistant"]')?.textContent,
			"Assistant",
		);
		const text = row.textContent ?? "";
		assert.ok(text.includes("Approved Option A disclosure rail"));
		assert.ok(text.includes("(read) recall.ts hopScheduleFor thresholds"));
		assert.ok(text.includes("#0") && text.includes("#1") && text.includes("#2"));
		assert.ok(!text.includes("0+1|"), "no raw id+n| syntax");
		assert.ok(!text.includes("Potentially relevant older messages"), "no prompt instruction prefix");
		assert.ok(!text.includes("user: Approved"), "raw user: prefix stripped");
	});

	it("auto-collapses when the fresh countdown expires and stays collapsed on remount", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: true });
		const data: HintsData = {
			// Started near the end of the 7s window so the real countdown finishes promptly.
			at: Date.now() - (AUTO_COLLAPSE_MS - 350),
			lines: [{ id: 0, n: 1, text: "user: Deployment checklist summary" }],
		};
		const props = propsFor(session, 102, data);
		page.render(<HintsRow {...props} />);

		const row = () => document.querySelector<HTMLElement>("[data-unii-hint-row]")!;
		await waitFor(() => assert.equal(row().dataset.open, "true"));
		assert.equal(row().dataset.countdown, "true");

		// Wait for real rAF countdown to collapse the row automatically.
		await waitFor(
			() => {
				assert.equal(row().dataset.open, "false");
				assert.equal(row().dataset.fresh, "false");
				assert.equal(row().dataset.countdown, "false");
			},
			{ timeout: 3000 },
		);
		const trigger = document.querySelector<HTMLButtonElement>("[data-unii-hint-trigger]")!;
		assert.equal(trigger.getAttribute("aria-expanded"), "false");
		assert.match(trigger.textContent ?? "", /Recalled 1 memory/);
		assert.match(trigger.textContent ?? "", /Deployment checklist summary/);

		// Remounting the settled entry stays collapsed instead of re-playing auto-collapse.
		page.render(<div />);
		page.render(<HintsRow {...props} />);
		await waitFor(() => assert.equal(row().dataset.open, "false"));
		assert.equal(row().dataset.fresh, "false");
	});

	it("pauses auto-collapse on hover and resumes with a grace period on leave", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: true });
		const data: HintsData = {
			at: Date.now() - (AUTO_COLLAPSE_MS - 500),
			lines: [{ id: 0, n: 1, text: "user: Hover keeps this open" }],
		};
		page.render(
			<div>
				<HintsRow {...propsFor(session, 103, data)} />
				<div data-outside="" style={{ marginTop: 48, height: 40 }}>
					outside
				</div>
			</div>,
		);

		const row = () => document.querySelector<HTMLElement>("[data-unii-hint-row]")!;
		await waitFor(() => assert.equal(row().dataset.open, "true"));

		await page.user.hover(row());
		await waitFor(() => {
			assert.equal(row().dataset.paused, "true");
			assert.equal(document.querySelector("[data-unii-hint-paused]")?.textContent, "Paused");
		});

		// Stays open past the original 500ms remaining while hovered.
		await new Promise((r) => setTimeout(r, 700));
		assert.equal(row().dataset.open, "true");
		assert.equal(row().dataset.paused, "true");

		// Leaving clears Paused and grants the grace period (~1.8s) before collapsing.
		await page.user.hover(document.querySelector<HTMLElement>("[data-outside]")!);
		await waitFor(() => assert.equal(row().dataset.paused, "false"));
		assert.equal(row().dataset.open, "true");
		await waitFor(() => assert.equal(row().dataset.open, "false"), { timeout: 4000 });
	});

	it("mounts historical hints collapsed and lets manual toggle override auto-collapse", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: true });

		// 1. Historical entry (> 7s old) starts collapsed.
		const oldData: HintsData = {
			at: Date.now() - 60_000,
			lines: [{ id: 0, n: 1, text: "user: Old turn memory" }],
		};
		page.render(<HintsRow {...propsFor(session, 104, oldData)} />);
		const row = () => document.querySelector<HTMLElement>("[data-unii-hint-row]")!;
		await waitFor(() => assert.equal(row().dataset.open, "false"));
		assert.equal(row().dataset.fresh, "false");
		assert.equal(row().dataset.countdown, "false");

		await page.user.click(document.querySelector<HTMLButtonElement>("[data-unii-hint-trigger]")!);
		await waitFor(() => assert.equal(row().dataset.open, "true"));
		assert.equal(row().dataset.countdown, "false");

		// 2. Fresh entry manually collapsed and re-expanded cancels auto-collapse permanently.
		const freshData: HintsData = {
			at: Date.now() - (AUTO_COLLAPSE_MS - 450),
			lines: [{ id: 1, n: 1, text: "assistant: User toggled me" }],
		};
		page.render(<HintsRow {...propsFor(session, 105, freshData)} />);
		await waitFor(() => {
			assert.equal(row().dataset.open, "true");
			assert.ok((row().textContent ?? "").includes("User toggled me"));
		});
		const trigger = () => document.querySelector<HTMLButtonElement>("[data-unii-hint-trigger]")!;
		await page.user.click(trigger());
		await waitFor(() => assert.equal(row().dataset.open, "false"));
		await page.user.click(trigger());
		await waitFor(() => assert.equal(row().dataset.open, "true"));
		assert.equal(row().dataset.countdown, "false");
		await new Promise((r) => setTimeout(r, 600));
		assert.equal(row().dataset.open, "true", "manual expand stays open after former countdown");
	});

	it("peeks the original message lazily via Memory.zoom, caches across toggles, and reports zoom errors", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: true, seededTree: true });
		const data: HintsData = {
			at: Date.now() - (AUTO_COLLAPSE_MS - 500),
			lines: [
				{ id: 0, n: 1, text: "user: Hello with picture" },
				{ id: 1, n: 1, text: "assistant: Nice picture" },
			],
		};
		page.render(<HintsRow {...propsFor(session, 106, data)} />);

		const zoomCalls = () => page.calls.log.filter((c) => c.contract === Memory.name && c.method === "zoom");
		const row = () => document.querySelector<HTMLElement>("[data-unii-hint-row]")!;
		await waitFor(() => assert.equal(row().dataset.open, "true"));
		// No Memory.zoom call before peeking.
		assert.equal(zoomCalls().length, 0);

		// Clicking #0 cancels auto-collapse and loads original + image count via Memory.zoom.
		await page.user.click(document.querySelector<HTMLButtonElement>('[data-unii-hint-item="0"]')!);
		await waitFor(() => {
			const orig = document.querySelector("[data-unii-hint-original]");
			assert.ok(orig !== null && (orig.textContent ?? "").includes("Hello with picture"));
		});
		assert.equal(row().dataset.countdown, "false", "peeking cancels auto-collapse");
		assert.match(document.querySelector('[data-unii-hint-peek="0"]')?.textContent ?? "", /Original message #0/);
		assert.match(document.querySelector('[data-unii-hint-peek="0"]')?.textContent ?? "", /1 image\(s\)/);
		assert.equal(zoomCalls().length, 1);

		// Closing and reopening #0 reuses cached original without a second RPC.
		await page.user.click(document.querySelector<HTMLButtonElement>('[data-unii-hint-item="0"]')!);
		await waitFor(() => assert.equal(document.querySelector('[data-unii-hint-peek="0"]'), null));
		await page.user.click(document.querySelector<HTMLButtonElement>('[data-unii-hint-item="0"]')!);
		await waitFor(() => assert.ok(document.querySelector("[data-unii-hint-original]") !== null));
		assert.equal(zoomCalls().length, 1, "cached original avoids duplicate Memory.zoom call");

		// Refused Memory.zoom on #1 shows an inline error inside the peek box.
		page.calls.refuse(Memory, "zoom", new Error("zoom failed"));
		await page.user.click(document.querySelector<HTMLButtonElement>('[data-unii-hint-item="1"]')!);
		await page.screen.findByText(/zoom failed/);
	});

	it("renders nothing when entry data is empty or malformed", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: true });

		page.render(<HintsRow {...propsFor(session, 107, { at: Date.now(), lines: [] })} />);
		await page.loaded();
		assert.equal(document.querySelector("[data-unii-hint-row]"), null);

		page.render(
			<HintsRow
				entry={{ kind: HintsEntry.kind, data: { bad: true } as unknown as HintsData }}
				committed={undefined}
				session={session}
				conversation={MAIN}
			/>,
		);
		await page.loaded();
		assert.equal(document.querySelector("[data-unii-hint-row]"), null);
	});
});
