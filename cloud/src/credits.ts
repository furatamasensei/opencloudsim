import { authenticateRequest, json } from "./auth";
import { dodo } from "./dodo";
import { parsePaging } from "./market";

const MICRO_PER_CREDIT = 1_000_000;

const PACKS = [
	{ id: "pack_10", credits: 10, envKey: "DODO_PRODUCT_PACK_10" },
	{ id: "pack_25", credits: 25, envKey: "DODO_PRODUCT_PACK_25" },
	{ id: "pack_50", credits: 50, envKey: "DODO_PRODUCT_PACK_50" },
	{ id: "pack_100", credits: 100, envKey: "DODO_PRODUCT_PACK_100" },
] as const;

interface ConfiguredPack {
	id: (typeof PACKS)[number]["id"];
	credits: number;
	productId: string;
}

function configuredPacks(env: Env): ConfiguredPack[] {
	const packs: ConfiguredPack[] = [];
	for (const pack of PACKS) {
		const productId = env[pack.envKey].trim();
		if (productId) packs.push({ id: pack.id, credits: pack.credits, productId });
	}
	return packs;
}

function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
	return request
		.json()
		.then((body) => {
			if (!body || typeof body !== "object" || Array.isArray(body)) return null;
			return body as Record<string, unknown>;
		})
		.catch(() => null);
}

function packForPayment(env: Env, cart: unknown): ConfiguredPack | null {
	if (!Array.isArray(cart) || cart.length !== 1) return null;
	const item = cart[0] as { product_id?: unknown } | null | undefined;
	const productId = item?.product_id;
	if (typeof productId !== "string") return null;
	return configuredPacks(env).find((pack) => pack.productId === productId) ?? null;
}

function isUniqueConstraintError(error: unknown): boolean {
	const message =
		error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : String(error);
	return /unique constraint failed/i.test(message);
}

export async function handleCredits(request: Request, env: Env): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const paging = parsePaging(new URL(request.url));
	if ("error" in paging) return json({ error: paging.error }, 400);

	const account = await env.DB.prepare("SELECT balance_micro FROM accounts WHERE id = ?")
		.bind(auth.account.id)
		.first<{ balance_micro: number }>();
	const result = await env.DB.prepare(
		`SELECT id, kind, amount_micro, session_id, created_at
		 FROM credit_entries
		 WHERE account_id = ? AND (? IS NULL OR created_at < ?)
		 ORDER BY created_at DESC, id DESC
		 LIMIT ?`,
	)
		.bind(auth.account.id, paging.before, paging.before, paging.limit + 1)
		.all<{
			id: string;
			kind: string;
			amount_micro: number;
			session_id: string | null;
			created_at: number;
		}>();
	const rows = result.results;
	const hasMore = rows.length > paging.limit;
	const page = hasMore ? rows.slice(0, paging.limit) : rows;

	return json({
		balance: (account?.balance_micro ?? 0) / MICRO_PER_CREDIT,
		packs: configuredPacks(env).map(({ id, credits }) => ({ id, credits })),
		entries: page.map((row) => ({
			id: row.id,
			kind: row.kind,
			amount: row.amount_micro / MICRO_PER_CREDIT,
			sessionId: row.session_id,
			createdAt: row.created_at,
		})),
		nextBefore: hasMore && page.length > 0 ? page[page.length - 1]!.created_at : null,
	});
}

export async function handleCreditsCheckout(request: Request, env: Env): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const body = await readJsonObject(request);
	if (!body || typeof body.pack !== "string") return json({ error: "invalid pack" }, 400);
	const packId = body.pack;
	const pack = configuredPacks(env).find((item) => item.id === packId);
	if (!pack) return json({ error: "invalid pack" }, 400);

	const base = env.PUBLIC_BASE_URL.replace(/\/+$/, "");
	try {
		const checkoutUrl = await dodo.createCheckoutSession(env, {
			productId: pack.productId,
			email: auth.account.email,
			accountId: auth.account.id,
			returnUrl: `${base}/?credits=1&paid=1`,
		});
		return json({ checkoutUrl });
	} catch (error) {
		console.error("dodo checkout session failed", error);
		return json({ error: "checkout unavailable" }, 502);
	}
}

export async function handleDodoWebhook(request: Request, env: Env): Promise<Response> {
	const rawBody = await request.text();
	const headers = {
		"webhook-id": request.headers.get("webhook-id") ?? "",
		"webhook-signature": request.headers.get("webhook-signature") ?? "",
		"webhook-timestamp": request.headers.get("webhook-timestamp") ?? "",
	};
	let event: ReturnType<typeof dodo.verifyWebhook>;
	try {
		event = dodo.verifyWebhook(env, rawBody, headers);
	} catch {
		return json({ error: "invalid signature" }, 401);
	}

	if (event.type !== "payment.succeeded") return json({ ok: true });
	const payment = event.data;
	const webhookId = headers["webhook-id"];
	const paymentId = payment.payment_id;
	const accountId = payment.metadata?.account_id;
	if (typeof paymentId !== "string" || paymentId.length === 0) {
		console.warn("dodo webhook ignored: missing payment id", { webhookId });
		return json({ ok: true });
	}
	if (typeof accountId !== "string" || accountId.length === 0) {
		console.warn("dodo webhook ignored: missing account_id", { webhookId, paymentId });
		return json({ ok: true });
	}
	const pack = packForPayment(env, payment.product_cart);
	if (!pack) {
		console.warn("dodo webhook ignored: unknown product", { webhookId, paymentId });
		return json({ ok: true });
	}
	const account = await env.DB.prepare("SELECT id FROM accounts WHERE id = ?")
		.bind(accountId)
		.first<{ id: string }>();
	if (!account) {
		console.warn("dodo webhook ignored: account not found", { webhookId, paymentId });
		return json({ ok: true });
	}
	const existing = await env.DB.prepare(
		`SELECT 1 AS found FROM webhook_events WHERE webhook_id = ?
		 UNION ALL
		 SELECT 1 AS found FROM credit_entries WHERE payment_id = ?
		 LIMIT 1`,
	)
		.bind(webhookId, paymentId)
		.first<{ found: number }>();
	if (existing) return json({ ok: true });

	const amountMicro = pack.credits * MICRO_PER_CREDIT;
	const entryId = crypto.randomUUID();
	const now = Date.now();
	try {
		await env.DB.batch([
			env.DB.prepare("INSERT INTO webhook_events (webhook_id, received_at) VALUES (?, ?)").bind(
				webhookId,
				now,
			),
			env.DB.prepare(
				`INSERT INTO credit_entries (id, account_id, kind, amount_micro, payment_id, session_id, created_at)
				 SELECT ?, ?, 'topup', ?, ?, NULL, ?
				 WHERE EXISTS (SELECT 1 FROM accounts WHERE id = ?)`,
			).bind(entryId, accountId, amountMicro, paymentId, now, accountId),
			env.DB.prepare(
				`UPDATE accounts SET balance_micro = balance_micro + ?
				 WHERE id = ? AND EXISTS (SELECT 1 FROM credit_entries WHERE id = ?)`,
			).bind(amountMicro, accountId, entryId),
		]);
	} catch (error) {
		if (isUniqueConstraintError(error)) return json({ ok: true });
		throw error;
	}
	return json({ ok: true });
}
