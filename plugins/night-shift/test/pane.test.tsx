// roam-test: server plugins/night-shift/test/component-server.ts
// Browser component tests for Night Shift's `Pane`, `List`, `Report`, `Editor`/`Fields`, `Timing`, `Discuss`,
// `TabName`, `News`, and `Told` in real Chromium under `<StrictMode>` against a real server (`componentPage`):
// - Bug W1: `TabName`, `News`, and direct `Report` routes emit zero `ReadTracker` unused-member warnings on unmount
// - Bug W2: `Report` updates button on Archive, refreshes on Edit (even archived), and calls `back()` on Delete
// - Bug W3: `Fields` revokes every `URL.createObjectURL(file)` blob URL on thumbnail removal and unmount
// - Bug W4: `Editor` displays `ErrorLine` + Cancel instead of infinite "Loading…" when `Inbox.full` fails
// - Bug W5: Viewer read-only mode, live downgrade hiding edit controls, open form refusal instead of silent close
// - Bug W6: Archived view refreshes after Edit and handles rapid multi-delete with zero `run answered busy` warnings
// - `Timing` schedule toggles/errors, `Discuss` submit/refusal, and `Told` navigation.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgentConversation, ROOT_MAIN } from "@earendil-works/pi-roam/v1/sessions";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { type SessionSide, SessionSideProvider } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import { useState } from "react";
import { Inbox } from "../contract.ts";
import { News, Pane, TabName, Told } from "../web.tsx";
import { makeSession, seedDone, seedQueued } from "./pane-setup.node.ts";

const PNG_BYTES = Uint8Array.from(
	atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
	(c) => c.charCodeAt(0),
);

/** Stateful route wrapper matching `SidePartProps<string | undefined>` for mounting `Pane`. */
function MountedPane({
	session,
	initial,
	onRoute,
}: {
	readonly session: Parameters<typeof Pane>[0]["session"];
	readonly initial?: string;
	readonly onRoute?: (next: string | undefined) => void;
}) {
	const [spot, setSpot] = useState<string | undefined>(initial);
	const go = (next: string | undefined) => {
		setSpot(next);
		onRoute?.(next);
	};
	return <Pane session={session} conversation={ROOT_MAIN} route={{ value: spot, inner: [], go, replace: go }} />;
}

describe("TabName, News, and Told (Bug W1)", () => {
	it("updates TabName unread count and unmounts with zero ReadTracker unused-member warnings (Bug W1)", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		await seedDone(session, { title: "One", prompt: "p", report: "Summary: S.\n\nBody.", remembered: true });
		const names: (string | undefined)[] = [];
		page.render(
			<TabName
				session={session}
				onName={(n) => {
					names.push(n);
				}}
			/>,
		);
		await waitFor(() => assert.equal(names.at(-1), "Night Shift (1)"));
		// Unmount explicitly to trigger ReadTracker's unused-member check.
		page.render(null);
		await page.loaded();
	});

	it("renders News chip for unviewed items, opens the side pane on click, and unmounts cleanly (Bug W1)", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		await seedDone(session, { title: "Fresh", prompt: "p", report: "Summary: S.\n\nBody.", remembered: true });
		const opened: unknown[] = [];
		const side: SessionSide = {
			area: "test-area",
			open: ((entry: unknown, value?: unknown) => opened.push([entry, value])) as SessionSide["open"],
		};
		page.render(
			<SessionSideProvider value={side}>
				<News session={session} />
				<Told item="item-42" title="Report card" text="Short summary" />
			</SessionSideProvider>,
		);
		await page.user.click(await page.screen.findByRole("button", { name: "Night Shift: 1 new" }));
		await page.user.click(await page.screen.findByRole("button", { name: "Open" }));
		assert.equal(opened.length, 2);
		assert.equal((opened[0] as unknown[])[1], undefined);
		assert.equal((opened[1] as unknown[])[1], "item-42");
		page.render(null);
		await page.loaded();
	});
});

