import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest(async () => ({
			config: true,
			miniflare: {
				bindings: {
					TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
					DODO_PAYMENTS_API_KEY: "test_api_key_placeholder",
					DODO_PAYMENTS_WEBHOOK_KEY: "whsec_b3BlbmNsb3Vkc2ltLXRlc3Qtd2ViaG9vay1rZXk=",
					ADMIN_EMAILS: "PayoutAdmin@Example.com",
					GOOGLE_CLIENT_ID: "google-client-id-test",
					GITHUB_CLIENT_ID: "github-client-id-test",
					GOOGLE_CLIENT_SECRET: "google-client-secret-test",
					GITHUB_CLIENT_SECRET: "github-client-secret-test",
					AUTH_STATE_SECRET: "auth-state-secret-test",
				},
			},
		})),
	],
	test: {
		setupFiles: ["./test/apply-migrations.ts"],
	},
});
