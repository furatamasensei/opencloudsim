import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import {
	acceptDev,
	api,
	bearer,
	connect,
	connectDev,
	fundAccount,
	jsonHeaders,
	nodeRow,
	parseMessage,
	signup,
	startNode,
	waitFor,
	waitForNodeStatus,
	withTimeout,
} from "./helpers";

function newId(): string {
	return crypto.randomUUID();
}

async function alarmScheduled(nodeId: string): Promise<boolean> {
	const stub = env.NODE_RELAY.getByName(nodeId);
	return runInDurableObject(stub, async (_instance, state) => (await state.storage.getAlarm()) !== null);
}

async function fireAlarm(nodeId: string): Promise<void> {
	const stub = env.NODE_RELAY.getByName(nodeId);
	await waitFor(() => alarmScheduled(nodeId), 4000, "alarm scheduled");
	const ran = await runDurableObjectAlarm(stub);
	expect(ran).toBe(true);
}

async function sessionRows(nodeId: string) {
	const result = await env.DB.prepare("SELECT * FROM node_sessions WHERE node_id = ? ORDER BY started_at")
		.bind(nodeId)
		.all<{
			id: string;
			node_id: string;
			developer_id: string;
			started_at: number;
			ended_at: number | null;
			end_reason: string | null;
		}>();
	return result.results;
}

describe("node relay - node side", () => {
	test("rejects missing/invalid node auth and a node id owned by another account", async () => {
		const host = await signup();
		const other = await signup();
		const nodeId = newId();

		const missing = await connect(`/relay/node?nodeId=${nodeId}`);
		expect(missing.response.status).toBe(401);
		expect(missing.socket).toBeNull();

		const invalid = await connect(`/relay/node?nodeId=${nodeId}`, bearer("bad-token"));
		expect(invalid.response.status).toBe(401);

		const node = await startNode(host.token, nodeId);
		const hijack = await connect(`/relay/node?nodeId=${nodeId}`, bearer(other.token));
		expect(hijack.response.status).toBe(403);
		expect(hijack.socket).toBeNull();
		node.ws.close();
	});

	test("hello registers the node online-free, heartbeat updates last_seen, node APIs list it", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId, { deviceModel: "iPhone 16 Pro", iosVersion: "18.2" });

		const row = await nodeRow(nodeId);
		expect(row).toMatchObject({
			id: nodeId,
			owner_id: host.account.id,
			device_model: "iPhone 16 Pro",
			ios_version: "18.2",
			status: "online-free",
		});
		expect(row!.last_seen_at).toBeGreaterThan(0);

		const byId = await api(`/api/nodes/${nodeId}`, { headers: bearer(developer.token) });
		expect(byId.status).toBe(200);
		expect(await byId.json()).toEqual({
			id: nodeId,
			status: "online-free",
			deviceModel: "iPhone 16 Pro",
			iosVersion: "18.2",
		});

		const mine = await api("/api/my/nodes", { headers: bearer(host.token) });
		expect(mine.status).toBe(200);
		const list = (await mine.json()) as Array<Record<string, unknown>>;
		expect(list.find((n) => n.id === nodeId)).toMatchObject({
			id: nodeId,
			status: "free",
			deviceModel: "iPhone 16 Pro",
			iosVersion: "18.2",
			lastSeenAt: expect.any(Number),
		});

		expect((await api(`/api/nodes/${newId()}`, { headers: bearer(developer.token) })).status).toBe(404);
		expect((await api(`/api/nodes/${nodeId}`)).status).toBe(401);
		expect((await api("/api/my/nodes")).status).toBe(401);

		const before = row!.last_seen_at;
		await new Promise((resolve) => setTimeout(resolve, 5));
		node.ws.send(JSON.stringify({ type: "heartbeat" }));
		await waitFor(async () => (await nodeRow(nodeId))!.last_seen_at > before, 4000, "heartbeat");
		node.ws.close();
	});

	test("node socket close marks the node offline after the 10s alarm; reconnecting cancels it", async () => {
		const host = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		node.ws.close();
		await fireAlarm(nodeId);
		expect((await nodeRow(nodeId))?.status).toBe("offline");

		// Reconnect before the alarm fires keeps the node online.
		const host2 = await signup();
		const nodeId2 = newId();
		const node2 = await startNode(host2.token, nodeId2);
		node2.ws.close();
		await waitFor(() => alarmScheduled(nodeId2), 4000, "offline alarm scheduled");
		const reconnected = await startNode(host2.token, nodeId2, { deviceModel: "iPhone 15", iosVersion: "18.0" });
		await waitFor(
			async () => (await nodeRow(nodeId2))?.device_model === "iPhone 15",
			4000,
			"reconnected hello applied",
		);
		expect(await alarmScheduled(nodeId2)).toBe(false);
		expect((await nodeRow(nodeId2))?.status).toBe("online-free");
		const stub = env.NODE_RELAY.getByName(nodeId2);
		expect(await runDurableObjectAlarm(stub)).toBe(false);
		reconnected.ws.close();
	});

	test("drops malformed and oversized node messages", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);

		node.ws.send(JSON.stringify({ type: "notice", message: "x".repeat(2 * 1024 * 1024) }));
		node.ws.send(new Uint8Array(2 * 1024 * 1024 + 1));
		node.ws.send("{not json");
		node.ws.send(JSON.stringify({ type: "unknown-type", value: 1 }));
		node.ws.send(JSON.stringify({ type: "notice", message: "small" }));

		await waitFor(() => dev.messages.some((m) => parseMessage(m).message === "small"), 4000, "small notice");
		expect(dev.messages.map(parseMessage).filter((m) => m.type !== "session")).toHaveLength(1);
		expect(dev.binary).toHaveLength(0);
		await waitFor(
			() => node.messages.some((m) => parseMessage(m).type === "renter" && parseMessage(m).connected === true),
			4000,
			"renter connected event",
		);
		node.ws.close();
		dev.ws.close();
	});
});

