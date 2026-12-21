import { DurableObject } from "cloudflare:workers";
import { parseSimInput } from "../../server/utils/sim-input";

const MAX_NODE_MESSAGE_BYTES = 2 * 1024 * 1024;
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

export class NodeRelay extends DurableObject<Env> {
	private acceptingDev = false;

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
		const att = getAttachment(ws);
		if (!att || att.closedByRelay) return;
		if (att.kind === "node") await this.onNodeMessage(ws, att, message);
		else this.onDeveloperMessage(ws, att, message);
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

	private onDeveloperMessage(ws: WebSocket, att: Attachment, message: string | ArrayBuffer): void {
		if (!att.sessionId) return;
		if (typeof message !== "string" || exceedsLimit(message)) return;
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
		}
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
