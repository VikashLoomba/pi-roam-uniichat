// Gemini Decision 2 with a Google provider's own key: Roam's Google provider offers no classifier. The request is
// Google's Decisions API (`POST /decisions`), which calls a yes-or-no question a `noul`.
import { type Context, checkValue, map, num, obj, opt, type Static } from "@earendil-works/pi-roam/v1";
import type { ModelId, ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import type { Usage } from "@earendil-works/pi-roam/v1/worker";
import type { InterfaceHeld } from "@earendil-works/pi-roam/v1/worker/harness";
import type { Judge } from "./hints.ts";

export const GEMINI = { model: "gemini-decision-2" as ModelId, name: "Gemini Decision 2" };
const ADDRESS = "https://generativelanguage.googleapis.com/v1beta/decisions";
/** Dollars a million tokens; what it answers is free. */
const PRICE = 0.1;

const Answers = obj(
	{
		answers: map(obj({ noul: num() }, { open: true })),
		usage: opt(obj({ total_input_tokens: opt(num()) }, { open: true })),
	},
	{ open: true },
);

/** A Google provider this session may use. */
export type Google = Pick<InterfaceHeld<typeof ModelProvider>, "thing" | "ref">;

/** The judge that asks Google with `google`'s key; `used` is told what each request cost. */
export async function gemini(
	google: Google,
	used: (usage: Usage) => Promise<unknown>,
	ctx: Context,
	address = ADDRESS,
): Promise<Judge> {
	const { auth } = (await google.ref.authorize?.({}, ctx)) ?? {};
	const key = auth?.apiKey;
	if (!key) throw new Error("The Google provider gave no key");
	return async (state, questions) => {
		const response = await fetch(address, {
			method: "POST",
			headers: { "content-type": "application/json", "x-goog-api-key": key },
			body: JSON.stringify({
				model: GEMINI.model,
				input: JSON.stringify(state),
				questions: Object.fromEntries(
					Object.entries(questions).map(([id, { instructions, criteria }]) => {
						const hasTrue = criteria.true.trim().length > 0;
						const hasFalse = criteria.false.trim().length > 0;
						return [
							id,
							{
								type: "noul",
								instructions,
								...(hasTrue || hasFalse
									? {
											criteria: {
												...(hasTrue ? { true_description: criteria.true } : {}),
												...(hasFalse ? { false_description: criteria.false } : {}),
											},
										}
									: {}),
							},
						];
					}),
				),
			}),
			signal: ctx.abortSignal ?? null,
		});
		const body: unknown = await response.json().catch(() => undefined);
		if (!response.ok) {
			const said = (body as { error?: { message?: unknown } } | undefined)?.error?.message;
			throw new Error(typeof said === "string" ? said : `Google answered ${response.status}`);
		}
		const wrong = checkValue(Answers, body);
		if (wrong !== undefined) throw new Error(`Google's answer isn't one to these questions: ${wrong}`);
		// Checked just above.
		const { answers, usage } = body as Static<typeof Answers>;
		const read = usage?.total_input_tokens ?? 0;
		const input = (read * PRICE) / 1e6;
		await used({
			input: read,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: read,
			cost: { input, output: 0, cacheRead: 0, cacheWrite: 0, total: input },
		});
		return Object.fromEntries(Object.entries(answers).map(([id, { noul }]) => [id, noul]));
	};
}
