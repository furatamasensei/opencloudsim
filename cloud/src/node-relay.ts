import { DurableObject } from "cloudflare:workers";
import { parseSimInput } from "../../server/utils/sim-input";
import { appendBuildLog } from "./builds";
import {
	GitHubNotConnectedError,
	GitHubRepoNotGrantedError,
	isGitHubRepoFullName,
	resolveGitHubBuildAccess,
} from "./github";

const MAX_NODE_MESSAGE_BYTES = 2 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 104_857_600;
const MAX_UPLOAD_CHUNK_BYTES = 256 * 1024;
const MAX_LOG_LINES_PER_EVENT = 200;
const MAX_STORED_ERRORS = 50;
const BUILD_STATUSES = new Set([
	"queued",
	"fetching",
	"listing",
	"building",
	"installing",
	"launching",
	"succeeded",
	"failed",
	"cancelled",
]);
const TERMINAL_BUILD_STATUSES = new Set(["succeeded", "failed", "cancelled"]);
const OFFLINE_DELAY_MS = 10_000;
const FREE_DELAY_MS = 30_000;
const FORWARDED_TYPES = new Set([
	"state",
	"frame",
	"notice",
	"input-ack",
	"video-config",
	"video-meta",
	"video-stop",
	"video-produced",
]);
const encoder = new TextEncoder();

type Role = "node" | "dev";
type EndReason = "developer_left" | "host_stopped" | "node_offline" | "credits_exhausted";

const MICRO_PER_CREDIT = 1_000_000;
const MICROS_PER_HOUR = 3_600_000n;

interface Attachment {
	kind: Role;
	nodeId: string;
	accountId?: string;
	hello?: boolean;
	sessionId?: string | null;
	closedByRelay?: boolean;
}

function getAttachment(ws: WebSocket): Attachment | null {
	const value = ws.deserializeAttachment() as unknown;
	if (!value || typeof value !== "object") return null;
	const att = value as Partial<Attachment>;
	if (att.kind !== "node" && att.kind !== "dev") return null;
	return att as Attachment;
}

function sendJson(ws: WebSocket, value: unknown): void {
	try {
		ws.send(JSON.stringify(value));
	} catch {}
}

function exceedsLimit(message: string): boolean {
	if (message.length > MAX_NODE_MESSAGE_BYTES) return true;
	return encoder.encode(message).byteLength > MAX_NODE_MESSAGE_BYTES;
}

type ParsedBuildSource =
	| { kind: "github"; repo: string; branch: string | null }
	| { kind: "git"; url: string; branch: string | null; token: string | null }
	| { kind: "zip"; uploadId: string };

interface BuildError {
	file: string;
	line: number;
	column: number;
	message: string;
}

interface UploadState {
	sessionId: string;
	uploadId: string;
	name: string;
	size: number;
	received: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseBranch(value: unknown): string | null | undefined {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return null;
	if (
		trimmed.length > 200 ||
		trimmed.startsWith("-") ||
		/[\s\u0000-\u001f~^:?*[\\]/.test(trimmed)
	) {
		return undefined;
	}
	return trimmed;
}

function parseBuildSource(value: unknown): ParsedBuildSource | null {
	if (!isRecord(value)) return null;
	if (value.kind === "github") {
		if (typeof value.repo !== "string") return null;
		const repo = value.repo.trim();
		if (!isGitHubRepoFullName(repo)) return null;
		const branch = parseBranch(value.branch);
		if (branch === undefined) return null;
		return { kind: "github", repo, branch };
	}
	if (value.kind === "git") {
		if (typeof value.url !== "string") return null;
		const url = value.url.trim();
		if (url.length === 0 || url.length > 2048 || /[\u0000-\u001f\u007f]/.test(url)) return null;
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			return null;
		}
		if (parsed.protocol !== "https:" || !parsed.hostname) return null;
		if (parsed.username !== "" || parsed.password !== "") return null;
		const branch = parseBranch(value.branch);
		if (branch === undefined) return null;
		let token: string | null = null;
		if (value.token !== undefined && value.token !== null) {
			if (typeof value.token !== "string") return null;
			if (value.token.length > 0) {
				if (value.token.length > 1000 || /[\u0000-\u001f\u007f]/.test(value.token)) {
					return null;
				}
				token = value.token;
			}
		}
		return { kind: "git", url, branch, token };
	}
	if (value.kind === "zip") {
		if (typeof value.uploadId !== "string") return null;
		if (!/^[A-Za-z0-9._-]{1,100}$/.test(value.uploadId)) return null;
		return { kind: "zip", uploadId: value.uploadId };
	}
	return null;
}

function zipFileName(name: string): string {
	const parts = name.split(/[\\/]/);
	return parts[parts.length - 1] ?? "";
}

function redactToken(text: string, token: string | null): string {
	if (!token) return text;
	return text.split(token).join("[redacted]");
}

function isBuildError(value: unknown): value is BuildError {
	if (!isRecord(value)) return false;
	return (
		typeof value.file === "string" &&
		value.file.length <= 512 &&
		typeof value.line === "number" &&
		Number.isSafeInteger(value.line) &&
		value.line >= 0 &&
		typeof value.column === "number" &&
		Number.isSafeInteger(value.column) &&
		value.column >= 0 &&
		typeof value.message === "string" &&
		value.message.length <= 4000
	);
}

export class NodeRelay extends DurableObject<Env> {
	private acceptingDev = false;
	private activeUpload: UploadState | null = null;
	private messageQueue: Promise<void> = Promise.resolve();
	private buildTokens = new Map<string, { sessionId: string; token: string }>();
	private schemeTokens = new Map<string, { sessionId: string; token: string }>();

