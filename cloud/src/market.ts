import { authenticateRequest, json } from "./auth";

interface MarketNodeRow {
	id: string;
	name: string;
	device_model: string;
	ios_version: string;
	status: string;
	price_micro: number;
}

interface MyNodeRow {
	id: string;
	name: string;
	device_model: string;
	ios_version: string;
	status: string;
	listed: number;
	last_seen_at: number;
	price_micro: number | null;
}

interface SessionRow {
	id: string;
	started_at: number;
	ended_at: number | null;
	end_reason: string | null;
}

const MARKET_NODES_SQL = `
	SELECT n.id, n.name, n.device_model, n.ios_version, n.status,
		COALESCE(p.micro_credits_per_hour, d.micro_credits_per_hour) AS price_micro
	FROM nodes n
	LEFT JOIN device_prices p ON p.device_model = n.device_model
	LEFT JOIN device_prices d ON d.device_model = '*'
	WHERE n.status != 'offline' AND n.listed = 1
		AND COALESCE(p.micro_credits_per_hour, d.micro_credits_per_hour) IS NOT NULL
		AND (? IS NULL OR n.device_model = ?)
		AND (? IS NULL OR n.ios_version = ?)
	ORDER BY CASE WHEN n.status = 'online-free' THEN 0 ELSE 1 END,
		CASE WHEN n.name = '' THEN n.device_model ELSE n.name END,
		n.id
	LIMIT 200
`;

const MARKET_MODELS_SQL = `
	SELECT DISTINCT n.device_model AS value
	FROM nodes n
	LEFT JOIN device_prices p ON p.device_model = n.device_model
	LEFT JOIN device_prices d ON d.device_model = '*'
	WHERE n.status != 'offline' AND n.listed = 1
		AND COALESCE(p.micro_credits_per_hour, d.micro_credits_per_hour) IS NOT NULL
	ORDER BY n.device_model
`;

const MARKET_IOS_SQL = `
	SELECT DISTINCT n.ios_version AS value
	FROM nodes n
	LEFT JOIN device_prices p ON p.device_model = n.device_model
	LEFT JOIN device_prices d ON d.device_model = '*'
	WHERE n.status != 'offline' AND n.listed = 1
		AND COALESCE(p.micro_credits_per_hour, d.micro_credits_per_hour) IS NOT NULL
	ORDER BY n.ios_version
`;

const MY_NODE_LIST_SQL = `
	SELECT n.id, n.name, n.device_model, n.ios_version, n.status, n.listed, n.last_seen_at,
		COALESCE(p.micro_credits_per_hour, d.micro_credits_per_hour) AS price_micro
	FROM nodes n
	LEFT JOIN device_prices p ON p.device_model = n.device_model
	LEFT JOIN device_prices d ON d.device_model = '*'
	WHERE n.owner_id = ?
	ORDER BY n.last_seen_at DESC
`;

const MY_NODE_GET_SQL = `
	SELECT n.id, n.name, n.device_model, n.ios_version, n.status, n.listed, n.last_seen_at,
		COALESCE(p.micro_credits_per_hour, d.micro_credits_per_hour) AS price_micro
	FROM nodes n
	LEFT JOIN device_prices p ON p.device_model = n.device_model
	LEFT JOIN device_prices d ON d.device_model = '*'
	WHERE n.id = ? AND n.owner_id = ?
`;

const NODE_OWNER_SQL = "SELECT id FROM nodes WHERE id = ? AND owner_id = ?";

const UPDATE_MY_NODE_SQL =
	"UPDATE nodes SET name = COALESCE(?, name), listed = COALESCE(?, listed) WHERE id = ? AND owner_id = ?";

const NODE_SESSIONS_SQL = `
	SELECT id, started_at, ended_at, end_reason
	FROM node_sessions
	WHERE node_id = ? AND (? IS NULL OR started_at < ?)
	ORDER BY started_at DESC, id DESC
	LIMIT ?
`;

function decodeNodeId(raw: string): string | null {
	let decoded: string;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		return null;
	}
	if (!decoded || decoded.includes("/") || decoded.length > 128) return null;
	return decoded;
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
	try {
		const body = (await request.json()) as unknown;
		if (!body || typeof body !== "object" || Array.isArray(body)) return null;
		return body as Record<string, unknown>;
	} catch {
		return null;
	}
}

function toMyNode(row: MyNodeRow) {
	return {
		id: row.id,
		name: row.name === "" ? row.device_model : row.name,
		deviceModel: row.device_model,
		iosVersion: row.ios_version,
		status: row.status === "offline" ? "offline" : row.status === "online-busy" ? "busy" : "free",
		listed: row.listed === 1,
		pricePerHour: row.price_micro === null ? null : row.price_micro / 1_000_000,
		lastSeenAt: row.last_seen_at,
	};
}

