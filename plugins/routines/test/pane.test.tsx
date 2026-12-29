// roam-test: server plugins/routines/test/component-server.ts
// Browser component tests for Routines' `Pane` (`List`, `Row`, `Editor`) in real Chromium under React `<StrictMode>`
// against a real kept server (`componentPage`, zero DOM element operands in `assert.equal`):
// - Empty state, create, pause/resume, two-click delete confirmation + blur cancel
// - Schedule modes (`once`, custom repeating `n`/`time`/`from`, `steer`), unchanged-schedule omission on Edit
// - Bug A7: cross-timezone Edit initializes `at`/`from` in `routine.zone` instead of browser local timezone
// - All 4 row states (`scheduled`, `paused`, `held`, `retrying`) and `Last:` after `Run now`
// - Viewer read-only, live role downgrade/revocation, and `hold.kind === "failed"` `<ErrorLine>` (Bug A6)
// - Validation error, refused delete confirmation reset (Bug A8), double-submit guard (Bug A8), `PHONE` viewport
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PHONE } from "@earendil-works/pi-roam/v1/testing";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { fireEvent, waitFor } from "@testing-library/dom";
import { Routines } from "../contract.ts";
import { Pane } from "../web.tsx";
import { createRoutine, makeSession, setRoutineState } from "./pane-setup.node.ts";

/** Independent wall-clock oracle in `zone` formatted as `YYYY-MM-DDTHH:MM` (`sv-SE` uses ISO date + 24h time). */
function wallClockIn(ms: number, zone: string): string {
	return new Intl.DateTimeFormat("sv-SE", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	})
		.format(new Date(ms))
		.replace(" ", "T");
}

const futureDay = () => new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);

