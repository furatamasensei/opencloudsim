import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import {
	acceptDev,
	api,
	bearer,
	jsonHeaders,
	signup,
	startNode,
} from "./helpers";

interface MarketNode {
	id: string;
	name: string;
	deviceModel: string;
	iosVersion: string;
	status: string;
	pricePerHour: number;
}

interface MarketResponse {
	nodes: MarketNode[];
	filters: { models: string[]; iosVersions: string[] };
}

interface MyNode {
	id: string;
	name: string;
	deviceModel: string;
	iosVersion: string;
	status: string;
	listed: boolean;
	pricePerHour: number | null;
	lastSeenAt: number;
}

interface SessionEntry {
	id: string;
	startedAt: number;
	endedAt: number | null;
	durationMs: number | null;
	endReason: string | null;
	billableMs: number | null;
	costCredits: number | null;
	hostShareCredits: number | null;
}

interface SessionsResponse {
	sessions: SessionEntry[];
	nextBefore: number | null;
}

async function patchNode(token: string, nodeId: string, body: unknown): Promise<Response> {
	return api(`/api/my/nodes/${nodeId}`, {
		method: "PATCH",
		headers: { ...bearer(token), ...jsonHeaders() },
		body: JSON.stringify(body),
	});
}

async function insertNodeRow(ownerId: string, model = "iPhone 16", ios = "18.2"): Promise<string> {
	const id = crypto.randomUUID();
	await env.DB.prepare(
		"INSERT INTO nodes (id, owner_id, device_model, ios_version, status, last_seen_at) VALUES (?, ?, ?, ?, 'offline', ?)",
	)
		.bind(id, ownerId, model, ios, Date.now())
		.run();
	return id;
}

async function insertSession(input: {
	nodeId: string;
	developerId: string;
	id?: string;
	startedAt: number;
	endedAt?: number | null;
	endReason?: string | null;
}): Promise<string> {
	const id = input.id ?? crypto.randomUUID();
	await env.DB.prepare(
		"INSERT INTO node_sessions (id, node_id, developer_id, started_at, ended_at, end_reason) VALUES (?, ?, ?, ?, ?, ?)",
	)
		.bind(id, input.nodeId, input.developerId, input.startedAt, input.endedAt ?? null, input.endReason ?? null)
		.run();
	return id;
}

function closeAll(sockets: WebSocket[]): void {
	for (const ws of sockets) {
		try {
			ws.close();
		} catch {}
	}
}

