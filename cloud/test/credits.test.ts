import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, test, vi } from "vitest";
import { dodo } from "../src/dodo";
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
	withTimeout,
} from "./helpers";

interface SessionRow {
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

interface CreditEntryRow {
	id: string;
	account_id: string;
	kind: string;
	amount_micro: number;
	payment_id: string | null;
	session_id: string | null;
	created_at: number;
}

interface CreditsResponse {
	balance: number;
	packs: Array<{ id: string; credits: number }>;
	entries: Array<{
		id: string;
		kind: string;
		amount: number;
		sessionId: string | null;
		createdAt: number;
	}>;
	nextBefore: number | null;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function closeSocket(ws: WebSocket): void {
	try {
		ws.close();
	} catch {}
}

async function sessionRows(nodeId: string): Promise<SessionRow[]> {
	const result = await env.DB.prepare("SELECT * FROM node_sessions WHERE node_id = ? ORDER BY started_at")
		.bind(nodeId)
		.all<SessionRow>();
	return result.results;
}

async function sessionCount(nodeId: string): Promise<number> {
	const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM node_sessions WHERE node_id = ?")
		.bind(nodeId)
		.first<{ count: number }>();
	return row?.count ?? 0;
}

async function accountBalance(accountId: string): Promise<number> {
	const row = await env.DB.prepare("SELECT balance_micro FROM accounts WHERE id = ?")
		.bind(accountId)
		.first<{ balance_micro: number }>();
	return row?.balance_micro ?? 0;
}

async function entriesFor(accountId: string): Promise<CreditEntryRow[]> {
	const result = await env.DB.prepare(
		"SELECT id, account_id, kind, amount_micro, payment_id, session_id, created_at FROM credit_entries WHERE account_id = ? ORDER BY created_at DESC, id DESC",
	)
		.bind(accountId)
		.all<CreditEntryRow>();
	return result.results;
}

async function assertLedger(accountId: string, expectedEntries?: number): Promise<void> {
	const balance = await accountBalance(accountId);
	const row = await env.DB.prepare(
		"SELECT COALESCE(SUM(amount_micro), 0) AS total, COUNT(*) AS count FROM credit_entries WHERE account_id = ?",
	)
		.bind(accountId)
		.first<{ total: number; count: number }>();
	expect(row).not.toBeNull();
	expect(row!.total).toBe(balance);
	if (expectedEntries !== undefined) expect(row!.count).toBe(expectedEntries);
}

async function insertCreditEntry(
	accountId: string,
	input: { kind: string; amountMicro: number; createdAt: number; paymentId?: string; sessionId?: string },
): Promise<string> {
	const id = crypto.randomUUID();
	await env.DB.batch([
		env.DB.prepare(
			"INSERT INTO credit_entries (id, account_id, kind, amount_micro, payment_id, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		).bind(id, accountId, input.kind, input.amountMicro, input.paymentId ?? null, input.sessionId ?? null, input.createdAt),
		env.DB.prepare("UPDATE accounts SET balance_micro = balance_micro + ? WHERE id = ?").bind(
			input.amountMicro,
			accountId,
		),
	]);
	return id;
}

function base64Bytes(value: string): Uint8Array {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

function bytesBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

async function signWebhook(
	body: string,
	options: { id?: string; timestamp?: number; secret?: string } = {},
): Promise<{ id: string; headers: Record<string, string> }> {
	const id = options.id ?? `wh_${crypto.randomUUID()}`;
	const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
	const secret = options.secret ?? env.DODO_PAYMENTS_WEBHOOK_KEY;
	const keyText = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
	const key = await crypto.subtle.importKey(
		"raw",
		base64Bytes(keyText),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		"HMAC",
		key,
		new TextEncoder().encode(`${id}.${timestamp}.${body}`),
	);
	return {
		id,
		headers: {
			"webhook-id": id,
			"webhook-timestamp": String(timestamp),
			"webhook-signature": `v1,${bytesBase64(new Uint8Array(signature))}`,
		},
	};
}

function paymentEvent(input: {
	paymentId?: string;
	productId?: string | null;
	accountId?: string;
	metadata?: Record<string, unknown>;
	productCart?: unknown;
}) {
	const metadata =
		input.metadata !== undefined
			? input.metadata
			: input.accountId !== undefined
				? { account_id: input.accountId }
				: {};
	const productCart =
		input.productCart !== undefined
			? input.productCart
			: input.productId === null
				? []
				: [{ product_id: input.productId ?? env.DODO_PRODUCT_PACK_10, quantity: 1 }];
	return {
		type: "payment.succeeded",
		business_id: "bus_test",
		timestamp: new Date().toISOString(),
		data: {
			payment_id: input.paymentId ?? `pay_${crypto.randomUUID()}`,
			metadata,
			product_cart: productCart,
			total_amount: 1000,
			currency: "USD",
		},
	};
}

async function postWebhook(
	payload: unknown,
	options: { id?: string; headers?: Record<string, string>; secret?: string } = {},
): Promise<Response> {
	const body = JSON.stringify(payload);
	const headers = options.headers ?? (await signWebhook(body, { id: options.id, secret: options.secret })).headers;
	return api("/api/webhooks/dodo", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body,
	});
}

async function relayAlarmState(nodeId: string) {
	const stub = env.NODE_RELAY.getByName(nodeId);
	return runInDurableObject(stub, async (_instance, state) => ({
		alarm: await state.storage.getAlarm(),
		allowedMs: await state.storage.get<number>("allowedMs"),
		cutoffAt: await state.storage.get<number>("cutoffAt"),
		pausedMs: await state.storage.get<number>("pausedMs"),
		pausedSince: await state.storage.get<number>("pausedSince"),
		startedAt: await state.storage.get<number>("startedAt"),
	}));
}

async function startPricedNode(hostToken: string, nodeId: string, priceMicroPerHour: number) {
	const model = `CreditModel-${crypto.randomUUID()}`;
	await env.DB.prepare("INSERT INTO device_prices (device_model, micro_credits_per_hour) VALUES (?, ?)")
		.bind(model, priceMicroPerHour)
		.run();
	const node = await startNode(hostToken, nodeId, { deviceModel: model, iosVersion: "18.2" });
	return { node, model };
}

function configuredPacks() {
	return [
		{ id: "pack_10", productId: env.DODO_PRODUCT_PACK_10, credits: 10 },
		{ id: "pack_25", productId: env.DODO_PRODUCT_PACK_25, credits: 25 },
		{ id: "pack_50", productId: env.DODO_PRODUCT_PACK_50, credits: 50 },
		{ id: "pack_100", productId: env.DODO_PRODUCT_PACK_100, credits: 100 },
	]
		.filter((pack) => pack.productId.trim().length > 0)
		.map(({ id, credits }) => ({ id, credits }));
}

async function waitForMessage(
	messages: string[],
	predicate: (message: Record<string, unknown>) => boolean,
	label: string,
): Promise<Record<string, unknown>> {
	return waitFor(() => messages.map(parseMessage).find(predicate) ?? null, 4000, label);
}

describe("credits - API", () => {
	test("GET /api/credits returns balance, configured packs and paged newest-first history", async () => {
		const account = await signup();
		expect((await api("/api/credits")).status).toBe(401);

		const emptyResponse = await api("/api/credits", { headers: bearer(account.token) });
		expect(emptyResponse.status).toBe(200);
		expect(await emptyResponse.json()).toEqual({
			balance: 0,
			packs: configuredPacks(),
			entries: [],
			nextBefore: null,
		});

		const base = Date.now() - 100_000;
		const e1 = await insertCreditEntry(account.account.id, {
			kind: "topup",
			amountMicro: 10_000_000,
			createdAt: base + 1000,
			paymentId: `pay_${crypto.randomUUID()}`,
		});
		const e2 = await insertCreditEntry(account.account.id, {
			kind: "topup",
			amountMicro: 25_000_000,
			createdAt: base + 2000,
			paymentId: `pay_${crypto.randomUUID()}`,
		});
		const e3 = await insertCreditEntry(account.account.id, {
			kind: "adjustment",
			amountMicro: -1_250_000,
			createdAt: base + 3000,
		});
		await assertLedger(account.account.id, 3);

		const page1Response = await api("/api/credits?limit=2", { headers: bearer(account.token) });
		expect(page1Response.status).toBe(200);
		const page1 = (await page1Response.json()) as CreditsResponse;
		expect(page1).toEqual({
			balance: 33.75,
			packs: configuredPacks(),
			entries: [
				{ id: e3, kind: "adjustment", amount: -1.25, sessionId: null, createdAt: base + 3000 },
				{ id: e2, kind: "topup", amount: 25, sessionId: null, createdAt: base + 2000 },
			],
			nextBefore: base + 2000,
		});
		expect(Object.keys(page1.entries[0]!).sort()).toEqual([
			"amount",
			"createdAt",
			"id",
			"kind",
			"sessionId",
		]);

		const page2 = (await (
			await api(`/api/credits?before=${base + 2000}&limit=2`, { headers: bearer(account.token) })
		).json()) as CreditsResponse;
		expect(page2.entries.map((entry) => entry.id)).toEqual([e1]);
		expect(page2.nextBefore).toBeNull();

		for (const query of ["limit=0", "limit=51", "limit=abc", "before=abc", "before=-1"]) {
			expect((await api(`/api/credits?${query}`, { headers: bearer(account.token) })).status).toBe(400);
		}
	});

	test("POST /api/credits/checkout validates the pack and creates a Dodo checkout for the account", async () => {
		const account = await signup();
		const unauth = await api("/api/credits/checkout", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({ pack: "pack_10" }),
		});
		expect(unauth.status).toBe(401);

		const spy = vi
			.spyOn(dodo, "createCheckoutSession")
			.mockResolvedValue("https://test.checkout.dodopayments.com/session/cks_test");
		try {
			for (const body of [
				"{",
				"[]",
				"{}",
				JSON.stringify({ pack: "pack_5" }),
				JSON.stringify({ pack: 10 }),
			]) {
				const response = await api("/api/credits/checkout", {
					method: "POST",
					headers: { ...bearer(account.token), ...jsonHeaders() },
					body,
				});
				expect(response.status).toBe(400);
			}
			expect(spy).not.toHaveBeenCalled();

			const response = await api("/api/credits/checkout", {
				method: "POST",
				headers: { ...bearer(account.token), ...jsonHeaders() },
				body: JSON.stringify({ pack: "pack_25" }),
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				checkoutUrl: "https://test.checkout.dodopayments.com/session/cks_test",
			});
			expect(spy).toHaveBeenCalledTimes(1);
			expect(spy).toHaveBeenCalledWith(env, {
				productId: env.DODO_PRODUCT_PACK_25,
				email: account.account.email,
				accountId: account.account.id,
				returnUrl: `${env.PUBLIC_BASE_URL}/?credits=1&paid=1`,
			});
		} finally {
			spy.mockRestore();
		}
	});
});

describe("credits - Dodo webhook", () => {
	test("rejects missing, forged or wrong-secret signatures with 401 and credits nothing", async () => {
		const account = await signup();
		const payload = paymentEvent({
			accountId: account.account.id,
			productId: env.DODO_PRODUCT_PACK_10,
		});
		const body = JSON.stringify(payload);
		const timestamp = String(Math.floor(Date.now() / 1000));

		const missing = await api("/api/webhooks/dodo", {
			method: "POST",
			headers: jsonHeaders(),
			body,
		});
		expect(missing.status).toBe(401);

		const forged = await api("/api/webhooks/dodo", {
			method: "POST",
			headers: {
				...jsonHeaders(),
				"webhook-id": "wh_forged",
				"webhook-timestamp": timestamp,
				"webhook-signature": "v1,AAAA",
			},
			body,
		});
		expect(forged.status).toBe(401);

		const wrongSecret = await postWebhook(payload, {
			id: "wh_wrong_secret",
			secret: `whsec_${btoa("wrong-secret")}`,
		});
		expect(wrongSecret.status).toBe(401);

		const signedForOther = await signWebhook(
			JSON.stringify({ ...payload, data: { ...payload.data, payment_id: "pay_other" } }),
			{ id: "wh_tampered" },
		);
		const tampered = await api("/api/webhooks/dodo", {
			method: "POST",
			headers: { ...jsonHeaders(), ...signedForOther.headers },
			body,
		});
		expect(tampered.status).toBe(401);

		expect(await accountBalance(account.account.id)).toBe(0);
		expect(await entriesFor(account.account.id)).toHaveLength(0);
	});

	test("credits a verified payment once and returns 200 for duplicate deliveries", async () => {
		const account = await signup();
		const paymentId = `pay_${crypto.randomUUID()}`;
		const webhookId = `wh_${crypto.randomUUID()}`;
		const payload = paymentEvent({
			paymentId,
			accountId: account.account.id,
			productId: env.DODO_PRODUCT_PACK_25,
		});
		const body = JSON.stringify(payload);
		const headers = await signWebhook(body, { id: webhookId });

		const first = await api("/api/webhooks/dodo", {
			method: "POST",
			headers: { ...jsonHeaders(), ...headers.headers },
			body,
		});
		expect(first.status).toBe(200);
		expect(await accountBalance(account.account.id)).toBe(25_000_000);
		const entries = await entriesFor(account.account.id);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			account_id: account.account.id,
			kind: "topup",
			amount_micro: 25_000_000,
			payment_id: paymentId,
			session_id: null,
		});
		const events = await env.DB.prepare("SELECT * FROM webhook_events WHERE webhook_id = ?")
			.bind(webhookId)
			.all<{ webhook_id: string; received_at: number }>();
		expect(events.results).toHaveLength(1);

		const duplicate = await api("/api/webhooks/dodo", {
			method: "POST",
			headers: { ...jsonHeaders(), ...headers.headers },
			body,
		});
		expect(duplicate.status).toBe(200);
		expect(await accountBalance(account.account.id)).toBe(25_000_000);
		expect(await entriesFor(account.account.id)).toHaveLength(1);

		const otherWebhookId = `wh_${crypto.randomUUID()}`;
		const redeliveredAsNew = await postWebhook(payload, { id: otherWebhookId });
		expect(redeliveredAsNew.status).toBe(200);
		expect(await accountBalance(account.account.id)).toBe(25_000_000);
		expect(await entriesFor(account.account.id)).toHaveLength(1);
		expect(
			(
				await env.DB.prepare("SELECT * FROM webhook_events WHERE webhook_id = ?")
					.bind(otherWebhookId)
					.all()
			).results,
		).toHaveLength(0);
		await assertLedger(account.account.id, 1);
	});

