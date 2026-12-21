import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { sha256Hex } from "../src/auth";
import { encryptToken } from "../src/github";

export const BASE = "https://opencloudsim.test";
export const TEST_STARTING_MICRO = 10_000_000;

export async function fundAccount(accountId: string, amountMicro: number): Promise<void> {
	const id = crypto.randomUUID();
	await env.DB.batch([
		env.DB.prepare(
			"INSERT INTO credit_entries (id, account_id, kind, amount_micro, created_at) VALUES (?, ?, 'adjustment', ?, ?)",
		).bind(id, accountId, amountMicro, Date.now()),
		env.DB.prepare("UPDATE accounts SET balance_micro = balance_micro + ? WHERE id = ?").bind(amountMicro, accountId),
	]);
}

export interface TestAccount {
	token: string;
	account: { id: string; email: string };
	cookie: string;
}

export async function api(path: string, init: RequestInit = {}): Promise<Response> {
	return SELF.fetch(BASE + path, init);
}

export function jsonHeaders(extra: Record<string, string> = {}): Record<string, string> {
	return { "Content-Type": "application/json", ...extra };
}

export function bearer(token: string): Record<string, string> {
	return { Authorization: `Bearer ${token}` };
}

function sessionCookie(response: Response): string {
	const header = response.headers.get("Set-Cookie") ?? "";
	const match = /ocs_session=([^;]+)/.exec(header);
	if (!match) throw new Error("No ocs_session cookie in response: " + header);
	return match[1];
}

export async function signup(email = `user-${crypto.randomUUID()}@example.com`, password = "password123"): Promise<TestAccount> {
	const response = await api("/api/auth/signup", {
		method: "POST",
		headers: jsonHeaders(),
		body: JSON.stringify({ email, password }),
	});
	if (response.status !== 200) throw new Error(`signup failed: ${response.status} ${await response.text()}`);
	const body = (await response.json()) as { token: string; account: { id: string; email: string } };
	return { ...body, cookie: sessionCookie(response) };
}

export async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 4000, label = "condition"): Promise<NonNullable<T>> {
	const start = Date.now();
	for (;;) {
		const value = await fn();
		if (value) return value as NonNullable<T>;
		if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
}

export interface Socket {
	ws: WebSocket;
	messages: string[];
	binary: ArrayBuffer[];
	closed: () => Promise<{ code: number; reason: string }>;
	closeInfo: () => { code: number; reason: string } | null;
}

export interface ConnectResult {
	response: Response;
	socket: Socket | null;
}

export async function connect(path: string, headers: Record<string, string> = {}): Promise<ConnectResult> {
	const response = await SELF.fetch(BASE + path, {
		headers: { Upgrade: "websocket", ...headers },
	});
	if (response.status !== 101 || !response.webSocket) return { response, socket: null };
	const ws = response.webSocket;
	const messages: string[] = [];
	const binary: ArrayBuffer[] = [];
	let closeInfo: { code: number; reason: string } | null = null;
	const closeWaiters: Array<(value: { code: number; reason: string }) => void> = [];
	ws.addEventListener("message", (event) => {
		if (typeof event.data === "string") messages.push(event.data);
		// The test client receives binary frames as Blob; read them so tests can compare bytes.
		else if (event.data instanceof Blob) void event.data.arrayBuffer().then((buf) => binary.push(buf));
		else binary.push(event.data as ArrayBuffer);
	});
	ws.addEventListener("close", (event) => {
		closeInfo = { code: event.code, reason: event.reason };
		for (const resolve of closeWaiters.splice(0)) resolve(closeInfo);
	});
	ws.accept();
	return {
		response,
		socket: {
			ws,
			messages,
			binary,
			closed: () =>
				closeInfo
					? Promise.resolve(closeInfo)
					: new Promise((resolve) => closeWaiters.push(resolve)),
			closeInfo: () => closeInfo,
		},
	};
}

export function withTimeout<T>(promise: Promise<T>, ms = 4000, label = "operation"): Promise<T> {
	return Promise.race([
		promise,
		new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms)),
	]);
}