	async fetch(request: Request): Promise<Response> {
		const upgrade = request.headers.get("Upgrade");
		if (!upgrade || upgrade.toLowerCase() !== "websocket") {
			return new Response("Expected WebSocket upgrade", { status: 426 });
		}
		const nodeId = request.headers.get("x-ocs-node-id");
		const accountId = request.headers.get("x-ocs-account-id");
		const path = new URL(request.url).pathname;
		if (path === "/relay/node") {
			if (!nodeId || !accountId) return new Response("Unauthorized", { status: 401 });
			return this.acceptNode(nodeId, accountId);
		}
		if (path.startsWith("/relay/dev/")) {
			if (!nodeId) return new Response("Not found", { status: 404 });
			return this.acceptDeveloper(nodeId, accountId);
		}
		return new Response("Not found", { status: 404 });
	}

	private acceptNode(nodeId: string, accountId: string): Response {
		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair);
		const previous = this.ctx.getWebSockets("node");
		this.ctx.acceptWebSocket(server, ["node"]);
		server.serializeAttachment({ kind: "node", nodeId, accountId, hello: false } satisfies Attachment);
		for (const old of previous) this.closeRelaySocket(old, 1000, "replaced");
		return new Response(null, { status: 101, webSocket: client });
	}

	private async acceptDeveloper(nodeId: string, accountId: string | null): Promise<Response> {
		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair);
		this.ctx.acceptWebSocket(server, ["dev"]);
		const refuse = (code: number, reason: string): Response => {
			try {
				server.serializeAttachment({
					kind: "dev",
					nodeId,
					...(accountId ? { accountId } : {}),
					sessionId: null,
					closedByRelay: true,
				} satisfies Attachment);
			} catch {}
			try {
				server.close(code, reason);
			} catch {}
			return new Response(null, { status: 101, webSocket: client });
		};