describe("Pane CRUD and schedule modes", () => {
	it("shows empty state and creates a daily repeating routine from the editor", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		page.render(<Pane session={session} />);
		await page.loaded();

		await page.screen.findByText(/No routines yet/);
		await page.user.click(await page.screen.findByRole("button", { name: "New routine" }));
		await page.user.type(
			document.querySelector<HTMLInputElement>('[data-routine-form] [name="name"]')!,
			"Morning brief",
		);
		await page.user.type(
			document.querySelector<HTMLTextAreaElement>('[data-routine-form] [name="prompt"]')!,
			"Write the brief.",
		);
		await page.user.click(await page.screen.findByRole("button", { name: "Save" }));

		await waitFor(() =>
			assert.ok(
				document.querySelector('[data-routine="Morning brief"]')?.getAttribute("data-state") === "scheduled" &&
					document.querySelector("[data-routine-form]") === null,
				"created routine rendered and editor closed",
			),
		);
		assert.match(document.querySelector('[data-routine="Morning brief"]')?.textContent ?? "", /every day at 09:00/);
	});

	it("pauses and resumes a routine live", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		await createRoutine(session, {
			name: "Morning brief",
			prompt: "Write the brief.",
			schedule: { every: "days", time: "09:00", from: futureDay() },
			zone: "UTC",
		});
		page.render(<Pane session={session} />);
		await page.loaded();

		await page.user.click(await page.screen.findByRole("button", { name: "Pause" }));
		await waitFor(() =>
			assert.equal(document.querySelector('[data-routine="Morning brief"]')?.getAttribute("data-state"), "paused"),
		);
		await page.user.click(await page.screen.findByRole("button", { name: "Resume" }));
		await waitFor(() =>
			assert.equal(
				document.querySelector('[data-routine="Morning brief"]')?.getAttribute("data-state"),
				"scheduled",
			),
		);
	});

	it("cancels delete confirmation on blur and removes on two clicks", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		await createRoutine(session, {
			name: "Disposable",
			prompt: "Delete me.",
			schedule: { every: "days", time: "09:00", from: futureDay() },
			zone: "UTC",
		});
		page.render(<Pane session={session} />);
		await page.loaded();

		const delBtn = () => document.querySelector<HTMLButtonElement>("[data-routine-delete]")!;
		await waitFor(() => assert.ok(delBtn() !== null, "Delete button rendered"));
		await page.user.click(delBtn());
		await waitFor(() => assert.equal(delBtn().textContent, "Delete for good"));
		// Shift+Tab moves focus to Edit inside the document (Tab from the last button exits the browser page).
		await page.user.keyboard("{Shift>}{Tab}{/Shift}");
		await waitFor(() => assert.equal(delBtn().textContent, "Delete"));

		await page.user.click(delBtn());
		await waitFor(() => assert.equal(delBtn().textContent, "Delete for good"));
		await page.user.click(delBtn());
		await waitFor(() => assert.ok(document.querySelector("[data-routine]") === null, "routine removed"));
		await page.screen.findByText(/No routines yet/);
	});

	it("creates a one-time routine using the datetime-local input", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		page.render(<Pane session={session} />);
		await page.loaded();

		await page.user.click(await page.screen.findByRole("button", { name: "New routine" }));
		await page.user.type(document.querySelector<HTMLInputElement>('[data-routine-form] [name="name"]')!, "One-off");
		await page.user.type(
			document.querySelector<HTMLTextAreaElement>('[data-routine-form] [name="prompt"]')!,
			"Ping once.",
		);
		fireEvent.change(document.querySelector<HTMLSelectElement>('[data-routine-form] [name="every"]')!, {
			target: { value: "once" },
		});
		const atInput = await waitFor(() => {
			const el = document.querySelector<HTMLInputElement>('[data-routine-form] [name="at"]');
			assert.ok(el !== null, "datetime-local input rendered");
			return el;
		});
		fireEvent.change(atInput, { target: { value: "2029-05-01T14:30" } });
		await page.user.click(await page.screen.findByRole("button", { name: "Save" }));
		await waitFor(() => assert.ok(document.querySelector('[data-routine="One-off"]') !== null, "once saved"));
		assert.match(document.querySelector('[data-routine="One-off"]')?.textContent ?? "", /once, 2029-05-01 14:30/);
	});

	it("creates a custom repeating steering routine with n, time, from, and steer", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		page.render(<Pane session={session} />);
		await page.loaded();

		await page.user.click(await page.screen.findByRole("button", { name: "New routine" }));
		await page.user.type(document.querySelector<HTMLInputElement>('[data-routine-form] [name="name"]')!, "Every 15m");
		await page.user.type(
			document.querySelector<HTMLTextAreaElement>('[data-routine-form] [name="prompt"]')!,
			"Check.",
		);
		fireEvent.change(document.querySelector<HTMLSelectElement>('[data-routine-form] [name="every"]')!, {
			target: { value: "minutes" },
		});
		fireEvent.change(document.querySelector<HTMLInputElement>('[data-routine-form] [name="n"]')!, {
			target: { value: "15" },
		});
		fireEvent.change(document.querySelector<HTMLInputElement>('[data-routine-form] [name="time"]')!, {
			target: { value: "08:15" },
		});
		fireEvent.change(document.querySelector<HTMLInputElement>('[data-routine-form] [name="from"]')!, {
			target: { value: "2029-01-01" },
		});
		await page.user.click(document.querySelector<HTMLInputElement>('[data-routine-form] [name="steer"]')!);
		await page.user.click(await page.screen.findByRole("button", { name: "Save" }));
		await waitFor(() => assert.ok(document.querySelector('[data-routine="Every 15m"]') !== null, "minutes saved"));
		assert.match(
			document.querySelector('[data-routine="Every 15m"]')?.textContent ?? "",
			/every 15 minutes, from 08:15/,
		);
		const creates = page.calls.log.filter((c) => c.contract === Routines.name && c.method === "create");
		assert.equal((creates.at(-1)?.args[0] as { steer?: boolean }).steer, true);
	});

	it("omits schedule from change() when only name/prompt change and sends schedule when edited", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		await createRoutine(session, {
			name: "Standup",
			prompt: "Status.",
			schedule: { every: "weekdays", time: "09:30", from: "2027-01-04" },
			zone: "UTC",
		});
		page.render(<Pane session={session} />);
		await page.loaded();

		await page.user.click(await page.screen.findByRole("button", { name: "Edit" }));
		const nameInput = document.querySelector<HTMLInputElement>('[data-routine-form] [name="name"]')!;
		await page.user.clear(nameInput);
		await page.user.type(nameInput, "Daily standup");
		await page.user.click(await page.screen.findByRole("button", { name: "Save" }));
		await waitFor(() =>
			assert.ok(
				document.querySelector('[data-routine="Daily standup"]') !== null &&
					document.querySelector("[data-routine-form]") === null,
				"renamed and closed",
			),
		);

		const changes1 = page.calls.log.filter((c) => c.contract === Routines.name && c.method === "change");
		assert.equal(changes1.length, 1);
		assert.equal(
			"schedule" in (changes1[0]!.args[0] as Record<string, unknown>),
			false,
			"unchanged schedule omitted",
		);

		await page.user.click(await page.screen.findByRole("button", { name: "Edit" }));
		fireEvent.change(document.querySelector<HTMLInputElement>('[data-routine-form] [name="time"]')!, {
			target: { value: "10:15" },
		});
		await page.user.click(await page.screen.findByRole("button", { name: "Save" }));
		await waitFor(() =>
			assert.match(document.querySelector('[data-routine="Daily standup"]')?.textContent ?? "", /10:15/),
		);
		const changes2 = page.calls.log.filter((c) => c.contract === Routines.name && c.method === "change");
		assert.equal("schedule" in (changes2[1]!.args[0] as Record<string, unknown>), true, "changed schedule sent");
	});

	it("initializes cross-timezone Edit defaults in routine.zone instead of browser timezone (Bug A7)", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
		const otherZone = browserZone === "Pacific/Kiritimati" ? "Pacific/Niue" : "Pacific/Kiritimati";
		await createRoutine(session, {
			name: "FarZone",
			prompt: "Check.",
			schedule: { every: "days", time: "09:00", from: "2027-01-01" },
			zone: otherZone,
		});
		page.render(<Pane session={session} />);
		await page.loaded();

		await page.user.click(await page.screen.findByRole("button", { name: "Edit" }));
		await page.screen.findByText(`Times are in ${otherZone}.`);
		fireEvent.change(document.querySelector<HTMLSelectElement>('[data-routine-form] [name="every"]')!, {
			target: { value: "once" },
		});
		const atVal = await waitFor(() => {
			const el = document.querySelector<HTMLInputElement>('[data-routine-form] [name="at"]');
			assert.ok(el !== null);
			return el.value;
		});
		const now = Date.now();
		const expected = wallClockIn(now + 60 * 60_000, otherZone);
		const prevMin = wallClockIn(now + 59 * 60_000, otherZone);
		const browserClock = wallClockIn(now + 60 * 60_000, browserZone);
		assert.notEqual(expected, browserClock, "chosen test zone differs from browser timezone");
		assert.ok(atVal === expected || atVal === prevMin, `expected ${expected} in ${otherZone}, got ${atVal}`);
	});
});

