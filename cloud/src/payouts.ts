import { authenticateRequest, isAdminEmail, json, normalizeEmail } from "./auth";
import { parsePaging } from "./market";

export const MICRO_PER_USD = 1_000_000;
export const HOLD_MS = 14 * 24 * 60 * 60 * 1000;
export const MIN_PAYOUT_MICRO = 10 * MICRO_PER_USD;
const HOLD_DAYS = 14;
const ADMIN_LIST_LIMIT = 200;

interface PayoutMethodRow {
	kind: string;
	bank_name: string | null;
	account_number: string | null;
	account_holder: string | null;
	paypal_email: string | null;
}

type PayoutMethod =
	| { kind: "bank"; bankName: string; accountNumber: string; accountHolder: string }
	| { kind: "paypal"; paypalEmail: string };

interface PayoutRow {
	id: string;
	account_id: string;
	amount_micro: number;
	status: string;
	method_json: string;
	requested_at: number;
	decided_at: number | null;
	reference: string | null;
	reason: string | null;
}

interface AdminPayoutRow extends PayoutRow {
	email: string;
}

const AVAILABLE_SUBQUERY = `
	SELECT
		COALESCE((SELECT SUM(s.host_share_micro)
			FROM node_sessions s
			JOIN nodes n ON n.id = s.node_id
			WHERE n.owner_id = ? AND s.ended_at IS NOT NULL
				AND s.ended_at <= ? AND s.host_share_micro > 0), 0)
		- COALESCE((SELECT SUM(p.amount_micro)
			FROM payouts p
			WHERE p.account_id = ? AND p.status IN ('requested', 'paid')), 0) AS available
`;

const INSERT_PAYOUT_SQL = `
	INSERT INTO payouts (id, account_id, amount_micro, status, method_json, requested_at)
	SELECT ?, ?, e.available, 'requested', ?, ?
	FROM (${AVAILABLE_SUBQUERY}) e
	WHERE e.available >= ?
		AND EXISTS (SELECT 1 FROM payout_methods WHERE account_id = ?)
`;

const AVAILABLE_SQL = `
	SELECT e.available FROM (${AVAILABLE_SUBQUERY}) e
`;

function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
	return request
		.json()
		.then((body) => {
			if (!body || typeof body !== "object" || Array.isArray(body)) return null;
			return body as Record<string, unknown>;
		})
		.catch(() => null);
}

function isUniqueConstraintError(error: unknown): boolean {
	const message = error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : String(error);
	return /unique constraint failed/i.test(message);
}

function parsePayoutMethod(body: Record<string, unknown>): PayoutMethod | { error: string } {
	if (body.kind === "bank") {
		const bankName = typeof body.bankName === "string" ? body.bankName.trim() : "";
		if (bankName.length < 1 || bankName.length > 100) return { error: "invalid bankName" };
		const accountNumber = typeof body.accountNumber === "string" ? body.accountNumber.trim() : "";
		if (!/^[0-9 -]{4,40}$/.test(accountNumber)) return { error: "invalid accountNumber" };
		const accountHolder = typeof body.accountHolder === "string" ? body.accountHolder.trim() : "";
		if (accountHolder.length < 1 || accountHolder.length > 100) return { error: "invalid accountHolder" };
		return { kind: "bank", bankName, accountNumber, accountHolder };
	}
	if (body.kind === "paypal") {
		const paypalEmail = typeof body.paypalEmail === "string" ? normalizeEmail(body.paypalEmail) : null;
		if (!paypalEmail) return { error: "invalid paypalEmail" };
		return { kind: "paypal", paypalEmail };
	}
	return { error: "invalid kind" };
}

function methodFromRow(row: PayoutMethodRow): PayoutMethod {
	if (row.kind === "bank") {
		return {
			kind: "bank",
			bankName: row.bank_name ?? "",
			accountNumber: row.account_number ?? "",
			accountHolder: row.account_holder ?? "",
		};
	}
	return { kind: "paypal", paypalEmail: row.paypal_email ?? "" };
}

function toPayout(row: PayoutRow) {
	return {
		id: row.id,
		amount: row.amount_micro / MICRO_PER_USD,
		status: row.status,
		method: JSON.parse(row.method_json) as PayoutMethod,
		requestedAt: row.requested_at,
		decidedAt: row.decided_at,
		reference: row.reference,
		reason: row.reason,
	};
}

function decodePayoutId(raw: string): string | null {
	let decoded: string;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		return null;
	}
	if (!decoded || decoded.includes("/") || decoded.length > 128) return null;
	return decoded;
}

async function getPayoutById(db: D1Database, id: string): Promise<PayoutRow | null> {
	return db
		.prepare(
			"SELECT id, account_id, amount_micro, status, method_json, requested_at, decided_at, reference, reason FROM payouts WHERE id = ?",
		)
		.bind(id)
		.first<PayoutRow>();
}

