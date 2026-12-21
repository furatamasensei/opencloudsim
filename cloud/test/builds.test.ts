import { env } from "cloudflare:workers";
import { createExecutionContext, createScheduledController } from "cloudflare:test";
import { afterEach, describe, expect, test } from "vitest";
import { appendBuildLog } from "../src/builds";
import {
	createAppJwt,
	decryptToken,
	getUserAccessToken,
	mintInstallationToken,
	setGitHubFetch,
} from "../src/github";
import worker from "../src/index";
import { setOAuthFetch } from "../src/oauth";
import { api, bearer, setGitHubIdentity, signup } from "./helpers";

interface GitHubCall {
	url: string;
	method: string;
	headers: Headers;
	body: string;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function mockGitHubFetch(handler: (call: GitHubCall) => Response): GitHubCall[] {
	const calls: GitHubCall[] = [];
	setGitHubFetch(async (input, init) => {
		const url =
			typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const request = input instanceof Request ? input : null;
		const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
		const headers = new Headers(init?.headers ?? request?.headers);
		const rawBody = init?.body ?? null;
		const body = typeof rawBody === "string" ? rawBody : "";
		const call = { url, method, headers, body };
		calls.push(call);
		return handler(call);
	});
	return calls;
}

interface ProviderCall {
	url: string;
	method: string;
	headers: Headers;
	body: URLSearchParams;
}

function mockOAuthFetch(handler: (call: ProviderCall) => Response): ProviderCall[] {
	const calls: ProviderCall[] = [];
	setOAuthFetch(async (input, init) => {
		const url =
			typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const request = input instanceof Request ? input : null;
		const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
		const headers = new Headers(init?.headers ?? request?.headers);
		const rawBody = init?.body ?? null;
		const body = new URLSearchParams(
			typeof rawBody === "string"
				? rawBody
				: rawBody instanceof URLSearchParams
					? rawBody.toString()
					: "",
		);
		const call = { url, method, headers, body };
		calls.push(call);
		return handler(call);
	});
	return calls;
}

function base64UrlDecode(value: string): Uint8Array {
	const padded =
		value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

function decodePem(pem: string): Uint8Array {
	const body = pem
		.replace(/\\n/g, "\n")
		.replace(/-----[^-]+-----/g, "")
		.replace(/\s+/g, "");
	const binary = atob(body);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

function responseCookies(response: Response): string[] {
	const headers = response.headers as Headers & { getSetCookie?: () => string[] };
	if (typeof headers.getSetCookie === "function") {
		const values = headers.getSetCookie();
		if (values.length > 0) return values;
	}
	const raw = response.headers.get("Set-Cookie");
	if (!raw) return [];
	return raw.split(/,(?=\s*[A-Za-z0-9_-]+=)/).map((value) => value.trim());
}

function cookiePair(response: Response, name: string): string | null {
	for (const cookie of responseCookies(response)) {
		const pair = cookie.split(";", 1)[0]!.trim();
		if (pair.startsWith(`${name}=`)) return pair.slice(name.length + 1);
	}
	return null;
}

async function accountByEmail(email: string) {
	return env.DB.prepare("SELECT id, email FROM accounts WHERE email = ?")
		.bind(email)
		.first<{ id: string; email: string }>();
}

async function startGitHub(query = "", headers: Record<string, string> = {}) {
	const response = await api(`/api/auth/github/start${query}`, { headers, redirect: "manual" });
	expect(response.status).toBe(302);
	const stateCookie = cookiePair(response, "ocs_oauth");
	expect(stateCookie).toBeTruthy();
	const location = response.headers.get("Location");
	expect(location).toBeTruthy();
	const state = new URL(location!).searchParams.get("state");
	expect(state).toBeTruthy();
	return { state: state!, stateCookie: stateCookie! };
}

async function githubCallback(state: string, stateCookie: string, code = "github-code") {
	const query = new URLSearchParams({ code, state }).toString();
	return api(`/api/auth/github/callback?${query}`, {
		headers: { Cookie: `ocs_oauth=${stateCookie}` },
		redirect: "manual",
	});
}

describe("github tokens and oauth storage", () => {
	afterEach(() => {
		setGitHubFetch(null);
		setOAuthFetch(null);
	});

	test("createAppJwt signs an RS256 app JWT with iss/iat/exp", async () => {
		const now = 1_700_000_000_000;
		const jwt = await createAppJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY, now);
		const parts = jwt.split(".");
		expect(parts).toHaveLength(3);
		const header = JSON.parse(
			new TextDecoder().decode(base64UrlDecode(parts[0]!)),
		) as Record<string, unknown>;
		const payload = JSON.parse(
			new TextDecoder().decode(base64UrlDecode(parts[1]!)),
		) as Record<string, unknown>;
		expect(header).toEqual({ alg: "RS256", typ: "JWT" });
		expect(payload).toEqual({
			iss: env.GITHUB_APP_ID,
			iat: Math.floor(now / 1000) - 60,
			exp: Math.floor(now / 1000) + 540,
		});

		const privateKey = await crypto.subtle.importKey(
			"pkcs8",
			decodePem(env.GITHUB_APP_PRIVATE_KEY),
			{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
			true,
			["sign"],
		);
		const jwk = (await crypto.subtle.exportKey("jwk", privateKey)) as JsonWebKey;
		const publicKey = await crypto.subtle.importKey(
			"jwk",
			{ kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
			{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
			false,
			["verify"],
		);
		const valid = await crypto.subtle.verify(
			"RSASSA-PKCS1-v1_5",
			publicKey,
			base64UrlDecode(parts[2]!),
			new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
		);
		expect(valid).toBe(true);
	});

	test("mintInstallationToken uses the app JWT and requests exactly one repository with contents:read", async () => {
		const calls = mockGitHubFetch((call) => {
			if (
				call.url === "https://api.github.com/app/installations/77/access_tokens" &&
				call.method === "POST"
			) {
				return jsonResponse(
					{ token: "ghs_scoped", expires_at: new Date(Date.now() + 3_600_000).toISOString() },
					201,
				);
			}
			throw new Error(`unexpected GitHub fetch: ${call.method} ${call.url}`);
		});
		const token = await mintInstallationToken(env, 77, "sample-app");
		expect(token).toBe("ghs_scoped");
		expect(calls).toHaveLength(1);
		const call = calls[0]!;
		expect(call.headers.get("User-Agent")).toBeTruthy();
		expect(call.headers.get("Accept")).toBe("application/vnd.github+json");
		const authorization = call.headers.get("Authorization") ?? "";
		expect(authorization.startsWith("Bearer ")).toBe(true);
		const jwt = authorization.slice("Bearer ".length);
		const jwtParts = jwt.split(".");
		expect(jwtParts).toHaveLength(3);
		const jwtHeader = JSON.parse(
			new TextDecoder().decode(base64UrlDecode(jwtParts[0]!)),
		) as Record<string, unknown>;
		expect(jwtHeader).toEqual({ alg: "RS256", typ: "JWT" });
		expect(JSON.parse(call.body)).toEqual({
			repositories: ["sample-app"],
			permissions: { contents: "read" },
		});
	});

	test("GitHub OAuth login stores encrypted access/refresh tokens with expiry", async () => {
		const email = `gh-oauth-${crypto.randomUUID()}@example.com`;
		const accessToken = `ghu-access-${crypto.randomUUID()}`;
		const refreshToken = `ghu-refresh-${crypto.randomUUID()}`;
		const before = Date.now();
		const calls = mockOAuthFetch((call) => {
			if (call.url === "https://github.com/login/oauth/access_token") {
				return jsonResponse({
					access_token: accessToken,
					refresh_token: refreshToken,
					expires_in: 28800,
					token_type: "bearer",
				});
			}
			if (call.url === "https://api.github.com/user") {
				return jsonResponse({ id: 424242, login: "build-user" });
			}
			if (call.url === "https://api.github.com/user/emails") {
				return jsonResponse([{ email, primary: true, verified: true }]);
			}
			throw new Error(`unexpected OAuth fetch: ${call.method} ${call.url}`);
		});
		const started = await startGitHub();
		const response = await githubCallback(started.state, started.stateCookie);
		expect(response.status).toBe(200);
		const html = await response.text();
		expect(html).not.toContain(accessToken);
		expect(html).not.toContain(refreshToken);
		expect(calls).toHaveLength(3);

		const account = await accountByEmail(email);
		expect(account).not.toBeNull();
		const row = await env.DB.prepare(
			"SELECT access_token_enc, refresh_token_enc, token_expires_at FROM identities WHERE account_id = ? AND provider = 'github'",
		)
			.bind(account!.id)
			.first<{
				access_token_enc: string | null;
				refresh_token_enc: string | null;
				token_expires_at: number | null;
			}>();
		expect(row).not.toBeNull();
		expect(row!.access_token_enc).toBeTruthy();
		expect(row!.access_token_enc).not.toBe(accessToken);
		expect(row!.access_token_enc).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
		expect(base64UrlDecode(row!.access_token_enc!.split(".")[0]!)).toHaveLength(12);
		expect(await decryptToken(row!.access_token_enc!, env.TOKEN_ENC_KEY)).toBe(accessToken);
		expect(row!.refresh_token_enc).toBeTruthy();
		expect(row!.refresh_token_enc).not.toBe(refreshToken);
		expect(await decryptToken(row!.refresh_token_enc!, env.TOKEN_ENC_KEY)).toBe(refreshToken);
		expect(row!.token_expires_at).not.toBeNull();
		expect(row!.token_expires_at!).toBeGreaterThanOrEqual(before + 28_800_000 - 1000);
		expect(row!.token_expires_at!).toBeLessThanOrEqual(Date.now() + 28_800_000 + 1000);
	});

	test("GitHub link mode stores encrypted tokens on the existing account", async () => {
		const account = await signup();
		const email = `gh-link-${crypto.randomUUID()}@example.com`;
		const accessToken = `ghu-link-${crypto.randomUUID()}`;
		const refreshToken = `ghu-link-refresh-${crypto.randomUUID()}`;
		mockOAuthFetch((call) => {
			if (call.url === "https://github.com/login/oauth/access_token") {
				return jsonResponse({
					access_token: accessToken,
					refresh_token: refreshToken,
					expires_in: 3600,
				});
			}
			if (call.url === "https://api.github.com/user") {
				return jsonResponse({ id: 515151, login: "link-user" });
			}
			if (call.url === "https://api.github.com/user/emails") {
				return jsonResponse([{ email, primary: true, verified: true }]);
			}
			throw new Error(`unexpected OAuth fetch: ${call.method} ${call.url}`);
		});
		const started = await startGitHub("?mode=link", bearer(account.token));
		const response = await githubCallback(started.state, started.stateCookie);
		expect(response.status).toBe(200);
		const row = await env.DB.prepare(
			"SELECT access_token_enc, refresh_token_enc, token_expires_at FROM identities WHERE account_id = ? AND provider = 'github'",
		)
			.bind(account.account.id)
			.first<{
				access_token_enc: string | null;
				refresh_token_enc: string | null;
				token_expires_at: number | null;
			}>();
		expect(row?.access_token_enc).toBeTruthy();
		expect(await decryptToken(row!.access_token_enc!, env.TOKEN_ENC_KEY)).toBe(accessToken);
		expect(await decryptToken(row!.refresh_token_enc!, env.TOKEN_ENC_KEY)).toBe(refreshToken);
		expect(row!.token_expires_at).not.toBeNull();
	});

	test("expired GitHub user tokens refresh and persist newly encrypted tokens", async () => {
		const account = await signup();
		await setGitHubIdentity(account.account.id, "old-access", {
			login: "octo",
			refreshToken: "old-refresh",
			expiresAt: Date.now() - 1000,
		});
		const calls = mockGitHubFetch((call) => {
			if (
				call.url === "https://github.com/login/oauth/access_token" &&
				call.method === "POST"
			) {
				expect(call.headers.get("Accept")).toBe("application/json");
				expect(call.headers.get("User-Agent")).toBeTruthy();
				const params = new URLSearchParams(call.body);
				expect(params.get("grant_type")).toBe("refresh_token");
				expect(params.get("refresh_token")).toBe("old-refresh");
				expect(params.get("client_id")).toBe(env.GITHUB_CLIENT_ID);
				expect(params.get("client_secret")).toBe(env.GITHUB_CLIENT_SECRET);
				return jsonResponse({
					access_token: "new-access",
					refresh_token: "new-refresh",
					expires_in: 3600,
					token_type: "bearer",
				});
			}
			throw new Error(`unexpected GitHub fetch: ${call.method} ${call.url}`);
		});
		const token = await getUserAccessToken(env, env.DB, account.account.id);
		expect(token).toBe("new-access");
		expect(calls).toHaveLength(1);
		const row = await env.DB.prepare(
			"SELECT access_token_enc, refresh_token_enc, token_expires_at FROM identities WHERE account_id = ? AND provider = 'github'",
		)
			.bind(account.account.id)
			.first<{
				access_token_enc: string | null;
				refresh_token_enc: string | null;
				token_expires_at: number | null;
			}>();
		expect(await decryptToken(row!.access_token_enc!, env.TOKEN_ENC_KEY)).toBe("new-access");
		expect(await decryptToken(row!.refresh_token_enc!, env.TOKEN_ENC_KEY)).toBe("new-refresh");
		expect(row!.token_expires_at!).toBeGreaterThan(Date.now() + 3_600_000 - 5000);
	});

	test("a rejected refresh clears stored GitHub tokens", async () => {
		const account = await signup();
		await setGitHubIdentity(account.account.id, "dead-access", {
			login: "octo",
			refreshToken: "dead-refresh",
			expiresAt: Date.now() - 1000,
		});
		mockGitHubFetch((call) => {
			if (call.url === "https://github.com/login/oauth/access_token") {
				return jsonResponse({ error: "invalid_grant" }, 400);
			}
			throw new Error(`unexpected GitHub fetch: ${call.method} ${call.url}`);
		});
		expect(await getUserAccessToken(env, env.DB, account.account.id)).toBeNull();
		const row = await env.DB.prepare(
			"SELECT access_token_enc, refresh_token_enc, token_expires_at FROM identities WHERE account_id = ? AND provider = 'github'",
		)
			.bind(account.account.id)
			.first<{
				access_token_enc: string | null;
				refresh_token_enc: string | null;
				token_expires_at: number | null;
			}>();
		expect(row!.access_token_enc).toBeNull();
		expect(row!.refresh_token_enc).toBeNull();
		expect(row!.token_expires_at).toBeNull();
	});
});

describe("build HTTP API", () => {
	afterEach(() => {
		setGitHubFetch(null);
	});

	test("GET /api/github/repos lists only repos from user installations, filtered client-side", async () => {
		const unauth = await api("/api/github/repos");
		expect(unauth.status).toBe(401);
		const account = await signup();
		const disconnected = await api("/api/github/status", { headers: bearer(account.token) });
		expect(disconnected.status).toBe(200);
		expect(await disconnected.json()).toEqual({
			connected: false,
			login: null,
			installUrl: "https://github.com/apps/opencloudsim/installations/new",
		});
		const refused = await api("/api/github/repos", { headers: bearer(account.token) });
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({ error: "github not connected" });

		await setGitHubIdentity(account.account.id, "user-token", { login: "octo" });
		const calls = mockGitHubFetch((call) => {
			if (call.url === "https://api.github.com/user/installations?per_page=100&page=1") {
				return jsonResponse({ total_count: 2, installations: [{ id: 11 }, { id: 22 }] });
			}
			if (call.url === "https://api.github.com/user/installations/11/repositories?per_page=100&page=1") {
				return jsonResponse({
					total_count: 2,
					repositories: [
						{ full_name: "acme/ios-app", private: true, default_branch: "main" },
						{ full_name: "acme/web", private: false, default_branch: "develop" },
					],
				});
			}
			if (call.url === "https://api.github.com/user/installations/22/repositories?per_page=100&page=1") {
				return jsonResponse({
					total_count: 1,
					repositories: [{ full_name: "other/secret", private: true, default_branch: "main" }],
				});
			}
			throw new Error(`unexpected GitHub fetch: ${call.method} ${call.url}`);
		});

		const status = await api("/api/github/status", { headers: bearer(account.token) });
		expect(status.status).toBe(200);
		expect(await status.json()).toEqual({
			connected: true,
			login: "octo",
			installUrl: "https://github.com/apps/opencloudsim/installations/new",
		});
		expect(calls).toHaveLength(0);

		const filtered = await api("/api/github/repos?q=IOS", { headers: bearer(account.token) });
		expect(filtered.status).toBe(200);
		expect(await filtered.json()).toEqual({
			repos: [
				{ fullName: "acme/ios-app", private: true, defaultBranch: "main", installationId: 11 },
			],
			nextPage: null,
		});
		expect(calls).toHaveLength(3);
		for (const call of calls) {
			expect(call.method).toBe("GET");
			expect(call.headers.get("Authorization")).toBe("Bearer user-token");
			expect(call.headers.get("User-Agent")).toBeTruthy();
		}
		expect(calls.map((call) => call.url)).toEqual([
			"https://api.github.com/user/installations?per_page=100&page=1",
			"https://api.github.com/user/installations/11/repositories?per_page=100&page=1",
			"https://api.github.com/user/installations/22/repositories?per_page=100&page=1",
		]);

		const all = await api("/api/github/repos", { headers: bearer(account.token) });
		expect(all.status).toBe(200);
		expect(await all.json()).toEqual({
			repos: [
				{ fullName: "acme/ios-app", private: true, defaultBranch: "main", installationId: 11 },
				{ fullName: "acme/web", private: false, defaultBranch: "develop", installationId: 11 },
				{ fullName: "other/secret", private: true, defaultBranch: "main", installationId: 22 },
			],
			nextPage: null,
		});

		const invalid = await api("/api/github/repos?page=0", { headers: bearer(account.token) });
		expect(invalid.status).toBe(400);
	});

	test("GET /api/github/repos paginates and returns nextPage", async () => {
		const account = await signup();
		await setGitHubIdentity(account.account.id, "user-token-page", { login: "octo" });
		const repositories = Array.from({ length: 31 }, (_, index) => ({
			full_name: `acme/repo-${String(index).padStart(2, "0")}`,
			private: false,
			default_branch: "main",
		}));
		mockGitHubFetch((call) => {
			if (call.url === "https://api.github.com/user/installations?per_page=100&page=1") {
				return jsonResponse({ total_count: 1, installations: [{ id: 5 }] });
			}
			if (call.url === "https://api.github.com/user/installations/5/repositories?per_page=100&page=1") {
				return jsonResponse({ total_count: repositories.length, repositories });
			}
			throw new Error(`unexpected GitHub fetch: ${call.method} ${call.url}`);
		});
		const page1 = await api("/api/github/repos?page=1", { headers: bearer(account.token) });
		expect(page1.status).toBe(200);
		const body1 = (await page1.json()) as {
			repos: Array<{ fullName: string }>;
			nextPage: number | null;
		};
		expect(body1.repos).toHaveLength(30);
		expect(body1.repos[0]!.fullName).toBe("acme/repo-00");
		expect(body1.nextPage).toBe(2);

		const page2 = await api("/api/github/repos?page=2", { headers: bearer(account.token) });
		expect(page2.status).toBe(200);
		const body2 = (await page2.json()) as {
			repos: Array<{ fullName: string }>;
			nextPage: number | null;
		};
		expect(body2.repos).toHaveLength(1);
		expect(body2.repos[0]!.fullName).toBe("acme/repo-30");
		expect(body2.nextPage).toBeNull();
	});

	test("revoked GitHub access clears tokens and refuses repository listing", async () => {
		const account = await signup();
		await setGitHubIdentity(account.account.id, "revoked-token", { login: "octo" });
		mockGitHubFetch((call) => {
			if (call.url.startsWith("https://api.github.com/user/installations")) {
				return jsonResponse({ message: "Bad credentials" }, 401);
			}
			throw new Error(`unexpected GitHub fetch: ${call.method} ${call.url}`);
		});
		const response = await api("/api/github/repos", { headers: bearer(account.token) });
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "github not connected" });
		const row = await env.DB.prepare(
			"SELECT access_token_enc, refresh_token_enc FROM identities WHERE account_id = ? AND provider = 'github'",
		)
			.bind(account.account.id)
			.first<{ access_token_enc: string | null; refresh_token_enc: string | null }>();
		expect(row?.access_token_enc).toBeNull();
	});

	test("GET /api/github/branches lists branches only for a granted repo", async () => {
		const account = await signup();
		await setGitHubIdentity(account.account.id, "user-token-branches", { login: "octo" });
		const calls = mockGitHubFetch((call) => {
			if (call.url === "https://api.github.com/user/installations?per_page=100&page=1") {
				return jsonResponse({ total_count: 1, installations: [{ id: 9 }] });
			}
			if (call.url === "https://api.github.com/user/installations/9/repositories?per_page=100&page=1") {
				return jsonResponse({
					total_count: 1,
					repositories: [{ full_name: "acme/ios-app", private: true, default_branch: "main" }],
				});
			}
			if (call.url === "https://api.github.com/repos/acme/ios-app/branches?per_page=100&page=1") {
				return jsonResponse([{ name: "main" }, { name: "develop" }]);
			}
			throw new Error(`unexpected GitHub fetch: ${call.method} ${call.url}`);
		});
		const granted = await api("/api/github/branches?repo=acme/ios-app", {
			headers: bearer(account.token),
		});
		expect(granted.status).toBe(200);
		expect(await granted.json()).toEqual({ branches: ["main", "develop"] });
		const branchCall = calls.find((call) => call.url.includes("/branches"));
		expect(branchCall?.headers.get("Authorization")).toBe("Bearer user-token-branches");
		expect(branchCall?.headers.get("User-Agent")).toBeTruthy();
		expect(branchCall?.headers.get("Accept")).toBe("application/vnd.github+json");

		const missing = await api("/api/github/branches?repo=acme/not-granted", {
			headers: bearer(account.token),
		});
		expect(missing.status).toBe(404);
		const invalid = await api("/api/github/branches?repo=bad", {
			headers: bearer(account.token),
		});
		expect(invalid.status).toBe(404);
		const unauth = await api("/api/github/branches?repo=acme/ios-app");
		expect(unauth.status).toBe(401);
	});
});

interface TestSession {
	nodeId: string;
	sessionId: string;
}

async function createTestSession(accountId: string, startedAt = Date.now()): Promise<TestSession> {
	const nodeId = `node-${crypto.randomUUID()}`;
	const sessionId = `session-${crypto.randomUUID()}`;
	await env.DB.batch([
		env.DB.prepare(
			"INSERT INTO nodes (id, owner_id, device_model, ios_version, status, last_seen_at) VALUES (?, ?, 'iPhone 16', '18.2', 'online-busy', ?)",
		).bind(nodeId, accountId, startedAt),
		env.DB.prepare(
			"INSERT INTO node_sessions (id, node_id, developer_id, started_at) VALUES (?, ?, ?, ?)",
		).bind(sessionId, nodeId, accountId, startedAt),
	]);
	return { nodeId, sessionId };
}

interface InsertBuildOptions {
	sessionId: string;
	accountId: string;
	nodeId: string;
	sourceKind?: string;
	source?: string;
	branch?: string | null;
	scheme?: string | null;
	status?: string;
	compiled?: number;
	errorCount?: number;
	errorsJson?: string | null;
	bundleId?: string | null;
	startedAt?: number;
	endedAt?: number | null;
}

async function insertBuild(options: InsertBuildOptions): Promise<string> {
	const id = crypto.randomUUID();
	const startedAt = options.startedAt ?? Date.now();
	await env.DB.prepare(
		`INSERT INTO builds (id, session_id, account_id, node_id, source_kind, source, branch, scheme, status, compiled, error_count, errors_json, bundle_id, started_at, ended_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	)
		.bind(
			id,
			options.sessionId,
			options.accountId,
			options.nodeId,
			options.sourceKind ?? "github",
			options.source ?? "acme/ios-app",
			options.branch === undefined ? "main" : options.branch,
			options.scheme === undefined ? "App" : options.scheme,
			options.status ?? "succeeded",
			options.compiled ?? 12,
			options.errorCount ?? 0,
			options.errorsJson ?? null,
			options.bundleId === undefined ? "com.example.app" : options.bundleId,
			startedAt,
			options.endedAt ?? null,
		)
		.run();
	return id;
}

describe("build history API and cleanup", () => {
	test("GET /api/builds returns only own builds from the last 7 days with paging", async () => {
		const owner = await signup();
		const other = await signup();
		const ownerSession = await createTestSession(owner.account.id);
		const otherSession = await createTestSession(other.account.id);
		const now = Date.now();
		const oldId = await insertBuild({
			sessionId: ownerSession.sessionId,
			accountId: owner.account.id,
			nodeId: ownerSession.nodeId,
			startedAt: now - 8 * 24 * 60 * 60 * 1000,
		});
		const recent1 = await insertBuild({
			sessionId: ownerSession.sessionId,
			accountId: owner.account.id,
			nodeId: ownerSession.nodeId,
			source: "acme/one",
			scheme: "One",
			status: "failed",
			errorCount: 2,
			startedAt: now - 20_000,
		});
		const recent2 = await insertBuild({
			sessionId: ownerSession.sessionId,
			accountId: owner.account.id,
			nodeId: ownerSession.nodeId,
			source: "acme/two",
			scheme: "Two",
			startedAt: now - 10_000,
		});
		const otherBuild = await insertBuild({
			sessionId: otherSession.sessionId,
			accountId: other.account.id,
			nodeId: otherSession.nodeId,
			startedAt: now - 5_000,
		});

		const unauth = await api("/api/builds");
		expect(unauth.status).toBe(401);
		const first = await api("/api/builds?limit=1", { headers: bearer(owner.token) });
		expect(first.status).toBe(200);
		const firstBody = (await first.json()) as {
			builds: Array<Record<string, unknown>>;
			nextBefore: number | null;
		};
		expect(firstBody.builds).toHaveLength(1);
		expect(firstBody.builds[0]).toMatchObject({
			id: recent2,
			sessionId: ownerSession.sessionId,
			sourceKind: "github",
			source: "acme/two",
			branch: "main",
			scheme: "Two",
			status: "succeeded",
			compiled: 12,
			errorCount: 0,
			startedAt: now - 10_000,
			endedAt: null,
		});
		expect(firstBody.nextBefore).toBe(now - 10_000);

		const second = await api(
			`/api/builds?limit=10&before=${firstBody.nextBefore}`,
			{ headers: bearer(owner.token) },
		);
		expect(second.status).toBe(200);
		const secondBody = (await second.json()) as {
			builds: Array<Record<string, unknown>>;
			nextBefore: number | null;
		};
		expect(secondBody.builds.map((build) => build.id)).toEqual([recent1]);
		expect(secondBody.builds[0]).toMatchObject({
			source: "acme/one",
			status: "failed",
			errorCount: 2,
		});
		expect(secondBody.nextBefore).toBeNull();
		expect(secondBody.builds.some((build) => build.id === oldId)).toBe(false);

		const otherList = await api("/api/builds", { headers: bearer(other.token) });
		const otherBody = (await otherList.json()) as { builds: Array<{ id: string }> };
		expect(otherBody.builds.map((build) => build.id)).toContain(otherBuild);
		expect(otherBody.builds.map((build) => build.id)).not.toContain(recent1);
		expect(otherBody.builds.map((build) => build.id)).not.toContain(oldId);

		const invalid = await api("/api/builds?limit=0", { headers: bearer(owner.token) });
		expect(invalid.status).toBe(400);
	});

	test("GET /api/builds/:id and /log return only the owner's build data", async () => {
		const owner = await signup();
		const other = await signup();
		const ownerSession = await createTestSession(owner.account.id);
		const otherSession = await createTestSession(other.account.id);
		const errors = [{ file: "App.swift", line: 12, column: 4, message: "cannot find 'foo' in scope" }];
		const startedAt = Date.now() - 1000;
		const endedAt = Date.now() - 500;
		const buildId = await insertBuild({
			sessionId: ownerSession.sessionId,
			accountId: owner.account.id,
			nodeId: ownerSession.nodeId,
			status: "failed",
			compiled: 5,
			errorCount: 1,
			errorsJson: JSON.stringify(errors),
			bundleId: null,
			startedAt,
			endedAt,
		});
		const otherBuild = await insertBuild({
			sessionId: otherSession.sessionId,
			accountId: other.account.id,
			nodeId: otherSession.nodeId,
		});
		await env.DB.batch([
			env.DB.prepare("INSERT INTO build_logs (build_id, seq, text) VALUES (?, ?, ?)").bind(
				buildId,
				1,
				"second line\n",
			),
			env.DB.prepare("INSERT INTO build_logs (build_id, seq, text) VALUES (?, ?, ?)").bind(
				buildId,
				0,
				"first line\n",
			),
			env.DB.prepare("INSERT INTO build_logs (build_id, seq, text) VALUES (?, ?, ?)").bind(
				otherBuild,
				0,
				"other secret\n",
			),
		]);

		const unauth = await api(`/api/builds/${buildId}`);
		expect(unauth.status).toBe(401);
		const detail = await api(`/api/builds/${buildId}`, { headers: bearer(owner.token) });
		expect(detail.status).toBe(200);
		expect(await detail.json()).toEqual({
			id: buildId,
			sessionId: ownerSession.sessionId,
			sourceKind: "github",
			source: "acme/ios-app",
			branch: "main",
			scheme: "App",
			status: "failed",
			compiled: 5,
			errorCount: 1,
			errors,
			bundleId: null,
			startedAt,
			endedAt,
		});
		const forbiddenDetail = await api(`/api/builds/${buildId}`, {
			headers: bearer(other.token),
		});
		expect(forbiddenDetail.status).toBe(404);

		const log = await api(`/api/builds/${buildId}/log`, { headers: bearer(owner.token) });
		expect(log.status).toBe(200);
		expect(log.headers.get("Content-Type") ?? "").toContain("text/plain");
		expect(await log.text()).toBe("first line\nsecond line\n");
		const forbiddenLog = await api(`/api/builds/${buildId}/log`, {
			headers: bearer(other.token),
		});
		expect(forbiddenLog.status).toBe(404);
		const unauthLog = await api(`/api/builds/${buildId}/log`);
		expect(unauthLog.status).toBe(401);
	});

	test("scheduled cleanup deletes builds and logs older than 7 days", async () => {
		const account = await signup();
		const session = await createTestSession(account.account.id);
		const now = Date.now();
		const oldBuild = await insertBuild({
			sessionId: session.sessionId,
			accountId: account.account.id,
			nodeId: session.nodeId,
			startedAt: now - 8 * 24 * 60 * 60 * 1000,
		});
		const recentBuild = await insertBuild({
			sessionId: session.sessionId,
			accountId: account.account.id,
			nodeId: session.nodeId,
			startedAt: now - 60_000,
		});
		await env.DB.batch([
			env.DB.prepare("INSERT INTO build_logs (build_id, seq, text) VALUES (?, 0, 'old log\n')").bind(
				oldBuild,
			),
			env.DB.prepare(
				"INSERT INTO build_logs (build_id, seq, text) VALUES (?, 0, 'recent log\n')",
			).bind(recentBuild),
		]);
		const controller = createScheduledController({ scheduledTime: now, cron: "0 0 * * *" });
		const ctx = createExecutionContext();
		await worker.scheduled(controller, env, ctx);
		expect(await env.DB.prepare("SELECT id FROM builds WHERE id = ?").bind(oldBuild).first()).toBeNull();
		expect(await env.DB.prepare("SELECT id FROM builds WHERE id = ?").bind(recentBuild).first()).not.toBeNull();
		const oldLogs = await env.DB.prepare(
			"SELECT COUNT(*) AS count FROM build_logs WHERE build_id = ?",
		)
			.bind(oldBuild)
			.first<{ count: number }>();
		expect(oldLogs?.count).toBe(0);
		const recentLogs = await env.DB.prepare(
			"SELECT COUNT(*) AS count FROM build_logs WHERE build_id = ?",
		)
			.bind(recentBuild)
			.first<{ count: number }>();
		expect(recentLogs?.count).toBe(1);
	});

	test("appendBuildLog chunks at 64 KiB and stops at 2 MiB with a truncation line", async () => {
		const account = await signup();
		const session = await createTestSession(account.account.id);
		const buildId = await insertBuild({
			sessionId: session.sessionId,
			accountId: account.account.id,
			nodeId: session.nodeId,
			status: "building",
		});
		const encoder = new TextEncoder();
		const readRows = async () =>
			(
				await env.DB.prepare(
					"SELECT seq, text FROM build_logs WHERE build_id = ? ORDER BY seq ASC",
				)
					.bind(buildId)
					.all<{ seq: number; text: string }>()
			).results;

		const firstLine = "x".repeat(70_000);
		const first = await appendBuildLog(env.DB, buildId, [firstLine]);
		expect(first.truncated).toBe(false);
		let rows = await readRows();
		expect(rows.length).toBeGreaterThanOrEqual(2);
		for (const row of rows) {
			expect(encoder.encode(row.text).byteLength).toBeLessThanOrEqual(65_536);
		}
		expect(rows.map((row) => row.text).join("")).toBe(`${firstLine}\n`);

		const chunk = "y".repeat(60_000);
		let truncated = false;
		for (let index = 0; index < 40 && !truncated; index++) {
			const result = await appendBuildLog(env.DB, buildId, [chunk]);
			truncated = result.truncated;
		}
		expect(truncated).toBe(true);
		rows = await readRows();
		expect(rows[rows.length - 1]!.text).toBe("log truncated\n");
		const body = rows.slice(0, -1).map((row) => row.text).join("");
		const bodyBytes = encoder.encode(body).byteLength;
		expect(bodyBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
		expect(bodyBytes).toBeGreaterThan(2 * 1024 * 1024 - 60_000);
		for (const row of rows) {
			expect(encoder.encode(row.text).byteLength).toBeLessThanOrEqual(65_536);
		}

		const countBefore = rows.length;
		const after = await appendBuildLog(env.DB, buildId, ["late line"]);
		expect(after.truncated).toBe(true);
		rows = await readRows();
		expect(rows.length).toBe(countBefore);
		expect(rows[rows.length - 1]!.text).toBe("log truncated\n");
	});
});