describe("GET /api/market/nodes", () => {
	test("lists online, listed, priced nodes with status, resolved name and credits", async () => {
		const host = await signup();
		const developer = await signup();
		const pricedModel = `Zmodel-${crypto.randomUUID()}`;
		const sockets: WebSocket[] = [];
		try {
			const nodeFallback = crypto.randomUUID();
			sockets.push(
				(await startNode(host.token, nodeFallback, { deviceModel: "iPhone 16 Pro", iosVersion: "18.2" })).ws,
			);

			const nodeNamed = crypto.randomUUID();
			sockets.push((await startNode(host.token, nodeNamed, { deviceModel: "iPad Air", iosVersion: "18.1" })).ws);
			expect((await patchNode(host.token, nodeNamed, { name: "Alpha" })).status).toBe(200);

			const nodePriced = crypto.randomUUID();
			sockets.push(
				(await startNode(host.token, nodePriced, { deviceModel: pricedModel, iosVersion: "18.2" })).ws,
			);
			await env.DB.prepare("INSERT OR REPLACE INTO device_prices (device_model, micro_credits_per_hour) VALUES (?, ?)")
				.bind(pricedModel, 750000)
				.run();

			const nodeBusy = crypto.randomUUID();
			sockets.push((await startNode(host.token, nodeBusy, { deviceModel: "iPhone 15", iosVersion: "18.0" })).ws);
			sockets.push((await acceptDev(developer.cookie, nodeBusy)).ws);
			expect((await patchNode(host.token, nodeBusy, { name: "Busy" })).status).toBe(200);

			const nodeUnlisted = crypto.randomUUID();
			sockets.push(
				(await startNode(host.token, nodeUnlisted, { deviceModel: "iPhone 14", iosVersion: "17.5" })).ws,
			);
			expect((await patchNode(host.token, nodeUnlisted, { listed: false })).status).toBe(200);

			const nodeOffline = await insertNodeRow(host.account.id, "iPhone 13", "17.0");

			const response = await api("/api/market/nodes");
			expect(response.status).toBe(200);
			const body = (await response.json()) as MarketResponse;

			expect(body.nodes).toHaveLength(4);
			expect(body.nodes.map((node) => node.id)).not.toContain(nodeUnlisted);
			expect(body.nodes.map((node) => node.id)).not.toContain(nodeOffline);
			expect(body.nodes.find((node) => node.id === nodeFallback)).toEqual({
				id: nodeFallback,
				name: "iPhone 16 Pro",
				deviceModel: "iPhone 16 Pro",
				iosVersion: "18.2",
				status: "free",
				pricePerHour: 0.5,
			});
			expect(body.nodes.find((node) => node.id === nodeNamed)).toEqual({
				id: nodeNamed,
				name: "Alpha",
				deviceModel: "iPad Air",
				iosVersion: "18.1",
				status: "free",
				pricePerHour: 0.5,
			});
			expect(body.nodes.find((node) => node.id === nodePriced)).toEqual({
				id: nodePriced,
				name: pricedModel,
				deviceModel: pricedModel,
				iosVersion: "18.2",
				status: "free",
				pricePerHour: 0.75,
			});
			expect(body.nodes.find((node) => node.id === nodeBusy)).toEqual({
				id: nodeBusy,
				name: "Busy",
				deviceModel: "iPhone 15",
				iosVersion: "18.0",
				status: "busy",
				pricePerHour: 0.5,
			});

			const firstBusy = body.nodes.findIndex((node) => node.status === "busy");
			expect(firstBusy).toBe(3);
			const freeNames = body.nodes.slice(0, firstBusy).map((node) => node.name);
			expect(freeNames).toEqual([...freeNames].sort());

			expect(body.filters.iosVersions).toEqual(["18.0", "18.1", "18.2"]);
			expect(body.filters.models).toEqual([...body.filters.models].sort());
			expect(body.filters.models).toEqual(
				expect.arrayContaining(["iPad Air", "iPhone 15", "iPhone 16 Pro", pricedModel]),
			);
			expect(body.filters.models).toHaveLength(4);
		} finally {
			await env.DB.prepare("DELETE FROM device_prices WHERE device_model = ?").bind(pricedModel).run();
			closeAll(sockets);
		}
	});

	test("hides nodes with no price and reports a null price on My nodes", async () => {
		const host = await signup();
		const nodeId = crypto.randomUUID();
		const node = await startNode(host.token, nodeId, { deviceModel: "iPhone 12", iosVersion: "16.0" });
		try {
			await env.DB.prepare("DELETE FROM device_prices WHERE device_model = '*'").run();

			const market = await api("/api/market/nodes");
			expect(market.status).toBe(200);
			expect(await market.json()).toEqual({ nodes: [], filters: { models: [], iosVersions: [] } });

			const mine = await api("/api/my/nodes", { headers: bearer(host.token) });
			expect(mine.status).toBe(200);
			expect((await mine.json()) as MyNode[]).toEqual([
				{
					id: nodeId,
					name: "iPhone 12",
					deviceModel: "iPhone 12",
					iosVersion: "16.0",
					status: "free",
					listed: true,
					pricePerHour: null,
					lastSeenAt: expect.any(Number),
				},
			]);
		} finally {
			await env.DB.prepare(
				"INSERT OR REPLACE INTO device_prices (device_model, micro_credits_per_hour) VALUES ('*', 500000)",
			).run();
			try {
				node.ws.close();
			} catch {}
		}
	});

	test("filters by exact model and iOS version while reporting all listed filter values", async () => {
		const host = await signup();
		const developer = await signup();
		const sockets: WebSocket[] = [];
		try {
			const nodeA = crypto.randomUUID();
			sockets.push((await startNode(host.token, nodeA, { deviceModel: "iPhone 16 Pro", iosVersion: "18.2" })).ws);
			const nodeB = crypto.randomUUID();
			sockets.push((await startNode(host.token, nodeB, { deviceModel: "iPhone 15", iosVersion: "18.2" })).ws);
			const nodeC = crypto.randomUUID();
			sockets.push((await startNode(host.token, nodeC, { deviceModel: "iPhone 16 Pro", iosVersion: "18.1" })).ws);
			const nodeBusy = crypto.randomUUID();
			sockets.push(
				(await startNode(host.token, nodeBusy, { deviceModel: "iPhone 15", iosVersion: "18.0" })).ws,
			);
			sockets.push((await acceptDev(developer.cookie, nodeBusy)).ws);

			const fetchMarket = async (query: string): Promise<MarketResponse> => {
				const response = await api(`/api/market/nodes${query}`);
				expect(response.status).toBe(200);
				const body = (await response.json()) as MarketResponse;
				// D1 is shared across tests in this file: judge only this test's nodes.
				const mine = new Set([nodeA, nodeB, nodeC, nodeBusy]);
				return { ...body, nodes: body.nodes.filter((node) => mine.has(node.id)) };
			};

			const byModel = await fetchMarket(`?model=${encodeURIComponent("iPhone 16 Pro")}`);
			expect(byModel.nodes.map((node) => node.id).sort()).toEqual([nodeA, nodeC].sort());
			expect(byModel.filters.models).toEqual(expect.arrayContaining(["iPhone 15", "iPhone 16 Pro"]));
			expect(byModel.filters.iosVersions).toEqual(expect.arrayContaining(["18.0", "18.1", "18.2"]));

			const byIos = await fetchMarket("?ios=18.2");
			expect(byIos.nodes.map((node) => node.id).sort()).toEqual([nodeA, nodeB].sort());
			expect(byIos.filters.models).toEqual(expect.arrayContaining(["iPhone 15", "iPhone 16 Pro"]));
			expect(byIos.filters.iosVersions).toEqual(expect.arrayContaining(["18.0", "18.1", "18.2"]));

			const byBoth = await fetchMarket(
				`?model=${encodeURIComponent("iPhone 16 Pro")}&ios=${encodeURIComponent("18.1")}`,
			);
			expect(byBoth.nodes.map((node) => node.id)).toEqual([nodeC]);

			const noMatch = await fetchMarket(`?model=${encodeURIComponent("Nonexistent")}`);
			expect(noMatch.nodes).toEqual([]);
			expect(noMatch.filters.models).toEqual(expect.arrayContaining(["iPhone 15", "iPhone 16 Pro"]));
			expect(noMatch.filters.iosVersions).toEqual(expect.arrayContaining(["18.0", "18.1", "18.2"]));

			const noFilters = await fetchMarket("?model=&ios=");
			expect(noFilters.nodes).toHaveLength(4);
		} finally {
			closeAll(sockets);
		}
	});
});