describe("Row states and Run now", () => {
	it("renders scheduled, paused, held, and retrying row states with their exact status labels", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		await createRoutine(session, {
			name: "Sched",
			prompt: "Run me.",
			schedule: { every: "days", time: "09:00", from: futureDay() },
			zone: "UTC",
		});
		const paused = await createRoutine(session, {
			name: "Paus",
			prompt: "Wait.",
			schedule: { every: "days", time: "10:00", from: futureDay() },
			zone: "UTC",
		});
		const held = await createRoutine(session, {
			name: "Hld",
			prompt: "Hold.",
			schedule: { every: "days", time: "11:00", from: futureDay() },
			zone: "UTC",
		});
		const retrying = await createRoutine(session, {
			name: "Retr",
			prompt: "Retry.",
			schedule: { every: "days", time: "12:00", from: futureDay() },
			zone: "UTC",
		});
		await setRoutineState(session, paused, "paused");
		await setRoutineState(session, held, "held");
		await setRoutineState(session, retrying, "retrying");

		page.render(<Pane session={session} />);
		await page.loaded();

		await waitFor(() => assert.ok(document.querySelector('[data-routine="Sched"]') !== null, "rows rendered"));
		assert.match(document.querySelector('[data-routine="Sched"]')?.textContent ?? "", /Next:/);
		assert.equal(document.querySelector('[data-routine="Paus"]')?.getAttribute("data-state"), "paused");
		assert.match(document.querySelector('[data-routine="Paus"]')?.textContent ?? "", /Paused/);
		assert.equal(document.querySelector('[data-routine="Hld"]')?.getAttribute("data-state"), "held");
		assert.match(
			document.querySelector('[data-routine="Hld"]')?.textContent ?? "",
			/Due, waiting for UniiChat’s memory to be on/,
		);
		assert.equal(document.querySelector('[data-routine="Retr"]')?.getAttribute("data-state"), "retrying");
		assert.match(
			document.querySelector('[data-routine="Retr"]')?.textContent ?? "",
			/Couldn’t be sent\. Trying again…/,
		);
	});

	it("fires immediately via Run now and displays Last timestamp on the row", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		await createRoutine(session, {
			name: "Manual",
			prompt: "Run me.",
			schedule: { every: "days", time: "09:00", from: futureDay() },
			zone: "UTC",
		});
		page.render(<Pane session={session} />);
		await page.loaded();

		const runBtn = await waitFor(() => {
			const el = document.querySelector<HTMLButtonElement>('[data-routine="Manual"] [data-routine-run]');
			assert.ok(el !== null, "Run now button rendered");
			return el;
		});
		await page.user.click(runBtn);
		await waitFor(() => assert.match(document.querySelector('[data-routine="Manual"]')?.textContent ?? "", /Last:/));
	});
});