export async function handleEarnings(request: Request, env: Env): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const paging = parsePaging(new URL(request.url));
	if ("error" in paging) return json({ error: paging.error }, 400);

	const accountId = auth.account.id;
	const now = Date.now();
	const cutoff = now - HOLD_MS;

	const shareResult = await env.DB.prepare(
		`SELECT
			COALESCE(SUM(CASE WHEN s.ended_at > ? THEN s.host_share_micro ELSE 0 END), 0) AS pending_micro,
			COALESCE(SUM(CASE WHEN s.ended_at <= ? THEN s.host_share_micro ELSE 0 END), 0) AS matured_micro,
			MIN(CASE WHEN s.ended_at > ? THEN s.ended_at END) AS next_ended_at
		FROM node_sessions s
		JOIN nodes n ON n.id = s.node_id
		WHERE n.owner_id = ? AND s.ended_at IS NOT NULL AND s.host_share_micro > 0`,
	)
		.bind(cutoff, cutoff, cutoff, accountId)
		.first<{ pending_micro: number; matured_micro: number; next_ended_at: number | null }>();

	const payoutSums = await env.DB.prepare(
		`SELECT
			COALESCE(SUM(CASE WHEN status = 'requested' THEN amount_micro ELSE 0 END), 0) AS requested_micro,
			COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_micro ELSE 0 END), 0) AS paid_micro
		FROM payouts WHERE account_id = ?`,
	)
		.bind(accountId)
		.first<{ requested_micro: number; paid_micro: number }>();

	const methodRow = await env.DB.prepare(
		"SELECT kind, bank_name, account_number, account_holder, paypal_email FROM payout_methods WHERE account_id = ?",
	)
		.bind(accountId)
		.first<PayoutMethodRow>();

	const openRow = await env.DB.prepare(
		`SELECT id, account_id, amount_micro, status, method_json, requested_at, decided_at, reference, reason
		FROM payouts WHERE account_id = ? AND status = 'requested' LIMIT 1`,
	)
		.bind(accountId)
		.first<PayoutRow>();

	const pageResult = await env.DB.prepare(
		`SELECT id, account_id, amount_micro, status, method_json, requested_at, decided_at, reference, reason
		FROM payouts
		WHERE account_id = ? AND (? IS NULL OR requested_at < ?)
		ORDER BY requested_at DESC, id DESC
		LIMIT ?`,
	)
		.bind(accountId, paging.before, paging.before, paging.limit + 1)
		.all<PayoutRow>();
	const rows = pageResult.results;
	const hasMore = rows.length > paging.limit;
	const page = hasMore ? rows.slice(0, paging.limit) : rows;

	const pendingMicro = shareResult?.pending_micro ?? 0;
	const maturedMicro = shareResult?.matured_micro ?? 0;
	const requestedMicro = payoutSums?.requested_micro ?? 0;
	const paidMicro = payoutSums?.paid_micro ?? 0;
	const availableMicro = maturedMicro - requestedMicro - paidMicro;
	const totalMicro = pendingMicro + maturedMicro;
	const nextEndedAt = shareResult?.next_ended_at ?? null;

	return json({
		pending: pendingMicro / MICRO_PER_USD,
		available: availableMicro / MICRO_PER_USD,
		requested: requestedMicro / MICRO_PER_USD,
		paid: paidMicro / MICRO_PER_USD,
		total: totalMicro / MICRO_PER_USD,
		minimumPayout: MIN_PAYOUT_MICRO / MICRO_PER_USD,
		holdDays: HOLD_DAYS,
		nextAvailableAt: nextEndedAt === null ? null : nextEndedAt + HOLD_MS,
		method: methodRow ? methodFromRow(methodRow) : null,
		openPayout: openRow ? toPayout(openRow) : null,
		payouts: page.map(toPayout),
		nextBefore: hasMore && page.length > 0 ? page[page.length - 1]!.requested_at : null,
	});
}

export async function handleUpdatePayoutMethod(request: Request, env: Env): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const body = await readJsonObject(request);
	if (!body) return json({ error: "invalid body" }, 400);
	const method = parsePayoutMethod(body);
	if ("error" in method) return json({ error: method.error }, 400);
	const bank = method.kind === "bank" ? method : null;
	const paypal = method.kind === "paypal" ? method : null;
	await env.DB.prepare(
		`INSERT INTO payout_methods (account_id, kind, bank_name, account_number, account_holder, paypal_email, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(account_id) DO UPDATE SET
			kind = excluded.kind,
			bank_name = excluded.bank_name,
			account_number = excluded.account_number,
			account_holder = excluded.account_holder,
			paypal_email = excluded.paypal_email,
			updated_at = excluded.updated_at`,
	)
		.bind(
			auth.account.id,
			method.kind,
			bank?.bankName ?? null,
			bank?.accountNumber ?? null,
			bank?.accountHolder ?? null,
			paypal?.paypalEmail ?? null,
			Date.now(),
		)
		.run();
	return json(method);
}

