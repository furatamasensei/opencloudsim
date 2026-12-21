export const PBKDF2_ITERATIONS = 100_000;
export const TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const SALT_BYTES = 16;
const TOKEN_BYTES = 32;
const encoder = new TextEncoder();

export interface Account {
	id: string;
	email: string;
}

export interface AuthContext {
	account: Account;
	tokenHash: string;
}

function base64(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

function hex(bytes: Uint8Array): string {
	let out = "";
	for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
	return out;
}

export function constantTimeEqual(a: string, b: string): boolean {
	let diff = a.length ^ b.length;
	const length = Math.max(a.length, b.length);
	for (let i = 0; i < length; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
	return diff === 0;
}

function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
	let diff = a.length ^ b.length;
	const length = Math.max(a.length, b.length);
	for (let i = 0; i < length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
	return diff === 0;
}

async function derivePassword(password: string, salt: Uint8Array, iterations = PBKDF2_ITERATIONS): Promise<Uint8Array> {
	const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits(
		{ name: "PBKDF2", hash: "SHA-256", salt, iterations },
		key,
		256,
	);
	return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<{ hash: string; salt: string }> {
	const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
	const derived = await derivePassword(password, salt);
	return { hash: base64(derived), salt: base64(salt) };
}

export async function verifyPassword(password: string, saltB64: string, hashB64: string): Promise<boolean> {
	const salt = fromBase64(saltB64);
	const expected = fromBase64(hashB64);
	const actual = await derivePassword(password, salt);
	return constantTimeEqualBytes(actual, expected);
}

export async function sha256Hex(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
	return hex(new Uint8Array(digest));
}

export function newToken(): string {
	return hex(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)));
}

export function sessionCookie(token: string, maxAgeSeconds = TOKEN_TTL_MS / 1000): string {
	return `ocs_session=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
}

export function clearSessionCookie(): string {
	return sessionCookie("", 0);
}

export function bearerToken(request: Request): string | null {
	const header = request.headers.get("Authorization");
	if (!header) return null;
	const match = /^Bearer\s+(.+)$/i.exec(header.trim());
	return match?.[1] ?? null;
}

export function cookieToken(request: Request): string | null {
	const header = request.headers.get("Cookie");
	if (!header) return null;
	for (const part of header.split(";")) {
		const index = part.indexOf("=");
		if (index < 0) continue;
		if (part.slice(0, index).trim() === "ocs_session") {
			const value = part.slice(index + 1).trim();
			return value || null;
		}
	}
	return null;
}

export async function createAuthToken(db: D1Database, accountId: string): Promise<string> {
	const token = newToken();
	const tokenHash = await sha256Hex(token);
	const now = Date.now();
	await db
		.prepare("INSERT INTO auth_tokens (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
		.bind(tokenHash, accountId, now, now + TOKEN_TTL_MS)
		.run();
	return token;
}

export async function authenticateToken(db: D1Database, token: string | null): Promise<AuthContext | null> {
	if (!token) return null;
	const tokenHash = await sha256Hex(token);
	const row = await db
		.prepare(
			"SELECT t.token_hash, t.expires_at, a.id, a.email FROM auth_tokens t JOIN accounts a ON a.id = t.account_id WHERE t.token_hash = ?",
		)
		.bind(tokenHash)
		.first<{ token_hash: string; expires_at: number; id: string; email: string }>();
	if (!row) return null;
	if (!constantTimeEqual(row.token_hash, tokenHash)) return null;
	if (row.expires_at <= Date.now()) return null;
	return { account: { id: row.id, email: row.email }, tokenHash };
}

export async function authenticateBearer(request: Request, db: D1Database): Promise<AuthContext | null> {
	return authenticateToken(db, bearerToken(request));
}

export async function authenticateRequest(request: Request, db: D1Database): Promise<AuthContext | null> {
	return authenticateToken(db, bearerToken(request) ?? cookieToken(request));
}

function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	});
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
	try {
		const body = (await request.json()) as unknown;
		if (!body || typeof body !== "object" || Array.isArray(body)) return null;
		return body as Record<string, unknown>;
	} catch {
		return null;
	}
}

export function normalizeEmail(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const email = value.trim().toLowerCase();
	if (email.length === 0 || email.length > 254) return null;
	if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
	return email;
}

export function isAdminEmail(adminEmails: string | undefined, email: string): boolean {
	if (!adminEmails) return false;
	const target = email.trim().toLowerCase();
	if (!target) return false;
	return adminEmails.split(",").some((entry) => {
		const candidate = entry.trim().toLowerCase();
		return candidate.length > 0 && constantTimeEqual(candidate, target);
	});
}

export function validPassword(value: unknown): value is string {
	return typeof value === "string" && value.length >= 8 && value.length <= 200;
}

export async function handleSignup(request: Request, env: Pick<Env, "DB">): Promise<Response> {
	const body = await readJsonObject(request);
	if (!body) return json({ error: "invalid email or password" }, 400);
	const email = normalizeEmail(body.email);
	const password = body.password;
	if (!email || !validPassword(password)) return json({ error: "invalid email or password" }, 400);
	const { hash, salt } = await hashPassword(password);
	const id = crypto.randomUUID();
	const result = await env.DB.prepare(
		"INSERT OR IGNORE INTO accounts (id, email, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?)",
	)
		.bind(id, email, hash, salt, Date.now())
		.run();
	if (!result.meta.changes) return json({ error: "email already registered" }, 409);
	const token = await createAuthToken(env.DB, id);
	return json({ token, account: { id, email } }, 200, { "Set-Cookie": sessionCookie(token) });
}

export async function handleLogin(request: Request, env: Pick<Env, "DB">): Promise<Response> {
	const body = await readJsonObject(request);
	if (!body) return json({ error: "invalid email or password" }, 400);
	const email = normalizeEmail(body.email);
	const password = body.password;
	if (!email || typeof password !== "string") return json({ error: "invalid email or password" }, 400);
	const row = await env.DB.prepare("SELECT id, email, password_hash, password_salt FROM accounts WHERE email = ?")
		.bind(email)
		.first<{ id: string; email: string; password_hash: string; password_salt: string }>();
	if (!row || row.password_hash.length === 0) return json({ error: "invalid email or password" }, 401);
	const ok = await verifyPassword(password, row.password_salt, row.password_hash);
	if (!ok) return json({ error: "invalid email or password" }, 401);
	const token = await createAuthToken(env.DB, row.id);
	return json({ token, account: { id: row.id, email: row.email } }, 200, { "Set-Cookie": sessionCookie(token) });
}

export async function handleLogout(request: Request, env: Pick<Env, "DB">): Promise<Response> {
	const token = bearerToken(request) ?? cookieToken(request);
	const auth = await authenticateToken(env.DB, token);
	if (!auth) return json({ error: "unauthorized" }, 401);
	await env.DB.prepare("DELETE FROM auth_tokens WHERE token_hash = ?").bind(auth.tokenHash).run();
	return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie() });
}

export async function handleMe(request: Request, env: Pick<Env, "DB" | "ADMIN_EMAILS">): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	return json({ account: auth.account, admin: isAdminEmail(env.ADMIN_EMAILS, auth.account.email) });
}

export { json };