describe("List CRUD, file uploads, blob cleanup, and Editor errors (Bugs W3, W4)", () => {
	it("renders empty state and default schedule, adds a task, and requires confirmed delete (resetting on blur)", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: true });
		page.render(<MountedPane session={session} />);
		await page.loaded();
		await page.screen.findByText("Nothing here yet. Add a task, or ask the agent to.");
		assert.match(document.querySelector("[data-night-next]")?.textContent ?? "", /every day at 02:00/);

		await page.user.click(page.screen.getByRole("button", { name: "New task" }));
		await page.user.type(document.querySelector<HTMLInputElement>('[data-night-form] [name="title"]')!, "Trains");
		await page.user.type(
			document.querySelector<HTMLTextAreaElement>('[data-night-form] [name="prompt"]')!,
			"Compare trains",
		);
		await page.user.click(page.screen.getByRole("button", { name: "Add to queue" }));
		await waitFor(() => {
			assert.ok(document.querySelector('[data-night-item="Trains"][data-state="queued"]') !== null, "item queued");
			assert.equal(document.querySelector("[data-night-form]"), null, "form closed");
		});

		// First delete press arms confirmation; blur resets back to "Delete".
		const delBtn = () =>
			document.querySelector<HTMLButtonElement>('[data-night-item="Trains"] [data-night-do="delete"]')!;
		await page.user.click(delBtn());
		await waitFor(() => assert.equal(delBtn().textContent, "Delete for good"));
		delBtn().blur();
		await waitFor(() => assert.equal(delBtn().textContent, "Delete"));

		// Two clicks in a row deletes the item.
		await page.user.click(delBtn());
		await waitFor(() => assert.equal(delBtn().textContent, "Delete for good"));
		await page.user.click(delBtn());
		await waitFor(() => assert.ok(document.querySelector('[data-night-item="Trains"]') === null, "item deleted"));
	});

	it("rejects non-image files and revokes every created blob URL on remove and unmount (Bug W3)", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: true });
		const created: string[] = [];
		const revoked: string[] = [];
		const origCreate = URL.createObjectURL.bind(URL);
		const origRevoke = URL.revokeObjectURL.bind(URL);
		URL.createObjectURL = (blob: Blob | MediaSource) => {
			const url = origCreate(blob);
			created.push(url);
			return url;
		};
		URL.revokeObjectURL = (url: string) => {
			revoked.push(url);
			origRevoke(url);
		};
		try {
			page.render(<MountedPane session={session} />);
			await page.loaded();
			await page.user.click(await page.screen.findByRole("button", { name: "New task" }));
			const input = document.querySelector<HTMLInputElement>('[data-night-form] [name="images"]')!;

			// Pick one invalid SVG and two valid PNGs.
			const dt = new DataTransfer();
			dt.items.add(new File(["<svg></svg>"], "bad.svg", { type: "image/svg+xml" }));
			dt.items.add(new File([PNG_BYTES], "a.png", { type: "image/png" }));
			dt.items.add(new File([PNG_BYTES], "b.png", { type: "image/png" }));
			input.files = dt.files;
			input.dispatchEvent(new Event("change", { bubbles: true }));

			await page.screen.findByText("Only PNG, JPEG, GIF and WebP images can be added.");
			await waitFor(() => assert.equal(document.querySelectorAll("[data-night-form] img").length, 2));
			assert.equal(created.length, 2);

			// Removing the first thumbnail immediately revokes its blob URL.
			const drops = page.screen.getAllByRole("button", { name: "Remove image" });
			await page.user.click(drops[0]!);
			await waitFor(() => assert.equal(document.querySelectorAll("[data-night-form] img").length, 1));
			assert.equal(revoked.length, 1);
			assert.equal(revoked[0], created[0]);

			// Cancelling (unmounting Fields) revokes the remaining blob URL.
			await page.user.click(page.screen.getByRole("button", { name: "Cancel" }));
			await waitFor(() => assert.equal(revoked.length, 2));
			assert.deepEqual([...revoked].sort(), [...created].sort());
		} finally {
			URL.createObjectURL = origCreate;
			URL.revokeObjectURL = origRevoke;
		}
	});

	it("shows ErrorLine and Cancel when Editor fails to load Inbox.full instead of spinning forever (Bug W4)", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		await seedQueued(session, { title: "GoneItem", prompt: "old" });
		page.render(<MountedPane session={session} />);
		await page.loaded();
		const editBtn = await waitFor(() => {
			const el = document.querySelector<HTMLButtonElement>('[data-night-item="GoneItem"] [data-night-do="edit"]');
			assert.ok(el !== null, "GoneItem edit button rendered");
			return el;
		});

		// `<StrictMode>` mounts Editor's effect twice; refuse both calls so the committed mount observes the error.
		page.calls.refuse(Inbox, "full", new Error("No item GoneItem here"));
		page.calls.refuse(Inbox, "full", new Error("No item GoneItem here"));
		await page.user.click(editBtn);
		await page.screen.findByText(/No item GoneItem here/);
		assert.ok(document.querySelector("[data-night-form-error]") !== null, "error container rendered");
		await page.user.click(page.screen.getByRole("button", { name: "Cancel" }));
		await waitFor(() => assert.ok(document.querySelector("[data-night-form-error]") === null, "closed cleanly"));
	});
});