export async function handleMarketNodes(request: Request, env: Env): Promise<Response> {
	const url = new URL(request.url);
	const modelParam = url.searchParams.get("model");
	const iosParam = url.searchParams.get("ios");
	if ((modelParam !== null && modelParam.length > 128) || (iosParam !== null && iosParam.length > 128)) {
		return json({ error: "invalid filter" }, 400);
	}
	const model = modelParam === null || modelParam === "" ? null : modelParam;
	const ios = iosParam === null || iosParam === "" ? null : iosParam;

	const nodesResult = await env.DB.prepare(MARKET_NODES_SQL)
		.bind(model, model, ios, ios)
		.all<MarketNodeRow>();
	const modelsResult = await env.DB.prepare(MARKET_MODELS_SQL).all<{ value: string }>();
	const iosResult = await env.DB.prepare(MARKET_IOS_SQL).all<{ value: string }>();

	return json({
		nodes: nodesResult.results.map((row) => ({
			id: row.id,
			name: row.name === "" ? row.device_model : row.name,
			deviceModel: row.device_model,
			iosVersion: row.ios_version,
			status: row.status === "online-free" ? "free" : "busy",
			pricePerHour: row.price_micro / 1_000_000,
		})),
		filters: {
			models: modelsResult.results.map((row) => row.value),
			iosVersions: iosResult.results.map((row) => row.value),
		},
	});
}

export async function handleMyNodes(request: Request, env: Env): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const result = await env.DB.prepare(MY_NODE_LIST_SQL)
		.bind(auth.account.id)
		.all<MyNodeRow>();
	return json(result.results.map(toMyNode));
}

export async function handlePatchMyNode(request: Request, env: Env, rawNodeId: string): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const nodeId = decodeNodeId(rawNodeId);
	if (!nodeId) return json({ error: "not found" }, 404);
	const owned = await env.DB.prepare(NODE_OWNER_SQL)
		.bind(nodeId, auth.account.id)
		.first<{ id: string }>();
	if (!owned) return json({ error: "not found" }, 404);

	const body = await readJsonObject(request);
	if (!body) return json({ error: "invalid body" }, 400);
	const hasName = Object.prototype.hasOwnProperty.call(body, "name");
	const hasListed = Object.prototype.hasOwnProperty.call(body, "listed");
	if (!hasName && !hasListed) return json({ error: "invalid body" }, 400);

	let name: string | null = null;
	if (hasName) {
		if (typeof body.name !== "string") return json({ error: "invalid name" }, 400);
		const trimmed = body.name.trim();
		if (trimmed.length > 60) return json({ error: "invalid name" }, 400);
		name = trimmed;
	}

	let listed: number | null = null;
	if (hasListed) {
		if (typeof body.listed !== "boolean") return json({ error: "invalid listed" }, 400);
		listed = body.listed ? 1 : 0;
	}

	await env.DB.prepare(UPDATE_MY_NODE_SQL)
		.bind(name, listed, nodeId, auth.account.id)
		.run();
	const row = await env.DB.prepare(MY_NODE_GET_SQL)
		.bind(nodeId, auth.account.id)
		.first<MyNodeRow>();
	if (!row) return json({ error: "not found" }, 404);
	return json(toMyNode(row));
}

export async function handleNodeSessions(request: Request, env: Env, rawNodeId: string): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const nodeId = decodeNodeId(rawNodeId);
	if (!nodeId) return json({ error: "not found" }, 404);
	const owned = await env.DB.prepare(NODE_OWNER_SQL)
		.bind(nodeId, auth.account.id)
		.first<{ id: string }>();
	if (!owned) return json({ error: "not found" }, 404);

	const url = new URL(request.url);
	let limit = 20;
	const limitParam = url.searchParams.get("limit");
	if (limitParam !== null) {
		if (!/^\d+$/.test(limitParam)) return json({ error: "invalid limit" }, 400);
		const parsed = Number(limitParam);
		if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 50) {
			return json({ error: "invalid limit" }, 400);
		}
		limit = parsed;
	}

	let before: number | null = null;
	const beforeParam = url.searchParams.get("before");
	if (beforeParam !== null) {
		if (!/^\d+$/.test(beforeParam)) return json({ error: "invalid before" }, 400);
		const parsed = Number(beforeParam);
		if (!Number.isSafeInteger(parsed)) return json({ error: "invalid before" }, 400);
		before = parsed;
	}

	const result = await env.DB.prepare(NODE_SESSIONS_SQL)
		.bind(nodeId, before, before, limit + 1)
		.all<SessionRow>();
	const rows = result.results;
	const hasMore = rows.length > limit;
	const page = hasMore ? rows.slice(0, limit) : rows;

	return json({
		sessions: page.map((row) => ({
			id: row.id,
			startedAt: row.started_at,
			endedAt: row.ended_at,
			durationMs: row.ended_at === null ? null : row.ended_at - row.started_at,
			endReason: row.end_reason,
		})),
		nextBefore: hasMore && page.length > 0 ? page[page.length - 1]!.started_at : null,
	});
}
