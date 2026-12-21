import {
	authenticateRequest,
	constantTimeEqual,
	createAuthToken,
	hashPassword,
	json,
	normalizeEmail,
	readJsonObject,
	sessionCookie,
	validPassword,
	verifyPassword,
} from "./auth";
import { encryptToken } from "./github";

export type OAuthProvider = "google" | "github";

type OAuthMode = "login" | "link";
type AuthErrorCode =
	| "cancelled"
	| "invalid_state"
	| "no_verified_email"
	| "already_linked"
	| "provider_error";

interface OAuthState {
	p: OAuthProvider;
	n: string;
	v: string;
	r: string;
	m: OAuthMode;
	a: string | null;
	e: number;
}

interface ProviderConfig {
	clientId: string;
	clientSecret: string;
}

interface ProviderIdentity {
	provider: OAuthProvider;
	providerUserId: string;
	email: string;
	login: string | null;
}

interface ProviderTokens {
	accessToken: string;
	refreshToken: string | null;
	expiresAt: number | null;
}

type ProviderIdentityResult =
	| { identity: ProviderIdentity; tokens?: ProviderTokens }
	| { error: "no_verified_email" | "provider_error" };

type OAuthFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const STATE_COOKIE = "ocs_oauth";
const STATE_TTL_SECONDS = 600;
const STATE_TTL_MS = STATE_TTL_SECONDS * 1000;
const REPLAY_CACHE_LIMIT = 1024;
const encoder = new TextEncoder();

let injectedFetch: OAuthFetch | null = null;

// shortcut: single-use nonce cache is per Worker isolate; cookie clearing is the primary browser guard, move to D1/KV if cross-isolate replay enforcement is required.
const usedNonces = new Map<string, number>();

export function setOAuthFetch(fetcher: OAuthFetch | null): void {
	injectedFetch = fetcher;
}

export function safeReturnPath(value: unknown): string {
	if (typeof value !== "string") return "/";
	if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return "/";
	if (/[\u0000-\u001f\u007f]/.test(value)) return "/";
	return value;
}

function isProvider(value: string): value is OAuthProvider {
	return value === "google" || value === "github";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function base64UrlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): Uint8Array | null {
	if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
	const padded =
		value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
	try {
		const binary = atob(padded);
		const bytes = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
		return bytes;
	} catch {
		return null;
	}
}

function randomToken(byteCount = 32): string {
	return base64UrlEncode(crypto.getRandomValues(new Uint8Array(byteCount)));
}

async function hmacBase64Url(secret: string, payload: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
	return base64UrlEncode(new Uint8Array(signature));
}

async function pkceChallenge(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
	return base64UrlEncode(new Uint8Array(digest));
}

function providerConfig(env: Env, provider: OAuthProvider): ProviderConfig | null {
	const clientId = (
		(provider === "google" ? env.GOOGLE_CLIENT_ID : env.GITHUB_CLIENT_ID) ?? ""
	).trim();
	const clientSecret =
		(provider === "google" ? env.GOOGLE_CLIENT_SECRET : env.GITHUB_CLIENT_SECRET) ?? "";
	if (!clientId || !clientSecret) return null;
	return { clientId, clientSecret };
}

function callbackUrl(env: Env, provider: OAuthProvider): string {
	return `${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}/api/auth/${provider}/callback`;
}

