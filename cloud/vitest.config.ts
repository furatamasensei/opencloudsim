import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import path from "node:path";
import { defineConfig } from "vitest/config";

const TEST_GITHUB_APP_PRIVATE_KEY = String(
	generateKeyPairSync("rsa", {
		modulusLength: 2048,
		publicKeyEncoding: { type: "spki", format: "pem" },
		privateKeyEncoding: { type: "pkcs8", format: "pem" },
	}).privateKey,
);

export default defineConfig({
	plugins: [
		cloudflareTest(async () => ({
			config: true,
			miniflare: {
				bindings: {
					TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
					DODO_PAYMENTS_API_KEY: "test_api_key_placeholder",
					// generated per run so no signing-secret-shaped literal is committed
					DODO_PAYMENTS_WEBHOOK_KEY: `whsec_${randomBytes(24).toString("base64")}`,
					ADMIN_EMAILS: "PayoutAdmin@Example.com",
					GOOGLE_CLIENT_ID: "google-client-id-test",
					GITHUB_CLIENT_ID: "github-client-id-test",
					GOOGLE_CLIENT_SECRET: "google-client-secret-test",
					GITHUB_CLIENT_SECRET: "github-client-secret-test",
					AUTH_STATE_SECRET: "auth-state-secret-test",
					TOKEN_ENC_KEY: "token-encryption-key-test",
					GITHUB_APP_ID: "123456",
					GITHUB_APP_PRIVATE_KEY: TEST_GITHUB_APP_PRIVATE_KEY,
				},
			},
		})),
	],
	test: {
		setupFiles: ["./test/apply-migrations.ts"],
	},
});
