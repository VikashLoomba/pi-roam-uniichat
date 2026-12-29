// Refuses an interface that changed under its version: a page still open from before an update would never get it.
// contracts.json holds what was released; `--write` adds the new versions.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const FILE = "contracts.json";
const known = JSON.parse(readFileSync(FILE, "utf8"));
const wrong = [];
let added = false;
for (const plugin of readdirSync("plugins")) {
	if (!readdirSync(`plugins/${plugin}`).includes("contract.ts")) continue;
	const all = await import(pathToFileURL(`plugins/${plugin}/contract.ts`));
	for (const token of Object.values(all)) {
		// A kind of thing holds its contract.
		const each = token?.contract ?? token;
		if (typeof each?.fingerprint !== "string" || typeof each.name !== "string") continue;
		const { name, version, fingerprint } = each;
		known[name] ??= {};
		const was = known[name][version];
		if (was === fingerprint) continue;
		if (was) wrong.push(`${name} changed: give it version ${version + 1}, or \`evolve\` it with \`accepts\``);
		else if (process.argv.includes("--write")) {
			known[name][version] = fingerprint;
			added = true;
		} else wrong.push(`${name} version ${version} is new: npm run contracts`);
	}
}
if (added) writeFileSync(FILE, `${JSON.stringify(known, null, "\t")}\n`);
if (wrong.length) {
	console.error(wrong.join("\n"));
	process.exitCode = 1;
}
