import { env } from "cloudflare:workers";
import { afterEach, describe, expect, test } from "vitest";
import { createAuthToken } from "../src/auth";
import { setOAuthFetch } from "../src/oauth";
import { api, bearer, jsonHeaders, signup } from "./helpers";

type Provider = "google" | "github";

interface ParsedState {
	p: string;
	n: string;
	v: string;
	r: string;
	m: string;
	a: string | null;
	e: number;
}

interface ProviderCall {
	url: string;
	method: string;
	headers: Headers;
	body: URLSearchParams;
}

const encoder = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): Uint8Array {
	const padded =
		value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

async function hmacBase64Url(secret: string, data: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
	return base64UrlEncode(new Uint8Array(signature));
}

async function pkceChallenge(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
	return base64UrlEncode(new Uint8Array(digest));
}

async function signedStateValue(state: ParsedState, secret: string): Promise<string> {
	const payload = base64UrlEncode(encoder.encode(JSON.stringify(state)));
	return `${payload}.${await hmacBase64Url(secret, payload)}`;
}

function decodeStateCookie(value: string): ParsedState {
	const payload = value.split(".")[0] ?? "";
	return JSON.parse(new TextDecoder().decode(base64UrlDecode(payload))) as ParsedState;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function mockProvider(handler: (call: ProviderCall) => Response | Promise<Response>): ProviderCall[] {
	const calls: ProviderCall[] = [];
	setOAuthFetch(async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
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

function googleMock(userinfo: Record<string, unknown>, options: { token?: string } = {}): ProviderCall[] {
	const token = options.token ?? `google-token-${crypto.randomUUID()}`;
	return mockProvider((call) => {
		if (call.url === "https://oauth2.googleapis.com/token") {
			return jsonResponse({ access_token: token, token_type: "Bearer", expires_in: 3600 });
		}
		if (call.url === "https://openidconnect.googleapis.com/v1/userinfo") {
			return jsonResponse(userinfo);
		}
		throw new Error(`unexpected Google fetch: ${call.method} ${call.url}`);
	});
}

function githubMock(
	user: Record<string, unknown>,
	emails: unknown[],
	options: { token?: string } = {},
): ProviderCall[] {
	const token = options.token ?? `github-token-${crypto.randomUUID()}`;
	return mockProvider((call) => {
		if (call.url === "https://github.com/login/oauth/access_token") {
			return jsonResponse({ access_token: token, token_type: "bearer", scope: "" });
		}
		if (call.url === "https://api.github.com/user") return jsonResponse(user);
		if (call.url === "https://api.github.com/user/emails") return jsonResponse(emails);
		throw new Error(`unexpected GitHub fetch: ${call.method} ${call.url}`);
	});
}

function responseCookies(response: Response): string[] {
	const headers = response.headers as Headers & { getSetCookie?: () => string[] };
	if (typeof headers.getSetCookie === "function") {
		const values = headers.getSetCookie();
		if (values.length > 0) return values;
	}
	const raw = response.headers.get("Set-Cookie");
	if (!raw) return [];
	return raw
		.split(/,(?=\s*[A-Za-z0-9_-]+=)/)
		.map((value) => value.trim());
}

function cookiePair(response: Response, name: string): string | null {
	for (const cookie of responseCookies(response)) {
		const pair = cookie.split(";", 1)[0]!.trim();
		if (pair.startsWith(`${name}=`)) return pair.slice(name.length + 1);
	}
	return null;
}

function setCookieHeader(response: Response, name: string): string | null {
	return responseCookies(response).find((cookie) => cookie.trim().startsWith(`${name}=`)) ?? null;
}

function sessionToken(response: Response): string {
	const token = cookiePair(response, "ocs_session");
	expect(token).toBeTruthy();
	return token!;
}

function navigationPath(html: string): string {
	const match = /location\.replace\((.*?)\)<\/script>/.exec(html);
	expect(match).not.toBeNull();
	return JSON.parse(match![1]!) as string;
}

async function htmlNavigation(response: Response): Promise<string> {
	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type") ?? "").toContain("text/html");
	expect(response.headers.get("Cache-Control") ?? "").toContain("no-store");
	return navigationPath(await response.text());
}

interface StartedFlow {
	response: Response;
	stateCookie: string;
	state: ParsedState;
	location: URL;
}

async function start(
	provider: Provider,
	query = "",
	headers: Record<string, string> = {},
): Promise<StartedFlow> {
	const response = await api(`/api/auth/${provider}/start${query}`, { headers, redirect: "manual" });
	expect(response.status).toBe(302);
	const stateCookie = cookiePair(response, "ocs_oauth");
	expect(stateCookie).toBeTruthy();
	const location = response.headers.get("Location");
	expect(location).toBeTruthy();
	return {
		response,
		stateCookie: stateCookie!,
		state: decodeStateCookie(stateCookie!),
		location: new URL(location!),
	};
}

async function callback(
	provider: Provider,
	params: Record<string, string>,
	stateCookie: string | null,
): Promise<Response> {
	const query = new URLSearchParams(params).toString();
	const headers: Record<string, string> = {};
	if (stateCookie) headers.Cookie = `ocs_oauth=${stateCookie}`;
	return api(`/api/auth/${provider}/callback?${query}`, { headers, redirect: "manual" });
}

function randomGitHubId(): number {
	const value = crypto.getRandomValues(new Uint32Array(1))[0]!;
	return 100_000_000 + (value % 899_999_999);
}

async function accountByEmail(email: string) {
	return env.DB.prepare(
		"SELECT id, email, password_hash, password_salt, created_at FROM accounts WHERE email = ?",
	)
		.bind(email)
		.first<{
			id: string;
			email: string;
			password_hash: string;
			password_salt: string;
			created_at: number;
		}>();
}

async function identitiesFor(accountId: string) {
	const result = await env.DB.prepare(
		"SELECT account_id, provider, provider_user_id, email, login, created_at FROM identities WHERE account_id = ? ORDER BY provider",
	)
		.bind(accountId)
		.all<{
			account_id: string;
			provider: string;
			provider_user_id: string;
			email: string;
			login: string | null;
			created_at: number;
		}>();
	return result.results;
}

describe("oauth", () => {
	afterEach(() => {
		setOAuthFetch(null);
	});

	test("GET /api/auth/providers reports configured providers", async () => {
		const response = await api("/api/auth/providers");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ google: true, github: true });
	});

	test("start redirects to Google with a signed state cookie and PKCE S256 challenge", async () => {
		const started = await start("google", "?return=%2Faccount%3Ftab%3D1");
		const url = started.location;
		expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
		expect(url.searchParams.get("client_id")).toBe(env.GOOGLE_CLIENT_ID);
		expect(url.searchParams.get("redirect_uri")).toBe(
			`${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}/api/auth/google/callback`,
		);
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("scope")).toBe("openid email profile");
		expect(url.searchParams.get("state")).toBe(started.state.n);
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("code_challenge")).toBe(await pkceChallenge(started.state.v));

		expect(started.state.p).toBe("google");
		expect(started.state.m).toBe("login");
		expect(started.state.a).toBeNull();
		expect(started.state.r).toBe("/account?tab=1");
		expect(started.state.n.length).toBeGreaterThanOrEqual(32);
		expect(started.state.v.length).toBeGreaterThanOrEqual(43);
		expect(started.state.e).toBeGreaterThan(Date.now());
		expect(started.state.e).toBeLessThanOrEqual(Date.now() + 601_000);

		const [payload, signature] = started.stateCookie.split(".");
		expect(payload).toBeTruthy();
		expect(signature).toBeTruthy();
		expect(signature).toBe(await hmacBase64Url(env.AUTH_STATE_SECRET, payload!));

		const header = setCookieHeader(started.response, "ocs_oauth") ?? "";
		expect(header).toContain("HttpOnly");
		expect(header).toContain("Secure");
		expect(header).toContain("SameSite=Lax");
		expect(header).toContain("Path=/api/auth");
		expect(header).toContain("Max-Age=600");
	});

	test("start redirects to GitHub with PKCE and no extra scope", async () => {
		const started = await start("github");
		const url = started.location;
		expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
		expect(url.searchParams.get("client_id")).toBe(env.GITHUB_CLIENT_ID);
		expect(url.searchParams.get("redirect_uri")).toBe(
			`${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}/api/auth/github/callback`,
		);
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.has("scope")).toBe(false);
		expect(url.searchParams.get("state")).toBe(started.state.n);
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("code_challenge")).toBe(await pkceChallenge(started.state.v));
		expect(started.state.p).toBe("github");
		expect(started.state.r).toBe("/");
	});

	test("start returns 404 for an unknown provider", async () => {
		const response = await api("/api/auth/twitter/start");
		expect(response.status).toBe(404);
	});

	test("start sanitizes open-redirect return paths to /", async () => {
		for (const value of ["https://evil.example/steal", "//evil.example/steal", "/\\evil.example/steal"]) {
			const started = await start("google", `?return=${encodeURIComponent(value)}`);
			expect(started.state.r).toBe("/");
		}
	});

	test("start in link mode requires a session and signs the account id", async () => {
		const unauth = await api("/api/auth/google/start?mode=link");
		expect(unauth.status).toBe(401);

		const account = await signup();
		const started = await start("google", "?mode=link&return=%2Faccount", bearer(account.token));
		expect(started.state.m).toBe("link");
		expect(started.state.a).toBe(account.account.id);
	});

	test("callback rejects a missing state cookie", async () => {
		const calls = googleMock({});
		const response = await callback("google", { code: "code", state: "nonce" }, null);
		expect(await htmlNavigation(response)).toBe("/?auth_error=invalid_state");
		expect(setCookieHeader(response, "ocs_session")).toBeNull();
		expect(setCookieHeader(response, "ocs_oauth")).toContain("Max-Age=0");
		expect(calls.length).toBe(0);
	});

	test("callback rejects a state that does not match the state cookie", async () => {
		const calls = googleMock({});
		const started = await start("google");
		const response = await callback(
			"google",
			{ code: "code", state: "wrong-state" },
			started.stateCookie,
		);
		expect(await htmlNavigation(response)).toBe("/?auth_error=invalid_state");
		expect(setCookieHeader(response, "ocs_session")).toBeNull();
		expect(calls.length).toBe(0);
	});

	test("callback rejects a forged state cookie signature", async () => {
		const calls = googleMock({});
		const started = await start("google");
		const [payload, signature] = started.stateCookie.split(".");
		const forgedSignature = `${signature![0] === "A" ? "B" : "A"}${signature!.slice(1)}`;
		const response = await callback(
			"google",
			{ code: "code", state: started.state.n },
			`${payload}.${forgedSignature}`,
		);
		expect(await htmlNavigation(response)).toBe("/?auth_error=invalid_state");
		expect(calls.length).toBe(0);
	});

	test("callback rejects a state issued for another provider", async () => {
		const calls = githubMock({}, []);
		const started = await start("google");
		const response = await callback(
			"github",
			{ code: "code", state: started.state.n },
			started.stateCookie,
		);
		expect(await htmlNavigation(response)).toBe("/?auth_error=invalid_state");
		expect(calls.length).toBe(0);
	});

	test("callback rejects an expired state cookie", async () => {
		const calls = googleMock({});
		const nonce = `nonce-${crypto.randomUUID()}`;
		const expired: ParsedState = {
			p: "google",
			n: nonce,
			v: base64UrlEncode(crypto.getRandomValues(new Uint8Array(32))),
			r: "/",
			m: "login",
			a: null,
			e: Date.now() - 1_000,
		};
		const stateCookie = await signedStateValue(expired, env.AUTH_STATE_SECRET);
		const response = await callback("google", { code: "code", state: nonce }, stateCookie);
		expect(await htmlNavigation(response)).toBe("/?auth_error=invalid_state");
		expect(calls.length).toBe(0);
	});

	test("callback rejects replay of a consumed state cookie", async () => {
		const email = `replay-${crypto.randomUUID()}@example.com`;
		const calls = googleMock({ sub: `google-${crypto.randomUUID()}`, email, email_verified: true });
		const started = await start("google");
		const first = await callback(
			"google",
			{ code: "code", state: started.state.n },
			started.stateCookie,
		);
		expect(await htmlNavigation(first)).toBe("/");
		expect(calls.length).toBe(2);
		const account = await accountByEmail(email);
		expect(account).not.toBeNull();

		const replay = await callback(
			"google",
			{ code: "code", state: started.state.n },
			started.stateCookie,
		);
		expect(await htmlNavigation(replay)).toBe("/?auth_error=invalid_state");
		expect(setCookieHeader(replay, "ocs_session")).toBeNull();
		expect(calls.length).toBe(2);
		expect(await identitiesFor(account!.id)).toHaveLength(1);
	});

	test("callback maps provider access_denied to cancelled without calling the provider", async () => {
		const calls = googleMock({});
		const started = await start("google");
		const response = await callback(
			"google",
			{ error: "access_denied", state: started.state.n },
			started.stateCookie,
		);
		expect(await htmlNavigation(response)).toBe("/?auth_error=cancelled");
		expect(setCookieHeader(response, "ocs_session")).toBeNull();
		expect(setCookieHeader(response, "ocs_oauth")).toContain("Max-Age=0");
		expect(calls.length).toBe(0);
	});

	test("callback maps provider failures to provider_error without creating an account", async () => {
		const email = `provider-error-${crypto.randomUUID()}@example.com`;
		const calls = mockProvider((call) => {
			if (call.url === "https://oauth2.googleapis.com/token") {
				return jsonResponse({ error: "invalid_grant" }, 400);
			}
			throw new Error(`unexpected fetch: ${call.url} ${email}`);
		});
		const started = await start("google");
		const response = await callback(
			"google",
			{ code: "bad-code", state: started.state.n },
			started.stateCookie,
		);
		expect(await htmlNavigation(response)).toBe("/?auth_error=provider_error");
		expect(setCookieHeader(response, "ocs_session")).toBeNull();
		expect(setCookieHeader(response, "ocs_oauth")).toContain("Max-Age=0");
		expect(calls.length).toBe(1);
		expect(await accountByEmail(email)).toBeNull();
	});

	test("Google login creates an account and sets a session cookie in no-store HTML navigation", async () => {
		const email = `Google-${crypto.randomUUID()}@Example.com`;
		const normalizedEmail = email.toLowerCase();
		const sub = `google-${crypto.randomUUID()}`;
		const providerToken = `secret-google-token-${crypto.randomUUID()}`;
		const calls = googleMock(
			{ sub, email, email_verified: true },
			{ token: providerToken },
		);
		const started = await start("google", "?return=%2Faccount");
		const response = await callback(
			"google",
			{ code: "google-code", state: started.state.n },
			started.stateCookie,
		);
		const html = await response.text();
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type") ?? "").toContain("text/html");
		expect(response.headers.get("Cache-Control") ?? "").toContain("no-store");
		const csp = response.headers.get("Content-Security-Policy") ?? "";
		const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
		expect(nonce).toBeTruthy();
		expect(html).toContain(`<script nonce="${nonce!}">`);
		expect((html.match(/<script/gi) ?? []).length).toBe(1);
		expect(navigationPath(html)).toBe("/account");
		expect(html).not.toContain(providerToken);
		expect(JSON.stringify(responseCookies(response))).not.toContain(providerToken);

		const token = sessionToken(response);
		expect(setCookieHeader(response, "ocs_session") ?? "").toContain("SameSite=Strict");
		expect(setCookieHeader(response, "ocs_session") ?? "").toContain("HttpOnly");
		expect(cookiePair(response, "ocs_oauth")).toBe("");
		expect(setCookieHeader(response, "ocs_oauth") ?? "").toContain("Max-Age=0");

		const account = await accountByEmail(normalizedEmail);
		expect(account).not.toBeNull();
		expect(account!.password_hash).toBe("");
		expect(account!.password_salt).toBe("");
		expect(await identitiesFor(account!.id)).toEqual([
			{
				account_id: account!.id,
				provider: "google",
				provider_user_id: sub,
				email: normalizedEmail,
				login: null,
				created_at: expect.any(Number),
			},
		]);

		const me = await api("/api/me", { headers: bearer(token) });
		expect(me.status).toBe(200);
		const meBody = (await me.json()) as { account: { id: string; email: string } };
		expect(meBody.account).toEqual({ id: account!.id, email: normalizedEmail });

		expect(calls.length).toBe(2);
		expect(calls[0]!.url).toBe("https://oauth2.googleapis.com/token");
		expect(calls[0]!.method).toBe("POST");
		expect(calls[0]!.headers.get("Content-Type")).toContain("application/x-www-form-urlencoded");
		expect(calls[0]!.body.get("grant_type")).toBe("authorization_code");
		expect(calls[0]!.body.get("code")).toBe("google-code");
		expect(calls[0]!.body.get("client_id")).toBe(env.GOOGLE_CLIENT_ID);
		expect(calls[0]!.body.get("client_secret")).toBe(env.GOOGLE_CLIENT_SECRET);
		expect(calls[0]!.body.get("redirect_uri")).toBe(
			`${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}/api/auth/google/callback`,
		);
		expect(calls[0]!.body.get("code_verifier")).toBe(started.state.v);
		expect(calls[1]!.url).toBe("https://openidconnect.googleapis.com/v1/userinfo");
		expect(calls[1]!.headers.get("Authorization")).toBe(`Bearer ${providerToken}`);
	});

	test("Google login refuses an unverified email without creating an account", async () => {
		const email = `unverified-${crypto.randomUUID()}@example.com`;
		const calls = googleMock({
			sub: `google-${crypto.randomUUID()}`,
			email,
			email_verified: false,
		});
		const started = await start("google");
		const response = await callback(
			"google",
			{ code: "code", state: started.state.n },
			started.stateCookie,
		);
		expect(await htmlNavigation(response)).toBe("/?auth_error=no_verified_email");
		expect(setCookieHeader(response, "ocs_session")).toBeNull();
		expect(setCookieHeader(response, "ocs_oauth")).toContain("Max-Age=0");
		expect(calls.length).toBe(2);
		expect(await accountByEmail(email)).toBeNull();
	});

	test("GitHub login reads profile, requires primary verified email, and sets login", async () => {
		const primaryEmail = `gh-primary-${crypto.randomUUID()}@example.com`;
		const otherEmail = `gh-other-${crypto.randomUUID()}@example.com`;
		const githubId = randomGitHubId();
		const providerToken = `secret-github-token-${crypto.randomUUID()}`;
		const calls = githubMock(
			{ id: githubId, login: "octocat-test", email: null },
			[
				{ email: otherEmail, primary: false, verified: true },
				{ email: primaryEmail.toUpperCase(), primary: true, verified: true },
				{
					email: `gh-unverified-${crypto.randomUUID()}@example.com`,
					primary: false,
					verified: false,
				},
			],
			{ token: providerToken },
		);
		const started = await start("github", "?return=%2Faccount");
		const response = await callback(
			"github",
			{ code: "github-code", state: started.state.n },
			started.stateCookie,
		);
		const html = await response.text();
		expect(navigationPath(html)).toBe("/account");
		expect(html).not.toContain(providerToken);
		expect(cookiePair(response, "ocs_oauth")).toBe("");
		const session = sessionToken(response);

		const account = await accountByEmail(primaryEmail.toLowerCase());
		expect(account).not.toBeNull();
		expect(account!.password_hash).toBe("");
		const rows = await identitiesFor(account!.id);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			account_id: account!.id,
			provider: "github",
			provider_user_id: String(githubId),
			email: primaryEmail.toLowerCase(),
			login: "octocat-test",
		});
		const me = await api("/api/me", { headers: bearer(session) });
		expect(me.status).toBe(200);

		expect(calls.map((call) => call.url)).toEqual([
			"https://github.com/login/oauth/access_token",
			"https://api.github.com/user",
			"https://api.github.com/user/emails",
		]);
		for (const call of calls) expect(call.headers.get("User-Agent")).toBeTruthy();
		expect(calls[0]!.method).toBe("POST");
		expect(calls[0]!.headers.get("Accept")).toBe("application/json");
		expect(calls[0]!.body.get("code")).toBe("github-code");
		expect(calls[0]!.body.get("client_id")).toBe(env.GITHUB_CLIENT_ID);
		expect(calls[0]!.body.get("client_secret")).toBe(env.GITHUB_CLIENT_SECRET);
		expect(calls[0]!.body.get("redirect_uri")).toBe(
			`${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}/api/auth/github/callback`,
		);
		expect(calls[0]!.body.get("code_verifier")).toBe(started.state.v);
		expect(calls[1]!.headers.get("Authorization")).toBe(`Bearer ${providerToken}`);
		expect(calls[2]!.headers.get("Authorization")).toBe(`Bearer ${providerToken}`);
	});

	test("GitHub login refuses when no primary verified email exists", async () => {
		const email = `gh-unverified-${crypto.randomUUID()}@example.com`;
		const calls = githubMock(
			{ id: randomGitHubId(), login: "unverified-user" },
			[{ email, primary: true, verified: false }],
		);
		const started = await start("github");
		const response = await callback(
			"github",
			{ code: "code", state: started.state.n },
			started.stateCookie,
		);
		expect(await htmlNavigation(response)).toBe("/?auth_error=no_verified_email");
		expect(setCookieHeader(response, "ocs_session")).toBeNull();
		expect(calls.length).toBe(3);
		expect(await accountByEmail(email)).toBeNull();
	});

	test("login reuses an existing identity before looking up by email", async () => {
		const firstEmail = `reuse-${crypto.randomUUID()}@example.com`;
		const secondEmail = `reuse-new-${crypto.randomUUID()}@example.com`;
		const sub = `google-${crypto.randomUUID()}`;
		googleMock({ sub, email: firstEmail, email_verified: true });
		const firstStart = await start("google");
		const first = await callback(
			"google",
			{ code: "one", state: firstStart.state.n },
			firstStart.stateCookie,
		);
		expect(await htmlNavigation(first)).toBe("/");
		const account = await accountByEmail(firstEmail);
		expect(account).not.toBeNull();

		googleMock({ sub, email: secondEmail, email_verified: true });
		const secondStart = await start("google");
		const second = await callback(
			"google",
			{ code: "two", state: secondStart.state.n },
			secondStart.stateCookie,
		);
		expect(await htmlNavigation(second)).toBe("/");
		const token = sessionToken(second);
		const me = await api("/api/me", { headers: bearer(token) });
		expect(((await me.json()) as { account: { id: string } }).account.id).toBe(account!.id);
		expect(await accountByEmail(secondEmail)).toBeNull();
		const rows = await identitiesFor(account!.id);
		expect(rows).toHaveLength(1);
		expect(rows[0]!.provider_user_id).toBe(sub);
		expect(rows[0]!.email).toBe(firstEmail);
	});

	test("login links a provider identity to an existing account with the same verified email", async () => {
		const email = `link-email-${crypto.randomUUID()}@example.com`;
		const existing = await signup(email, "password123");
		const before = await env.DB.prepare("SELECT password_hash FROM accounts WHERE id = ?")
			.bind(existing.account.id)
			.first<{ password_hash: string }>();
		googleMock({
			sub: `google-${crypto.randomUUID()}`,
			email: email.toUpperCase(),
			email_verified: true,
		});
		const started = await start("google");
		const response = await callback(
			"google",
			{ code: "link-code", state: started.state.n },
			started.stateCookie,
		);
		expect(await htmlNavigation(response)).toBe("/");
		const session = sessionToken(response);
		const me = await api("/api/me", { headers: bearer(session) });
		expect(((await me.json()) as { account: { id: string } }).account.id).toBe(
			existing.account.id,
		);
		const rows = await identitiesFor(existing.account.id);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ provider: "google", email, login: null });
		const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM accounts WHERE email = ?")
			.bind(email)
			.first<{ count: number }>();
		expect(count?.count).toBe(1);
		const after = await env.DB.prepare("SELECT password_hash FROM accounts WHERE id = ?")
			.bind(existing.account.id)
			.first<{ password_hash: string }>();
		expect(after?.password_hash).toBe(before?.password_hash);
		const passwordLogin = await api("/api/auth/login", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({ email, password: "password123" }),
		});
		expect(passwordLogin.status).toBe(200);
	});

	test("password login refuses accounts with an empty password hash", async () => {
		const email = `nopass-${crypto.randomUUID()}@example.com`;
		await env.DB.prepare(
			"INSERT INTO accounts (id, email, password_hash, password_salt, created_at) VALUES (?, ?, '', '', ?)",
		)
			.bind(crypto.randomUUID(), email, Date.now())
			.run();
		const response = await api("/api/auth/login", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({ email, password: "password123" }),
		});
		expect(response.status).toBe(401);
		expect(await response.json()).toEqual({ error: "invalid email or password" });
	});

	test("link mode links the provider to the state account without creating a session or account", async () => {
		const account = await signup();
		const providerEmail = `link-target-${crypto.randomUUID()}@example.com`;
		const sub = `google-${crypto.randomUUID()}`;
		googleMock({ sub, email: providerEmail, email_verified: true });
		const started = await start(
			"google",
			"?mode=link&return=%2Faccount%3Ftab%3Didentities",
			bearer(account.token),
		);
		expect(started.state.a).toBe(account.account.id);
		const response = await callback(
			"google",
			{ code: "link-code", state: started.state.n },
			started.stateCookie,
		);
		expect(await htmlNavigation(response)).toBe("/account?tab=identities");
		expect(setCookieHeader(response, "ocs_session")).toBeNull();
		expect(setCookieHeader(response, "ocs_oauth")).toContain("Max-Age=0");
		expect(await accountByEmail(providerEmail)).toBeNull();
		const rows = await identitiesFor(account.account.id);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			provider: "google",
			provider_user_id: sub,
			email: providerEmail,
			login: null,
		});
	});

	test("link mode refuses an identity already owned by another account", async () => {
		const owner = await signup();
		const other = await signup();
		const providerEmail = `gh-owner-${crypto.randomUUID()}@example.com`;
		const githubId = randomGitHubId();
		await env.DB.prepare(
			"INSERT INTO identities (account_id, provider, provider_user_id, email, login, created_at) VALUES (?, 'github', ?, ?, ?, ?)",
		)
			.bind(owner.account.id, String(githubId), providerEmail, "owner-login", Date.now())
			.run();
		const calls = githubMock(
			{ id: githubId, login: "owner-login" },
			[{ email: providerEmail, primary: true, verified: true }],
		);
		const started = await start("github", "?mode=link", bearer(other.token));
		const response = await callback(
			"github",
			{ code: "gh-code", state: started.state.n },
			started.stateCookie,
		);
		expect(await htmlNavigation(response)).toBe("/?auth_error=already_linked");
		expect(setCookieHeader(response, "ocs_session")).toBeNull();
		expect(setCookieHeader(response, "ocs_oauth")).toContain("Max-Age=0");
		expect(await identitiesFor(owner.account.id)).toHaveLength(1);
		expect(await identitiesFor(other.account.id)).toHaveLength(0);
		expect(calls.length).toBe(3);
	});

	test("navigation HTML escapes the return path inside its inline script", async () => {
		const returnPath = "/</script><script>alert(1)</script>";
		const email = `xss-${crypto.randomUUID()}@example.com`;
		googleMock({ sub: `google-${crypto.randomUUID()}`, email, email_verified: true });
		const started = await start("google", `?return=${encodeURIComponent(returnPath)}`);
		const response = await callback(
			"google",
			{ code: "code", state: started.state.n },
			started.stateCookie,
		);
		const html = await response.text();
		expect((html.match(/<script/gi) ?? []).length).toBe(1);
		expect(navigationPath(html)).toBe(returnPath);
		expect(html).not.toContain(returnPath);
	});

	test("GET /api/auth/identities lists linked identities and password state", async () => {
		const unauth = await api("/api/auth/identities");
		expect(unauth.status).toBe(401);

		const account = await signup();
		const now = Date.now();
		const googleEmail = `g-${crypto.randomUUID()}@example.com`;
		const githubEmail = `gh-${crypto.randomUUID()}@example.com`;
		await env.DB.prepare(
			"INSERT INTO identities (account_id, provider, provider_user_id, email, login, created_at) VALUES (?, 'google', ?, ?, NULL, ?)",
		)
			.bind(account.account.id, `google-${crypto.randomUUID()}`, googleEmail, now - 1000)
			.run();
		await env.DB.prepare(
			"INSERT INTO identities (account_id, provider, provider_user_id, email, login, created_at) VALUES (?, 'github', ?, ?, ?, ?)",
		)
			.bind(account.account.id, `github-${crypto.randomUUID()}`, githubEmail, "octo", now)
			.run();
		const response = await api("/api/auth/identities", { headers: bearer(account.token) });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			identities: [
				{ provider: "google", email: googleEmail, login: null, createdAt: now - 1000 },
				{ provider: "github", email: githubEmail, login: "octo", createdAt: now },
			],
			hasPassword: true,
		});

		const oauthAccountId = crypto.randomUUID();
		const oauthEmail = `oauth-only-${crypto.randomUUID()}@example.com`;
		await env.DB.prepare(
			"INSERT INTO accounts (id, email, password_hash, password_salt, created_at) VALUES (?, ?, '', '', ?)",
		)
			.bind(oauthAccountId, oauthEmail, Date.now())
			.run();
		const oauthToken = await createAuthToken(env.DB, oauthAccountId);
		const oauthResponse = await api("/api/auth/identities", {
			headers: bearer(oauthToken),
		});
		expect(oauthResponse.status).toBe(200);
		expect(await oauthResponse.json()).toEqual({ identities: [], hasPassword: false });
	});

	test("DELETE identity refuses removing the last sign-in method", async () => {
		const accountId = crypto.randomUUID();
		const email = `unlink-last-${crypto.randomUUID()}@example.com`;
		const now = Date.now();
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO accounts (id, email, password_hash, password_salt, created_at) VALUES (?, ?, '', '', ?)",
			).bind(accountId, email, now),
			env.DB.prepare(
				"INSERT INTO identities (account_id, provider, provider_user_id, email, login, created_at) VALUES (?, 'google', ?, ?, NULL, ?)",
			).bind(accountId, `google-${crypto.randomUUID()}`, email, now),
		]);
		const token = await createAuthToken(env.DB, accountId);
		const unauth = await api("/api/auth/identities/google", { method: "DELETE" });
		expect(unauth.status).toBe(401);

		const response = await api("/api/auth/identities/google", {
			method: "DELETE",
			headers: bearer(token),
		});
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "last sign-in method" });
		expect(await identitiesFor(accountId)).toHaveLength(1);

		const missing = await api("/api/auth/identities/github", {
			method: "DELETE",
			headers: bearer(token),
		});
		expect(missing.status).toBe(404);
	});

	test("DELETE identity unlinks a provider when another sign-in method remains", async () => {
		const withPassword = await signup();
		const googleEmail = `unlink-pw-${crypto.randomUUID()}@example.com`;
		await env.DB.prepare(
			"INSERT INTO identities (account_id, provider, provider_user_id, email, login, created_at) VALUES (?, 'google', ?, ?, NULL, ?)",
		)
			.bind(withPassword.account.id, `google-${crypto.randomUUID()}`, googleEmail, Date.now())
			.run();
		const response = await api("/api/auth/identities/google", {
			method: "DELETE",
			headers: bearer(withPassword.token),
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
		expect(await identitiesFor(withPassword.account.id)).toHaveLength(0);

		const noPasswordId = crypto.randomUUID();
		const noPasswordEmail = `unlink-nopw-${crypto.randomUUID()}@example.com`;
		const now = Date.now();
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO accounts (id, email, password_hash, password_salt, created_at) VALUES (?, ?, '', '', ?)",
			).bind(noPasswordId, noPasswordEmail, now),
			env.DB.prepare(
				"INSERT INTO identities (account_id, provider, provider_user_id, email, login, created_at) VALUES (?, 'google', ?, ?, NULL, ?)",
			).bind(noPasswordId, `google-${crypto.randomUUID()}`, noPasswordEmail, now),
			env.DB.prepare(
				"INSERT INTO identities (account_id, provider, provider_user_id, email, login, created_at) VALUES (?, 'github', ?, ?, ?, ?)",
			).bind(noPasswordId, `github-${crypto.randomUUID()}`, noPasswordEmail, "user", now),
		]);
		const token = await createAuthToken(env.DB, noPasswordId);
		const first = await api("/api/auth/identities/google", {
			method: "DELETE",
			headers: bearer(token),
		});
		expect(first.status).toBe(200);
		expect(await identitiesFor(noPasswordId)).toHaveLength(1);
		const last = await api("/api/auth/identities/github", {
			method: "DELETE",
			headers: bearer(token),
		});
		expect(last.status).toBe(409);
		expect(await last.json()).toEqual({ error: "last sign-in method" });
	});

	test("POST /api/auth/password sets a first password without currentPassword", async () => {
		const accountId = crypto.randomUUID();
		const email = `setpass-first-${crypto.randomUUID()}@example.com`;
		await env.DB.prepare(
			"INSERT INTO accounts (id, email, password_hash, password_salt, created_at) VALUES (?, ?, '', '', ?)",
		)
			.bind(accountId, email, Date.now())
			.run();
		const token = await createAuthToken(env.DB, accountId);
		const unauth = await api("/api/auth/password", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({ password: "newpassword123" }),
		});
		expect(unauth.status).toBe(401);
		const invalid = await api("/api/auth/password", {
			method: "POST",
			headers: jsonHeaders(bearer(token)),
			body: JSON.stringify({ password: "short" }),
		});
		expect(invalid.status).toBe(400);

		const response = await api("/api/auth/password", {
			method: "POST",
			headers: jsonHeaders(bearer(token)),
			body: JSON.stringify({ password: "newpassword123" }),
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
		const login = await api("/api/auth/login", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({ email, password: "newpassword123" }),
		});
		expect(login.status).toBe(200);
		const wrong = await api("/api/auth/login", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({ email, password: "password123" }),
		});
		expect(wrong.status).toBe(401);
	});

	test("POST /api/auth/password requires and verifies currentPassword when one exists", async () => {
		const account = await signup();
		const missing = await api("/api/auth/password", {
			method: "POST",
			headers: jsonHeaders(bearer(account.token)),
			body: JSON.stringify({ password: "newpassword123" }),
		});
		expect(missing.status).toBe(401);
		const wrong = await api("/api/auth/password", {
			method: "POST",
			headers: jsonHeaders(bearer(account.token)),
			body: JSON.stringify({ password: "newpassword123", currentPassword: "wrongpassword" }),
		});
		expect(wrong.status).toBe(401);
		const ok = await api("/api/auth/password", {
			method: "POST",
			headers: jsonHeaders(bearer(account.token)),
			body: JSON.stringify({ password: "newpassword123", currentPassword: "password123" }),
		});
		expect(ok.status).toBe(200);
		expect(await ok.json()).toEqual({ ok: true });
		const oldLogin = await api("/api/auth/login", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({ email: account.account.email, password: "password123" }),
		});
		expect(oldLogin.status).toBe(401);
		const newLogin = await api("/api/auth/login", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({ email: account.account.email, password: "newpassword123" }),
		});
		expect(newLogin.status).toBe(200);
	});
});
