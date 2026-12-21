import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const worker = defineWorker({
	name: "opencloudsim",
	compatibilityDate: "2026-11-27",
	entrypoint,
	assets: {},
	exports: {
		NodeRelay: exports.durableObject({ storage: "sqlite" }),
	},
});

export default defineConfig({
	worker: {
		...worker,
		env: {
			DB: bindings.d1({ name: "opencloudsim" }),
			NODE_RELAY: bindings.durableObject({ worker, exportName: "NodeRelay" }),
		},
	},
});
