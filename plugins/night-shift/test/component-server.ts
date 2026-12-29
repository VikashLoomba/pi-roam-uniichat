// Server setup for Night Shift browser component tests (`pane.test.tsx`): loads `plugins/uniichat` (required peer)
// and built-in `TEST_MODEL_PROVIDER` beside `plugins/night-shift`.
import { fileURLToPath } from "node:url";
import { TEST_MODEL_PROVIDER } from "@earendil-works/pi-roam/v1/testing";

const UNIICHAT = fileURLToPath(new URL("../../uniichat/", import.meta.url));

export function server() {
	return {
		options: { plugins: [UNIICHAT, TEST_MODEL_PROVIDER] },
		reset: () => {},
	};
}
