// How long to wait before a failed try is made again: upstream's numbers.

/** Tries in one round, waiting 2, 4, 8… seconds between them. */
export const TRIES = 8;
/** The wait before a new round, without end. */
export const AGAIN = 60_000;
/** The wait after `failures` in a row, in ms. */
export function pause(failures: number): number {
	const k = ((failures - 1) % TRIES) + 1;
	return k < TRIES ? 2 ** k * 1000 : AGAIN;
}
