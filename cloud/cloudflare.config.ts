import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const worker = defineWorker({
	name: "opencloudsim",
	compatibilityDate: "2026-11-27",
	entrypoint,
	assets: {},
	triggers: [triggers.scheduled({ schedule: "0 0 * * *" })],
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
			DODO_PRODUCT_PACK_10: bindings.text("pdt_0NuZD8yg1ikmrBEmxc9E9"),
			DODO_PRODUCT_PACK_25: bindings.text("pdt_0NuZD90oC4kvHK6qGMq6w"),
			DODO_PRODUCT_PACK_50: bindings.text("pdt_0NuZD94exC4KpF2y1q2WE"),
			DODO_PRODUCT_PACK_100: bindings.text("pdt_0NuZD98dyxNpB8aJHqd2G"),
			PUBLIC_BASE_URL: bindings.text("https://opencloudsim.pratamatama1024.workers.dev"),
			GOOGLE_CLIENT_ID: bindings.secret(),
			GITHUB_CLIENT_ID: bindings.secret(),
			DODO_PAYMENTS_API_KEY: bindings.secret(),
			DODO_PAYMENTS_WEBHOOK_KEY: bindings.secret(),
			ADMIN_EMAILS: bindings.secret(),
			GOOGLE_CLIENT_SECRET: bindings.secret(),
			GITHUB_CLIENT_SECRET: bindings.secret(),
			AUTH_STATE_SECRET: bindings.secret(),
			TOKEN_ENC_KEY: bindings.secret(),
			GITHUB_APP_ID: bindings.secret(),
			GITHUB_APP_PRIVATE_KEY: bindings.secret(),
		},
	},
});