		if (!accountId) return refuse(4401, "unauthorized");
		if (this.acceptingDev) return refuse(4409, "busy");
		this.acceptingDev = true;
		try {
			const row = await this.env.DB.prepare(
				`SELECT n.status, n.listed,
					COALESCE(p.micro_credits_per_hour, d.micro_credits_per_hour) AS price_micro
				FROM nodes n
				LEFT JOIN device_prices p ON p.device_model = n.device_model
				LEFT JOIN device_prices d ON d.device_model = '*'
				WHERE n.id = ?`,
			)
				.bind(nodeId)
				.first<{ status: string; listed: number; price_micro: number | null }>();
			if (!row || row.status === "offline" || !this.liveNodeSocket()) return refuse(4404, "offline");
			if (row.listed !== 1 || row.price_micro === null) return refuse(4410, "unlisted");
			if (this.activeDevSocket()) return refuse(4409, "busy");
			if (row.status === "online-busy") {
				const freeAt = await this.ctx.storage.get<number>("freeAt");
				const pendingAccount = await this.ctx.storage.get<string>("pendingDevAccountId");
				if (!(freeAt !== undefined && pendingAccount === accountId)) return refuse(4409, "busy");
			}

			const account = await this.env.DB.prepare("SELECT balance_micro FROM accounts WHERE id = ?")
				.bind(accountId)
				.first<{ balance_micro: number }>();
			if (!account || account.balance_micro <= 0) return refuse(4402, "no credits");

			const sessionId = crypto.randomUUID();
			const startedAt = Date.now();
			const priceMicro = row.price_micro;
			const allowedMs = Number((BigInt(account.balance_micro) * MICROS_PER_HOUR) / BigInt(priceMicro));
			const cutoffAt = startedAt + allowedMs;
			await this.env.DB.prepare(
				"INSERT INTO node_sessions (id, node_id, developer_id, started_at, price_micro_per_hour, paused_ms) VALUES (?, ?, ?, ?, ?, 0)",
			)
				.bind(sessionId, nodeId, accountId, startedAt, priceMicro)
				.run();
			await this.env.DB.prepare("UPDATE nodes SET status = 'online-busy' WHERE id = ?").bind(nodeId).run();
			await this.ctx.storage.delete("freeAt");
			await this.ctx.storage.delete("pendingDevAccountId");
			await this.ctx.storage.put("pausedMs", 0);
			await this.ctx.storage.delete("pausedSince");
			await this.ctx.storage.put("startedAt", startedAt);
			await this.ctx.storage.put("allowedMs", allowedMs);
			await this.ctx.storage.put("cutoffAt", cutoffAt);
			await this.rescheduleAlarm();
			server.serializeAttachment({ kind: "dev", nodeId, accountId, sessionId } satisfies Attachment);
			sendJson(server, {
				type: "session",
				sessionId,
				startedAt,
				pricePerHour: priceMicro / MICRO_PER_CREDIT,
				pausedMs: 0,
				paused: false,
				now: startedAt,
				allowedMs,
			});
			const node = this.liveNodeSocket();
			if (node) sendJson(node, { type: "renter", connected: true });
			return new Response(null, { status: 101, webSocket: client });
		} finally {
			this.acceptingDev = false;
		}
	}

	private liveNodeSocket(): WebSocket | null {
		for (const ws of this.ctx.getWebSockets("node")) {
			const att = getAttachment(ws);
			if (att?.hello && !att.closedByRelay) return ws;
		}
		return null;
	}

	private activeDevSocket(): WebSocket | null {
		for (const ws of this.ctx.getWebSockets("dev")) {
			const att = getAttachment(ws);
			if (att?.sessionId && !att.closedByRelay) return ws;
		}
		return null;
	}

	private closeRelaySocket(ws: WebSocket, code: number, reason: string): void {
		const att = getAttachment(ws);
		try {
			if (att) ws.serializeAttachment({ ...att, closedByRelay: true } satisfies Attachment);
		} catch {}
		try {
			ws.close(code, reason);
		} catch {}
	}

	async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		await this.enqueue(async () => {
			const att = getAttachment(ws);
			if (!att || att.closedByRelay) return;
			if (att.kind === "node") await this.onNodeMessage(ws, att, message);
			else await this.onDeveloperMessage(ws, att, message);
		});
	}

	private enqueue(task: () => Promise<void>): Promise<void> {
		const next = this.messageQueue.then(task, task).catch(() => {});
		this.messageQueue = next;
		return next;
	}

	private async onNodeMessage(ws: WebSocket, att: Attachment, message: string | ArrayBuffer): Promise<void> {
		if (typeof message !== "string") {
			if (message.byteLength > MAX_NODE_MESSAGE_BYTES) return;
			if (!att.hello) return;
			const dev = this.activeDevSocket();
			if (!dev) return;
			try {
				dev.send(message);
			} catch {}
			return;
		}
		if (exceedsLimit(message)) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(message);
		} catch {
			return;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
		const payload = parsed as Record<string, unknown>;
		const type = payload.type;
		if (type === "hello") {
			await this.handleHello(ws, att, payload);
			return;
		}
		if (!att.hello) return;
		if (type === "heartbeat") {
			await this.env.DB.prepare("UPDATE nodes SET last_seen_at = ? WHERE id = ?")
				.bind(Date.now(), att.nodeId)
				.run();
			return;
		}
		if (type === "bye") {
			await this.handleHostStop(ws, att);
			return;
		}
		if (type === "build-schemes-result") {
			this.handleSchemeResult(ws, payload);
			return;
		}
		if (type === "build-event") {
			await this.handleBuildEvent(ws, att, payload);
			return;
		}
		if (type === "build-unavailable") {
			this.handleBuildUnavailable(ws, payload);
			return;
		}
		if (typeof type === "string" && FORWARDED_TYPES.has(type)) {
			const dev = this.activeDevSocket();
			if (dev) {
				try {
					dev.send(message);
				} catch {}
			}
		}
	}

	private async handleHello(ws: WebSocket, att: Attachment, payload: Record<string, unknown>): Promise<void> {
		if (typeof payload.deviceModel !== "string" || typeof payload.iosVersion !== "string") return;
		const model = payload.deviceModel.trim().slice(0, 100);
		const version = payload.iosVersion.trim().slice(0, 50);
		const nodeId = att.nodeId;
		const accountId = att.accountId ?? "";
		const db = this.env.DB;
		const existing = await db.prepare("SELECT owner_id FROM nodes WHERE id = ?")
			.bind(nodeId)
			.first<{ owner_id: string }>();
		if (existing && existing.owner_id !== accountId) {
			this.closeRelaySocket(ws, 4403, "forbidden");
			return;
		}
		const now = Date.now();
		const hasDeveloper = this.activeDevSocket() !== null;
		const status = hasDeveloper ? "online-busy" : "online-free";
		if (!existing) {
			const result = await db
				.prepare(
					"INSERT OR IGNORE INTO nodes (id, owner_id, device_model, ios_version, status, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
				)
				.bind(nodeId, accountId, model, version, status, now)
				.run();
			if (!result.meta.changes) {
				const row = await db.prepare("SELECT owner_id FROM nodes WHERE id = ?")
					.bind(nodeId)
					.first<{ owner_id: string }>();
				if (!row || row.owner_id !== accountId) {
					this.closeRelaySocket(ws, 4403, "forbidden");
					return;
				}
				await db
					.prepare("UPDATE nodes SET device_model = ?, ios_version = ?, status = ?, last_seen_at = ? WHERE id = ?")
					.bind(model, version, status, now, nodeId)
					.run();
			}
		} else {
			await db
				.prepare("UPDATE nodes SET device_model = ?, ios_version = ?, status = ?, last_seen_at = ? WHERE id = ?")
				.bind(model, version, status, now, nodeId)
				.run();
		}
		ws.serializeAttachment({ ...att, hello: true } satisfies Attachment);
		await this.ctx.storage.delete("offlineAt");
		if (hasDeveloper) {
			await this.ctx.storage.delete("freeAt");
			await this.ctx.storage.delete("pendingDevAccountId");
		}
		const pausedSince = await this.ctx.storage.get<number>("pausedSince");
		if (pausedSince !== undefined) {
			const previousPausedMs = (await this.ctx.storage.get<number>("pausedMs")) ?? 0;
			const pausedMs = previousPausedMs + Math.max(0, now - pausedSince);
			await this.ctx.storage.put("pausedMs", pausedMs);
			await this.ctx.storage.delete("pausedSince");
			const startedAt = await this.ctx.storage.get<number>("startedAt");
			const allowedMs = await this.ctx.storage.get<number>("allowedMs");
			if (startedAt !== undefined && allowedMs !== undefined) {
				await this.ctx.storage.put("cutoffAt", startedAt + pausedMs + allowedMs);
			}
			this.sendMeter(pausedMs, false, null);
		}
		await this.rescheduleAlarm();
	}

	private async handleHostStop(nodeWs: WebSocket, att: Attachment): Promise<void> {
		const nodeId = att.nodeId;
		const now = Date.now();
		for (const dev of this.ctx.getWebSockets("dev")) {
			const devAtt = getAttachment(dev);
			if (!devAtt || devAtt.closedByRelay) continue;
			if (devAtt.sessionId) sendJson(dev, { type: "node-offline" });
			try {
				dev.serializeAttachment({ ...devAtt, sessionId: null, closedByRelay: true } satisfies Attachment);
			} catch {}
			try {
				dev.close(1000, "node offline");
			} catch {}
		}
		await this.finishSession("host_stopped", now);
		await this.env.DB.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").bind(nodeId).run();
		await this.ctx.storage.delete("offlineAt");
		await this.ctx.storage.delete("freeAt");
		await this.ctx.storage.delete("pendingDevAccountId");
		await this.ctx.storage.deleteAlarm();
		this.closeRelaySocket(nodeWs, 1000, "bye");
	}

	private async onDeveloperMessage(
		ws: WebSocket,
		att: Attachment,
		message: string | ArrayBuffer,
	): Promise<void> {
		if (!att.sessionId) return;
		if (typeof message !== "string") {
			this.handleUploadFrame(att, message);
			return;
		}
		if (exceedsLimit(message)) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(message);
		} catch {
			return;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
		const payload = parsed as Record<string, unknown>;
		if (payload.type === "ping") {
			sendJson(ws, { type: "pong", t: payload.t });
			return;
		}
		if (payload.type === "input") {
			const event = parseSimInput(payload.event);
			if (!event) return;
			const node = this.liveNodeSocket();
			if (!node) return;
			sendJson(node, { type: "input", event, cid: payload.cid });
			return;
		}
		if (payload.type === "video-fps") {
			if (typeof payload.fps !== "number" || !Number.isFinite(payload.fps)) return;
			const node = this.liveNodeSocket();
			if (!node) return;
			sendJson(node, { type: "video-fps", fps: payload.fps });
			return;
		}
		if (payload.type === "upload-begin") {
			await this.handleUploadBegin(att, payload);
			return;
		}
		if (payload.type === "upload-end") {
			await this.handleUploadEnd(att, payload);
			return;
		}
		if (payload.type === "build-schemes") {
			await this.handleBuildSchemes(ws, att, payload);
			return;
		}
		if (payload.type === "build-start") {
			await this.handleBuildStart(ws, att, payload);
			return;
		}
		if (payload.type === "build-cancel") {
			await this.handleBuildCancel(ws, att, payload);
		}
	}

	private isSessionDeveloper(ws: WebSocket, sessionId: string): boolean {
		const att = getAttachment(ws);
		if (!att || att.kind !== "dev" || att.closedByRelay || att.sessionId !== sessionId) {
			return false;
		}
		return this.activeDevSocket() === ws;
	}

	private async resolveBuildSource(
		accountId: string,
		sessionId: string,
		source: ParsedBuildSource,
	): Promise<
		| {
				ok: true;
				storedKind: "github" | "git" | "zip";
				storedSource: string;
				storedBranch: string | null;
				forwarded: Record<string, unknown>;
		  }
		| { ok: false; reason: string }
	> {
		if (source.kind === "github") {
			try {
				const access = await resolveGitHubBuildAccess(
					this.env,
					this.env.DB,
					accountId,
					source.repo,
					source.branch,
				);
				const forwarded: Record<string, unknown> = {
					kind: "git",
					url: access.url,
					branch: access.branch,
					token: access.token,
				};
				return {
					ok: true,
					storedKind: "github",
					storedSource: access.repo.fullName,
					storedBranch: access.branch,
					forwarded,
				};
			} catch (error) {
				if (error instanceof GitHubNotConnectedError) {
					return { ok: false, reason: "github not connected" };
				}
				if (error instanceof GitHubRepoNotGrantedError) {
					return { ok: false, reason: "repository not granted" };
				}
				return { ok: false, reason: "github unavailable" };
			}
		}
		if (source.kind === "git") {
			const forwarded: Record<string, unknown> = { kind: "git", url: source.url };
			if (source.branch !== null) forwarded.branch = source.branch;
			if (source.token) forwarded.token = source.token;
			return {
				ok: true,
				storedKind: "git",
				storedSource: source.url,
				storedBranch: source.branch,
				forwarded,
			};
		}
		const upload = await this.ctx.storage.get<{ name: string; size: number }>(
			`upload:${sessionId}:${source.uploadId}`,
		);
		if (!upload || typeof upload.name !== "string" || upload.name.length === 0) {
			return { ok: false, reason: "upload not found" };
		}
		return {
			ok: true,
			storedKind: "zip",
			storedSource: upload.name,
			storedBranch: null,
			forwarded: { kind: "zip", uploadId: source.uploadId },
		};
	}

	private async failBuildStart(
		ws: WebSocket,
		nodeId: string,
		sessionId: string,
		accountId: string,
		source: ParsedBuildSource,
		scheme: string,
		reason: string,
	): Promise<void> {
		const buildId = crypto.randomUUID();
		const now = Date.now();
		const storedKind = source.kind;
		const storedSource =
			source.kind === "github" ? source.repo : source.kind === "git" ? source.url : source.uploadId;
		const storedBranch = source.kind === "zip" ? null : source.branch;
		await this.env.DB.prepare(
			`INSERT INTO builds (id, session_id, account_id, node_id, source_kind, source, branch, scheme, status, compiled, error_count, started_at, ended_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'failed', 0, 0, ?, ?)`,
		)
			.bind(
				buildId,
				sessionId,
				accountId,
				nodeId,
				storedKind,
				storedSource,
				storedBranch,
				scheme,
				now,
				now,
			)
			.run();
		sendJson(ws, { type: "build-accepted", buildId });
		sendJson(ws, { type: "build-event", buildId, status: "failed", message: reason });
	}

	private async failQueuedBuild(ws: WebSocket, buildId: string, reason: string): Promise<void> {
		const now = Date.now();
		await this.env.DB.prepare(
			"UPDATE builds SET status = 'failed', ended_at = COALESCE(ended_at, ?) WHERE id = ?",
		)
			.bind(now, buildId)
			.run();
		sendJson(ws, { type: "build-event", buildId, status: "failed", message: reason });
	}

	private async handleBuildSchemes(
		ws: WebSocket,
		att: Attachment,
		payload: Record<string, unknown>,
	): Promise<void> {
		const source = parseBuildSource(payload.source);
		if (!source) return;
		const sessionId = att.sessionId;
		const accountId = att.accountId;
		if (!sessionId || !accountId) return;
		const requestId = crypto.randomUUID();
		const resolved = await this.resolveBuildSource(accountId, sessionId, source);
		if (!this.isSessionDeveloper(ws, sessionId)) return;
		if (!resolved.ok) {
			sendJson(ws, { type: "build-schemes-result", requestId, schemes: [], error: resolved.reason });
			return;
		}
		const node = this.liveNodeSocket();
		if (!node) {
			sendJson(ws, {
				type: "build-schemes-result",
				requestId,
				schemes: [],
				error: "node unavailable",
			});
			return;
		}
		if (typeof resolved.forwarded.token === "string") {
			this.schemeTokens.set(requestId, { sessionId, token: resolved.forwarded.token });
		}
		sendJson(node, { type: "build-schemes", requestId, sessionId, source: resolved.forwarded });
	}

	private async handleBuildStart(
		ws: WebSocket,
		att: Attachment,
		payload: Record<string, unknown>,
	): Promise<void> {
		const source = parseBuildSource(payload.source);
		if (!source || typeof payload.scheme !== "string") return;
		const scheme = payload.scheme.trim();
		if (scheme.length === 0 || scheme.length > 200 || /[\u0000-\u001f\u007f]/.test(scheme)) {
			return;
		}
		const sessionId = att.sessionId;
		const accountId = att.accountId;
		if (!sessionId || !accountId) return;
		const active = await this.env.DB.prepare(
			"SELECT id FROM builds WHERE session_id = ? AND status NOT IN ('succeeded', 'failed', 'cancelled') LIMIT 1",
		)
			.bind(sessionId)
			.first<{ id: string }>();
		if (active) return;
		const resolved = await this.resolveBuildSource(accountId, sessionId, source);
		if (!this.isSessionDeveloper(ws, sessionId)) return;
		if (!resolved.ok) {
			await this.failBuildStart(
				ws,
				att.nodeId,
				sessionId,
				accountId,
				source,
				scheme,
				resolved.reason,
			);
			return;
		}
		if (!this.liveNodeSocket()) {
			await this.failBuildStart(
				ws,
				att.nodeId,
				sessionId,
				accountId,
				source,
				scheme,
				"node unavailable",
			);
			return;
		}
		const buildId = crypto.randomUUID();
		const now = Date.now();
		await this.env.DB.prepare(
			`INSERT INTO builds (id, session_id, account_id, node_id, source_kind, source, branch, scheme, status, compiled, error_count, started_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, 0, ?)`,
		)
			.bind(
				buildId,
				sessionId,
				accountId,
				att.nodeId,
				resolved.storedKind,
				resolved.storedSource,
				resolved.storedBranch,
				scheme,
				now,
			)
			.run();
		if (!this.isSessionDeveloper(ws, sessionId)) {
			await this.env.DB.prepare(
				"UPDATE builds SET status = 'cancelled', ended_at = ? WHERE id = ? AND ended_at IS NULL",
			)
				.bind(Date.now(), buildId)
				.run();
			return;
		}
		sendJson(ws, { type: "build-accepted", buildId });
		const node = this.liveNodeSocket();
		if (!node) {
			await this.failQueuedBuild(ws, buildId, "node unavailable");
			return;
		}
		if (typeof resolved.forwarded.token === "string") {
			this.buildTokens.set(buildId, { sessionId, token: resolved.forwarded.token });
		}
		sendJson(node, {
			type: "build-start",
			buildId,
			sessionId,
			source: resolved.forwarded,
			scheme,
		});
	}

	private async handleBuildCancel(
		ws: WebSocket,
		att: Attachment,
		payload: Record<string, unknown>,
	): Promise<void> {
		const buildId = payload.buildId;
		if (
			typeof buildId !== "string" ||
			buildId.length === 0 ||
			buildId.length > 128 ||
			/[\u0000-\u001f\u007f]/.test(buildId)
		) {
			return;
		}
		const sessionId = att.sessionId;
		const accountId = att.accountId;
		if (!sessionId || !accountId) return;
		const row = await this.env.DB.prepare(
			"SELECT id FROM builds WHERE id = ? AND session_id = ? AND account_id = ?",
		)
			.bind(buildId, sessionId, accountId)
			.first<{ id: string }>();
		if (!row || !this.isSessionDeveloper(ws, sessionId)) return;
		const node = this.liveNodeSocket();
		if (!node) return;
		sendJson(node, { type: "build-cancel", buildId });
	}

	private async handleUploadBegin(
		att: Attachment,
		payload: Record<string, unknown>,
	): Promise<void> {
		const uploadId = payload.uploadId;
		if (typeof uploadId !== "string" || !/^[A-Za-z0-9._-]{1,100}$/.test(uploadId)) return;
		if (typeof payload.name !== "string") return;
		const name = payload.name.trim();
		if (name.length === 0 || name.length > 255 || /[\u0000-\u001f\u007f]/.test(name)) return;
		if (!zipFileName(name)) return;
		const size = payload.size;
		if (
			typeof size !== "number" ||
			!Number.isSafeInteger(size) ||
			size <= 0 ||
			size > MAX_UPLOAD_BYTES
		) {
			return;
		}
		const sessionId = att.sessionId;
		if (!sessionId) return;
		const node = this.liveNodeSocket();
		if (!node) return;
		await this.ctx.storage.delete(`upload:${sessionId}:${uploadId}`);
		this.activeUpload = { sessionId, uploadId, name, size, received: 0 };
		sendJson(node, { type: "upload-begin", uploadId, name, size });
	}

	private handleUploadFrame(att: Attachment, message: ArrayBuffer): void {
		const sessionId = att.sessionId;
		if (!sessionId) return;
		const active = this.activeUpload;
		if (!active || active.sessionId !== sessionId) return;
		if (message.byteLength < 4 || message.byteLength > 4 + MAX_UPLOAD_CHUNK_BYTES) return;
		const dataBytes = message.byteLength - 4;
		if (active.received + dataBytes > active.size) return;
		const node = this.liveNodeSocket();
		if (!node) return;
		try {
			node.send(message);
		} catch {
			return;
		}
		active.received += dataBytes;
	}

	private async handleUploadEnd(
		att: Attachment,
		payload: Record<string, unknown>,
	): Promise<void> {
		const uploadId = payload.uploadId;
		const sha256 = payload.sha256;
		if (typeof uploadId !== "string") return;
		if (typeof sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(sha256)) return;
		const active = this.activeUpload;
		if (!active || active.sessionId !== att.sessionId || active.uploadId !== uploadId) return;
		if (active.received !== active.size) return;
		const node = this.liveNodeSocket();
		if (!node) return;
		await this.ctx.storage.put(`upload:${active.sessionId}:${uploadId}`, {
			name: zipFileName(active.name),
			size: active.size,
		});
		this.activeUpload = null;
		sendJson(node, { type: "upload-end", uploadId, sha256 });
	}

	private handleSchemeResult(ws: WebSocket, payload: Record<string, unknown>): void {
		if (this.liveNodeSocket() !== ws) return;
		const requestId = payload.requestId;
		if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 128) return;
		const entry = this.schemeTokens.get(requestId);
		this.schemeTokens.delete(requestId);
		const token = entry?.token ?? null;
		const rawSchemes = Array.isArray(payload.schemes) ? payload.schemes : [];
		const schemes: string[] = [];
		for (const item of rawSchemes) {
			if (typeof item !== "string") continue;
			const scheme = redactToken(item.trim(), token).trim();
			if (scheme.length === 0 || scheme.length > 200) continue;
			schemes.push(scheme);
			if (schemes.length >= 200) break;
		}
		const out: Record<string, unknown> = { type: "build-schemes-result", requestId, schemes };
		if (typeof payload.error === "string") {
			const error = redactToken(payload.error, token).trim();
			if (error.length > 0) out.error = error.slice(0, 500);
		}
		const dev = this.activeDevSocket();
		if (!dev) return;
		sendJson(dev, out);
	}

	private handleBuildUnavailable(ws: WebSocket, payload: Record<string, unknown>): void {
		if (this.liveNodeSocket() !== ws) return;
		let reason = "build unavailable";
		if (typeof payload.reason === "string" && payload.reason.trim().length > 0) {
			reason = payload.reason.trim();
			const tokens = [
				...this.buildTokens.values(),
				...this.schemeTokens.values(),
			].map((entry) => entry.token);
			for (const token of tokens) reason = redactToken(reason, token);
			reason = reason.slice(0, 500);
		}
		const dev = this.activeDevSocket();
		if (!dev) return;
		sendJson(dev, { type: "build-unavailable", reason });
	}

	private async handleBuildEvent(
		ws: WebSocket,
		att: Attachment,
		payload: Record<string, unknown>,
	): Promise<void> {
		if (this.liveNodeSocket() !== ws) return;
		const buildId = payload.buildId;
		if (typeof buildId !== "string" || buildId.length === 0 || buildId.length > 128) return;
		const status = payload.status;
		if (typeof status !== "string" || !BUILD_STATUSES.has(status)) return;
		const row = await this.env.DB.prepare(
			`SELECT id, session_id, account_id, status, compiled, error_count, errors_json, bundle_id, ended_at
			 FROM builds WHERE id = ? AND node_id = ?`,
		)
			.bind(buildId, att.nodeId)
			.first<{
				id: string;
				session_id: string;
				account_id: string;
				status: string;
				compiled: number;
				error_count: number;
				errors_json: string | null;
				bundle_id: string | null;
				ended_at: number | null;
			}>();
		if (!row) return;
		const token = this.buildTokens.get(buildId)?.token ?? null;

		let compiled: number | undefined;
		if (payload.compiled !== undefined) {
			if (
				typeof payload.compiled !== "number" ||
				!Number.isSafeInteger(payload.compiled) ||
				payload.compiled < 0
			) {
				return;
			}
			compiled = payload.compiled;
		}
		let bundleId: string | undefined;
		if (payload.bundleId !== undefined) {
			if (
				typeof payload.bundleId !== "string" ||
				payload.bundleId.length === 0 ||
				payload.bundleId.length > 200
			) {
				return;
			}
			bundleId = redactToken(payload.bundleId, token);
		}
		let message: string | undefined;
		if (payload.message !== undefined) {
			if (typeof payload.message !== "string") return;
			message = redactToken(payload.message, token).slice(0, 2000);
		}
		let logLines: string[] | undefined;
		if (payload.log !== undefined) {
			if (!Array.isArray(payload.log)) return;
			logLines = [];
			for (const item of payload.log) {
				if (typeof item !== "string") return;
				logLines.push(redactToken(item, token));
				if (logLines.length >= MAX_LOG_LINES_PER_EVENT) break;
			}
		}
		const errors: BuildError[] = [];
		if (payload.errors !== undefined) {
			if (!Array.isArray(payload.errors)) return;
			for (const item of payload.errors) {
				if (!isBuildError(item)) continue;
				errors.push({
					file: redactToken(item.file, token).slice(0, 512),
					line: item.line,
					column: item.column,
					message: redactToken(item.message, token).slice(0, 4000),
				});
			}
		}

		const now = Date.now();
		const terminal = TERMINAL_BUILD_STATUSES.has(status);
		let errorCount = row.error_count;
		let errorsJson = row.errors_json;
		if (errors.length > 0) {
			let existing: BuildError[] = [];
			if (row.errors_json) {
				try {
					const parsed = JSON.parse(row.errors_json) as unknown;
					if (Array.isArray(parsed)) {
						existing = parsed.filter(isBuildError).map((error) => ({
							file: error.file,
							line: error.line,
							column: error.column,
							message: error.message,
						}));
					}
				} catch {}
			}
			const merged = existing.concat(errors).slice(0, MAX_STORED_ERRORS);
			errorCount = row.error_count + errors.length;
			errorsJson = JSON.stringify(merged);
		}

		if (logLines && logLines.length > 0) {
			const truncated = await this.ctx.storage.get<boolean>(`build-trunc:${buildId}`);
			if (!truncated) {
				const result = await appendBuildLog(this.env.DB, buildId, logLines);
				if (result.truncated) await this.ctx.storage.put(`build-trunc:${buildId}`, true);
			}
		}
		await this.env.DB.prepare(
			`UPDATE builds
			 SET status = ?, compiled = COALESCE(?, compiled), error_count = ?, errors_json = COALESCE(?, errors_json),
			     bundle_id = COALESCE(?, bundle_id),
			     ended_at = CASE WHEN ? = 1 AND ended_at IS NULL THEN ? ELSE ended_at END
			 WHERE id = ?`,
		)
			.bind(
				status,
				compiled ?? null,
				errorCount,
				errorsJson,
				bundleId ?? null,
				terminal ? 1 : 0,
				now,
				buildId,
			)
			.run();

		const dev = this.activeDevSocket();
		if (dev) {
			const devAtt = getAttachment(dev);
			if (devAtt?.sessionId === row.session_id) {
				const out: Record<string, unknown> = { type: "build-event", buildId, status };
				if (compiled !== undefined) out.compiled = compiled;
				if (logLines !== undefined) out.log = logLines;
				if (errors.length > 0) out.errors = errors;
				if (bundleId !== undefined) out.bundleId = bundleId;
				if (message !== undefined) out.message = message;
				sendJson(dev, out);
			}
		}
		if (terminal) {
			this.buildTokens.delete(buildId);
			await this.ctx.storage.delete(`build-trunc:${buildId}`);
		}
	}

	private async cleanupSessionBuilds(sessionId: string): Promise<void> {
		if (this.activeUpload?.sessionId === sessionId) this.activeUpload = null;
		for (const [buildId, entry] of this.buildTokens) {
			if (entry.sessionId === sessionId) this.buildTokens.delete(buildId);
		}
		for (const [requestId, entry] of this.schemeTokens) {
			if (entry.sessionId === sessionId) this.schemeTokens.delete(requestId);
		}
		const uploads = await this.ctx.storage.list<{ name: string; size: number }>({
			prefix: `upload:${sessionId}:`,
		});
		if (uploads.size > 0) await this.ctx.storage.delete([...uploads.keys()]);
		await this.env.DB.prepare(
			"UPDATE builds SET status = 'cancelled', ended_at = COALESCE(ended_at, ?) WHERE session_id = ? AND ended_at IS NULL AND status NOT IN ('succeeded', 'failed', 'cancelled')",
		)
			.bind(Date.now(), sessionId)
			.run();
		const node = this.liveNodeSocket();
		if (node) sendJson(node, { type: "build-cleanup", sessionId });
	}

	async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
		try {
			if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
				ws.close(code, reason);
			} else {
				ws.close();
			}
		} catch {}

		const att = getAttachment(ws);
		if (!att || att.closedByRelay) return;
		if (att.kind === "node") {
			if (!att.hello) return;
			for (const other of this.ctx.getWebSockets("node")) {
				if (other === ws) continue;
				const otherAtt = getAttachment(other);
				if (otherAtt && !otherAtt.closedByRelay) return;
			}
			const now = Date.now();
			const pausedMs = await this.ctx.storage.get<number>("pausedMs");
			const pausedSince = await this.ctx.storage.get<number>("pausedSince");
			if (this.activeDevSocket() && pausedMs !== undefined && pausedSince === undefined) {
				await this.ctx.storage.delete("cutoffAt");
				await this.ctx.storage.put("pausedSince", now);
				this.sendMeter(pausedMs, true, now);
			}
			await this.ctx.storage.put("offlineAt", now + OFFLINE_DELAY_MS);
			await this.rescheduleAlarm();
			return;
		}
		if (!att.sessionId) return;
		const now = Date.now();
		const pausedSince = await this.ctx.storage.get<number>("pausedSince");
		await this.finishSession("developer_left", pausedSince ?? now);
		const node = this.liveNodeSocket();
		if (!node) return;
		sendJson(node, { type: "renter", connected: false });
		// Stop in the client frees the node now; a dropped connection keeps the reconnect grace.
		if (code === 1000 && reason === "stop") {
			await this.env.DB.prepare("UPDATE nodes SET status = 'online-free' WHERE id = ? AND status = 'online-busy'")
				.bind(this.ctx.id.name ?? "")
				.run();
			return;
		}
		await this.ctx.storage.put("freeAt", now + FREE_DELAY_MS);
		await this.ctx.storage.put("pendingDevAccountId", att.accountId ?? "");
		await this.rescheduleAlarm();
	}

	async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
		try {
			ws.close(1011, "socket error");
		} catch {}
	}

	async alarm(): Promise<void> {
		const offlineAt = await this.ctx.storage.get<number>("offlineAt");
		const freeAt = await this.ctx.storage.get<number>("freeAt");
		const cutoffAt = await this.ctx.storage.get<number>("cutoffAt");
		if (
			cutoffAt !== undefined &&
			(offlineAt === undefined || cutoffAt < offlineAt) &&
			(freeAt === undefined || cutoffAt <= freeAt)
		) {
			await this.handleCreditsDeadline(cutoffAt);
		} else if (offlineAt !== undefined && (freeAt === undefined || offlineAt <= freeAt)) {
			await this.handleOfflineDeadline();
		} else if (freeAt !== undefined) {
			await this.handleFreeDeadline();
		}
		await this.rescheduleAlarm();
	}

	private hasOpenNodeSocket(): boolean {
		for (const ws of this.ctx.getWebSockets("node")) {
			const att = getAttachment(ws);
			if (att && !att.closedByRelay) return true;
		}
		return false;
	}

	private async handleOfflineDeadline(): Promise<void> {
		await this.ctx.storage.delete("offlineAt");
		const nodeId = this.ctx.id.name;
		if (!nodeId || this.hasOpenNodeSocket()) return;
		const now = Date.now();
		for (const dev of this.ctx.getWebSockets("dev")) {
			const devAtt = getAttachment(dev);
			if (!devAtt || devAtt.closedByRelay) continue;
			if (devAtt.sessionId) sendJson(dev, { type: "node-offline" });
			try {
				dev.serializeAttachment({ ...devAtt, sessionId: null, closedByRelay: true } satisfies Attachment);
			} catch {}
			try {
				dev.close(1000, "node offline");
			} catch {}
		}
		const pausedSince = await this.ctx.storage.get<number>("pausedSince");
		await this.finishSession("node_offline", pausedSince ?? now);
		await this.env.DB.prepare("UPDATE nodes SET status = 'offline' WHERE id = ?").bind(nodeId).run();
		await this.ctx.storage.delete("freeAt");
		await this.ctx.storage.delete("pendingDevAccountId");
	}

	private async handleFreeDeadline(): Promise<void> {
		await this.ctx.storage.delete("freeAt");
		await this.ctx.storage.delete("pendingDevAccountId");
		const nodeId = this.ctx.id.name;
		if (!nodeId || this.activeDevSocket() || !this.liveNodeSocket()) return;
		const row = await this.env.DB.prepare("SELECT status FROM nodes WHERE id = ?")
			.bind(nodeId)
			.first<{ status: string }>();
		if (!row || row.status === "offline") return;
		await this.env.DB.prepare("UPDATE nodes SET status = 'online-free' WHERE id = ?").bind(nodeId).run();
	}

	private async handleCreditsDeadline(cutoffAt: number): Promise<void> {
		await this.ctx.storage.delete("cutoffAt");
		await this.finishSession("credits_exhausted", cutoffAt);
		const nodeId = this.ctx.id.name;
		for (const dev of this.ctx.getWebSockets("dev")) {
			const devAtt = getAttachment(dev);
			if (!devAtt || devAtt.closedByRelay || !devAtt.sessionId) continue;
			sendJson(dev, { type: "credits-exhausted" });
			try {
				dev.serializeAttachment({ ...devAtt, sessionId: null, closedByRelay: true } satisfies Attachment);
			} catch {}
			try {
				dev.close(4402, "credits exhausted");
			} catch {}
		}
		if (nodeId) {
			const node = this.liveNodeSocket();
			if (node) sendJson(node, { type: "renter", connected: false });
			await this.env.DB.prepare("UPDATE nodes SET status = 'online-free' WHERE id = ? AND status != 'offline'")
				.bind(nodeId)
				.run();
		}
		await this.ctx.storage.delete("freeAt");
		await this.ctx.storage.delete("pendingDevAccountId");
	}

	private sendMeter(pausedMs: number, paused: boolean, pausedSince: number | null): void {
		const dev = this.activeDevSocket();
		if (!dev) return;
		sendJson(dev, { type: "meter", pausedMs, paused, pausedSince, now: Date.now() });
	}

	private async finishSession(reason: EndReason, endAt: number): Promise<void> {
		const nodeId = this.ctx.id.name;
		let pausedMs = (await this.ctx.storage.get<number>("pausedMs")) ?? 0;
		const pausedSince = await this.ctx.storage.get<number>("pausedSince");
		if (pausedSince !== undefined && endAt > pausedSince) pausedMs += endAt - pausedSince;
		const allowedMs = await this.ctx.storage.get<number>("allowedMs");
		if (nodeId) {
			const open = await this.env.DB.prepare(
				"SELECT id, developer_id, started_at, price_micro_per_hour FROM node_sessions WHERE node_id = ? AND ended_at IS NULL",
			)
				.bind(nodeId)
				.all<{
					id: string;
					developer_id: string;
					started_at: number;
					price_micro_per_hour: number | null;
				}>();
			for (const row of open.results) {
				await this.cleanupSessionBuilds(row.id);
				const price = row.price_micro_per_hour;
				if (price === null) {
					await this.env.DB.prepare(
						"UPDATE node_sessions SET ended_at = ?, end_reason = ?, paused_ms = ? WHERE id = ? AND ended_at IS NULL",
					)
						.bind(endAt, reason, pausedMs, row.id)
						.run();
					continue;
				}
				const billableMs =
					reason === "credits_exhausted" && allowedMs !== undefined
						? allowedMs
						: Math.max(0, endAt - row.started_at - pausedMs);
				const costMicro = Number((BigInt(billableMs) * BigInt(price)) / MICROS_PER_HOUR);
				const hostShareMicro = Number((BigInt(costMicro) * 40n) / 100n);
				const platformShareMicro = costMicro - hostShareMicro;
				const entryId = crypto.randomUUID();
				await this.env.DB.batch([
					this.env.DB.prepare(
						`UPDATE node_sessions
						 SET ended_at = ?, end_reason = ?, paused_ms = ?, billable_ms = ?,
						     cost_micro = ?, host_share_micro = ?, platform_share_micro = ?
						 WHERE id = ? AND ended_at IS NULL`,
					).bind(
						endAt,
						reason,
						pausedMs,
						billableMs,
						costMicro,
						hostShareMicro,
						platformShareMicro,
						row.id,
					),
					this.env.DB.prepare(
						`INSERT INTO credit_entries (id, account_id, kind, amount_micro, payment_id, session_id, created_at)
						 VALUES (?, ?, 'session', ?, NULL, ?, ?)
						 ON CONFLICT(session_id) DO NOTHING`,
					).bind(entryId, row.developer_id, -costMicro, row.id, Date.now()),
					this.env.DB.prepare(
						`UPDATE accounts SET balance_micro = balance_micro + ?
						 WHERE id = ? AND EXISTS (SELECT 1 FROM credit_entries WHERE id = ?)`,
					).bind(-costMicro, row.developer_id, entryId),
				]);
			}
		}
		await this.ctx.storage.delete("pausedSince");
		await this.ctx.storage.delete("pausedMs");
		await this.ctx.storage.delete("allowedMs");
		await this.ctx.storage.delete("cutoffAt");
		await this.ctx.storage.delete("startedAt");
	}

	private async rescheduleAlarm(): Promise<void> {
		const offlineAt = await this.ctx.storage.get<number>("offlineAt");
		const freeAt = await this.ctx.storage.get<number>("freeAt");
		const cutoffAt = await this.ctx.storage.get<number>("cutoffAt");
		const times = [offlineAt, freeAt, cutoffAt].filter((value): value is number => typeof value === "number");
		if (times.length === 0) {
			await this.ctx.storage.deleteAlarm();
			return;
		}
		await this.ctx.storage.setAlarm(Math.min(...times));
	}
}