describe("GET /api/my/nodes", () => {
	test("returns the new shape for owned nodes only and accepts bearer or cookie auth", async () => {
		const host = await signup();
		const other = await signup();
		const developer = await signup();
		const sockets: WebSocket[] = [];
		try {
			const nodeFree = crypto.randomUUID();
			sockets.push((await startNode(host.token, nodeFree, { deviceModel: "iPhone 16 Pro", iosVersion: "18.2" })).ws);
			const nodeBusy = crypto.randomUUID();
			sockets.push((await startNode(host.token, nodeBusy, { deviceModel: "iPhone 15", iosVersion: "18.0" })).ws);
			sockets.push((await acceptDev(developer.cookie, nodeBusy)).ws);
			const nodeOffline = await insertNodeRow(host.account.id, "iPhone 13", "17.0");
			const otherNode = crypto.randomUUID();
			sockets.push((await startNode(other.token, otherNode, { deviceModel: "iPhone 14", iosVersion: "17.5" })).ws);

			expect((await api("/api/my/nodes")).status).toBe(401);

			const response = await api("/api/my/nodes", { headers: bearer(host.token) });
			expect(response.status).toBe(200);
			const list = (await response.json()) as MyNode[];
			expect(list.map((node) => node.id)).not.toContain(otherNode);
			expect(list.find((node) => node.id === nodeFree)).toEqual({
				id: nodeFree,
				name: "iPhone 16 Pro",
				deviceModel: "iPhone 16 Pro",
				iosVersion: "18.2",
				status: "free",
				listed: true,
				pricePerHour: 0.5,
				lastSeenAt: expect.any(Number),
			});
			expect(list.find((node) => node.id === nodeBusy)).toEqual({
				id: nodeBusy,
				name: "iPhone 15",
				deviceModel: "iPhone 15",
				iosVersion: "18.0",
				status: "busy",
				listed: true,
				pricePerHour: 0.5,
				lastSeenAt: expect.any(Number),
			});
			expect(list.find((node) => node.id === nodeOffline)).toEqual({
				id: nodeOffline,
				name: "iPhone 13",
				deviceModel: "iPhone 13",
				iosVersion: "17.0",
				status: "offline",
				listed: true,
				pricePerHour: 0.5,
				lastSeenAt: expect.any(Number),
			});

			const viaCookie = await api("/api/my/nodes", { headers: { Cookie: `ocs_session=${host.cookie}` } });
			expect(viaCookie.status).toBe(200);
			const cookieList = (await viaCookie.json()) as MyNode[];
			expect(cookieList.map((node) => node.id).sort()).toEqual(list.map((node) => node.id).sort());
		} finally {
			closeAll(sockets);
		}
	});
});