describe("Access control and hold failure (Bug A6)", () => {
	it("renders read-only for Viewer, removes controls on live downgrade, and shows denied on revocation", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		await createRoutine(session, {
			name: "Visible",
			prompt: "Read me.",
			schedule: { every: "days", time: "09:00", from: futureDay() },
			zone: "UTC",
		});
		page.render(<Pane session={session} />);
		await page.loaded();
		await waitFor(() => assert.ok(document.querySelector("[data-routines-add]") !== null, "Editor sees New routine"));
		assert.ok(document.querySelector("[data-routine-edit]") !== null, "Editor sees Edit");

		await page.setRole("viewer");
		await waitFor(() =>
			assert.ok(document.querySelector("[data-routines-add]") === null, "Viewer has no add button"),
		);
		assert.ok(document.querySelector("[data-routine-run]") === null, "Viewer has no Run now");
		assert.ok(document.querySelector('[data-routine="Visible"]') !== null, "Viewer still sees routine");

		await page.setRole("none");
		await page.screen.findByText("This session isn’t available.");
		assert.ok(document.querySelector("[data-routines]") === null, "list hidden after revoke");
	});

	it("renders ErrorLine instead of denied message when the Routines hold fails (Bug A6)", async () => {
		const page = await componentPage({ as: "editor", expectErrors: "intentional hold refusal for Bug A6" });
		const session = await makeSession(page.team);
		page.calls.refuseHolds(Routines, "Routines backend broken");
		page.render(<Pane session={session} />);

		await waitFor(() =>
			assert.match(document.querySelector("[data-error-line]")?.textContent ?? "", /Routines backend broken/),
		);
		assert.ok(page.screen.queryByText("This session isn’t available.") === null, "not mislabeled as access denial");
	});
});