export async function handleRequestPayout(request: Request, env: Env): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const accountId = auth.account.id;
	const methodRow = await env.DB.prepare(
		"SELECT kind, bank_name, account_number, account_holder, paypal_email FROM payout_methods WHERE account_id = ?",
	)
		.bind(accountId)
		.first<PayoutMethodRow>();
	if (!methodRow) return json({ error: "no payout method" }, 400);

	const now = Date.now();
	const cutoff = now - HOLD_MS;
	const payoutId = crypto.randomUUID();
	const methodJson = JSON.stringify(methodFromRow(methodRow));

	let inserted = false;
	try {
		const result = await env.DB.prepare(INSERT_PAYOUT_SQL)
			.bind(payoutId, accountId, methodJson, now, accountId, cutoff, accountId, MIN_PAYOUT_MICRO, accountId)
			.run();
		inserted = (result.meta.changes ?? 0) > 0;
	} catch (error) {
		if (isUniqueConstraintError(error)) return json({ error: "open payout exists" }, 409);
		throw error;
	}

	if (!inserted) {
		const open = await env.DB.prepare(
			"SELECT 1 AS found FROM payouts WHERE account_id = ? AND status = 'requested' LIMIT 1",
		)
			.bind(accountId)
			.first<{ found: number }>();
		if (open) return json({ error: "open payout exists" }, 409);
		const methodStill = await env.DB.prepare("SELECT 1 AS found FROM payout_methods WHERE account_id = ?")
			.bind(accountId)
			.first<{ found: number }>();
		if (!methodStill) return json({ error: "no payout method" }, 400);
		const available = await env.DB.prepare(AVAILABLE_SQL)
			.bind(accountId, cutoff, accountId)
			.first<{ available: number }>();
		return json({ error: "below minimum", available: (available?.available ?? 0) / MICRO_PER_USD }, 400);
	}

	const row = await getPayoutById(env.DB, payoutId);
	if (!row) return json({ error: "not found" }, 404);
	return json(toPayout(row));
}

export async function handleAdminPayouts(request: Request, env: Env): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	if (!isAdminEmail(env.ADMIN_EMAILS, auth.account.email)) return json({ error: "forbidden" }, 403);

	const status = new URL(request.url).searchParams.get("status") ?? "requested";
	if (status !== "requested" && status !== "paid" && status !== "rejected") {
		return json({ error: "invalid status" }, 400);
	}
	const order = status === "requested" ? "p.requested_at ASC, p.id ASC" : "p.requested_at DESC, p.id DESC";
	const result = await env.DB.prepare(
		`SELECT p.id, p.account_id, a.email, p.amount_micro, p.status, p.method_json,
			p.requested_at, p.decided_at, p.reference, p.reason
		FROM payouts p
		JOIN accounts a ON a.id = p.account_id
		WHERE p.status = ?
		ORDER BY ${order}
		LIMIT ?`,
	)
		.bind(status, ADMIN_LIST_LIMIT)
		.all<AdminPayoutRow>();
	return json(result.results.map((row) => ({ ...toPayout(row), accountId: row.account_id, email: row.email })));
}

export async function handleAdminPayoutDecision(
	request: Request,
	env: Env,
	rawId: string,
	action: "paid" | "reject",
): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	if (!isAdminEmail(env.ADMIN_EMAILS, auth.account.email)) return json({ error: "forbidden" }, 403);
	const id = decodePayoutId(rawId);
	if (!id) return json({ error: "not found" }, 404);

	const body = await readJsonObject(request);
	if (!body) return json({ error: "invalid body" }, 400);
	const now = Date.now();
	let result: D1Result;
	if (action === "paid") {
		const reference = typeof body.reference === "string" ? body.reference.trim() : "";
		if (reference.length < 1 || reference.length > 200) return json({ error: "invalid reference" }, 400);
		result = await env.DB.prepare(
			"UPDATE payouts SET status = 'paid', decided_at = ?, reference = ?, reason = NULL WHERE id = ? AND status = 'requested'",
		)
			.bind(now, reference, id)
			.run();
	} else {
		const reason = typeof body.reason === "string" ? body.reason.trim() : "";
		if (reason.length < 1 || reason.length > 500) return json({ error: "invalid reason" }, 400);
		result = await env.DB.prepare(
			"UPDATE payouts SET status = 'rejected', decided_at = ?, reason = ?, reference = NULL WHERE id = ? AND status = 'requested'",
		)
			.bind(now, reason, id)
			.run();
	}
	if (!result.meta.changes) {
		const existing = await env.DB.prepare("SELECT id FROM payouts WHERE id = ?")
			.bind(id)
			.first<{ id: string }>();
		if (!existing) return json({ error: "not found" }, 404);
		return json({ error: "payout already decided" }, 409);
	}
	const row = await getPayoutById(env.DB, id);
	if (!row) return json({ error: "not found" }, 404);
	return json(toPayout(row));
}