describe("node relay - developer side", () => {
	test("requires the session cookie and rejects unauthorized developers with 4401", async () => {
		const host = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);

		const anonymous = await connect(`/relay/dev/${nodeId}`);
		expect(anonymous.socket).not.toBeNull();
		expect((await withTimeout(anonymous.socket!.closed(), 4000, "anon close")).code).toBe(4401);

		const badCookie = await connect(`/relay/dev/${nodeId}`, { Cookie: "ocs_session=bad" });
		expect(badCookie.socket).not.toBeNull();
		expect((await withTimeout(badCookie.socket!.closed(), 4000, "bad cookie close")).code).toBe(4401);

		const developer = await signup();
		await fundAccount(developer.account.id, 10_000_000);
		const accepted = await connectDev(developer.cookie, nodeId);
		expect(accepted.socket).not.toBeNull();
		expect((await nodeRow(nodeId))?.status).toBe("online-busy");
		accepted.socket!.ws.close();
		node.ws.close();
	});

	test("accepts a developer when free, opens a session row and notifies the node", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);

		expect((await nodeRow(nodeId))?.status).toBe("online-busy");
		const rows = await sessionRows(nodeId);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			node_id: nodeId,
			developer_id: developer.account.id,
			ended_at: null,
			end_reason: null,
		});
		expect(rows[0]!.started_at).toBeGreaterThan(0);

		await waitFor(
			() => node.messages.some((m) => parseMessage(m).type === "renter" && parseMessage(m).connected === true),
			4000,
			"renter connected event",
		);

		const second = await signup();
		const busy = await connectDev(second.cookie, nodeId);
		expect(busy.socket).not.toBeNull();
		expect((await withTimeout(busy.socket!.closed(), 4000, "busy close")).code).toBe(4409);

		dev.ws.close();
		node.ws.close();
	});

	test("refuses an offline node with 4404", async () => {
		const developer = await signup();
		const result = await connectDev(developer.cookie, newId());
		expect(result.socket).not.toBeNull();
		expect((await withTimeout(result.socket!.closed(), 4000, "offline close")).code).toBe(4404);
	});

	test("refuses a developer on an unlisted node with 4410 before creating a session", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const unlist = await api(`/api/my/nodes/${nodeId}`, {
			method: "PATCH",
			headers: { ...bearer(host.token), ...jsonHeaders() },
			body: JSON.stringify({ listed: false }),
		});
		expect(unlist.status).toBe(200);

		const result = await connectDev(developer.cookie, nodeId);
		expect(result.socket).not.toBeNull();
		expect(await withTimeout(result.socket!.closed(), 4000, "unlisted close")).toEqual({
			code: 4410,
			reason: "unlisted",
		});
		expect(await sessionRows(nodeId)).toHaveLength(0);
		expect((await nodeRow(nodeId))?.status).toBe("online-free");
		node.ws.close();
	});

	test("unlisting keeps a running session working and refuses new developers with 4410", async () => {
		const host = await signup();
		const developer = await signup();
		const other = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);

		const unlist = await api(`/api/my/nodes/${nodeId}`, {
			method: "PATCH",
			headers: { ...bearer(host.token), ...jsonHeaders() },
			body: JSON.stringify({ listed: false }),
		});
		expect(unlist.status).toBe(200);

		dev.ws.send(JSON.stringify({ type: "ping", t: 1 }));
		await waitFor(
			() => dev.messages.some((m) => parseMessage(m).type === "pong" && parseMessage(m).t === 1),
			4000,
			"running session ping",
		);
		const before = await sessionRows(nodeId);
		expect(before).toHaveLength(1);
		expect(before[0]!.ended_at).toBeNull();
		expect(before[0]!.end_reason).toBeNull();

		const second = await connectDev(other.cookie, nodeId);
		expect(second.socket).not.toBeNull();
		expect(await withTimeout(second.socket!.closed(), 4000, "unlisted close")).toEqual({
			code: 4410,
			reason: "unlisted",
		});

		dev.ws.send(JSON.stringify({ type: "ping", t: 2 }));
		await waitFor(
			() => dev.messages.some((m) => parseMessage(m).type === "pong" && parseMessage(m).t === 2),
			4000,
			"running session still active",
		);
		expect(await sessionRows(nodeId)).toHaveLength(1);
		dev.ws.close();
		node.ws.close();
	});

	test("validates input before forwarding, forwards binary unchanged, and answers ping with pong", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);

		dev.ws.send(
			JSON.stringify({
				type: "input",
				event: { type: "touch", action: "tap", x: 0.25, y: 0.5 },
				cid: "c1",
			}),
		);
		const valid = await waitFor(
			() => node.messages.map(parseMessage).find((m) => m.type === "input" && m.cid === "c1"),
			4000,
			"valid input",
		);
		expect(valid).toEqual({
			type: "input",
			event: { type: "touch", action: "tap", x: 0.25, y: 0.5 },
			cid: "c1",
		});

		dev.ws.send(
			JSON.stringify({
				type: "input",
				event: { type: "touch", action: "tap", x: 9, y: 0.5 },
				cid: "bad",
			}),
		);
		dev.ws.send(JSON.stringify({ type: "input", event: { type: "key", key: "home" }, cid: "bad2" }));
		dev.ws.send(JSON.stringify({ type: "video-fps", fps: 30 }));
		dev.ws.send(JSON.stringify({ type: "ping", t: 12345 }));

		const fps = await waitFor(
			() => node.messages.map(parseMessage).find((m) => m.type === "video-fps"),
			4000,
			"video fps",
		);
		expect(fps).toEqual({ type: "video-fps", fps: 30 });
		const pong = await waitFor(
			() => dev.messages.map(parseMessage).find((m) => m.type === "pong"),
			4000,
			"pong",
		);
		expect(pong).toEqual({ type: "pong", t: 12345 });
		expect(node.messages.map(parseMessage).some((m) => m.type === "input" && m.cid === "bad")).toBe(false);
		expect(node.messages.map(parseMessage).some((m) => m.type === "input" && m.cid === "bad2")).toBe(false);

		const bytes = new Uint8Array([1, 2, 3, 255]);
		node.ws.send(bytes);
		await waitFor(() => dev.binary.length > 0, 4000, "binary forwarded");
		expect(Array.from(new Uint8Array(dev.binary[0]!))).toEqual(Array.from(bytes));

		node.ws.send(JSON.stringify({ type: "frame", mime: "image/jpeg", data: "abc", width: 1, height: 1 }));
		await waitFor(
			() => dev.messages.some((m) => parseMessage(m).type === "frame"),
			4000,
			"text message forwarded",
		);
		expect(parseMessage(dev.messages.find((m) => parseMessage(m).type === "frame")!)).toEqual({
			type: "frame",
			mime: "image/jpeg",
			data: "abc",
			width: 1,
			height: 1,
		});

		node.ws.close();
		dev.ws.close();
	});

	test("developer stop frees the node at once", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);
		dev.ws.close(1000, "stop");

		await waitFor(async () => (await nodeRow(nodeId))?.status === "online-free", 4000, "node freed");
		const rows = await sessionRows(nodeId);
		expect(rows[0]!.end_reason).toBe("developer_left");
		expect(rows[0]!.ended_at).not.toBeNull();
		node.ws.close();
	});

	test("developer close ends the session with ended_at and frees the node after the 30s alarm", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);
		dev.ws.close();

		await waitFor(async () => {
			const rows = await sessionRows(nodeId);
			return rows.length === 1 && rows[0]!.ended_at !== null;
		}, 4000, "session ended_at");
		const rows = await sessionRows(nodeId);
		expect(rows[0]!.end_reason).toBe("developer_left");
		expect(rows[0]!.ended_at!).toBeGreaterThanOrEqual(rows[0]!.started_at);
		expect((await nodeRow(nodeId))?.status).toBe("online-busy");
		await waitFor(
			() => node.messages.some((m) => parseMessage(m).type === "renter" && parseMessage(m).connected === false),
			4000,
			"renter disconnected",
		);

		await fireAlarm(nodeId);
		expect((await nodeRow(nodeId))?.status).toBe("online-free");
		node.ws.close();
	});

	test("node offline notifies the developer and ends the session as node_offline", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);
		node.ws.close();
		await fireAlarm(nodeId);

		await waitFor(
			() => dev.messages.some((m) => parseMessage(m).type === "node-offline"),
			4000,
			"node-offline message",
		);
		await withTimeout(dev.closed(), 4000, "developer socket closed");
		expect((await nodeRow(nodeId))?.status).toBe("offline");
		const rows = await sessionRows(nodeId);
		expect(rows).toHaveLength(1);
		expect(rows[0]!.end_reason).toBe("node_offline");
		expect(rows[0]!.ended_at).not.toBeNull();
	});

	test("host stop: node bye ends the session as host_stopped, tells the developer and marks the node offline", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);
		const started = (await sessionRows(nodeId))[0]!.started_at;

		node.ws.send(JSON.stringify({ type: "bye" }));
		await waitFor(
			() => dev.messages.some((m) => parseMessage(m).type === "node-offline"),
			4000,
			"node-offline after bye",
		);
		await waitForNodeStatus(nodeId, "offline");
		const rows = await sessionRows(nodeId);
		expect(rows).toHaveLength(1);
		expect(rows[0]!.end_reason).toBe("host_stopped");
		expect(rows[0]!.ended_at!).toBeGreaterThanOrEqual(started);
		await withTimeout(dev.closed(), 4000, "developer closed after bye");
		await withTimeout(node.closed(), 4000, "node closed after bye");

		const stub = env.NODE_RELAY.getByName(nodeId);
		expect(await runDurableObjectAlarm(stub)).toBe(false);
	});
});
