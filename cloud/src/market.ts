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
	billable_ms: number | null;
	cost_micro: number | null;
	host_share_micro: number | null;
}

interface DeveloperSessionRow {
	id: string;
	node_id: string;
	name: string;
	device_model: string;
	started_at: number;
	ended_at: number | null;
	billable_ms: number | null;
	price_micro_per_hour: number | null;
	cost_micro: number | null;
	end_reason: string | null;
}

interface DeveloperUsageRow {
	month_sessions: number;
	month_billable_ms: number;
	month_cost_micro: number;
	all_sessions: number;
	all_billable_ms: number;
	all_cost_micro: number;
}

interface HostUsageRow {
	month_sessions: number;
	month_billable_ms: number;
	month_earnings_micro: number;
	all_sessions: number;
	all_billable_ms: number;
	all_earnings_micro: number;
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
	SELECT id, started_at, ended_at, end_reason, billable_ms, cost_micro, host_share_micro
	FROM node_sessions
	WHERE node_id = ? AND (? IS NULL OR started_at < ?)
	ORDER BY started_at DESC, id DESC
	LIMIT ?
`;

const MY_SESSIONS_SQL = `
	SELECT s.id, s.node_id, n.name, n.device_model, s.started_at, s.ended_at,
		s.billable_ms, s.price_micro_per_hour, s.cost_micro, s.end_reason
	FROM node_sessions s
	JOIN nodes n ON n.id = s.node_id
	WHERE s.developer_id = ? AND (? IS NULL OR s.started_at < ?)
	ORDER BY s.started_at DESC, s.id DESC
	LIMIT ?
`;

const DEVELOPER_USAGE_SQL = `
	SELECT
		COALESCE(SUM(CASE WHEN ended_at >= ? AND ended_at < ? THEN 1 ELSE 0 END), 0) AS month_sessions,
		COALESCE(SUM(CASE WHEN ended_at >= ? AND ended_at < ? THEN billable_ms ELSE 0 END), 0) AS month_billable_ms,
		COALESCE(SUM(CASE WHEN ended_at >= ? AND ended_at < ? THEN cost_micro ELSE 0 END), 0) AS month_cost_micro,
		COUNT(*) AS all_sessions,
		COALESCE(SUM(billable_ms), 0) AS all_billable_ms,
		COALESCE(SUM(cost_micro), 0) AS all_cost_micro
	FROM node_sessions
	WHERE developer_id = ? AND ended_at IS NOT NULL AND cost_micro IS NOT NULL
`;

const HOST_USAGE_SQL = `
	SELECT
		COALESCE(SUM(CASE WHEN s.ended_at >= ? AND s.ended_at < ? THEN 1 ELSE 0 END), 0) AS month_sessions,
		COALESCE(SUM(CASE WHEN s.ended_at >= ? AND s.ended_at < ? THEN s.billable_ms ELSE 0 END), 0) AS month_billable_ms,
		COALESCE(SUM(CASE WHEN s.ended_at >= ? AND s.ended_at < ? THEN s.host_share_micro ELSE 0 END), 0) AS month_earnings_micro,
		COUNT(*) AS all_sessions,
		COALESCE(SUM(s.billable_ms), 0) AS all_billable_ms,
		COALESCE(SUM(s.host_share_micro), 0) AS all_earnings_micro
	FROM node_sessions s
	JOIN nodes n ON n.id = s.node_id
	WHERE n.owner_id = ? AND s.ended_at IS NOT NULL AND s.cost_micro IS NOT NULL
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

export function parsePaging(url: URL): { limit: number; before: number | null } | { error: string } {
	let limit = 20;
	const limitParam = url.searchParams.get("limit");
	if (limitParam !== null) {
		if (!/^\d+$/.test(limitParam)) return { error: "invalid limit" };
		const parsed = Number(limitParam);
		if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 50) {
			return { error: "invalid limit" };
		}
		limit = parsed;
	}

	let before: number | null = null;
	const beforeParam = url.searchParams.get("before");
	if (beforeParam !== null) {
		if (!/^\d+$/.test(beforeParam)) return { error: "invalid before" };
		const parsed = Number(beforeParam);
		if (!Number.isSafeInteger(parsed)) return { error: "invalid before" };
		before = parsed;
	}
	return { limit, before };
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