describe("Validation, refused calls, double-submit guard (Bug A8), and PHONE viewport", () => {
	it("displays server validation error in Editor ErrorLine on whitespace-only name", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		page.render(<Pane session={session} />);
		await page.loaded();

		await page.user.click(await page.screen.findByRole("button", { name: "New routine" }));
		await page.user.type(document.querySelector<HTMLInputElement>('[data-routine-form] [name="name"]')!, "   ");
		await page.user.type(document.querySelector<HTMLTextAreaElement>('[data-routine-form] [name="prompt"]')!, "Ok");
		await page.user.click(await page.screen.findByRole("button", { name: "Save" }));
		await waitFor(() =>
			assert.match(
				document.querySelector("[data-routine-form] [data-error-line]")?.textContent ?? "",
				/name is empty/,
			),
		);
	});

	it("surfaces refused remove error in Row ErrorLine and resets delete confirmation (Bug A8)", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		await createRoutine(session, {
			name: "Guard",
			prompt: "Check.",
			schedule: { every: "days", time: "09:00", from: futureDay() },
			zone: "UTC",
		});
		page.render(<Pane session={session} />);
		await page.loaded();

		page.calls.refuse(Routines, "remove", new Error("Cannot delete now"));
		const delBtn = () => document.querySelector<HTMLButtonElement>("[data-routine-delete]")!;
		await waitFor(() => assert.ok(delBtn() !== null, "Delete button rendered"));
		await page.user.click(delBtn());
		await waitFor(() => assert.equal(delBtn().textContent, "Delete for good"));
		await page.user.click(delBtn());
		await waitFor(() =>
			assert.match(
				document.querySelector("[data-routine] [data-error-line]")?.textContent ?? "",
				/Cannot delete now/,
			),
		);
		assert.equal(delBtn().textContent, "Delete", "delete confirm reset after failed remove");
	});

	it("ignores a second form submit while create is in flight without emitting useAction busy warnings (Bug A8)", async () => {
		const page = await componentPage({ as: "editor" });
		const session = await makeSession(page.team);
		page.render(<Pane session={session} />);
		await page.loaded();

		await page.user.click(await page.screen.findByRole("button", { name: "New routine" }));
		await page.user.type(document.querySelector<HTMLInputElement>('[data-routine-form] [name="name"]')!, "OnceOnly");
		await page.user.type(document.querySelector<HTMLTextAreaElement>('[data-routine-form] [name="prompt"]')!, "Body");

		const held = page.calls.hold(Routines, "create");
		await page.user.click(await page.screen.findByRole("button", { name: "Save" }));
		await held.made;
		fireEvent.submit(document.querySelector<HTMLFormElement>("[data-routine-form]")!);
		held.release();
		await page.loaded();

		await waitFor(() => assert.ok(document.querySelector('[data-routine="OnceOnly"]') !== null, "created once"));
		const creates = page.calls.log.filter((c) => c.contract === Routines.name && c.method === "create");
		assert.equal(creates.length, 1, "only one create call sent");
	});

	it("renders the Routines pane and editor visibly at PHONE viewport", async () => {
		const page = await componentPage({ as: "editor", viewport: PHONE });
		const session = await makeSession(page.team);
		page.render(<Pane session={session} />);
		await page.loaded();

		const addBtn = await page.screen.findByRole("button", { name: "New routine" });
		assert.equal(addBtn.checkVisibility({ visibilityProperty: true, opacityProperty: true }), true);
		await page.user.click(addBtn);
		const saveBtn = await page.screen.findByRole("button", { name: "Save" });
		assert.equal(saveBtn.checkVisibility({ visibilityProperty: true, opacityProperty: true }), true);
	});
});
