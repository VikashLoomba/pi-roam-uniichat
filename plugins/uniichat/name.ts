// Shared browser- and worker-safe validation for the agent's display name.

/** Collapses whitespace and rejects empty names or prompt markup characters (`<`, `>`, `*`, `` ` ``). */
export function cleanAgentName(name: string): string | undefined {
	const plain = name.trim().replace(/\s+/g, " ");
	return !plain || /[<>*`]/.test(plain) ? undefined : plain;
}