	test("maps the product to a fixed pack and never trusts amounts from metadata", async () => {
		const account = await signup();
		const paymentId = `pay_${crypto.randomUUID()}`;
		const payload = paymentEvent({
			paymentId,
			productId: env.DODO_PRODUCT_PACK_50,
			metadata: {
				account_id: account.account.id,
				amount_micro: 999_000_000,
				credits: 999,
			},
		});
		const response = await postWebhook(payload);
		expect(response.status).toBe(200);
		expect(await accountBalance(account.account.id)).toBe(50_000_000);
		const entries = await entriesFor(account.account.id);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			kind: "topup",
			amount_micro: 50_000_000,
			payment_id: paymentId,
		});
		await assertLedger(account.account.id, 1);
	});

	test("ignores unknown products, missing metadata, unknown accounts and non-payment events", async () => {
		const account = await signup();
		const cases = [
			paymentEvent({
				productId: "pdt_unknown_product",
				metadata: { account_id: account.account.id, amount_micro: 999_000_000, credits: 999 },
			}),
			paymentEvent({ productId: env.DODO_PRODUCT_PACK_10, metadata: {} }),
			paymentEvent({
				productId: env.DODO_PRODUCT_PACK_10,
				metadata: { account_id: `missing-${crypto.randomUUID()}` },
			}),
			paymentEvent({ productId: env.DODO_PRODUCT_PACK_10, metadata: { account_id: 123 } }),
			{
				...paymentEvent({ accountId: account.account.id, productId: env.DODO_PRODUCT_PACK_10 }),
				type: "payment.failed",
			},
			paymentEvent({ productId: env.DODO_PRODUCT_PACK_10, accountId: account.account.id, productCart: [] }),
			paymentEvent({
				productId: env.DODO_PRODUCT_PACK_10,
				accountId: account.account.id,
				productCart: [
					{ product_id: env.DODO_PRODUCT_PACK_10, quantity: 1 },
					{ product_id: env.DODO_PRODUCT_PACK_25, quantity: 1 },
				],
			}),
		];
		for (const payload of cases) {
			const response = await postWebhook(payload);
			expect(response.status).toBe(200);
		}
		expect(await accountBalance(account.account.id)).toBe(0);
		expect(await entriesFor(account.account.id)).toHaveLength(0);
	});
});