export async function nodeRow(nodeId: string) {
	return env.DB.prepare("SELECT * FROM nodes WHERE id = ?")
		.bind(nodeId)
		.first<{
			id: string;
			owner_id: string;
			device_model: string;
			ios_version: string;
			status: string;
			last_seen_at: number;
		}>();
}

export async function waitForNodeStatus(nodeId: string, status: string): Promise<void> {
	await waitFor(async () => (await nodeRow(nodeId))?.status === status, 4000, `node ${nodeId} status ${status}`);
}

export async function startNode(token: string, nodeId: string, hello: Record<string, string> = { deviceModel: "iPhone 16", iosVersion: "18.2" }) {
	const result = await connect(`/relay/node?nodeId=${nodeId}`, bearer(token));
	if (!result.socket) throw new Error(`node socket refused: ${result.response.status}`);
	result.socket.ws.send(JSON.stringify({ type: "hello", ...hello }));
	await waitForNodeStatus(nodeId, "online-free");
	return result.socket;
}

export async function connectDev(cookie: string, nodeId: string): Promise<ConnectResult> {
	return connect(`/relay/dev/${nodeId}`, { Cookie: `ocs_session=${cookie}` });
}

export async function acceptDev(cookie: string, nodeId: string): Promise<Socket> {
	const account = await env.DB.prepare(
		"SELECT t.account_id, a.balance_micro FROM auth_tokens t JOIN accounts a ON a.id = t.account_id WHERE t.token_hash = ?",
	)
		.bind(await sha256Hex(cookie))
		.first<{ account_id: string; balance_micro: number }>();
	if (account && account.balance_micro <= 0) await fundAccount(account.account_id, TEST_STARTING_MICRO);
	const result = await connectDev(cookie, nodeId);
	if (!result.socket) throw new Error(`dev socket not upgraded: ${result.response.status}`);
	await waitForNodeStatus(nodeId, "online-busy");
	return result.socket;
}

export function parseMessage(message: string): Record<string, unknown> {
	return JSON.parse(message) as Record<string, unknown>;
}

export async function setGitHubIdentity(
	accountId: string,
	accessToken: string,
	options: {
		login?: string | null;
		refreshToken?: string | null;
		expiresAt?: number | null;
		providerUserId?: string;
	} = {},
): Promise<void> {
	const secret = env.TOKEN_ENC_KEY;
	const accessTokenEnc = await encryptToken(accessToken, secret);
	const refreshTokenEnc = options.refreshToken
		? await encryptToken(options.refreshToken, secret)
		: null;
	const login = options.login === undefined ? "octo" : options.login;
	const expiresAt = options.expiresAt === undefined ? Date.now() + 3_600_000 : options.expiresAt;
	const existing = await env.DB.prepare(
		"SELECT account_id FROM identities WHERE account_id = ? AND provider = 'github'",
	)
		.bind(accountId)
		.first<{ account_id: string }>();
	if (existing) {
		await env.DB.prepare(
			"UPDATE identities SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?, login = ? WHERE account_id = ? AND provider = 'github'",
		)
			.bind(accessTokenEnc, refreshTokenEnc, expiresAt, login, accountId)
			.run();
		return;
	}
	const providerUserId = options.providerUserId ?? `gh-${crypto.randomUUID()}`;
	await env.DB.prepare(
		"INSERT INTO identities (account_id, provider, provider_user_id, email, login, created_at, access_token_enc, refresh_token_enc, token_expires_at) VALUES (?, 'github', ?, ?, ?, ?, ?, ?, ?)",
	)
		.bind(
			accountId,
			providerUserId,
			`${providerUserId}@example.com`,
			login,
			Date.now(),
			accessTokenEnc,
			refreshTokenEnc,
			expiresAt,
		)
		.run();
}
