import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [cloudflare()],
	// Nuxt generate output from the repo root is served as the Worker's static assets.
	publicDir: "../.output/public",
});