function stateCookie(value: string, maxAge = STATE_TTL_SECONDS): string {
	return `${STATE_COOKIE}=${value}; Path=/api/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function readCookie(request: Request, name: string): string | null {
	const header = request.headers.get("Cookie");
	if (!header) return null;
	for (const part of header.split(";")) {
		const index = part.indexOf("=");
		if (index < 0) continue;
		if (part.slice(0, index).trim() === name) {
			const value = part.slice(index + 1).trim();
			return value || null;
		}
	}
	return null;
}

function isOAuthState(value: unknown, provider: OAuthProvider): value is OAuthState {
	if (!isRecord(value)) return false;
	if (value.p !== provider) return false;
	if (typeof value.n !== "string" || value.n.length === 0) return false;
	if (typeof value.v !== "string" || value.v.length === 0) return false;
	if (typeof value.r !== "string") return false;
	if (value.m !== "login" && value.m !== "link") return false;
	if (value.a !== null && typeof value.a !== "string") return false;
	if (value.m === "link" && (typeof value.a !== "string" || value.a.length === 0)) return false;
	if (value.m === "login" && value.a !== null) return false;
	if (typeof value.e !== "number" || !Number.isFinite(value.e)) return false;
	return true;
}

async function encodeState(state: OAuthState, secret: string): Promise<string> {
	const payload = base64UrlEncode(encoder.encode(JSON.stringify(state)));
	return `${payload}.${await hmacBase64Url(secret, payload)}`;
}

async function decodeState(
	cookie: string | null,
	provider: OAuthProvider,
	secret: string,
): Promise<OAuthState | null> {
	if (!cookie || !secret) return null;
	const dot = cookie.indexOf(".");
	if (dot <= 0 || dot !== cookie.lastIndexOf(".")) return null;
	const payload = cookie.slice(0, dot);
	const signature = cookie.slice(dot + 1);
	if (!payload || !signature) return null;
	const expected = await hmacBase64Url(secret, payload);
	if (!constantTimeEqual(expected, signature)) return null;
	const bytes = base64UrlDecode(payload);
	if (!bytes) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
	} catch {
		return null;
	}
	if (!isOAuthState(parsed, provider)) return null;
	if (parsed.e <= Date.now()) return null;
	return parsed;
}

function consumeNonce(state: OAuthState): boolean {
	const now = Date.now();
	if (usedNonces.has(state.n)) return false;
	if (usedNonces.size >= REPLAY_CACHE_LIMIT) {
		for (const [nonce, expiresAt] of usedNonces) {
			if (expiresAt <= now) usedNonces.delete(nonce);
		}
		while (usedNonces.size >= REPLAY_CACHE_LIMIT) {
			const oldest = usedNonces.keys().next();
			if (oldest.done) break;
			usedNonces.delete(oldest.value);
		}
	}
	usedNonces.set(state.n, state.e);
	return true;
}

function scriptJson(value: string): string {
	return JSON.stringify(value).replace(
		/[<>&\u2028\u2029]/g,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

async function navigationResponse(path: string, cookies: string[]): Promise<Response> {
	const nonce = randomToken(16);
	const html = `<!doctype html><meta charset="utf-8"><script nonce="${nonce}">location.replace(${scriptJson(path)})</script>`;
	const headers = new Headers({
		"Content-Type": "text/html; charset=utf-8",
		"Cache-Control": "no-store",
		"Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'`,
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy": "no-referrer",
	});
	for (const cookie of cookies) headers.append("Set-Cookie", cookie);
	return new Response(html, { status: 200, headers });
}

function errorNavigation(code: AuthErrorCode): Promise<Response> {
	return navigationResponse(`/?auth_error=${code}`, [stateCookie("", 0)]);
}

function providerFetch(input: string, init?: RequestInit): Promise<Response> {
	const fetcher: OAuthFetch = injectedFetch ?? ((url, options) => globalThis.fetch(url, options));
	return fetcher(input, init);
}

async function readProviderJson(response: Response): Promise<unknown> {
	const text = await response.text();
	if (!text) return null;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return null;
	}
}

