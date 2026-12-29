// Upstream's single flight (its AskAI.ts): of requests that start with the same uncached text, one writes the cache and the
// others wait until its response begins, as only then can they read it. In memory: a restart just forgets what was cached.
import { createHash } from "node:crypto";

export type Flight = { begun(): void; end(): void };
export type FlightPool = (keys: readonly string[], ttl: number, signal?: AbortSignal) => Promise<Flight>;
/** `ready`: set while a leader writes it. Else cached until `until`. */
type Cached = { until: number; ready: Promise<void> | null };
const NONE: Flight = { begun: () => {}, end: () => {} };

/** The key of `head` and each longer start of `blocks`: what the request runs on, then its blocks up to the mark. */
export function keys(head: unknown, blocks: readonly string[]): string[] {
	let key = JSON.stringify(head);
	return blocks.map((text) => {
		key = createHash("sha256").update(key).update("\0").update(text).digest("base64");
		return key;
	});
}

/** Waits for `promise`, or rejects at once with `signal.reason` when `signal` aborts. */
function waitReady(promise: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
	if (!signal) return promise;
	signal.throwIfAborted();
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/**
 * One in-memory single-flight pool, owned by its service attempt (no module-level state retained across hot swaps).
 * Waits while a leader writes the longest cached start; then leads, unless all of it is cached. Always `end` it.
 */
export function createFlight(): FlightPool {
	const cache = new Map<string, Cached>();

	function lead(key: string, ttl: number, now: number): Flight {
		for (const [old, { ready, until }] of cache) {
			if (ready || until >= now) break;
			cache.delete(old);
		}
		const { promise, resolve } = Promise.withResolvers<void>();
		const own: Cached = { until: 0, ready: promise };
		cache.set(key, own);
		return {
			begun() {
				if (!own.ready) return;
				own.ready = null;
				own.until = Date.now() + ttl;
				resolve();
			},
			end() {
				if (!own.ready) return;
				own.ready = null;
				cache.delete(key);
				resolve();
			},
		};
	}

	return async function flight(keys: readonly string[], ttl: number, signal?: AbortSignal): Promise<Flight> {
		const last = keys.at(-1);
		if (last === undefined) return NONE;
		for (;;) {
			signal?.throwIfAborted();
			const now = Date.now();
			const at = keys.findLastIndex((key) => {
				const found = cache.get(key);
				return found !== undefined && (found.ready !== null || found.until > now);
			});
			const found = cache.get(keys[at]);
			if (found?.ready) {
				await waitReady(found.ready, signal);
				continue;
			}
			if (found) {
				// Reading it keeps it cached. Last in the map is latest used.
				found.until = now + ttl;
				cache.delete(keys[at]);
				cache.set(keys[at], found);
			}
			return at === keys.length - 1 ? NONE : lead(last, ttl, now);
		}
	};
}
