const encoder = new TextEncoder();
const decoder = new TextDecoder();
const GITHUB_API = "https://api.github.com";
const USER_AGENT = "opencloudsim";
export const GITHUB_INSTALL_URL = "https://github.com/apps/opencloudsim/installations/new";
const TOKEN_REFRESH_MARGIN_MS = 60_000;

export type GitHubFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

let injectedFetch: GitHubFetch | null = null;

export function setGitHubFetch(fetcher: GitHubFetch | null): void {
	injectedFetch = fetcher;
}

function githubFetch(input: string, init?: RequestInit): Promise<Response> {
	const fetcher: GitHubFetch = injectedFetch ?? ((url, options) => globalThis.fetch(url, options));
	return fetcher(input, init);
}

export class GitHubNotConnectedError extends Error {
	constructor() {
		super("github not connected");
		this.name = "GitHubNotConnectedError";
	}
}

export class GitHubRepoNotGrantedError extends Error {
	constructor() {
		super("repository not granted");
		this.name = "GitHubRepoNotGrantedError";
	}
}

export class GitHubApiError extends Error {
	readonly status: number;
	constructor(status: number) {
		super(`github api error ${status}`);
		this.name = "GitHubApiError";
		this.status = status;
	}
}

export interface GitHubRepo {
	fullName: string;
	private: boolean;
	defaultBranch: string;
	installationId: number;
}

interface GitHubTokenRow {
	access_token_enc: string | null;
	refresh_token_enc: string | null;
	token_expires_at: number | null;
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

function decodePem(pem: string): Uint8Array | null {
	const normalized = pem.replace(/\\n/g, "\n");
	const match = /-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/.exec(normalized);
	const body = (match ? match[1]! : normalized).replace(/\s+/g, "");
	if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return null;
	try {
		const padded = body + "=".repeat((4 - (body.length % 4)) % 4);
		const binary = atob(padded);
		const bytes = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
		return bytes;
	} catch {
		return null;
	}
}

export function isGitHubRepoFullName(value: string): boolean {
	if (value.length === 0 || value.length > 200) return false;
	const parts = value.split("/");
	if (parts.length !== 2) return false;
	return parts.every(
		(part) =>
			part.length > 0 &&
			part.length <= 100 &&
			part !== "." &&
			part !== ".." &&
			/^[A-Za-z0-9_.-]+$/.test(part),
	);
}

export async function createAppJwt(
	appId: string,
	privateKeyPem: string,
	now = Date.now(),
): Promise<string> {
	const trimmedAppId = appId.trim();
	if (!trimmedAppId) throw new Error("invalid github app id");
	const der = decodePem(privateKeyPem);
	if (!der) throw new Error("invalid github app key");
	const key = await crypto.subtle.importKey(
		"pkcs8",
		der,
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
		false,
		["sign"],
	);
	const nowSeconds = Math.floor(now / 1000);
	const header = base64UrlEncode(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
	const payload = base64UrlEncode(
		encoder.encode(
			JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: trimmedAppId }),
		),
	);
	const signingInput = `${header}.${payload}`;
	const signature = await crypto.subtle.sign(
		"RSASSA-PKCS1-v1_5",
		key,
		encoder.encode(signingInput),
	);
	return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

async function aesKey(secret: string): Promise<CryptoKey> {
	const material = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
	return crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, [
		"encrypt",
		"decrypt",
	]);
}

export async function encryptToken(value: string, secret: string): Promise<string> {
	if (!secret) throw new Error("token encryption key missing");
	const key = await aesKey(secret);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv },
		key,
		encoder.encode(value),
	);
	return `${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(ciphertext))}`;
}

export async function decryptToken(value: string, secret: string): Promise<string | null> {
	if (!secret) return null;
	const dot = value.indexOf(".");
	if (dot <= 0 || dot !== value.lastIndexOf(".")) return null;
	const iv = base64UrlDecode(value.slice(0, dot));
	const ciphertext = base64UrlDecode(value.slice(dot + 1));
	if (!iv || iv.length !== 12 || !ciphertext || ciphertext.length === 0) return null;
	try {
		const key = await aesKey(secret);
		const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
		return decoder.decode(plaintext);
	} catch {
		return null;
	}
}

async function readJson(response: Response): Promise<unknown> {
	const text = await response.text();
	if (!text) return null;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return null;
	}
}

async function clearGitHubTokens(db: D1Database, accountId: string): Promise<void> {
	await db
		.prepare(
			"UPDATE identities SET access_token_enc = NULL, refresh_token_enc = NULL, token_expires_at = NULL WHERE account_id = ? AND provider = 'github'",
		)
		.bind(accountId)
		.run();
}