async function fetchGoogleIdentity(
	env: Env,
	config: ProviderConfig,
	code: string,
	verifier: string,
): Promise<ProviderIdentityResult> {
	try {
		const tokenResponse = await providerFetch("https://oauth2.googleapis.com/token", {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json",
			},
			body: new URLSearchParams({
				code,
				client_id: config.clientId,
				client_secret: config.clientSecret,
				redirect_uri: callbackUrl(env, "google"),
				grant_type: "authorization_code",
				code_verifier: verifier,
			}).toString(),
		});
		if (!tokenResponse.ok) return { error: "provider_error" };
		const tokenBody = await readProviderJson(tokenResponse);
		const accessToken =
			isRecord(tokenBody) && typeof tokenBody.access_token === "string"
				? tokenBody.access_token
				: null;
		if (!accessToken) return { error: "provider_error" };

		const userInfoResponse = await providerFetch("https://openidconnect.googleapis.com/v1/userinfo", {
			method: "GET",
			headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
		});
		if (!userInfoResponse.ok) return { error: "provider_error" };
		const userInfo = await readProviderJson(userInfoResponse);
		if (!isRecord(userInfo)) return { error: "provider_error" };
		if (userInfo.email_verified !== true) return { error: "no_verified_email" };
		const email = normalizeEmail(userInfo.email);
		const sub =
			typeof userInfo.sub === "string"
				? userInfo.sub
				: typeof userInfo.sub === "number"
					? String(userInfo.sub)
					: "";
		if (!sub) return { error: "provider_error" };
		if (!email) return { error: "no_verified_email" };
		return {
			identity: { provider: "google", providerUserId: sub, email, login: null },
		};
	} catch {
		return { error: "provider_error" };
	}
}

async function fetchGitHubIdentity(
	env: Env,
	config: ProviderConfig,
	code: string,
	verifier: string,
): Promise<ProviderIdentityResult> {
	const userAgent = "opencloudsim";
	try {
		const tokenResponse = await providerFetch("https://github.com/login/oauth/access_token", {
			method: "POST",
			headers: {
				Accept: "application/json",
				"Content-Type": "application/x-www-form-urlencoded",
				"User-Agent": userAgent,
			},
			body: new URLSearchParams({
				code,
				client_id: config.clientId,
				client_secret: config.clientSecret,
				redirect_uri: callbackUrl(env, "github"),
				code_verifier: verifier,
			}).toString(),
		});
		if (!tokenResponse.ok) return { error: "provider_error" };
		const tokenBody = await readProviderJson(tokenResponse);
		if (isRecord(tokenBody) && typeof tokenBody.error === "string") {
			return { error: "provider_error" };
		}
		const accessToken =
			isRecord(tokenBody) && typeof tokenBody.access_token === "string"
				? tokenBody.access_token
				: null;
		if (!accessToken) return { error: "provider_error" };

		const apiHeaders = {
			Authorization: `Bearer ${accessToken}`,
			Accept: "application/vnd.github+json",
			"User-Agent": userAgent,
		};
		const userResponse = await providerFetch("https://api.github.com/user", {
			method: "GET",
			headers: apiHeaders,
		});
		if (!userResponse.ok) return { error: "provider_error" };
		const user = await readProviderJson(userResponse);
		if (!isRecord(user)) return { error: "provider_error" };
		const rawId =
			typeof user.id === "number" && Number.isSafeInteger(user.id)
				? String(user.id)
				: typeof user.id === "string" && /^\d+$/.test(user.id)
					? user.id
					: null;
		if (!rawId) return { error: "provider_error" };
		const login = typeof user.login === "string" && user.login.length > 0 ? user.login : null;

		const emailsResponse = await providerFetch("https://api.github.com/user/emails", {
			method: "GET",
			headers: apiHeaders,
		});
		if (!emailsResponse.ok) return { error: "provider_error" };
		const emails = await readProviderJson(emailsResponse);
		if (!Array.isArray(emails)) return { error: "provider_error" };
		let email: string | null = null;
		for (const entry of emails) {
			if (!isRecord(entry)) continue;
			if (entry.primary === true && entry.verified === true) {
				email = normalizeEmail(entry.email);
				if (email) break;
			}
		}
		if (!email) return { error: "no_verified_email" };
		const refreshToken =
			isRecord(tokenBody) &&
			typeof tokenBody.refresh_token === "string" &&
			tokenBody.refresh_token.length > 0
				? tokenBody.refresh_token
				: null;
		const rawExpiresIn = isRecord(tokenBody) ? tokenBody.expires_in : undefined;
		const expiresAt =
			typeof rawExpiresIn === "number" && Number.isFinite(rawExpiresIn) && rawExpiresIn > 0
				? Date.now() + Math.floor(rawExpiresIn * 1000)
				: null;
		return {
			identity: { provider: "github", providerUserId: rawId, email, login },
			tokens: { accessToken, refreshToken, expiresAt },
		};
	} catch {
		return { error: "provider_error" };
	}
}

