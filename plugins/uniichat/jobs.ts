// Pending leaf runs stay compact even for a long chat. Parents become eligible only once both children are saved.
import type { Part } from "./contract.ts";
/** `imported` marks what came from another app without a line: it goes after the chat and never holds up a turn. */
export type Job = Part & { imported: boolean };
export type Queue = { pending: Job[]; ready: Job[] };
const MAX = 64;
export function append(queue: Queue, id: number, count: number, imported = false) {
	if (count === 0) return;
	const last = queue.pending.at(-1);
	if (last && last.id + last.n === id && last.imported === imported) last.n += count;
	else queue.pending.push({ id, n: count, imported });
}
/** The next jobs. At an equal context end, prefer a merge to the next leaf. */
export function jobs(queue: Queue) {
	const choices = [...queue.ready];
	for (const imported of [false, true]) {
		let left = MAX;
		for (const span of queue.pending) {
			if (!left) break;
			if (span.imported !== imported) continue;
			for (let id = span.id; left && id < span.id + span.n; id++, left--) choices.push({ id, n: 1, imported });
		}
	}
	const end = (p: Part) => (p.n === 1 ? p.id : p.id + p.n);
	return choices.sort((a, b) => Number(a.imported) - Number(b.imported) || end(a) - end(b) || b.n - a.n).slice(0, MAX);
}
export function unsettled(queue: Pick<Queue, "pending">, end: number) {
	return queue.pending.some((p) => !p.imported && p.id < end);
}
export function remove(queue: Queue, { id, n }: Part) {
	if (n > 1) {
		queue.ready = queue.ready.filter((p) => p.id !== id || p.n !== n);
		return;
	}
	const at = queue.pending.findIndex((p) => p.id <= id && id < p.id + p.n);
	if (at < 0) return;
	const span = queue.pending[at];
	const last = span.id + span.n;
	const rest: Job[] = [];
	if (id > span.id) rest.push({ ...span, n: id - span.id });
	if (id + 1 < last) rest.push({ ...span, id: id + 1, n: last - id - 1 });
	queue.pending.splice(at, 1, ...rest);
}

/** The rolling worker. The durable queue remains the source of truth through a crash; this set is just in flight.
 * Enqueuing work wakes it even if an older model request has not returned. Drain started work on exit. */
export function rolling(
	queue: () => Queue,
	signal: AbortSignal,
	run: (job: Job) => Promise<void>,
	wake: Set<() => void>,
) {
	return new Promise<void>((resolve, reject) => {
		const busy = new Set<string>();
		let failed = false;
		let failure: unknown;
		function fill() {
			if (!failed && !signal.aborted && busy.size < MAX) {
				for (const job of jobs(queue())) {
					if (busy.size >= MAX) break;
					const key = `${job.id}+${job.n}`;
					if (busy.has(key)) continue;
					busy.add(key);
					void run(job)
						.catch((error) => {
							if (!failed) failure = error;
							failed = true;
						})
						.then(() => {
							busy.delete(key);
							fill();
						});
				}
			}
			if (!busy.size) {
				wake.delete(fill);
				if (failed) reject(failure);
				else resolve();
			}
		}
		wake.add(fill);
		fill();
	});
}
