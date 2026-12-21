import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import {
	acceptDev,
	api,
	bearer,
	connect,
	parseMessage,
	signup,
	startNode,
	waitFor,
} from "./helpers";

function newId(): string {
	return crypto.randomUUID();
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function closeSocket(ws: WebSocket): void {
	try {
		ws.close();
	} catch {}
}

interface MeteringSessionRow {
	id: string;
	node_id: string;
	developer_id: string;
	started_at: number;
	ended_at: number | null;
	end_reason: string | null;
	price_micro_per_hour: number | null;
	paused_ms: number;
	billable_ms: number | null;
	cost_micro: number | null;
	host_share_micro: number | null;
	platform_share_micro: number | null;
}

async function sessionRows(nodeId: string): Promise<MeteringSessionRow[]> {
	const result = await env.DB.prepare("SELECT * FROM node_sessions WHERE node_id = ? ORDER BY started_at")
		.bind(nodeId)
		.all<MeteringSessionRow>();
	return result.results;
}

function assertStoredBilling(row: MeteringSessionRow): void {
	expect(row.ended_at).not.toBeNull();
	expect(row.price_micro_per_hour).not.toBeNull();
	const endedAt = row.ended_at!;
	const price = row.price_micro_per_hour!;
	expect(row.paused_ms).toBeGreaterThanOrEqual(0);
	expect(row.billable_ms).toBe(Math.max(0, endedAt - row.started_at - row.paused_ms));
	const billable = row.billable_ms!;
	expect(row.cost_micro).toBe(Math.floor((billable * price) / 3_600_000));
	expect(row.host_share_micro).toBe(Math.floor((row.cost_micro! * 40) / 100));
	expect(row.platform_share_micro).toBe(row.cost_micro! - row.host_share_micro!);
	expect(row.host_share_micro! + row.platform_share_micro!).toBe(row.cost_micro);
}

async function waitForMessage(
	messages: string[],
	predicate: (message: Record<string, unknown>) => boolean,
	label: string,
): Promise<Record<string, unknown>> {
	return waitFor(
		() => messages.map(parseMessage).find(predicate) ?? null,
		4000,
		label,
	);
}

async function fireAlarm(nodeId: string): Promise<void> {
	const stub = env.NODE_RELAY.getByName(nodeId);
	await waitFor(
		() =>
			runInDurableObject(stub, async (_instance, state) => {
				return (await state.storage.getAlarm()) !== null;
			}),
		4000,
		"alarm scheduled",
	);
	const ran = await runDurableObjectAlarm(stub);
	expect(ran).toBe(true);
}

interface InsertSessionInput {
	nodeId: string;
	developerId: string;
	id?: string;
	startedAt: number;
	endedAt?: number | null;
	endReason?: string | null;
	priceMicroPerHour?: number | null;
	pausedMs?: number;
	billableMs?: number | null;
	costMicro?: number | null;
	hostShareMicro?: number | null;
	platformShareMicro?: number | null;
}

async function insertSession(input: InsertSessionInput): Promise<string> {
	const id = input.id ?? crypto.randomUUID();
	await env.DB.prepare(
		`INSERT INTO node_sessions
			(id, node_id, developer_id, started_at, ended_at, end_reason,
			 price_micro_per_hour, paused_ms, billable_ms, cost_micro, host_share_micro, platform_share_micro)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	)
		.bind(
			id,
			input.nodeId,
			input.developerId,
			input.startedAt,
			input.endedAt ?? null,
			input.endReason ?? null,
			input.priceMicroPerHour ?? null,
			input.pausedMs ?? 0,
			input.billableMs ?? null,
			input.costMicro ?? null,
			input.hostShareMicro ?? null,
			input.platformShareMicro ?? null,
		)
		.run();
	return id;
}

async function insertNodeRow(
	ownerId: string,
	input: { name?: string; model?: string; ios?: string } = {},
): Promise<string> {
	const id = crypto.randomUUID();
	await env.DB.prepare(
		"INSERT INTO nodes (id, owner_id, name, device_model, ios_version, status, last_seen_at) VALUES (?, ?, ?, ?, ?, 'offline', ?)",
	)
		.bind(
			id,
			ownerId,
			input.name ?? "",
			input.model ?? "iPhone 16",
			input.ios ?? "18.2",
			Date.now(),
		)
		.run();
	return id;
}

interface HostSessionEntry {
	id: string;
	startedAt: number;
	endedAt: number | null;
	durationMs: number | null;
	endReason: string | null;
	billableMs: number | null;
	costCredits: number | null;
	hostShareCredits: number | null;
}

interface HostSessionsResponse {
	sessions: HostSessionEntry[];
	nextBefore: number | null;
}

interface DeveloperSessionEntry {
	id: string;
	nodeId: string;
	nodeName: string;
	startedAt: number;
	endedAt: number | null;
	billableMs: number | null;
	pricePerHour: number | null;
	costCredits: number | null;
	endReason: string | null;
}

interface DeveloperSessionsResponse {
	sessions: DeveloperSessionEntry[];
	nextBefore: number | null;
}

interface UsageResponse {
	developer: {
		month: { sessions: number; billableMs: number; costCredits: number };
		allTime: { sessions: number; billableMs: number; costCredits: number };
	};
	host: {
		month: { sessions: number; billableMs: number; earningsCredits: number };
		allTime: { sessions: number; billableMs: number; earningsCredits: number };
	};
}

describe("session metering - node relay", () => {
	test("accept sends the session snapshot message with the start price and initial pause state", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);
		try {
			const message = await waitForMessage(dev.messages, (m) => m.type === "session", "session message");
			const row = await waitFor(async () => (await sessionRows(nodeId))[0] ?? null, 4000, "session row");
			expect(row.price_micro_per_hour).toBe(500_000);
			expect(message).toEqual({
				type: "session",
				sessionId: row.id,
				startedAt: row.started_at,
				pricePerHour: 0.5,
				pausedMs: 0,
				paused: false,
				now: row.started_at,
				allowedMs: 72_000_000,
			});
		} finally {
			closeSocket(dev.ws);
			closeSocket(node.ws);
		}
	});

	test("finishSession records exact 72,000 ms billing at 0.50 credits per hour", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);
		try {
			const session = await waitFor(async () => (await sessionRows(nodeId))[0] ?? null, 4000, "session row");
			expect(session.price_micro_per_hour).toBe(500_000);
			const stub = env.NODE_RELAY.getByName(nodeId);
			const endAt = session.started_at + 72_000;
			await runInDurableObject(stub, async (instance) => {
				const relay = instance as unknown as { finishSession(reason: string, endAt: number): Promise<void> };
				await relay.finishSession("developer_left", endAt);
			});

			const row = (await sessionRows(nodeId))[0]!;
			expect(row).toMatchObject({
				ended_at: endAt,
				end_reason: "developer_left",
				paused_ms: 0,
				billable_ms: 72_000,
				cost_micro: 10_000,
				host_share_micro: 4_000,
				platform_share_micro: 6_000,
			});
			expect(row.host_share_micro! + row.platform_share_micro!).toBe(row.cost_micro);
		} finally {
			closeSocket(dev.ws);
			closeSocket(node.ws);
		}
	});

	test("finishSession rounds cost and host share down and keeps the remainder on the platform share", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const model = `MeterRound-${crypto.randomUUID()}`;
		await env.DB.prepare("INSERT INTO device_prices (device_model, micro_credits_per_hour) VALUES (?, ?)")
			.bind(model, 3_600_000)
			.run();
		const node = await startNode(host.token, nodeId, { deviceModel: model, iosVersion: "18.2" });
		const dev = await acceptDev(developer.cookie, nodeId);
		try {
			const session = await waitFor(async () => (await sessionRows(nodeId))[0] ?? null, 4000, "session row");
			expect(session.price_micro_per_hour).toBe(3_600_000);
			const stub = env.NODE_RELAY.getByName(nodeId);
			const endAt = session.started_at + 3;
			await runInDurableObject(stub, async (instance) => {
				const relay = instance as unknown as { finishSession(reason: string, endAt: number): Promise<void> };
				await relay.finishSession("developer_left", endAt);
			});

			const row = (await sessionRows(nodeId))[0]!;
			expect(row).toMatchObject({
				ended_at: endAt,
				billable_ms: 3,
				cost_micro: 3,
				host_share_micro: 1,
				platform_share_micro: 2,
			});
		} finally {
			closeSocket(dev.ws);
			closeSocket(node.ws);
			await env.DB.prepare("DELETE FROM device_prices WHERE device_model = ?").bind(model).run();
		}
	});

	test("snapshots the price at session start and bills with it after the price changes", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const model = `MeterPrice-${crypto.randomUUID()}`;
		await env.DB.prepare("INSERT INTO device_prices (device_model, micro_credits_per_hour) VALUES (?, ?)")
			.bind(model, 500_000)
			.run();
		const node = await startNode(host.token, nodeId, { deviceModel: model, iosVersion: "18.2" });
		const dev = await acceptDev(developer.cookie, nodeId);
		try {
			const session = await waitFor(async () => (await sessionRows(nodeId))[0] ?? null, 4000, "session row");
			expect(session.price_micro_per_hour).toBe(500_000);
			await env.DB.prepare("UPDATE device_prices SET micro_credits_per_hour = ? WHERE device_model = ?")
				.bind(3_600_000, model)
				.run();
			await sleep(25);
			closeSocket(dev.ws);
			const row = await waitFor(
				async () => {
					const rows = await sessionRows(nodeId);
					return rows[0]?.ended_at !== null && rows[0]?.ended_at !== undefined ? rows[0] : null;
				},
				4000,
				"ended session",
			);

			expect(row.end_reason).toBe("developer_left");
			expect(row.price_micro_per_hour).toBe(500_000);
			expect(row.billable_ms).toBeGreaterThan(0);
			expect(row.cost_micro).toBeLessThan(row.billable_ms!);
			assertStoredBilling(row);
		} finally {
			closeSocket(dev.ws);
			closeSocket(node.ws);
			await env.DB.prepare("DELETE FROM device_prices WHERE device_model = ?").bind(model).run();
		}
	});

	test("pauses on node disconnect, resumes on hello, sends meter messages and excludes the outage", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);
		let reconnected: Awaited<ReturnType<typeof connect>>["socket"] = null;
		try {
			await waitForMessage(dev.messages, (m) => m.type === "session", "session message");
			closeSocket(node.ws);
			const paused = await waitForMessage(
				dev.messages,
				(m) => m.type === "meter" && m.paused === true,
				"paused meter",
			);
			expect(paused).toEqual({
				type: "meter",
				pausedMs: 0,
				paused: true,
				pausedSince: expect.any(Number),
				now: expect.any(Number),
			});
			const pausedSince = paused.pausedSince as number;

			await sleep(60);
			const reconnect = await connect(`/relay/node?nodeId=${nodeId}`, bearer(host.token));
			if (!reconnect.socket) throw new Error("node reconnect was refused");
			reconnected = reconnect.socket;
			reconnect.socket.ws.send(JSON.stringify({ type: "hello", deviceModel: "iPhone 16", iosVersion: "18.2" }));
			const resumed = await waitForMessage(
				dev.messages,
				(m) => m.type === "meter" && m.paused === false,
				"resumed meter",
			);
			expect(resumed).toMatchObject({ type: "meter", paused: false, pausedSince: null });
			const resumedPausedMs = resumed.pausedMs as number;
			expect(resumedPausedMs).toBeGreaterThanOrEqual(30);
			expect(resumedPausedMs).toBeLessThanOrEqual(Date.now() - pausedSince);

			await sleep(25);
			closeSocket(dev.ws);
			const row = await waitFor(
				async () => {
					const rows = await sessionRows(nodeId);
					return rows[0]?.ended_at !== null && rows[0]?.ended_at !== undefined ? rows[0] : null;
				},
				4000,
				"ended session",
			);
			expect(row.end_reason).toBe("developer_left");
			expect(row.paused_ms).toBe(resumedPausedMs);
			expect(row.billable_ms).toBeGreaterThan(0);
			expect(row.billable_ms!).toBeLessThan(row.ended_at! - row.started_at);
			expect(row.ended_at! - row.started_at - row.billable_ms!).toBe(row.paused_ms);
			assertStoredBilling(row);
		} finally {
			closeSocket(dev.ws);
			closeSocket(node.ws);
			if (reconnected) closeSocket(reconnected.ws);
		}
	});

	test("node_offline ends billing at the node drop time, not the alarm deadline", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);
		try {
			await waitForMessage(dev.messages, (m) => m.type === "session", "session message");
			closeSocket(node.ws);
			const paused = await waitForMessage(
				dev.messages,
				(m) => m.type === "meter" && m.paused === true,
				"paused meter",
			);
			const pausedSince = paused.pausedSince as number;
			await sleep(50);
			const alarmRunAt = Date.now();
			await fireAlarm(nodeId);

			const row = await waitFor(
				async () => {
					const rows = await sessionRows(nodeId);
					return rows[0]?.ended_at !== null && rows[0]?.ended_at !== undefined ? rows[0] : null;
				},
				4000,
				"ended session",
			);
			expect(row.end_reason).toBe("node_offline");
			expect(row.ended_at).toBe(pausedSince);
			expect(row.ended_at!).toBeLessThan(alarmRunAt);
			expect(row.paused_ms).toBe(0);
			assertStoredBilling(row);
		} finally {
			closeSocket(dev.ws);
			closeSocket(node.ws);
		}
	});

	test("developer leaving while paused ends billing at the node drop time", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);
		try {
			await waitForMessage(dev.messages, (m) => m.type === "session", "session message");
			closeSocket(node.ws);
			const paused = await waitForMessage(
				dev.messages,
				(m) => m.type === "meter" && m.paused === true,
				"paused meter",
			);
			const pausedSince = paused.pausedSince as number;
			await sleep(50);
			const leaveAt = Date.now();
			closeSocket(dev.ws);

			const row = await waitFor(
				async () => {
					const rows = await sessionRows(nodeId);
					return rows[0]?.ended_at !== null && rows[0]?.ended_at !== undefined ? rows[0] : null;
				},
				4000,
				"ended session",
			);
			expect(row.end_reason).toBe("developer_left");
			expect(row.ended_at).toBe(pausedSince);
			expect(row.ended_at!).toBeLessThan(leaveAt);
			expect(row.paused_ms).toBe(0);
			assertStoredBilling(row);
		} finally {
			closeSocket(dev.ws);
			closeSocket(node.ws);
		}
	});

	test("host_stopped ends the session at the host stop time and records billing", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);
		try {
			await waitForMessage(dev.messages, (m) => m.type === "session", "session message");
			await sleep(25);
			const before = Date.now();
			node.ws.send(JSON.stringify({ type: "bye" }));
			const row = await waitFor(
				async () => {
					const rows = await sessionRows(nodeId);
					return rows[0]?.ended_at !== null && rows[0]?.ended_at !== undefined ? rows[0] : null;
				},
				4000,
				"ended session",
			);
			const after = Date.now();
			expect(row.end_reason).toBe("host_stopped");
			expect(row.ended_at!).toBeGreaterThanOrEqual(before);
			expect(row.ended_at!).toBeLessThanOrEqual(after);
			expect(row.paused_ms).toBe(0);
			expect(row.billable_ms).toBeGreaterThan(0);
			assertStoredBilling(row);
		} finally {
			closeSocket(dev.ws);
			closeSocket(node.ws);
		}
	});

	test("accumulates paused time across repeated node outages", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);
		let nodeWs = node.ws;
		try {
			await waitForMessage(dev.messages, (m) => m.type === "session", "session message");
			closeSocket(nodeWs);
			const firstPaused = await waitForMessage(
				dev.messages,
				(m) => m.type === "meter" && m.paused === true,
				"first paused meter",
			);
			expect(firstPaused.pausedMs).toBe(0);
			await sleep(40);
			const firstReconnect = await connect(`/relay/node?nodeId=${nodeId}`, bearer(host.token));
			if (!firstReconnect.socket) throw new Error("first reconnect refused");
			nodeWs = firstReconnect.socket.ws;
			nodeWs.send(JSON.stringify({ type: "hello", deviceModel: "iPhone 16", iosVersion: "18.2" }));
			const firstResumed = await waitForMessage(
				dev.messages,
				(m) => m.type === "meter" && m.paused === false,
				"first resumed meter",
			);
			const firstPausedMs = firstResumed.pausedMs as number;
			expect(firstPausedMs).toBeGreaterThanOrEqual(20);

			closeSocket(nodeWs);
			const secondPaused = await waitFor(
				() =>
					dev.messages
						.map(parseMessage)
						.find(
							(m) =>
								m.type === "meter" &&
								m.paused === true &&
								typeof m.pausedMs === "number" &&
								m.pausedMs > 0,
						) ?? null,
				4000,
				"second paused meter",
			);
			expect(secondPaused.pausedMs).toBe(firstPausedMs);
			await sleep(40);
			const secondReconnect = await connect(`/relay/node?nodeId=${nodeId}`, bearer(host.token));
			if (!secondReconnect.socket) throw new Error("second reconnect refused");
			nodeWs = secondReconnect.socket.ws;
			nodeWs.send(JSON.stringify({ type: "hello", deviceModel: "iPhone 16", iosVersion: "18.2" }));
			const secondResumed = await waitFor(
				() =>
					dev.messages
						.map(parseMessage)
						.find(
							(m) =>
								m.type === "meter" &&
								m.paused === false &&
								typeof m.pausedMs === "number" &&
								m.pausedMs > firstPausedMs,
						) ?? null,
				4000,
				"second resumed meter",
			);
			const secondPausedMs = secondResumed.pausedMs as number;
			expect(secondPausedMs).toBeGreaterThan(firstPausedMs);

			await sleep(20);
			closeSocket(dev.ws);
			const row = await waitFor(
				async () => {
					const rows = await sessionRows(nodeId);
					return rows[0]?.ended_at !== null && rows[0]?.ended_at !== undefined ? rows[0] : null;
				},
				4000,
				"ended session",
			);
			expect(row.paused_ms).toBe(secondPausedMs);
			assertStoredBilling(row);
		} finally {
			closeSocket(dev.ws);
			closeSocket(nodeWs);
		}
	});
});

describe("session metering - summaries", () => {
	test("host node history includes billing fields and does not expose developer identity", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = await insertNodeRow(host.account.id, { name: "Host Phone", model: "iPhone 16 Pro" });
		const base = Date.now() - 1_000_000;
		const finished = await insertSession({
			nodeId,
			developerId: developer.account.id,
			startedAt: base + 1000,
			endedAt: base + 73_000,
			endReason: "developer_left",
			priceMicroPerHour: 500_000,
			billableMs: 72_000,
			costMicro: 10_000,
			hostShareMicro: 4_000,
			platformShareMicro: 6_000,
		});
		const ongoing = await insertSession({
			nodeId,
			developerId: developer.account.id,
			startedAt: base + 2000,
			priceMicroPerHour: 500_000,
		});

		const response = await api(`/api/my/nodes/${nodeId}/sessions`, { headers: bearer(host.token) });
		expect(response.status).toBe(200);
		const body = (await response.json()) as HostSessionsResponse;
		expect(body).toEqual({
			sessions: [
				{
					id: ongoing,
					startedAt: base + 2000,
					endedAt: null,
					durationMs: null,
					endReason: null,
					billableMs: null,
					costCredits: null,
					hostShareCredits: null,
				},
				{
					id: finished,
					startedAt: base + 1000,
					endedAt: base + 73_000,
					durationMs: 72_000,
					endReason: "developer_left",
					billableMs: 72_000,
					costCredits: 0.01,
					hostShareCredits: 0.004,
				},
			],
			nextBefore: null,
		});
		expect(Object.keys(body.sessions[1]!).sort()).toEqual([
			"billableMs",
			"costCredits",
			"durationMs",
			"endReason",
			"endedAt",
			"hostShareCredits",
			"id",
			"startedAt",
		]);
		const raw = JSON.stringify(body);
		expect(raw).not.toContain(developer.account.id);
		expect(raw).not.toContain(developer.account.email);
	});

	test("GET /api/my/sessions pages developer sessions newest first without host identity", async () => {
		const host = await signup();
		const developer = await signup();
		const otherDeveloper = await signup();
		const nodeNamed = await insertNodeRow(host.account.id, { name: "Alpha", model: "iPhone 16 Pro" });
		const nodeFallback = await insertNodeRow(host.account.id, { name: "", model: "iPhone 16 Pro" });
		const base = Date.now() - 2_000_000;
		const s1 = await insertSession({
			nodeId: nodeNamed,
			developerId: developer.account.id,
			startedAt: base + 1000,
			endedAt: base + 73_000,
			endReason: "developer_left",
			priceMicroPerHour: 500_000,
			billableMs: 72_000,
			costMicro: 10_000,
			hostShareMicro: 4_000,
			platformShareMicro: 6_000,
		});
		const s2 = await insertSession({
			nodeId: nodeFallback,
			developerId: developer.account.id,
			startedAt: base + 2000,
			priceMicroPerHour: 500_000,
		});
		const s3 = await insertSession({
			nodeId: nodeNamed,
			developerId: developer.account.id,
			startedAt: base + 3000,
			endedAt: base + 39_000,
			endReason: "node_offline",
			priceMicroPerHour: 500_000,
			billableMs: 36_000,
			costMicro: 5_000,
			hostShareMicro: 2_000,
			platformShareMicro: 3_000,
		});
		await insertSession({
			nodeId: nodeNamed,
			developerId: otherDeveloper.account.id,
			startedAt: base + 4000,
			endedAt: base + 5000,
			endReason: "developer_left",
			priceMicroPerHour: 500_000,
			billableMs: 1000,
			costMicro: 138,
			hostShareMicro: 55,
			platformShareMicro: 83,
		});

		expect((await api("/api/my/sessions")).status).toBe(401);

		const page1Response = await api("/api/my/sessions?limit=2", { headers: bearer(developer.token) });
		expect(page1Response.status).toBe(200);
		const page1 = (await page1Response.json()) as DeveloperSessionsResponse;
		expect(page1).toEqual({
			sessions: [
				{
					id: s3,
					nodeId: nodeNamed,
					nodeName: "Alpha",
					startedAt: base + 3000,
					endedAt: base + 39_000,
					billableMs: 36_000,
					pricePerHour: 0.5,
					costCredits: 0.005,
					endReason: "node_offline",
				},
				{
					id: s2,
					nodeId: nodeFallback,
					nodeName: "iPhone 16 Pro",
					startedAt: base + 2000,
					endedAt: null,
					billableMs: null,
					pricePerHour: 0.5,
					costCredits: null,
					endReason: null,
				},
			],
			nextBefore: base + 2000,
		});
		expect(Object.keys(page1.sessions[0]!).sort()).toEqual([
			"billableMs",
			"costCredits",
			"endReason",
			"endedAt",
			"id",
			"nodeId",
			"nodeName",
			"pricePerHour",
			"startedAt",
		]);

		const page2 = (await (
			await api(`/api/my/sessions?before=${base + 2000}&limit=2`, { headers: bearer(developer.token) })
		).json()) as DeveloperSessionsResponse;
		expect(page2).toEqual({
			sessions: [
				{
					id: s1,
					nodeId: nodeNamed,
					nodeName: "Alpha",
					startedAt: base + 1000,
					endedAt: base + 73_000,
					billableMs: 72_000,
					pricePerHour: 0.5,
					costCredits: 0.01,
					endReason: "developer_left",
				},
			],
			nextBefore: null,
		});

		const raw = JSON.stringify(page1) + JSON.stringify(page2);
		expect(raw).not.toContain(host.account.id);
		expect(raw).not.toContain(host.account.email);
	});

	test("GET /api/my/sessions validates paging parameters like node history", async () => {
		const account = await signup();
		const invalid = [
			"limit=0",
			"limit=51",
			"limit=abc",
			"limit=1.5",
			"limit=-1",
			"limit=",
			"before=abc",
			"before=-1",
			"before=1.5",
			"before=",
			"before=999999999999999999999",
		];
		for (const query of invalid) {
			const response = await api(`/api/my/sessions?${query}`, { headers: bearer(account.token) });
			expect(response.status).toBe(400);
		}
		for (const query of ["limit=1", "limit=50", "before=0"]) {
			const response = await api(`/api/my/sessions?${query}`, { headers: bearer(account.token) });
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ sessions: [], nextBefore: null });
		}
	});

	test("GET /api/my/usage totals ended developer and host sessions by UTC month without identity leaks", async () => {
		const host = await signup();
		const developer = await signup();
		const otherHost = await signup();
		const otherDeveloper = await signup();
		const hostNode = await insertNodeRow(host.account.id, { name: "Usage Host Node" });
		const otherHostNode = await insertNodeRow(otherHost.account.id, { name: "Other Node" });
		const now = Date.now();
		const current = new Date(now);
		const monthStart = Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), 1);

		await insertSession({
			nodeId: hostNode,
			developerId: developer.account.id,
			startedAt: now - 72_000,
			endedAt: now,
			endReason: "developer_left",
			priceMicroPerHour: 500_000,
			billableMs: 72_000,
			costMicro: 10_000,
			hostShareMicro: 4_000,
			platformShareMicro: 6_000,
		});
		await insertSession({
			nodeId: hostNode,
			developerId: developer.account.id,
			startedAt: monthStart - 1 - 36_000,
			endedAt: monthStart - 1,
			endReason: "node_offline",
			priceMicroPerHour: 500_000,
			billableMs: 36_000,
			costMicro: 5_000,
			hostShareMicro: 2_000,
			platformShareMicro: 3_000,
		});
		await insertSession({
			nodeId: hostNode,
			developerId: developer.account.id,
			startedAt: now - 1000,
			priceMicroPerHour: 500_000,
		});
		await insertSession({
			nodeId: hostNode,
			developerId: developer.account.id,
			startedAt: now - 2000,
			endedAt: now,
			endReason: "developer_left",
		});
		await insertSession({
			nodeId: otherHostNode,
			developerId: otherDeveloper.account.id,
			startedAt: now - 100_000,
			endedAt: now,
			endReason: "developer_left",
			priceMicroPerHour: 500_000,
			billableMs: 100_000,
			costMicro: 20_000,
			hostShareMicro: 8_000,
			platformShareMicro: 12_000,
		});

		expect((await api("/api/my/usage")).status).toBe(401);

		const developerResponse = await api("/api/my/usage", { headers: bearer(developer.token) });
		expect(developerResponse.status).toBe(200);
		const developerUsage = (await developerResponse.json()) as UsageResponse;
		expect(developerUsage).toEqual({
			developer: {
				month: { sessions: 1, billableMs: 72_000, costCredits: 0.01 },
				allTime: { sessions: 2, billableMs: 108_000, costCredits: 0.015 },
			},
			host: {
				month: { sessions: 0, billableMs: 0, earningsCredits: 0 },
				allTime: { sessions: 0, billableMs: 0, earningsCredits: 0 },
			},
		});

		const hostResponse = await api("/api/my/usage", { headers: bearer(host.token) });
		expect(hostResponse.status).toBe(200);
		const hostUsage = (await hostResponse.json()) as UsageResponse;
		expect(hostUsage).toEqual({
			developer: {
				month: { sessions: 0, billableMs: 0, costCredits: 0 },
				allTime: { sessions: 0, billableMs: 0, costCredits: 0 },
			},
			host: {
				month: { sessions: 1, billableMs: 72_000, earningsCredits: 0.004 },
				allTime: { sessions: 2, billableMs: 108_000, earningsCredits: 0.006 },
			},
		});

		const developerRaw = JSON.stringify(developerUsage);
		expect(developerRaw).not.toContain(host.account.id);
		expect(developerRaw).not.toContain(host.account.email);
		expect(developerRaw).not.toContain(otherHost.account.id);
		expect(developerRaw).not.toContain(otherDeveloper.account.id);

		const hostRaw = JSON.stringify(hostUsage);
		expect(hostRaw).not.toContain(developer.account.id);
		expect(hostRaw).not.toContain(developer.account.email);
		expect(hostRaw).not.toContain(otherHost.account.id);
		expect(hostRaw).not.toContain(otherDeveloper.account.id);
	});
});