async function findIdentityOwner(
	db: D1Database,
	provider: OAuthProvider,
	providerUserId: string,
): Promise<string | null> {
	const row = await db
		.prepare("SELECT account_id FROM identities WHERE provider = ? AND provider_user_id = ?")
		.bind(provider, providerUserId)
		.first<{ account_id: string }>();
	return row?.account_id ?? null;
}

async function loginOrLinkIdentity(
	db: D1Database,
	identity: ProviderIdentity,
): Promise<string | null> {
	const existingIdentity = await findIdentityOwner(db, identity.provider, identity.providerUserId);
	if (existingIdentity) return existingIdentity;

	let accountRow = await db
		.prepare("SELECT id FROM accounts WHERE email = ?")
		.bind(identity.email)
		.first<{ id: string }>();
	let accountId: string;
	if (accountRow) {
		accountId = accountRow.id;
	} else {
		accountId = crypto.randomUUID();
		const created = await db
			.prepare(
				"INSERT OR IGNORE INTO accounts (id, email, password_hash, password_salt, created_at) VALUES (?, ?, '', '', ?)",
			)
			.bind(accountId, identity.email, Date.now())
			.run();
		if (!created.meta.changes) {
			accountRow = await db
				.prepare("SELECT id FROM accounts WHERE email = ?")
				.bind(identity.email)
				.first<{ id: string }>();
			if (!accountRow) return null;
			accountId = accountRow.id;
		}
	}

	const inserted = await db
		.prepare(
			"INSERT OR IGNORE INTO identities (account_id, provider, provider_user_id, email, login, created_at) VALUES (?, ?, ?, ?, ?, ?)",
		)
		.bind(
			accountId,
			identity.provider,
			identity.providerUserId,
			identity.email,
			identity.login,
			Date.now(),
		)
		.run();
	if (!inserted.meta.changes) {
		const owner = await findIdentityOwner(db, identity.provider, identity.providerUserId);
		return owner ?? null;
	}
	return accountId;
}

async function storeGitHubTokens(
	env: Env,
	accountId: string,
	tokens: ProviderTokens,
): Promise<void> {
	const secret = env.TOKEN_ENC_KEY ?? "";
	if (!secret) return;
	const accessTokenEnc = await encryptToken(tokens.accessToken, secret);
	const refreshTokenEnc = tokens.refreshToken
		? await encryptToken(tokens.refreshToken, secret)
		: null;
	await env.DB.prepare(
		"UPDATE identities SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ? WHERE account_id = ? AND provider = 'github'",
	)
		.bind(accessTokenEnc, refreshTokenEnc, tokens.expiresAt, accountId)
		.run();
}

export async function handleOAuthProviders(_request: Request, env: Env): Promise<Response> {
	return json({
		google: providerConfig(env, "google") !== null,
		github: providerConfig(env, "github") !== null,
	});
}