async function refreshGitHubToken(
	env: Env,
	db: D1Database,
	accountId: string,
	refreshToken: string,
	currentRefreshTokenEnc: string | null,
): Promise<string | null> {
	const clientId = (env.GITHUB_CLIENT_ID ?? "").trim();
	const clientSecret = env.GITHUB_CLIENT_SECRET ?? "";
	if (!clientId || !clientSecret) return null;
	let response: Response;
	try {
		response = await githubFetch("https://github.com/login/oauth/access_token", {
			method: "POST",
			headers: {
				Accept: "application/json",
				"Content-Type": "application/x-www-form-urlencoded",
				"User-Agent": USER_AGENT,
			},
			body: new URLSearchParams({
				client_id: clientId,
				client_secret: clientSecret,
				grant_type: "refresh_token",
				refresh_token: refreshToken,
			}).toString(),
		});
	} catch {
		return null;
	}
	const body = await readJson(response);
	if (!response.ok) {
		if (response.status < 500) await clearGitHubTokens(db, accountId);
		return null;
	}
	if (isRecord(body) && typeof body.error === "string") {
		await clearGitHubTokens(db, accountId);
		return null;
	}
	if (!isRecord(body) || typeof body.access_token !== "string" || body.access_token.length === 0) {
		return null;
	}
	const secret = env.TOKEN_ENC_KEY ?? "";
	if (!secret) return null;
	const accessTokenEnc = await encryptToken(body.access_token, secret);
	const nextRefreshTokenEnc =
		typeof body.refresh_token === "string" && body.refresh_token.length > 0
			? await encryptToken(body.refresh_token, secret)
			: currentRefreshTokenEnc;
	const expiresIn =
		typeof body.expires_in === "number" && Number.isFinite(body.expires_in) && body.expires_in > 0
			? body.expires_in
			: null;
	const expiresAt = expiresIn !== null ? Date.now() + Math.floor(expiresIn * 1000) : null;
	await db
		.prepare(
			"UPDATE identities SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ? WHERE account_id = ? AND provider = 'github'",
		)
		.bind(accessTokenEnc, nextRefreshTokenEnc, expiresAt, accountId)
		.run();
	return body.access_token;
}

export async function getUserAccessToken(
	env: Env,
	db: D1Database,
	accountId: string,
): Promise<string | null> {
	const row = await db
		.prepare(
			"SELECT access_token_enc, refresh_token_enc, token_expires_at FROM identities WHERE account_id = ? AND provider = 'github'",
		)
		.bind(accountId)
		.first<GitHubTokenRow>();
	if (!row || !row.access_token_enc) return null;
	const secret = env.TOKEN_ENC_KEY ?? "";
	if (!secret) return null;
	const accessToken = await decryptToken(row.access_token_enc, secret);
	if (!accessToken) return null;
	const now = Date.now();
	if (row.token_expires_at !== null && row.token_expires_at <= now + TOKEN_REFRESH_MARGIN_MS) {
		if (row.refresh_token_enc) {
			const refreshToken = await decryptToken(row.refresh_token_enc, secret);
			if (!refreshToken) {
				await clearGitHubTokens(db, accountId);
				return null;
			}
			return refreshGitHubToken(env, db, accountId, refreshToken, row.refresh_token_enc);
		}
		if (row.token_expires_at <= now) {
			await clearGitHubTokens(db, accountId);
			return null;
		}
	}
	return accessToken;
}

export async function getGitHubStatus(
	db: D1Database,
	accountId: string,
): Promise<{ connected: boolean; login: string | null }> {
	const row = await db
		.prepare("SELECT login, access_token_enc FROM identities WHERE account_id = ? AND provider = 'github'")
		.bind(accountId)
		.first<{ login: string | null; access_token_enc: string | null }>();
	return { connected: Boolean(row?.access_token_enc), login: row?.login ?? null };
}

async function githubUserRequest(
	env: Env,
	db: D1Database,
	accountId: string,
	path: string,
): Promise<unknown> {
	const token = await getUserAccessToken(env, db, accountId);
	if (!token) throw new GitHubNotConnectedError();
	const response = await githubFetch(`${GITHUB_API}${path}`, {
		method: "GET",
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/vnd.github+json",
			"User-Agent": USER_AGENT,
		},
	});
	if (response.status === 401) {
		await clearGitHubTokens(db, accountId);
		throw new GitHubNotConnectedError();
	}
	if (!response.ok) throw new GitHubApiError(response.status);
	return readJson(response);
}

async function listInstallationIds(env: Env, db: D1Database, accountId: string): Promise<number[]> {
	const ids: number[] = [];
	let seen = 0;
	for (let page = 1; page <= 20; page++) {
		const data = await githubUserRequest(
			env,
			db,
			accountId,
			`/user/installations?per_page=100&page=${page}`,
		);
		if (!isRecord(data) || !Array.isArray(data.installations)) throw new GitHubApiError(502);
		const received = data.installations.length;
		seen += received;
		for (const item of data.installations) {
			if (!isRecord(item)) continue;
			const id = item.id;
			if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) ids.push(id);
		}
		const total =
			typeof data.total_count === "number" && Number.isFinite(data.total_count)
				? data.total_count
				: null;
		if (total !== null ? seen >= total : received < 100) break;
		if (received === 0) break;
	}
	return ids;
}