describe("credits - relay", () => {
	test("refuses a developer with balance <= 0 with 4402 before creating a session", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = crypto.randomUUID();
		const node = await startNode(host.token, nodeId);
		try {
			const zero = await connectDev(developer.cookie, nodeId);
			expect(zero.socket).not.toBeNull();
			expect(await withTimeout(zero.socket!.closed(), 4000, "zero balance close")).toEqual({
				code: 4402,
				reason: "no credits",
			});
			expect(await sessionCount(nodeId)).toBe(0);
			expect((await nodeRow(nodeId))?.status).toBe("online-free");

			await fundAccount(developer.account.id, -1);
			const negative = await connectDev(developer.cookie, nodeId);
			expect(negative.socket).not.toBeNull();
			expect(await withTimeout(negative.socket!.closed(), 4000, "negative balance close")).toEqual({
				code: 4402,
				reason: "no credits",
			});
			expect(await sessionCount(nodeId)).toBe(0);
			expect((await nodeRow(nodeId))?.status).toBe("online-free");
			await assertLedger(developer.account.id, 1);
		} finally {
			closeSocket(node.ws);
		}
	});

	test("credits exhaustion ends at allowedMs with reason credits_exhausted and cost <= balance", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = crypto.randomUUID();
		const priceMicro = 36_000_000;
		const balanceMicro = 50_000;
		const allowedMs = 5_000;
		const { node, model } = await startPricedNode(host.token, nodeId, priceMicro);
		let dev: Awaited<ReturnType<typeof acceptDev>> | null = null;
		try {
			await fundAccount(developer.account.id, balanceMicro);
			dev = await acceptDev(developer.cookie, nodeId);
			const sessionMessage = await waitForMessage(
				dev.messages,
				(message) => message.type === "session",
				"session message",
			);
			const row = await waitFor(async () => (await sessionRows(nodeId))[0] ?? null, 4000, "session row");
			expect(sessionMessage.allowedMs).toBe(allowedMs);
			expect(row.price_micro_per_hour).toBe(priceMicro);

			const initial = await waitFor(async () => {
				const state = await relayAlarmState(nodeId);
				return state.cutoffAt !== undefined && state.alarm === state.cutoffAt ? state : null;
			}, 4000, "cutoff scheduled");
			expect(initial.allowedMs).toBe(allowedMs);
			expect(initial.cutoffAt).toBe(row.started_at + allowedMs);
			expect(initial.alarm).toBe(row.started_at + allowedMs);

			const stub = env.NODE_RELAY.getByName(nodeId);
			const ran = await runDurableObjectAlarm(stub);
			expect(ran).toBe(true);

			const ended = await waitFor(
				async () => {
					const rows = await sessionRows(nodeId);
					return rows[0]?.ended_at != null ? rows[0] : null;
				},
				4000,
				"credits exhausted session ended",
			);
			expect(ended.end_reason).toBe("credits_exhausted");
			expect(ended.ended_at).toBe(row.started_at + allowedMs);
			expect(ended.billable_ms).toBe(allowedMs);
			expect(ended.cost_micro).toBe(50_000);
			expect(ended.cost_micro!).toBeLessThanOrEqual(balanceMicro);
			expect(ended.host_share_micro! + ended.platform_share_micro!).toBe(ended.cost_micro);

			const closeInfo = await withTimeout(dev.closed(), 4000, "credits exhausted close");
			expect(closeInfo).toEqual({ code: 4402, reason: "credits exhausted" });
			expect(dev.messages.map(parseMessage).some((message) => message.type === "credits-exhausted")).toBe(
				true,
			);

			expect(await accountBalance(developer.account.id)).toBe(0);
			const entries = await entriesFor(developer.account.id);
			expect(entries.map((entry) => entry.kind).sort()).toEqual(["adjustment", "session"]);
			expect(entries.find((entry) => entry.kind === "session")).toMatchObject({
				amount_micro: -50_000,
				session_id: row.id,
				payment_id: null,
			});
			await assertLedger(developer.account.id, 2);

			await runInDurableObject(stub, async (instance) => {
				const relay = instance as unknown as { finishSession(reason: string, endAt: number): Promise<void> };
				await relay.finishSession("credits_exhausted", ended.ended_at!);
			});
			expect(await accountBalance(developer.account.id)).toBe(0);
			expect((await entriesFor(developer.account.id)).filter((entry) => entry.kind === "session")).toHaveLength(
				1,
			);
			await assertLedger(developer.account.id, 2);
		} finally {
			if (dev) closeSocket(dev.ws);
			closeSocket(node.ws);
			await env.DB.prepare("DELETE FROM device_prices WHERE device_model = ?").bind(model).run();
		}
	});

	test("pausing the node removes the cutoff and resuming moves it by the paused time", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = crypto.randomUUID();
		const priceMicro = 36_000_000;
		const balanceMicro = 50_000;
		const allowedMs = 5_000;
		const { node, model } = await startPricedNode(host.token, nodeId, priceMicro);
		let dev: Awaited<ReturnType<typeof acceptDev>> | null = null;
		let reconnected: Awaited<ReturnType<typeof connect>>["socket"] = null;
		try {
			await fundAccount(developer.account.id, balanceMicro);
			dev = await acceptDev(developer.cookie, nodeId);
			const sessionMessage = await waitForMessage(
				dev.messages,
				(message) => message.type === "session",
				"session message",
			);
			expect(sessionMessage.allowedMs).toBe(allowedMs);
			const row = await waitFor(async () => (await sessionRows(nodeId))[0] ?? null, 4000, "session row");
			const initial = await waitFor(async () => {
				const state = await relayAlarmState(nodeId);
				return state.cutoffAt !== undefined && state.alarm === state.cutoffAt ? state : null;
			}, 4000, "initial cutoff");
			const initialCutoffAt = initial.cutoffAt!;
			expect(initialCutoffAt).toBe(row.started_at + allowedMs);

			closeSocket(node.ws);
			const paused = await waitForMessage(
				dev.messages,
				(message) => message.type === "meter" && message.paused === true,
				"paused meter",
			);
			expect(paused.pausedMs).toBe(0);
			const pausedState = await waitFor(async () => {
				const state = await relayAlarmState(nodeId);
				return state.pausedSince !== undefined && state.cutoffAt === undefined && state.alarm !== initialCutoffAt
					? state
					: null;
			}, 4000, "paused state");
			expect(pausedState.cutoffAt).toBeUndefined();
			expect(pausedState.allowedMs).toBe(allowedMs);
			expect(pausedState.alarm).not.toBe(initialCutoffAt);

			await sleep(60);
			const reconnect = await connect(`/relay/node?nodeId=${nodeId}`, bearer(host.token));
			if (!reconnect.socket) throw new Error("node reconnect refused");
			reconnected = reconnect.socket;
			reconnected.ws.send(JSON.stringify({ type: "hello", deviceModel: model, iosVersion: "18.2" }));
			const resumed = await waitForMessage(
				dev.messages,
				(message) => message.type === "meter" && message.paused === false,
				"resumed meter",
			);
			const pausedMs = resumed.pausedMs as number;
			expect(pausedMs).toBeGreaterThanOrEqual(30);
			const resumedState = await waitFor(async () => {
				const state = await relayAlarmState(nodeId);
				return state.cutoffAt !== undefined && state.alarm === state.cutoffAt ? state : null;
			}, 4000, "resumed cutoff");
			expect(resumedState.startedAt).toBe(row.started_at);
			expect(resumedState.cutoffAt).toBe(row.started_at + pausedMs + allowedMs);
			expect(resumedState.cutoffAt!).toBeGreaterThan(initialCutoffAt);
			expect(resumedState.cutoffAt! - initialCutoffAt).toBe(pausedMs);
			expect(resumedState.alarm).toBe(resumedState.cutoffAt);

			const ran = await runDurableObjectAlarm(env.NODE_RELAY.getByName(nodeId));
			expect(ran).toBe(true);
			const ended = await waitFor(
				async () => {
					const rows = await sessionRows(nodeId);
					return rows[0]?.ended_at != null ? rows[0] : null;
				},
				4000,
				"credits exhausted ended",
			);
			expect(ended.end_reason).toBe("credits_exhausted");
			expect(ended.paused_ms).toBe(pausedMs);
			expect(ended.billable_ms).toBe(allowedMs);
			expect(ended.ended_at! - ended.started_at - ended.paused_ms).toBe(allowedMs);
			expect(ended.cost_micro).toBe(50_000);
			expect(ended.cost_micro!).toBeLessThanOrEqual(balanceMicro);
			expect(await accountBalance(developer.account.id)).toBe(0);
			await assertLedger(developer.account.id, 2);
			expect(await withTimeout(dev.closed(), 4000, "credits exhausted close")).toEqual({
				code: 4402,
				reason: "credits exhausted",
			});
		} finally {
			if (dev) closeSocket(dev.ws);
			if (reconnected) closeSocket(reconnected.ws);
			closeSocket(node.ws);
			await env.DB.prepare("DELETE FROM device_prices WHERE device_model = ?").bind(model).run();
		}
	});

	test("finishing a session debits once in one batch with a single session entry", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = crypto.randomUUID();
		const node = await startNode(host.token, nodeId);
		let dev: Awaited<ReturnType<typeof acceptDev>> | null = null;
		try {
			await fundAccount(developer.account.id, 10_000_000);
			dev = await acceptDev(developer.cookie, nodeId);
			const row = await waitFor(async () => (await sessionRows(nodeId))[0] ?? null, 4000, "session row");
			const stub = env.NODE_RELAY.getByName(nodeId);
			const endAt = row.started_at + 72_000;
			await runInDurableObject(stub, async (instance) => {
				const relay = instance as unknown as { finishSession(reason: string, endAt: number): Promise<void> };
				await relay.finishSession("developer_left", endAt);
			});

			const ended = (await sessionRows(nodeId))[0]!;
			expect(ended).toMatchObject({
				ended_at: endAt,
				end_reason: "developer_left",
				billable_ms: 72_000,
				cost_micro: 10_000,
				host_share_micro: 4_000,
				platform_share_micro: 6_000,
			});
			expect(await accountBalance(developer.account.id)).toBe(10_000_000 - 10_000);
			const firstEntries = await entriesFor(developer.account.id);
			expect(firstEntries.filter((entry) => entry.kind === "session")).toHaveLength(1);
			expect(firstEntries.find((entry) => entry.kind === "session")).toMatchObject({
				amount_micro: -10_000,
				session_id: row.id,
				payment_id: null,
			});
			await assertLedger(developer.account.id, 2);

			await runInDurableObject(stub, async (instance) => {
				const relay = instance as unknown as { finishSession(reason: string, endAt: number): Promise<void> };
				await relay.finishSession("developer_left", endAt + 1000);
			});
			const after = (await sessionRows(nodeId))[0]!;
			expect(after.ended_at).toBe(endAt);
			expect(after.cost_micro).toBe(10_000);
			expect(await accountBalance(developer.account.id)).toBe(10_000_000 - 10_000);
			expect((await entriesFor(developer.account.id)).filter((entry) => entry.kind === "session")).toHaveLength(
				1,
			);
			await assertLedger(developer.account.id, 2);
		} finally {
			if (dev) closeSocket(dev.ws);
			closeSocket(node.ws);
		}
	});
});
