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
			DODO_PAYMENTS_ENVIRONMENT: bindings.text("test_mode"),
			DODO_PRODUCT_PACK_10: bindings.text("pdt_test_pack_10"),
			DODO_PRODUCT_PACK_25: bindings.text("pdt_test_pack_25"),
			DODO_PRODUCT_PACK_50: bindings.text("pdt_test_pack_50"),
			DODO_PRODUCT_PACK_100: bindings.text("pdt_test_pack_100"),
			PUBLIC_BASE_URL: bindings.text("https://opencloudsim.example"),
			DODO_PAYMENTS_API_KEY: bindings.secret(),
			DODO_PAYMENTS_WEBHOOK_KEY: bindings.secret(),
		},
	},
});
