// Server setup for UniiChat browser component tests (`*.test.tsx`): loads built-in `TEST_MODEL_PROVIDER` and
// stateless `TEST_HTTP_PROVIDER` beside `plugins/uniichat` while allowing kept-server reuse across cases.
import { TEST_MODEL_PROVIDER } from "@earendil-works/pi-roam/v1/testing";
import { TEST_HTTP_PROVIDER } from "../../../test/provider/controller.ts";

export function server() {
	return {
		options: { plugins: [TEST_MODEL_PROVIDER, TEST_HTTP_PROVIDER] },
		reset: () => {},
	};
}