describe("Archived list reloads and Timing schedule form (Bug W6)", () => {
	it("refreshes archived list after editing and handles overlapping deletes with zero busy warnings (Bug W6)", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		await seedQueued(session, { title: "ArchOne", prompt: "p1", archived: true });
		await seedQueued(session, { title: "ArchTwo", prompt: "p2", archived: true });
		page.render(<MountedPane session={session} />);
		await page.loaded();

		await page.user.click(await page.screen.findByRole("button", { name: "Archived" }));
		await waitFor(() => assert.ok(document.querySelector('[data-night-item="ArchOne"]') !== null));

		// Edit an archived item: list refreshes immediately with the new title.
		await page.user.click(
			document.querySelector<HTMLButtonElement>('[data-night-item="ArchOne"] [data-night-do="edit"]')!,
		);
		const titleInput = await waitFor(() => {
			const el = document.querySelector<HTMLInputElement>('[data-night-form] [name="title"]');
			assert.ok(el !== null);
			return el;
		});
		await page.user.clear(titleInput);
		await page.user.type(titleInput, "ArchRenamed");
		await page.user.click(page.screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			assert.ok(document.querySelector('[data-night-item="ArchRenamed"]') !== null, "archived row refreshed"),
		);

		// Hold the first archived reload while triggering a second delete -> `overlap` succeeds with zero `run answered busy` warning.
		const del1 = document.querySelector<HTMLButtonElement>(
			'[data-night-item="ArchRenamed"] [data-night-do="delete"]',
		)!;
		const del2 = document.querySelector<HTMLButtonElement>('[data-night-item="ArchTwo"] [data-night-do="delete"]')!;
		await page.user.click(del1);
		await waitFor(() => assert.equal(del1.textContent, "Delete for good"));
		const heldReload = page.calls.hold(Inbox, "archived");
		await page.user.click(del1);
		await heldReload.made;
		await page.user.click(del2);
		await waitFor(() => assert.equal(del2.textContent, "Delete for good"));
		await page.user.click(del2);
		heldReload.release();
		await page.screen.findByText("Nothing archived.");
		await page.loaded();
	});

	it("toggles schedule off/on in Timing and shows ErrorLine when setShift is refused", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		page.render(<MountedPane session={session} />);
		await page.loaded();

		await page.user.click(await page.screen.findByRole("button", { name: "Schedule" }));
		await page.user.click(document.querySelector<HTMLInputElement>('[data-night-timing] [name="on"]')!);
		page.calls.refuse(Inbox, "setShift", new Error("Schedule rejected"));
		await page.user.click(page.screen.getByRole("button", { name: "Save" }));
		await page.screen.findByText(/Schedule rejected/);

		await page.user.click(page.screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			assert.match(document.querySelector("[data-night-next]")?.textContent ?? "", /only when you start it/),
		);
	});
});

describe("RBAC and live role downgrade/revocation (Bug W5)", () => {
	it("hides edit controls for Viewer, refuses saving an open form on live downgrade (Bug W5), and denies on revocation", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team, { enabled: true });
		await seedQueued(session, { title: "Existing", prompt: "keep" });
		page.render(<MountedPane session={session} />);
		await page.loaded();

		// Open New task form as Editor, type a draft, then downgrade live to Viewer.
		await page.user.click(await page.screen.findByRole("button", { name: "New task" }));
		await page.user.type(
			document.querySelector<HTMLTextAreaElement>('[data-night-form] [name="prompt"]')!,
			"Unsaved draft",
		);
		await page.setRole("viewer");
		await waitFor(() =>
			assert.ok(page.screen.queryByRole("button", { name: "New task" }) === null, "Add button hidden"),
		);
		assert.ok(
			document.querySelector('[data-night-item="Existing"] [data-night-do="edit"]') === null,
			"no Edit for Viewer",
		);
		assert.ok(
			document.querySelector('[data-night-item="Existing"] [data-night-do="delete"]') === null,
			"no Delete for Viewer",
		);

		// Clicking Save on the still-open form must show denied error instead of silently closing and losing the draft (Bug W5).
		await page.user.click(page.screen.getByRole("button", { name: "Add to queue" }));
		await page.screen.findByText("This session isn’t available.");
		assert.ok(document.querySelector("[data-night-form]") !== null, "form stayed open preserving draft");

		// Revoking access entirely replaces the pane with the denied state.
		await page.setRole("none");
		await waitFor(() => assert.ok(document.querySelector("[data-night]") === null, "pane replaced on revocation"));
		await page.screen.findByText("This session isn’t available.");
	});
});

