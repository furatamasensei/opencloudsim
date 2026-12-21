import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, test } from "vitest";
import { setGitHubFetch } from "../src/github";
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
	setGitHubIdentity,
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

function githubBuildMock(repoFullName: string, installationId: number, token: string): GitHubCall[] {
	const repoName = repoFullName.split("/")[1]!;
	return mockGitHubFetch((call) => {
		if (
			call.url === "https://api.github.com/user/installations?per_page=100&page=1" &&
			call.method === "GET"
		) {
			return jsonResponse({ total_count: 1, installations: [{ id: installationId }] });
		}
		if (
			call.url ===
				`https://api.github.com/user/installations/${installationId}/repositories?per_page=100&page=1` &&
			call.method === "GET"
		) {
			return jsonResponse({
				total_count: 1,
				repositories: [{ full_name: repoFullName, private: true, default_branch: "main" }],
			});
		}
		if (
			call.url === `https://api.github.com/app/installations/${installationId}/access_tokens` &&
			call.method === "POST"
		) {
			const parsed = JSON.parse(call.body) as { repositories?: unknown };
			if (!Array.isArray(parsed.repositories) || parsed.repositories.length !== 1) {
				throw new Error("token not scoped to one repo");
			}
			if (parsed.repositories[0] !== repoName) throw new Error("token repo mismatch");
			return jsonResponse(
				{ token, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
				201,
			);
		}
		throw new Error(`unexpected GitHub fetch: ${call.method} ${call.url}`);
	});
}

function sessionIdFrom(messages: string[]): string {
	for (const raw of messages) {
		const message = parseMessage(raw);
		if (message.type === "session" && typeof message.sessionId === "string") {
			return message.sessionId;
		}
	}
	throw new Error("missing session message");
}

async function pingBarrier(dev: { ws: WebSocket; messages: string[] }, t: number): Promise<void> {
	dev.ws.send(JSON.stringify({ type: "ping", t }));
	await waitFor(
		() =>
			dev.messages.some((raw) => {
				const message = parseMessage(raw);
				return message.type === "pong" && message.t === t;
			}),
		4000,
		`ping ${t}`,
	);
}

async function startBuildSession(options: { githubToken?: string; repo?: string; installationId?: number } = {}) {
	const host = await signup();
	const developer = await signup();
	if (options.githubToken) {
		await setGitHubIdentity(developer.account.id, options.githubToken, { login: "octo-build" });
	}
	const nodeId = newId();
	const node = await startNode(host.token, nodeId);
	const dev = await acceptDev(developer.cookie, nodeId);
	await waitFor(
		() => dev.messages.some((raw) => parseMessage(raw).type === "session"),
		4000,
		"session message",
	);
	return {
		host,
		developer,
		nodeId,
		node,
		dev,
		sessionId: sessionIdFrom(dev.messages),
	};
}

describe("node relay - builds and uploads", () => {
	afterEach(() => {
		setGitHubFetch(null);
	});

	test("build-schemes mints a one-repo installation token and forwards it only to the node", async () => {
		const { node, dev, sessionId } = await startBuildSession({
			githubToken: "user-token-schemes",
			repo: "acme/ios-app",
			installationId: 31,
		});
		const calls = githubBuildMock("acme/ios-app", 31, "ghs-schemes-secret");
		dev.ws.send(
			JSON.stringify({
				type: "build-schemes",
				source: { kind: "github", repo: "acme/ios-app", branch: "main" },
			}),
		);
		const forwarded = await waitFor(
			() => node.messages.map(parseMessage).find((m) => m.type === "build-schemes"),
			4000,
			"build-schemes forwarded",
		);
		expect(forwarded).toMatchObject({
			type: "build-schemes",
			sessionId,
			source: {
				kind: "git",
				url: "https://github.com/acme/ios-app.git",
				branch: "main",
				token: "ghs-schemes-secret",
			},
		});
		expect(typeof forwarded.requestId).toBe("string");
		const requestId = forwarded.requestId as string;
		expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
			"GET https://api.github.com/user/installations?per_page=100&page=1",
			"GET https://api.github.com/user/installations/31/repositories?per_page=100&page=1",
			"POST https://api.github.com/app/installations/31/access_tokens",
		]);
		for (const call of calls) expect(call.headers.get("User-Agent")).toBeTruthy();
		expect(calls[0]!.headers.get("Authorization")).toBe("Bearer user-token-schemes");
		expect(calls[2]!.headers.get("Authorization")?.startsWith("Bearer ")).toBe(true);
		expect(JSON.parse(calls[2]!.body)).toEqual({
			repositories: ["ios-app"],
			permissions: { contents: "read" },
		});

		node.ws.send(
			JSON.stringify({
				type: "build-schemes-result",
				requestId,
				schemes: ["App", "AppTests"],
				token: "ghs-schemes-secret",
			}),
		);
		const result = await waitFor(
			() => dev.messages.map(parseMessage).find((m) => m.type === "build-schemes-result"),
			4000,
			"schemes result",
		);
		expect(result).toEqual({
			type: "build-schemes-result",
			requestId,
			schemes: ["App", "AppTests"],
		});
		expect(dev.messages.join("")).not.toContain("ghs-schemes-secret");
		expect(node.messages.join("")).toContain("ghs-schemes-secret");
		node.ws.send(
			JSON.stringify({
				type: "build-schemes-result",
				requestId: "schemes-error",
				error: "could not list schemes",
			}),
		);
		const errorResult = await waitFor(
			() =>
				dev.messages
					.map(parseMessage)
					.find((m) => m.type === "build-schemes-result" && m.requestId === "schemes-error"),
			4000,
			"schemes error result",
		);
		expect(errorResult).toEqual({
			type: "build-schemes-result",
			requestId: "schemes-error",
			schemes: [],
			error: "could not list schemes",
		});
		expect(dev.messages.join("")).not.toContain("ghs-schemes-secret");
		const builds = await env.DB.prepare("SELECT COUNT(*) AS count FROM builds WHERE session_id = ?")
			.bind(sessionId)
			.first<{ count: number }>();
		expect(builds?.count).toBe(0);
		dev.ws.close();
		node.ws.close();
	});

	test("build-start forwards the repo token only to the node, persists safe source and events", async () => {
		const { developer, node, dev, sessionId } = await startBuildSession({
			githubToken: "user-token-start",
			repo: "acme/ios-app",
			installationId: 44,
		});
		const calls = githubBuildMock("acme/ios-app", 44, "ghs-start-secret");
		dev.ws.send(
			JSON.stringify({
				type: "build-start",
				source: { kind: "github", repo: "acme/ios-app", branch: "main" },
				scheme: "App",
			}),
		);
		const accepted = await waitFor(
			() => dev.messages.map(parseMessage).find((m) => m.type === "build-accepted"),
			4000,
			"build accepted",
		);
		expect(typeof accepted.buildId).toBe("string");
		const buildId = accepted.buildId as string;
		const forwarded = await waitFor(
			() => node.messages.map(parseMessage).find((m) => m.type === "build-start"),
			4000,
			"build-start forwarded",
		);
		expect(forwarded).toEqual({
			type: "build-start",
			buildId,
			sessionId,
			source: {
				kind: "git",
				url: "https://github.com/acme/ios-app.git",
				branch: "main",
				token: "ghs-start-secret",
			},
			scheme: "App",
		});
		expect(calls).toHaveLength(3);
		const row = await env.DB.prepare("SELECT * FROM builds WHERE id = ?")
			.bind(buildId)
			.first<Record<string, unknown>>();
		expect(row).toMatchObject({
			id: buildId,
			session_id: sessionId,
			account_id: developer.account.id,
			source_kind: "github",
			source: "acme/ios-app",
			branch: "main",
			scheme: "App",
			status: "queued",
			compiled: 0,
			error_count: 0,
		});
		expect(JSON.stringify(row)).not.toContain("ghs-start-secret");
		expect(dev.messages.join("")).not.toContain("ghs-start-secret");

		const errors = [{ file: "App.swift", line: 2, column: 3, message: "cannot find" }];
		node.ws.send(
			JSON.stringify({
				type: "build-event",
				buildId,
				status: "building",
				compiled: 3,
				log: ["Planning build", "Compiling App.swift"],
				errors,
				token: "ghs-start-secret",
			}),
		);
		const event = await waitFor(
			() =>
				dev.messages
					.map(parseMessage)
					.find((m) => m.type === "build-event" && m.status === "building"),
			4000,
			"building event",
		);
		expect(event).toEqual({
			type: "build-event",
			buildId,
			status: "building",
			compiled: 3,
			log: ["Planning build", "Compiling App.swift"],
			errors,
		});
		const updated = await env.DB.prepare(
			"SELECT status, compiled, error_count, errors_json FROM builds WHERE id = ?",
		)
			.bind(buildId)
			.first<{
				status: string;
				compiled: number;
				error_count: number;
				errors_json: string | null;
			}>();
		expect(updated).toEqual({
			status: "building",
			compiled: 3,
			error_count: 1,
			errors_json: JSON.stringify(errors),
		});
		const logRows = await env.DB.prepare(
			"SELECT seq, text FROM build_logs WHERE build_id = ? ORDER BY seq ASC",
		)
			.bind(buildId)
			.all<{ seq: number; text: string }>();
		expect(logRows.results.map((r) => r.text).join("")).toBe(
			"Planning build\nCompiling App.swift\n",
		);

		node.ws.send(
			JSON.stringify({
				type: "build-event",
				buildId,
				status: "succeeded",
				bundleId: "com.example.app",
			}),
		);
		const done = await waitFor(
			() =>
				dev.messages
					.map(parseMessage)
					.find((m) => m.type === "build-event" && m.status === "succeeded"),
			4000,
			"succeeded event",
		);
		expect(done).toEqual({
			type: "build-event",
			buildId,
			status: "succeeded",
			bundleId: "com.example.app",
		});
		const finalRow = await env.DB.prepare(
			"SELECT status, bundle_id, ended_at FROM builds WHERE id = ?",
		)
			.bind(buildId)
			.first<{ status: string; bundle_id: string | null; ended_at: number | null }>();
		expect(finalRow?.status).toBe("succeeded");
		expect(finalRow?.bundle_id).toBe("com.example.app");
		expect(finalRow?.ended_at).not.toBeNull();
		expect(dev.messages.join("")).not.toContain("ghs-start-secret");

		const detail = await api(`/api/builds/${buildId}`, { headers: bearer(developer.token) });
		expect(detail.status).toBe(200);
		const detailBody = (await detail.json()) as Record<string, unknown>;
		expect(detailBody.errors).toEqual(errors);
		expect(detailBody.status).toBe("succeeded");
		const log = await api(`/api/builds/${buildId}/log`, {
			headers: bearer(developer.token),
		});
		expect(await log.text()).toBe("Planning build\nCompiling App.swift\n");
		dev.ws.close();
		node.ws.close();
	});

	test("allows one active build per session and accepts a new build after the previous finishes", async () => {
		const { node, dev, sessionId } = await startBuildSession();
		dev.ws.send(
			JSON.stringify({
				type: "build-start",
				source: { kind: "git", url: "https://github.com/acme/public.git", branch: "main" },
				scheme: "App",
			}),
		);
		const accepted1 = await waitFor(
			() => dev.messages.map(parseMessage).find((m) => m.type === "build-accepted"),
			4000,
			"first accepted",
		);
		const build1 = accepted1.buildId as string;
		await waitFor(
			() =>
				node.messages
					.map(parseMessage)
					.some((m) => m.type === "build-start" && m.buildId === build1),
			4000,
			"first forwarded",
		);
		const forwarded1 = node.messages
			.map(parseMessage)
			.find((m) => m.type === "build-start" && m.buildId === build1)!;
		expect(forwarded1.source).toEqual({
			kind: "git",
			url: "https://github.com/acme/public.git",
			branch: "main",
		});

		dev.ws.send(
			JSON.stringify({
				type: "build-start",
				source: { kind: "git", url: "https://github.com/acme/second.git" },
				scheme: "Second",
			}),
		);
		await pingBarrier(dev, 501);
		expect(dev.messages.map(parseMessage).filter((m) => m.type === "build-accepted")).toHaveLength(1);
		expect(node.messages.map(parseMessage).filter((m) => m.type === "build-start")).toHaveLength(1);
		const rows = await env.DB.prepare("SELECT id FROM builds WHERE session_id = ?")
			.bind(sessionId)
			.all<{ id: string }>();
		expect(rows.results.map((r) => r.id)).toEqual([build1]);

		node.ws.send(
			JSON.stringify({ type: "build-event", buildId: build1, status: "failed", message: "boom" }),
		);
		await waitFor(
			() =>
				dev.messages
					.map(parseMessage)
					.some((m) => m.type === "build-event" && m.status === "failed"),
			4000,
			"first failed",
		);
		dev.ws.send(
			JSON.stringify({
				type: "build-start",
				source: { kind: "git", url: "https://github.com/acme/second.git" },
				scheme: "Second",
			}),
		);
		const accepted2 = await waitFor(
			() =>
				dev.messages
					.map(parseMessage)
					.find((m) => m.type === "build-accepted" && m.buildId !== build1),
			4000,
			"second accepted",
		);
		expect(typeof accepted2.buildId).toBe("string");
		await waitFor(
			() =>
				node.messages
					.map(parseMessage)
					.some((m) => m.type === "build-start" && m.buildId === accepted2.buildId),
			4000,
			"second forwarded",
		);
		dev.ws.close();
		node.ws.close();
	});

	test("refuses GitHub builds and schemes without a granted connection and never forwards them", async () => {
		const { node, dev } = await startBuildSession();
		const calls = mockGitHubFetch(() => {
			throw new Error("GitHub must not be called without a connection");
		});
		dev.ws.send(
			JSON.stringify({
				type: "build-schemes",
				source: { kind: "github", repo: "acme/private", branch: "main" },
			}),
		);
		const schemeResult = await waitFor(
			() => dev.messages.map(parseMessage).find((m) => m.type === "build-schemes-result"),
			4000,
			"scheme refusal",
		);
		expect(schemeResult).toMatchObject({
			type: "build-schemes-result",
			schemes: [],
			error: "github not connected",
		});
		expect(calls).toHaveLength(0);

		dev.ws.send(
			JSON.stringify({
				type: "build-start",
				source: { kind: "github", repo: "acme/private", branch: "main" },
				scheme: "App",
			}),
		);
		const accepted = await waitFor(
			() => dev.messages.map(parseMessage).find((m) => m.type === "build-accepted"),
			4000,
			"failed build accepted",
		);
		const failed = await waitFor(
			() =>
				dev.messages
					.map(parseMessage)
					.find((m) => m.type === "build-event" && m.status === "failed"),
			4000,
			"failed build event",
		);
		expect(failed).toMatchObject({
			type: "build-event",
			buildId: accepted.buildId,
			status: "failed",
			message: "github not connected",
		});
		const row = await env.DB.prepare(
			"SELECT source_kind, source, branch, scheme, status, ended_at FROM builds WHERE id = ?",
		)
			.bind(accepted.buildId)
			.first<{
				source_kind: string;
				source: string;
				branch: string | null;
				scheme: string | null;
				status: string;
				ended_at: number | null;
			}>();
		expect(row).toMatchObject({
			source_kind: "github",
			source: "acme/private",
			branch: "main",
			scheme: "App",
			status: "failed",
		});
		expect(row?.ended_at).not.toBeNull();
		expect(
			node.messages
				.map(parseMessage)
				.some((m) => m.type === "build-schemes" || m.type === "build-start"),
		).toBe(false);
		expect(dev.messages.join("")).not.toContain("acme/private");
		dev.ws.close();
		node.ws.close();
	});

	test("git build tokens are forwarded for the fetch but never stored or sent back", async () => {
		const { node, dev } = await startBuildSession();
		dev.ws.send(
			JSON.stringify({
				type: "build-start",
				source: {
					kind: "git",
					url: "https://github.com/acme/private.git",
					branch: "main",
					token: "ghp-private-secret",
				},
				scheme: "App",
			}),
		);
		const accepted = await waitFor(
			() => dev.messages.map(parseMessage).find((m) => m.type === "build-accepted"),
			4000,
			"accepted",
		);
		const forwarded = await waitFor(
			() => node.messages.map(parseMessage).find((m) => m.type === "build-start"),
			4000,
			"forwarded",
		);
		expect(forwarded.source).toEqual({
			kind: "git",
			url: "https://github.com/acme/private.git",
			branch: "main",
			token: "ghp-private-secret",
		});
		const row = await env.DB.prepare("SELECT * FROM builds WHERE id = ?")
			.bind(accepted.buildId)
			.first<Record<string, unknown>>();
		expect(row).toMatchObject({
			source_kind: "git",
			source: "https://github.com/acme/private.git",
			branch: "main",
		});
		expect(JSON.stringify(row)).not.toContain("ghp-private-secret");
		expect(dev.messages.join("")).not.toContain("ghp-private-secret");
		dev.ws.close();
		node.ws.close();
	});

	test("drops build and upload messages without an active session or from the node", async () => {
		const host = await signup();
		const developer = await signup();
		const other = await signup();
		const nodeId = newId();
		const node = await startNode(host.token, nodeId);
		const dev = await acceptDev(developer.cookie, nodeId);
		await waitFor(
			() => dev.messages.some((raw) => parseMessage(raw).type === "session"),
			4000,
			"session",
		);

		const refused = await connectDev(other.cookie, nodeId);
		expect(refused.socket).not.toBeNull();
		try {
			refused.socket!.ws.send(
				JSON.stringify({
					type: "build-start",
					source: { kind: "git", url: "https://github.com/acme/sneaky.git" },
					scheme: "Sneaky",
				}),
			);
		} catch {}
		expect(await withTimeout(refused.socket!.closed(), 4000, "busy close")).toEqual({
			code: 4409,
			reason: "busy",
		});

		node.ws.send(
			JSON.stringify({
				type: "build-start",
				source: { kind: "git", url: "https://github.com/acme/node.git" },
				scheme: "Node",
			}),
		);
		node.ws.send(
			JSON.stringify({ type: "upload-begin", uploadId: "node-up", name: "x.zip", size: 10 }),
		);
		await new Promise((resolve) => setTimeout(resolve, 5));
		const beforeSeen = (await nodeRow(nodeId))!.last_seen_at;
		node.ws.send(JSON.stringify({ type: "heartbeat" }));
		await waitFor(
			async () => (await nodeRow(nodeId))!.last_seen_at > beforeSeen,
			4000,
			"node heartbeat barrier",
		);
		await pingBarrier(dev, 601);

		const nodeMessages = node.messages.map(parseMessage);
		expect(nodeMessages.some((m) => m.type === "build-start" || m.type === "upload-begin")).toBe(
			false,
		);
		expect(dev.messages.map(parseMessage).some((m) => m.type === "build-accepted")).toBe(false);
		const rows = await env.DB.prepare(
			"SELECT COUNT(*) AS count FROM builds WHERE session_id IN (SELECT id FROM node_sessions WHERE node_id = ?)",
		)
			.bind(nodeId)
			.first<{ count: number }>();
		expect(rows?.count).toBe(0);
		const refusedRows = await env.DB.prepare(
			"SELECT COUNT(*) AS count FROM builds WHERE account_id = ?",
		)
			.bind(other.account.id)
			.first<{ count: number }>();
		expect(refusedRows?.count).toBe(0);
		dev.ws.close();
		node.ws.close();
	});

	test("sends build-cleanup and cancels open builds when the developer leaves or the host stops", async () => {
		const first = await startBuildSession();
		first.dev.ws.send(
			JSON.stringify({
				type: "build-start",
				source: { kind: "git", url: "https://github.com/acme/cleanup.git" },
				scheme: "App",
			}),
		);
		const accepted = await waitFor(
			() => first.dev.messages.map(parseMessage).find((m) => m.type === "build-accepted"),
			4000,
			"accepted",
		);
		await waitFor(
			() =>
				first.node.messages
					.map(parseMessage)
					.some((m) => m.type === "build-start" && m.buildId === accepted.buildId),
			4000,
			"forwarded",
		);
		first.dev.ws.close(1000, "stop");
		const cleanup = await waitFor(
			() => first.node.messages.map(parseMessage).find((m) => m.type === "build-cleanup"),
			4000,
			"build-cleanup on leave",
		);
		expect(cleanup).toEqual({ type: "build-cleanup", sessionId: first.sessionId });
		const row = await env.DB.prepare("SELECT status, ended_at FROM builds WHERE id = ?")
			.bind(accepted.buildId)
			.first<{ status: string; ended_at: number | null }>();
		expect(row?.status).toBe("cancelled");
		expect(row?.ended_at).not.toBeNull();
		first.node.ws.close();

		const second = await startBuildSession();
		second.node.ws.send(JSON.stringify({ type: "bye" }));
		const byeCleanup = await waitFor(
			() => second.node.messages.map(parseMessage).find((m) => m.type === "build-cleanup"),
			4000,
			"build-cleanup on host stop",
		);
		expect(byeCleanup).toEqual({ type: "build-cleanup", sessionId: second.sessionId });
		await withTimeout(second.dev.closed(), 4000, "dev closed after bye");
	});

	test("forwards build-cancel only for the session's own build", async () => {
		const { node, dev } = await startBuildSession();
		dev.ws.send(
			JSON.stringify({
				type: "build-start",
				source: { kind: "git", url: "https://github.com/acme/cancel.git" },
				scheme: "App",
			}),
		);
		const accepted = await waitFor(
			() => dev.messages.map(parseMessage).find((m) => m.type === "build-accepted"),
			4000,
			"accepted",
		);
		await waitFor(
			() => node.messages.map(parseMessage).some((m) => m.type === "build-start"),
			4000,
			"forwarded",
		);
		dev.ws.send(JSON.stringify({ type: "build-cancel", buildId: accepted.buildId }));
		const cancel = await waitFor(
			() => node.messages.map(parseMessage).find((m) => m.type === "build-cancel"),
			4000,
			"cancel forwarded",
		);
		expect(cancel).toEqual({ type: "build-cancel", buildId: accepted.buildId });

		const otherAccount = await signup();
		const otherNodeId = newId();
		const otherSessionId = newId();
		const otherBuildId = newId();
		const now = Date.now();
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO nodes (id, owner_id, device_model, ios_version, status, last_seen_at) VALUES (?, ?, 'iPhone 16', '18.2', 'online-busy', ?)",
			).bind(otherNodeId, otherAccount.account.id, now),
			env.DB.prepare(
				"INSERT INTO node_sessions (id, node_id, developer_id, started_at) VALUES (?, ?, ?, ?)",
			).bind(otherSessionId, otherNodeId, otherAccount.account.id, now),
			env.DB.prepare(
				"INSERT INTO builds (id, session_id, account_id, node_id, source_kind, source, branch, scheme, status, compiled, error_count, started_at) VALUES (?, ?, ?, ?, 'git', 'https://github.com/acme/other.git', NULL, 'Other', 'queued', 0, 0, ?)",
			).bind(otherBuildId, otherSessionId, otherAccount.account.id, otherNodeId, now),
		]);
		dev.ws.send(JSON.stringify({ type: "build-cancel", buildId: otherBuildId }));
		await pingBarrier(dev, 701);
		expect(node.messages.map(parseMessage).filter((m) => m.type === "build-cancel")).toHaveLength(1);
		dev.ws.close();
		node.ws.close();
	});

	test("forwards validated upload frames with the 100 MB cap and uses the stored zip name", async () => {
		const { node, dev } = await startBuildSession();
		dev.ws.send(new Uint8Array([0, 0, 0, 0, 1]));
		dev.ws.send(
			JSON.stringify({ type: "upload-begin", uploadId: "too-big", name: "huge.zip", size: 104_857_601 }),
		);
		await pingBarrier(dev, 801);
		expect(node.messages.map(parseMessage).some((m) => m.type === "upload-begin")).toBe(false);
		expect(node.binary).toHaveLength(0);

		const uploadId = `up-${crypto.randomUUID()}`;
		dev.ws.send(JSON.stringify({ type: "upload-begin", uploadId, name: "MyApp.zip", size: 5 }));
		const begin = await waitFor(
			() => node.messages.map(parseMessage).find((m) => m.type === "upload-begin"),
			4000,
			"upload-begin forwarded",
		);
		expect(begin).toEqual({ type: "upload-begin", uploadId, name: "MyApp.zip", size: 5 });
		const frame = new Uint8Array([0, 0, 0, 0, 1, 2, 3, 4, 5]);
		dev.ws.send(frame);
		await waitFor(() => node.binary.length === 1, 4000, "upload frame forwarded");
		expect(Array.from(new Uint8Array(node.binary[0]!))).toEqual(Array.from(frame));
		const sha256 = "a".repeat(64);
		dev.ws.send(JSON.stringify({ type: "upload-end", uploadId, sha256 }));
		const end = await waitFor(
			() => node.messages.map(parseMessage).find((m) => m.type === "upload-end"),
			4000,
			"upload-end forwarded",
		);
		expect(end).toEqual({ type: "upload-end", uploadId, sha256 });

		dev.ws.send(
			JSON.stringify({ type: "build-start", source: { kind: "zip", uploadId }, scheme: "App" }),
		);
		const accepted = await waitFor(
			() => dev.messages.map(parseMessage).find((m) => m.type === "build-accepted"),
			4000,
			"zip build accepted",
		);
		const forwarded = await waitFor(
			() => node.messages.map(parseMessage).find((m) => m.type === "build-start"),
			4000,
			"zip build forwarded",
		);
		expect(forwarded.source).toEqual({ kind: "zip", uploadId });
		const row = await env.DB.prepare(
			"SELECT source_kind, source, branch, scheme FROM builds WHERE id = ?",
		)
			.bind(accepted.buildId)
			.first<{
				source_kind: string;
				source: string;
				branch: string | null;
				scheme: string | null;
			}>();
		expect(row).toEqual({
			source_kind: "zip",
			source: "MyApp.zip",
			branch: null,
			scheme: "App",
		});

		dev.ws.send(
			JSON.stringify({
				type: "upload-begin",
				uploadId: "big-chunk",
				name: "big.zip",
				size: 104_857_600,
			}),
		);
		await waitFor(
			() =>
				node.messages
					.map(parseMessage)
					.some((m) => m.type === "upload-begin" && m.uploadId === "big-chunk"),
			4000,
			"big upload begin",
		);
		const overChunk = new Uint8Array(4 + 256 * 1024 + 1);
		dev.ws.send(overChunk);
		await pingBarrier(dev, 802);
		expect(node.binary).toHaveLength(1);
		dev.ws.close();
		node.ws.close();
	});
});