export async function handleOAuthStart(
	request: Request,
	env: Env,
	rawProvider: string,
): Promise<Response> {
	if (!isProvider(rawProvider)) return json({ error: "not found" }, 404);
	const config = providerConfig(env, rawProvider);
	if (!config) return json({ error: "not found" }, 404);
	const secret = env.AUTH_STATE_SECRET ?? "";
	if (!secret) return json({ error: "oauth unavailable" }, 500);

	const url = new URL(request.url);
	const modeParam = url.searchParams.get("mode") ?? "login";
	if (modeParam !== "login" && modeParam !== "link") {
		return json({ error: "invalid mode" }, 400);
	}
	let accountId: string | null = null;
	if (modeParam === "link") {
		const auth = await authenticateRequest(request, env.DB);
		if (!auth) return json({ error: "unauthorized" }, 401);
		accountId = auth.account.id;
	}
	const returnPath = safeReturnPath(url.searchParams.get("return"));
	const nonce = randomToken(32);
	const verifier = randomToken(32);
	const expiresAt = Date.now() + STATE_TTL_MS;
	const state: OAuthState = {
		p: rawProvider,
		n: nonce,
		v: verifier,
		r: returnPath,
		m: modeParam,
		a: accountId,
		e: expiresAt,
	};
	const cookieValue = await encodeState(state, secret);
	const challenge = await pkceChallenge(verifier);
	const authorizeUrl = new URL(
		rawProvider === "google"
			? "https://accounts.google.com/o/oauth2/v2/auth"
			: "https://github.com/login/oauth/authorize",
	);
	authorizeUrl.searchParams.set("client_id", config.clientId);
	authorizeUrl.searchParams.set("redirect_uri", callbackUrl(env, rawProvider));
	authorizeUrl.searchParams.set("response_type", "code");
	if (rawProvider === "google") authorizeUrl.searchParams.set("scope", "openid email profile");
	authorizeUrl.searchParams.set("state", nonce);
	authorizeUrl.searchParams.set("code_challenge", challenge);
	authorizeUrl.searchParams.set("code_challenge_method", "S256");

	const headers = new Headers({
		Location: authorizeUrl.toString(),
		"Set-Cookie": stateCookie(cookieValue),
		"Cache-Control": "no-store",
	});
	return new Response(null, { status: 302, headers });
}

export async function handleOAuthCallback(
	request: Request,
	env: Env,
	rawProvider: string,
): Promise<Response> {
	if (!isProvider(rawProvider)) return json({ error: "not found" }, 404);
	const provider = rawProvider;
	const config = providerConfig(env, provider);
	if (!config) return errorNavigation("provider_error");
	const url = new URL(request.url);
	const state = await decodeState(
		readCookie(request, STATE_COOKIE),
		provider,
		env.AUTH_STATE_SECRET ?? "",
	);
	const queryState = url.searchParams.get("state");
	if (!state || !queryState || !constantTimeEqual(queryState, state.n) || !consumeNonce(state)) {
		return errorNavigation("invalid_state");
	}

	const providerError = url.searchParams.get("error");
	if (providerError) {
		return errorNavigation(providerError === "access_denied" ? "cancelled" : "provider_error");
	}
	const code = url.searchParams.get("code");
	if (!code) return errorNavigation("provider_error");

	const result =
		provider === "google"
			? await fetchGoogleIdentity(env, config, code, state.v)
			: await fetchGitHubIdentity(env, config, code, state.v);
	if ("error" in result) return errorNavigation(result.error);
	const identity = result.identity;

	if (state.m === "link") {
		const targetAccountId = state.a;
		if (!targetAccountId) return errorNavigation("invalid_state");
		const existingOwner = await findIdentityOwner(env.DB, identity.provider, identity.providerUserId);
		if (existingOwner && existingOwner !== targetAccountId) {
			return errorNavigation("already_linked");
		}
		if (!existingOwner) {
			const account = await env.DB.prepare("SELECT id FROM accounts WHERE id = ?")
				.bind(targetAccountId)
				.first<{ id: string }>();
			if (!account) return errorNavigation("provider_error");
			const inserted = await env.DB.prepare(
				"INSERT OR IGNORE INTO identities (account_id, provider, provider_user_id, email, login, created_at) VALUES (?, ?, ?, ?, ?, ?)",
			)
				.bind(
					targetAccountId,
					identity.provider,
					identity.providerUserId,
					identity.email,
					identity.login,
					Date.now(),
				)
				.run();
			if (!inserted.meta.changes) {
				const owner = await findIdentityOwner(env.DB, identity.provider, identity.providerUserId);
				if (!owner || owner !== targetAccountId) return errorNavigation("already_linked");
			}
		}
		if (identity.provider === "github" && result.tokens) {
			await storeGitHubTokens(env, targetAccountId, result.tokens);
		}
		return navigationResponse(safeReturnPath(state.r), [stateCookie("", 0)]);
	}

	const accountId = await loginOrLinkIdentity(env.DB, identity);
	if (!accountId) return errorNavigation("already_linked");
	if (identity.provider === "github" && result.tokens) {
		await storeGitHubTokens(env, accountId, result.tokens);
	}
	const token = await createAuthToken(env.DB, accountId);
	return navigationResponse(safeReturnPath(state.r), [
		sessionCookie(token),
		stateCookie("", 0),
	]);
}

