// Upstream's two layers of asking again: a few short waits while a provider is busy, then a minute, without end.
import { AGAIN, pause, TRIES } from "./again.ts";
import { ProviderBusy, ProviderFailure } from "./summarize.ts";

export type Hold = "none" | "retrying" | "failed";
const LONGEST = 2 ** 31 - 1; // A longer timer would fire at once.

/** Resolves after `ms`, or as soon as `signal` aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		function wake() {
			clearTimeout(timer);
			signal.removeEventListener("abort", wake);
			resolve();
		}
		const timer = setTimeout(wake, Math.min(ms, LONGEST));
		signal.addEventListener("abort", wake, { once: true });
		if (signal.aborted) wake();
	});
}

/** Asks until answered or stopped. It holds up this node and its ancestors only; `report` says how it stands. */
export async function patient<T>(
	run: () => Promise<T>,
	signal: AbortSignal,
	report: (now: Hold, was: Hold) => Promise<void>,
	nap: typeof sleep = sleep,
): Promise<T> {
	let held: Hold = "none";
	const hold = async (now: Hold) => {
		const was = held;
		held = now;
		if (now !== was) await report(now, was);
	};
	for (let k = 1; ; k++) {
		signal.throwIfAborted();
		let wait = AGAIN;
		try {
			const answer = await run();
			await hold("none");
			return answer;
		} catch (error) {
			signal.throwIfAborted();
			if (error instanceof ProviderFailure) {
				await hold("failed");
				k = 0;
			} else if (error instanceof ProviderBusy) {
				await hold("retrying");
				if (k < TRIES) wait = error.after ?? pause(k);
				else k = 0;
			} else throw error;
		}
		await nap(wait, signal);
	}
}