	const paging = parsePaging(new URL(request.url));
	if ("error" in paging) return json({ error: paging.error }, 400);

	const result = await env.DB.prepare(NODE_SESSIONS_SQL)
		.bind(nodeId, paging.before, paging.before, paging.limit + 1)
		.all<SessionRow>();
	const rows = result.results;
	const hasMore = rows.length > paging.limit;
	const page = hasMore ? rows.slice(0, paging.limit) : rows;

	return json({
		sessions: page.map((row) => ({
			id: row.id,
			startedAt: row.started_at,
			endedAt: row.ended_at,
			durationMs: row.ended_at === null ? null : row.ended_at - row.started_at,
			endReason: row.end_reason,
			billableMs: row.ended_at === null ? null : row.billable_ms,
			costCredits: row.ended_at === null || row.cost_micro === null ? null : row.cost_micro / 1_000_000,
			hostShareCredits:
				row.ended_at === null || row.host_share_micro === null ? null : row.host_share_micro / 1_000_000,
		})),
		nextBefore: hasMore && page.length > 0 ? page[page.length - 1]!.started_at : null,
	});
}

export async function handleMySessions(request: Request, env: Env): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const paging = parsePaging(new URL(request.url));
	if ("error" in paging) return json({ error: paging.error }, 400);

	const result = await env.DB.prepare(MY_SESSIONS_SQL)
		.bind(auth.account.id, paging.before, paging.before, paging.limit + 1)
		.all<DeveloperSessionRow>();
	const rows = result.results;
	const hasMore = rows.length > paging.limit;
	const page = hasMore ? rows.slice(0, paging.limit) : rows;

	return json({
		sessions: page.map((row) => ({
			id: row.id,
			nodeId: row.node_id,
			nodeName: row.name === "" ? row.device_model : row.name,
			startedAt: row.started_at,
			endedAt: row.ended_at,
			billableMs: row.ended_at === null ? null : row.billable_ms,
			pricePerHour: row.price_micro_per_hour === null ? null : row.price_micro_per_hour / 1_000_000,
			costCredits: row.ended_at === null || row.cost_micro === null ? null : row.cost_micro / 1_000_000,
			endReason: row.end_reason,
		})),
		nextBefore: hasMore && page.length > 0 ? page[page.length - 1]!.started_at : null,
	});
}

export async function handleMyUsage(request: Request, env: Env): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const now = new Date();
	const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
	const monthEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);

	const developer =
		(await env.DB.prepare(DEVELOPER_USAGE_SQL)
			.bind(monthStart, monthEnd, monthStart, monthEnd, monthStart, monthEnd, auth.account.id)
			.first<DeveloperUsageRow>()) ?? {
			month_sessions: 0,
			month_billable_ms: 0,
			month_cost_micro: 0,
			all_sessions: 0,
			all_billable_ms: 0,
			all_cost_micro: 0,
		};
	const host =
		(await env.DB.prepare(HOST_USAGE_SQL)
			.bind(monthStart, monthEnd, monthStart, monthEnd, monthStart, monthEnd, auth.account.id)
			.first<HostUsageRow>()) ?? {
			month_sessions: 0,
			month_billable_ms: 0,
			month_earnings_micro: 0,
			all_sessions: 0,
			all_billable_ms: 0,
			all_earnings_micro: 0,
		};

	return json({
		developer: {
			month: {
				sessions: developer.month_sessions,
				billableMs: developer.month_billable_ms,
				costCredits: developer.month_cost_micro / 1_000_000,
			},
			allTime: {
				sessions: developer.all_sessions,
				billableMs: developer.all_billable_ms,
				costCredits: developer.all_cost_micro / 1_000_000,
			},
		},
		host: {
			month: {
				sessions: host.month_sessions,
				billableMs: host.month_billable_ms,
				earningsCredits: host.month_earnings_micro / 1_000_000,
			},
			allTime: {
				sessions: host.all_sessions,
				billableMs: host.all_billable_ms,
				earningsCredits: host.all_earnings_micro / 1_000_000,
			},
		},
	});
}