describe("PATCH /api/my/nodes/:id", () => {
	test("renames, trims, falls back on empty name and toggles listing for the owner", async () => {
		const host = await signup();
		const nodeId = crypto.randomUUID();
		const node = await startNode(host.token, nodeId, { deviceModel: "iPhone 16 Pro", iosVersion: "18.2" });
		try {
			const renamed = await patchNode(host.token, nodeId, { name: "  My Phone  " });
			expect(renamed.status).toBe(200);
			const renamedBody = (await renamed.json()) as MyNode;
			expect(renamedBody).toEqual({
				id: nodeId,
				name: "My Phone",
				deviceModel: "iPhone 16 Pro",
				iosVersion: "18.2",
				status: "free",
				listed: true,
				pricePerHour: 0.5,
				lastSeenAt: expect.any(Number),
			});
			const storedName = await env.DB.prepare("SELECT name FROM nodes WHERE id = ?")
				.bind(nodeId)
				.first<{ name: string }>();
			expect(storedName?.name).toBe("My Phone");

			const sixty = "a".repeat(60);
			const sixtyResponse = await patchNode(host.token, nodeId, { name: ` ${sixty} ` });
			expect(sixtyResponse.status).toBe(200);
			expect(((await sixtyResponse.json()) as MyNode).name).toBe(sixty);

			const marketNamed = (await (await api("/api/market/nodes")).json()) as MarketResponse;
			expect(marketNamed.nodes.find((item) => item.id === nodeId)?.name).toBe(sixty);

			const unlisted = await patchNode(host.token, nodeId, { listed: false });
			expect(unlisted.status).toBe(200);
			const unlistedBody = (await unlisted.json()) as MyNode;
			expect(unlistedBody.listed).toBe(false);
			expect(unlistedBody.name).toBe(sixty);

			const marketUnlisted = (await (await api("/api/market/nodes")).json()) as MarketResponse;
			expect(marketUnlisted.nodes.map((item) => item.id)).not.toContain(nodeId);

			const relisted = await patchNode(host.token, nodeId, { listed: true });
			expect(relisted.status).toBe(200);
			expect(((await relisted.json()) as MyNode).listed).toBe(true);
			const marketRelisted = (await (await api("/api/market/nodes")).json()) as MarketResponse;
			expect(marketRelisted.nodes.map((item) => item.id)).toContain(nodeId);

			const cleared = await patchNode(host.token, nodeId, { name: "   " });
			expect(cleared.status).toBe(200);
			const clearedBody = (await cleared.json()) as MyNode;
			expect(clearedBody.name).toBe("iPhone 16 Pro");
			const storedCleared = await env.DB.prepare("SELECT name FROM nodes WHERE id = ?")
				.bind(nodeId)
				.first<{ name: string }>();
			expect(storedCleared?.name).toBe("");

			const both = await patchNode(host.token, nodeId, { name: "Both", listed: false });
			expect(both.status).toBe(200);
			const bothBody = (await both.json()) as MyNode;
			expect(bothBody.name).toBe("Both");
			expect(bothBody.listed).toBe(false);
		} finally {
			try {
				node.ws.close();
			} catch {}
		}
	});

	test("validates the body and hides nodes the caller does not own", async () => {
		const host = await signup();
		const other = await signup();
		const nodeId = crypto.randomUUID();
		const node = await startNode(host.token, nodeId, { deviceModel: "iPhone 16 Pro", iosVersion: "18.2" });
		try {
			expect((await api(`/api/my/nodes/${nodeId}`, { method: "PATCH", body: "{}" })).status).toBe(401);

			const badJson = await api(`/api/my/nodes/${nodeId}`, {
				method: "PATCH",
				headers: { ...bearer(host.token), ...jsonHeaders() },
				body: "{",
			});
			expect(badJson.status).toBe(400);
			expect((await patchNode(host.token, nodeId, [])).status).toBe(400);

			const invalidBodies: unknown[] = [
				{},
				{ name: 5 },
				{ name: null },
				{ name: "x".repeat(61) },
				{ listed: "yes" },
				{ listed: 1 },
				{ listed: null },
				{ unknown: true },
				{ name: "ok", listed: "no" },
			];
			for (const body of invalidBodies) {
				expect((await patchNode(host.token, nodeId, body)).status).toBe(400);
			}

			const notOwned = await patchNode(other.token, nodeId, { name: "Hijack", listed: false });
			expect(notOwned.status).toBe(404);
			expect((await patchNode(other.token, crypto.randomUUID(), { name: "Ghost" })).status).toBe(404);
			expect((await patchNode(host.token, crypto.randomUUID(), { name: "Ghost" })).status).toBe(404);

			const row = await env.DB.prepare("SELECT name, listed FROM nodes WHERE id = ?")
				.bind(nodeId)
				.first<{ name: string; listed: number }>();
			expect(row).toEqual({ name: "", listed: 1 });
		} finally {
			try {
				node.ws.close();
			} catch {}
		}
	});
});