async function listInstallationRepos(
	env: Env,
	db: D1Database,
	accountId: string,
	installationId: number,
): Promise<GitHubRepo[]> {
	const repos: GitHubRepo[] = [];
	let seen = 0;
	for (let page = 1; page <= 20; page++) {
		const data = await githubUserRequest(
			env,
			db,
			accountId,
			`/user/installations/${installationId}/repositories?per_page=100&page=${page}`,
		);
		if (!isRecord(data) || !Array.isArray(data.repositories)) throw new GitHubApiError(502);
		const received = data.repositories.length;
		seen += received;
		for (const item of data.repositories) {
			if (!isRecord(item)) continue;
			const fullName = item.full_name;
			const isPrivate = item.private;
			const rawBranch = item.default_branch;
			if (typeof fullName !== "string" || !isGitHubRepoFullName(fullName)) continue;
			if (typeof isPrivate !== "boolean") continue;
			const defaultBranch = typeof rawBranch === "string" ? rawBranch : "";
			repos.push({ fullName, private: isPrivate, defaultBranch, installationId });
		}
		const total =
			typeof data.total_count === "number" && Number.isFinite(data.total_count)
				? data.total_count
				: null;
		if (total !== null ? seen >= total : received < 100) break;
		if (received === 0) break;
	}
	return repos;
}

export async function listGrantedRepos(
	env: Env,
	db: D1Database,
	accountId: string,
	query = "",
): Promise<GitHubRepo[]> {
	const ids = await listInstallationIds(env, db, accountId);
	const all: GitHubRepo[] = [];
	for (const installationId of ids) {
		const repos = await listInstallationRepos(env, db, accountId, installationId);
		all.push(...repos);
	}
	const needle = query.trim().toLowerCase();
	if (!needle) return all;
	return all.filter((repo) => repo.fullName.toLowerCase().includes(needle));
}

export async function findGrantedRepo(
	env: Env,
	db: D1Database,
	accountId: string,
	fullName: string,
): Promise<GitHubRepo | null> {
	const target = fullName.trim();
	if (!isGitHubRepoFullName(target)) return null;
	const repos = await listGrantedRepos(env, db, accountId, target);
	const lower = target.toLowerCase();
	return repos.find((repo) => repo.fullName.toLowerCase() === lower) ?? null;
}

export async function listBranches(
	env: Env,
	db: D1Database,
	accountId: string,
	repoFullName: string,
): Promise<string[] | null> {
	const repo = await findGrantedRepo(env, db, accountId, repoFullName);
	if (!repo) return null;
	const branches: string[] = [];
	for (let page = 1; page <= 20; page++) {
		const data = await githubUserRequest(
			env,
			db,
			accountId,
			`/repos/${repo.fullName}/branches?per_page=100&page=${page}`,
		);
		if (!Array.isArray(data)) throw new GitHubApiError(502);
		for (const item of data) {
			if (isRecord(item) && typeof item.name === "string" && item.name.length > 0) {
				if (item.name.length <= 200) branches.push(item.name);
			}
		}
		if (data.length < 100) break;
	}
	return branches;
}

export async function mintInstallationToken(
	env: Env,
	installationId: number,
	repoName: string,
	now = Date.now(),
): Promise<string> {
	if (!Number.isSafeInteger(installationId) || installationId <= 0) {
		throw new Error("invalid installation id");
	}
	if (repoName.includes("/") || !isGitHubRepoFullName(`owner/${repoName}`)) {
		throw new Error("invalid repository name");
	}
	const appId = (env.GITHUB_APP_ID ?? "").trim();
	const privateKey = env.GITHUB_APP_PRIVATE_KEY ?? "";
	if (!appId || !privateKey) throw new Error("github app not configured");
	const jwt = await createAppJwt(appId, privateKey, now);
	const response = await githubFetch(`${GITHUB_API}/app/installations/${installationId}/access_tokens`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${jwt}`,
			Accept: "application/vnd.github+json",
			"Content-Type": "application/json",
			"User-Agent": USER_AGENT,
		},
		body: JSON.stringify({ repositories: [repoName], permissions: { contents: "read" } }),
	});
	if (!response.ok) throw new GitHubApiError(response.status);
	const body = await readJson(response);
	if (!isRecord(body) || typeof body.token !== "string" || body.token.length === 0) {
		throw new GitHubApiError(502);
	}
	return body.token;
}

export interface GitHubBuildAccess {
	repo: GitHubRepo;
	url: string;
	branch: string | null;
	token: string;
}

export async function resolveGitHubBuildAccess(
	env: Env,
	db: D1Database,
	accountId: string,
	repoFullName: string,
	branch: string | null,
): Promise<GitHubBuildAccess> {
	const repo = await findGrantedRepo(env, db, accountId, repoFullName);
	if (!repo) throw new GitHubRepoNotGrantedError();
	const repoName = repo.fullName.split("/")[1];
	if (!repoName) throw new GitHubRepoNotGrantedError();
	const token = await mintInstallationToken(env, repo.installationId, repoName);
	return { repo, url: `https://github.com/${repo.fullName}.git`, branch, token };
}
