// At server scope: the person's bookmark, and the display names a session's worker can't read itself. The session controls
// access to every other datum.
// roam-test: keeps no state
import { type Admission, type Admit, allow, defineFacet, deny, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { callerOfPrincipal, People, WorkspaceKindOf } from "@earendil-works/pi-roam/v1/server";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { HomeChat, Owner } from "./contract.ts";

const OWN = allow({});
const NOT_OWN: Admission<never> = deny("uniichat: only the session's own worker reads this");
const admit: Admit<typeof Owner, PiRoamPrincipal> = ({ session }, principal, self) => {
	const caller = callerOfPrincipal(principal);
	const kind = self.get(WorkspaceKindOf, { workspace: session }).kind;
	return self.derive([kind], ([of]) =>
		of === SessionWorkspace.name && caller.kind === "agent" && caller.session === session ? OWN : NOT_OWN,
	);
};

export default defineFacet((host, self) => {
	self.contribute(Preferences, [HomeChat]);
	host.serve(
		Owner,
		() => ({
			displayName: async ({ person }, ctx) => {
				const people = await ctx.get(People, {});
				const found = person === null ? null : await people.named({ person }, ctx);
				return (found ?? (await people.owner({}, ctx))).name;
			},
		}),
		{ admit },
	);
});