describe("GET /api/my/nodes/:id/sessions", () => {
	test("returns newest-first paged history with duration and without developer identity", async () => {
		const host = await signup();
		const other = await signup();
		const developer = await signup();
		const nodeId = await insertNodeRow(host.account.id);
		const base = Date.now() - 1_000_000;
		const s1 = await insertSession({
			nodeId,
			developerId: developer.account.id,
			startedAt: base + 1000,
			endedAt: base + 1500,
			endReason: "developer_left",
		});
		const s2 = await insertSession({
			nodeId,
			developerId: developer.account.id,
			startedAt: base + 2000,
			endedAt: base + 2400,
			endReason: "host_stopped",
		});
		const s3 = await insertSession({
			nodeId,
			developerId: developer.account.id,
			startedAt: base + 3000,
		});
		const s4 = await insertSession({
			nodeId,
			developerId: developer.account.id,
			startedAt: base + 4000,
			endedAt: base + 4500,
			endReason: "node_offline",
		});
		const s5 = await insertSession({
			nodeId,
			developerId: developer.account.id,
			startedAt: base + 5000,
			endedAt: base + 5250,
			endReason: "developer_left",
		});

		expect((await api(`/api/my/nodes/${nodeId}/sessions`)).status).toBe(401);
		expect(
			(await api(`/api/my/nodes/${nodeId}/sessions`, { headers: bearer(other.token) })).status,
		).toBe(404);
		expect(
			(await api(`/api/my/nodes/${crypto.randomUUID()}/sessions`, { headers: bearer(host.token) })).status,
		).toBe(404);

		const page1Response = await api(`/api/my/nodes/${nodeId}/sessions?limit=2`, {
			headers: bearer(host.token),
		});
		expect(page1Response.status).toBe(200);
		const page1 = (await page1Response.json()) as SessionsResponse;
		expect(page1).toEqual({
			sessions: [
				{
					id: s5,
					startedAt: base + 5000,
					endedAt: base + 5250,
					durationMs: 250,
					endReason: "developer_left",
					billableMs: null,
					costCredits: null,
					hostShareCredits: null,
				},
				{
					id: s4,
					startedAt: base + 4000,
					endedAt: base + 4500,
					durationMs: 500,
					endReason: "node_offline",
					billableMs: null,
					costCredits: null,
					hostShareCredits: null,
				},
			],
			nextBefore: base + 4000,
		});
		expect(Object.keys(page1.sessions[0]!).sort()).toEqual([
			"billableMs",
			"costCredits",
			"durationMs",
			"endReason",
			"endedAt",
			"hostShareCredits",
			"id",
			"startedAt",
		]);
		expect(JSON.stringify(page1)).not.toContain(developer.account.id);

		const page2 = (await (
			await api(`/api/my/nodes/${nodeId}/sessions?before=${base + 4000}&limit=2`, {
				headers: bearer(host.token),
			})
		).json()) as SessionsResponse;
		expect(page2).toEqual({
			sessions: [
				{
					id: s3,
					startedAt: base + 3000,
					endedAt: null,
					durationMs: null,
					endReason: null,
					billableMs: null,
					costCredits: null,
					hostShareCredits: null,
				},
				{
					id: s2,
					startedAt: base + 2000,
					endedAt: base + 2400,
					durationMs: 400,
					endReason: "host_stopped",
					billableMs: null,
					costCredits: null,
					hostShareCredits: null,
				},
			],
			nextBefore: base + 2000,
		});

		const page3 = (await (
			await api(`/api/my/nodes/${nodeId}/sessions?before=${base + 2000}&limit=2`, {
				headers: bearer(host.token),
			})
		).json()) as SessionsResponse;
		expect(page3).toEqual({
			sessions: [
				{
					id: s1,
					startedAt: base + 1000,
					endedAt: base + 1500,
					durationMs: 500,
					endReason: "developer_left",
					billableMs: null,
					costCredits: null,
					hostShareCredits: null,
				},
			],
			nextBefore: null,
		});

		const page4 = (await (
			await api(`/api/my/nodes/${nodeId}/sessions?before=${base + 1000}&limit=2`, {
				headers: bearer(host.token),
			})
		).json()) as SessionsResponse;
		expect(page4).toEqual({ sessions: [], nextBefore: null });

		const all = (await (
			await api(`/api/my/nodes/${nodeId}/sessions`, { headers: bearer(host.token) })
		).json()) as SessionsResponse;
		expect(all.sessions.map((session) => session.id)).toEqual([s5, s4, s3, s2, s1]);
		expect(all.nextBefore).toBeNull();
	});

	test("defaults to 20 sessions per page and supports up to 50", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = await insertNodeRow(host.account.id);
		const base = Date.now() - 2_000_000;
		const ids: string[] = [];
		for (let index = 1; index <= 25; index++) {
			ids.push(
				await insertSession({
					nodeId,
					developerId: developer.account.id,
					startedAt: base + index * 1000,
					endedAt: base + index * 1000 + 10,
					endReason: "developer_left",
				}),
			);
		}

		const first = (await (
			await api(`/api/my/nodes/${nodeId}/sessions`, { headers: bearer(host.token) })
		).json()) as SessionsResponse;
		expect(first.sessions).toHaveLength(20);
		expect(first.sessions.map((session) => session.id)).toEqual(ids.slice(5).reverse());
		expect(first.nextBefore).toBe(base + 6000);

		const second = (await (
			await api(`/api/my/nodes/${nodeId}/sessions?before=${base + 6000}`, {
				headers: bearer(host.token),
			})
		).json()) as SessionsResponse;
		expect(second.sessions.map((session) => session.id)).toEqual(ids.slice(0, 5).reverse());
		expect(second.nextBefore).toBeNull();

		const max = (await (
			await api(`/api/my/nodes/${nodeId}/sessions?limit=50`, { headers: bearer(host.token) })
		).json()) as SessionsResponse;
		expect(max.sessions).toHaveLength(25);
		expect(max.nextBefore).toBeNull();

		const one = (await (
			await api(`/api/my/nodes/${nodeId}/sessions?limit=1`, { headers: bearer(host.token) })
		).json()) as SessionsResponse;
		expect(one.sessions.map((session) => session.id)).toEqual([ids[24]]);
		expect(one.nextBefore).toBe(base + 25000);
	});

	test("rejects invalid limit and before values with 400", async () => {
		const host = await signup();
		const nodeId = await insertNodeRow(host.account.id);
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
			const response = await api(`/api/my/nodes/${nodeId}/sessions?${query}`, {
				headers: bearer(host.token),
			});
			expect(response.status).toBe(400);
		}
		for (const query of ["limit=1", "limit=50", "before=0"]) {
			const response = await api(`/api/my/nodes/${nodeId}/sessions?${query}`, {
				headers: bearer(host.token),
			});
			expect(response.status).toBe(200);
		}
	});
});