describe("Report view, images, Discuss, and Delete/Archive/Edit transitions (Bugs W1, W2)", () => {
	it("renders Report directly on its route with Markdown, PNG+SVG images, badges, marks read, and unmounts cleanly (Bug W1)", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		const item = await seedDone(session, {
			title: "Trains",
			prompt: "Check train prices.",
			report:
				"[URGENT: prices rise]\nSummary: Take the morning train.\n\n# Trains\n\nThe **morning** one is cheaper.\n\n![Chart](chart.png)\n\n![Diagram](diagram.svg)\n\n## Open Questions\n\n- Return ticket?",
			taskImage: true,
			reportImages: true,
			remembered: false,
		});

		page.render(<MountedPane session={session} initial={item.id} />);
		await waitFor(() => assert.ok(document.querySelector("[data-night-markdown] h1") !== null));
		assert.equal(document.querySelector("[data-night-markdown] strong")?.textContent, "morning");
		await page.screen.findByText("Urgent: prices rise");
		await page.screen.findByText(/Open questions/);
		await page.screen.findByText("Not in the chat’s memory yet");
		// Both report images (PNG + SVG) and the task PNG load cleanly.
		await waitFor(() => assert.equal(document.querySelectorAll("[data-night-image]").length, 3));
		await page.loaded();
		// Automatically marked read on open.
		assert.ok(page.calls.log.some((call) => call.method === "read"));
		// Unmount directly from Report without ever visiting List -> verifies zero ReadTracker unused-shift warning!
		page.render(null);
		await page.loaded();
	});

	it("updates button on Archive, refreshes on Edit while archived, and navigates back on Delete inside Report (Bug W2)", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		const item = await seedDone(session, {
			title: "Original",
			prompt: "First prompt",
			report: "Summary: Done.\n\nReport body.",
			remembered: true,
		});
		const routes: (string | undefined)[] = [];
		page.render(<MountedPane session={session} initial={item.id} onRoute={(next) => routes.push(next)} />);
		await waitFor(() => assert.ok(document.querySelector("[data-night-markdown]") !== null));

		// Archive inside Report -> button flips to Unarchive (no stale full.item!).
		const archBtn = () => document.querySelector<HTMLButtonElement>('[data-night-do="archive"]')!;
		assert.equal(archBtn().textContent, "Archive");
		await page.user.click(archBtn());
		await waitFor(() => assert.equal(archBtn().textContent, "Unarchive", "Archive updated live inside Report"));

		// Edit while archived -> Report refreshes title and prompt!
		await page.user.click(document.querySelector<HTMLButtonElement>('[data-night-do="edit"]')!);
		const titleInput = await waitFor(() => {
			const el = document.querySelector<HTMLInputElement>('[data-night-form] [name="title"]');
			assert.ok(el !== null);
			return el;
		});
		await page.user.clear(titleInput);
		await page.user.type(titleInput, "UpdatedArchived");
		await page.user.click(page.screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			assert.equal(
				document.querySelector("[data-night-report]")?.getAttribute("data-night-report"),
				"UpdatedArchived",
			),
		);

		// Delete inside Report -> navigates back to the list instead of staying stuck on a deleted item!
		const delBtn = document.querySelector<HTMLButtonElement>('[data-night-do="delete"]')!;
		await page.user.click(delBtn);
		await waitFor(() => assert.equal(delBtn.textContent, "Delete for good"));
		await page.user.click(delBtn);
		await waitFor(() => assert.ok(document.querySelector("[data-night]") !== null, "returned to list after delete"));
		assert.equal(routes.at(-1), undefined);
	});

	it("submits Discuss messages to main conversation and reports refused submit errors", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		const item = await seedDone(session, {
			title: "Trains",
			prompt: "Check trains",
			report: "Summary: Take morning.\n\nBody.",
			remembered: true,
		});
		page.render(<MountedPane session={session} initial={item.id} />);
		await waitFor(() => assert.ok(document.querySelector("[data-night-discuss]") !== null));

		await page.user.click(document.querySelector<HTMLButtonElement>("[data-night-discuss]")!);
		await page.user.type(
			document.querySelector<HTMLTextAreaElement>('[data-night-discussion] [name="message"]')!,
			"Book it?",
		);

		page.calls.refuse(AgentConversation, "submit", new Error("Send blocked"));
		await page.user.click(document.querySelector<HTMLButtonElement>("[data-night-send]")!);
		await page.screen.findByText(/Send blocked/);

		await page.user.click(document.querySelector<HTMLButtonElement>("[data-night-send]")!);
		await waitFor(() => assert.ok(document.querySelector("[data-night-discussion]") === null, "closed after send"));
		await page.screen.findByText("Sent.");
		const sent = page.calls.log.filter((c) => c.method === "submit");
		assert.equal(sent.length, 2);
		assert.match(JSON.stringify(sent.at(-1)!.args), /About the Night Shift report “Trains”.*Book it\?/);
	});
});