export async function handleIdentities(request: Request, env: Env): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const result = await env.DB.prepare(
		"SELECT provider, email, login, created_at FROM identities WHERE account_id = ? ORDER BY created_at ASC, provider ASC",
	)
		.bind(auth.account.id)
		.all<{ provider: string; email: string; login: string | null; created_at: number }>();
	const account = await env.DB.prepare("SELECT password_hash FROM accounts WHERE id = ?")
		.bind(auth.account.id)
		.first<{ password_hash: string }>();
	return json({
		identities: result.results.map((row) => ({
			provider: row.provider,
			email: row.email,
			login: row.login,
			createdAt: row.created_at,
		})),
		hasPassword: Boolean(account?.password_hash),
	});
}

export async function handleUnlinkIdentity(
	request: Request,
	env: Env,
	rawProvider: string,
): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	if (!isProvider(rawProvider)) return json({ error: "not linked" }, 404);
	const existing = await env.DB.prepare(
		"SELECT 1 AS found FROM identities WHERE account_id = ? AND provider = ?",
	)
		.bind(auth.account.id, rawProvider)
		.first<{ found: number }>();
	if (!existing) return json({ error: "not linked" }, 404);
	const counts = await env.DB.prepare(
		`SELECT a.password_hash AS password_hash,
			(SELECT COUNT(*) FROM identities i WHERE i.account_id = a.id AND i.provider != ?) AS others
		 FROM accounts a WHERE a.id = ?`,
	)
		.bind(rawProvider, auth.account.id)
		.first<{ password_hash: string; others: number }>();
	if (!counts || (!counts.password_hash && (counts.others ?? 0) === 0)) {
		return json({ error: "last sign-in method" }, 409);
	}
	await env.DB.prepare("DELETE FROM identities WHERE account_id = ? AND provider = ?")
		.bind(auth.account.id, rawProvider)
		.run();
	return json({ ok: true });
}

export async function handleSetPassword(request: Request, env: Env): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const body = await readJsonObject(request);
	if (!body) return json({ error: "invalid password" }, 400);
	if (!validPassword(body.password)) return json({ error: "invalid password" }, 400);
	const account = await env.DB.prepare("SELECT password_hash, password_salt FROM accounts WHERE id = ?")
		.bind(auth.account.id)
		.first<{ password_hash: string; password_salt: string }>();
	if (!account) return json({ error: "unauthorized" }, 401);
	if (account.password_hash.length > 0) {
		if (typeof body.currentPassword !== "string") {
			return json({ error: "invalid current password" }, 401);
		}
		const ok = await verifyPassword(
			body.currentPassword,
			account.password_salt,
			account.password_hash,
		);
		if (!ok) return json({ error: "invalid current password" }, 401);
	}
	const { hash, salt } = await hashPassword(body.password);
	await env.DB.prepare("UPDATE accounts SET password_hash = ?, password_salt = ? WHERE id = ?")
		.bind(hash, salt, auth.account.id)
		.run();
	return json({ ok: true });
}
