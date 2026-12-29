// Server setup for Routines browser component tests (`pane.test.tsx`): loads `plugins/uniichat` and built-in
// `TEST_MODEL_PROVIDER` beside `plugins/routines`. Both `uniichat` and `routines` declare `// roam-test: keeps no state`,
// enabling kept-server reuse across component cases.
import { fileURLToPath } from "node:url";
import { TEST_MODEL_PROVIDER } from "@earendil-works/pi-roam/v1/testing";

const UNIICHAT = fileURLToPath(new URL("../../uniichat/", import.meta.url));

export function server() {
	return {
		options: { plugins: [UNIICHAT, TEST_MODEL_PROVIDER] },
		reset: () => {},
	};
}
