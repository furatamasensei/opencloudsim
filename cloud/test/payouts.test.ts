import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { api, bearer, jsonHeaders, signup, type TestAccount } from "./helpers";

const HOLD_MS = 14 * 24 * 60 * 60 * 1000;
const ADMIN_EMAIL = "payoutadmin@example.com";

interface PayoutMethodBank {
	kind: "bank";
	bankName: string;
	accountNumber: string;
	accountHolder: string;
}

interface PayoutMethodPaypal {
	kind: "paypal";
	paypalEmail: string;
}

type PayoutMethod = PayoutMethodBank | PayoutMethodPaypal;

interface Payout {
	id: string;
	amount: number;
	status: string;
	method: PayoutMethod;
	requestedAt: number;
	decidedAt: number | null;
	reference: string | null;
	reason: string | null;
}

interface AdminPayout extends Payout {
	accountId: string;
	email: string;
}

interface EarningsResponse {
	pending: number;
	available: number;
	requested: number;
	paid: number;
	total: number;
	minimumPayout: number;
	holdDays: number;
	nextAvailableAt: number | null;
	method: PayoutMethod | null;
	openPayout: Payout | null;
	payouts: Payout[];
	nextBefore: number | null;
}

async function insertNode(ownerId: string): Promise<string> {
	const id = crypto.randomUUID();
	await env.DB.prepare(
		"INSERT INTO nodes (id, owner_id, device_model, ios_version, status, last_seen_at) VALUES (?, ?, 'iPhone 16', '18.2', 'offline', ?)",
	)
		.bind(id, ownerId, Date.now())
		.run();
	return id;
}

async function insertEndedSession(input: {
	nodeId: string;
	developerId: string;
	endedAt: number;
	hostShareMicro: number;
}): Promise<string> {
	const id = crypto.randomUUID();
	await env.DB.prepare(
		"INSERT INTO node_sessions (id, node_id, developer_id, started_at, ended_at, end_reason, host_share_micro) VALUES (?, ?, ?, ?, ?, 'test', ?)",
	)
		.bind(id, input.nodeId, input.developerId, input.endedAt - 60_000, input.endedAt, input.hostShareMicro)
		.run();
	return id;
}

async function putMethod(token: string, method: unknown): Promise<Response> {
	return api("/api/earnings/method", {
		method: "PUT",
		headers: { ...bearer(token), ...jsonHeaders() },
		body: JSON.stringify(method),
	});
}

async function requestPayout(token: string): Promise<Response> {
	return api("/api/earnings/payouts", { method: "POST", headers: bearer(token) });
}

async function earnings(token: string, query = ""): Promise<EarningsResponse> {
	const response = await api(`/api/earnings${query}`, { headers: bearer(token) });
	expect(response.status).toBe(200);
	return (await response.json()) as EarningsResponse;
}

let adminAccountPromise: Promise<TestAccount> | null = null;

function adminAccount(): Promise<TestAccount> {
	adminAccountPromise ??= signup(ADMIN_EMAIL);
	return adminAccountPromise;
}

async function adminDecision(
	token: string | null,
	id: string,
	action: "paid" | "reject",
	body: unknown,
): Promise<Response> {
	const headers: Record<string, string> = { ...jsonHeaders() };
	if (token) Object.assign(headers, bearer(token));
	return api(`/api/admin/payouts/${id}/${action}`, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
}

describe("host payouts", () => {
	test("earnings buckets shares around the 14-day hold and keep the total invariant", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = await insertNode(host.account.id);
		const now = Date.now();
		const maturedEndedAt = now - HOLD_MS - 60_000;
		const pendingEndedAt = now - HOLD_MS + 60_000;

		await insertEndedSession({
			nodeId,
			developerId: developer.account.id,
			endedAt: maturedEndedAt,
			hostShareMicro: 12_000_000,
		});
		await insertEndedSession({
			nodeId,
			developerId: developer.account.id,
			endedAt: pendingEndedAt,
			hostShareMicro: 3_000_000,
		});
		await insertEndedSession({
			nodeId,
			developerId: developer.account.id,
			endedAt: maturedEndedAt,
			hostShareMicro: 0,
		});
		await insertEndedSession({
			nodeId,
			developerId: developer.account.id,
			endedAt: maturedEndedAt,
			hostShareMicro: -500_000,
		});

		const body = await earnings(host.token);
		expect(body.pending).toBe(3);
		expect(body.available).toBe(12);
		expect(body.requested).toBe(0);
		expect(body.paid).toBe(0);
		expect(body.total).toBe(15);
		expect(body.minimumPayout).toBe(10);
		expect(body.holdDays).toBe(14);
		expect(body.nextAvailableAt).toBe(pendingEndedAt + HOLD_MS);
		expect(body.method).toBeNull();
		expect(body.openPayout).toBeNull();
		expect(body.payouts).toEqual([]);
		expect(body.nextBefore).toBeNull();
		expect(body.pending + body.available + body.requested + body.paid).toBe(body.total);
	});

	test("payout requests require a saved method and at least $10 available", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = await insertNode(host.account.id);
		const now = Date.now();
		await insertEndedSession({
			nodeId,
			developerId: developer.account.id,
			endedAt: now - HOLD_MS - 60_000,
			hostShareMicro: 9_990_000,
		});

		const noMethod = await requestPayout(host.token);
		expect(noMethod.status).toBe(400);
		expect(await noMethod.json()).toEqual({ error: "no payout method" });

		const saved = await putMethod(host.token, {
			kind: "bank",
			bankName: "Bank",
			accountNumber: "12345678",
			accountHolder: "Host",
		});
		expect(saved.status).toBe(200);

		const below = await requestPayout(host.token);
		expect(below.status).toBe(400);
		expect(await below.json()).toEqual({ error: "below minimum", available: 9.99 });

		const rows = await env.DB.prepare("SELECT COUNT(*) AS count FROM payouts WHERE account_id = ?")
			.bind(host.account.id)
			.first<{ count: number }>();
		expect(rows?.count).toBe(0);
	});

	test("payout method validation rejects bad fields and saves bank or paypal", async () => {
		const host = await signup();
		const cases: Array<[unknown, string]> = [
			[{ kind: "other" }, "kind"],
			[{ kind: "bank", bankName: "", accountNumber: "12345678", accountHolder: "Host" }, "bankName"],
			[
				{ kind: "bank", bankName: "x".repeat(101), accountNumber: "12345678", accountHolder: "Host" },
				"bankName",
			],
			[{ kind: "bank", bankName: "Bank", accountNumber: "12ab", accountHolder: "Host" }, "accountNumber"],
			[{ kind: "bank", bankName: "Bank", accountNumber: "123", accountHolder: "Host" }, "accountNumber"],
			[{ kind: "bank", bankName: "Bank", accountNumber: "12345678", accountHolder: "" }, "accountHolder"],
			[
				{ kind: "bank", bankName: "Bank", accountNumber: "12345678", accountHolder: "x".repeat(101) },
				"accountHolder",
			],
			[{ kind: "paypal", paypalEmail: "not-an-email" }, "paypalEmail"],
			[{ kind: "paypal", paypalEmail: `${"x".repeat(250)}@example.com` }, "paypalEmail"],
		];
		for (const [method, field] of cases) {
			const response = await putMethod(host.token, method);
			expect(response.status).toBe(400);
			const body = (await response.json()) as { error: string };
			expect(body.error).toContain(field);
		}

		const bank = { kind: "bank", bankName: " Local Bank ", accountNumber: " 1234-5678 ", accountHolder: " Host Name " };
		const savedBank = await putMethod(host.token, bank);
		expect(savedBank.status).toBe(200);
		expect(await savedBank.json()).toEqual({
			kind: "bank",
			bankName: "Local Bank",
			accountNumber: "1234-5678",
			accountHolder: "Host Name",
		});
		expect((await earnings(host.token)).method).toEqual({
			kind: "bank",
			bankName: "Local Bank",
			accountNumber: "1234-5678",
			accountHolder: "Host Name",
		});

		const savedPaypal = await putMethod(host.token, { kind: "paypal", paypalEmail: " Host@PayPal.Example " });
		expect(savedPaypal.status).toBe(200);
		expect(await savedPaypal.json()).toEqual({ kind: "paypal", paypalEmail: "host@paypal.example" });
		expect((await earnings(host.token)).method).toEqual({ kind: "paypal", paypalEmail: "host@paypal.example" });
	});

	test("payout requests snapshot the method, reject returns funds, and paid keeps reference", async () => {
		const host = await signup();
		const developer = await signup();
		const admin = await adminAccount();
		const nodeId = await insertNode(host.account.id);
		const now = Date.now();
		await insertEndedSession({
			nodeId,
			developerId: developer.account.id,
			endedAt: now - HOLD_MS - 60_000,
			hostShareMicro: 12_500_000,
		});
		await putMethod(host.token, {
			kind: "bank",
			bankName: "Bank A",
			accountNumber: "1234-5678",
			accountHolder: "Host A",
		});

		const created = await requestPayout(host.token);
		expect(created.status).toBe(200);
		const payout = (await created.json()) as Payout;
		expect(payout.amount).toBe(12.5);
		expect(payout.status).toBe("requested");
		expect(payout.method).toEqual({
			kind: "bank",
			bankName: "Bank A",
			accountNumber: "1234-5678",
			accountHolder: "Host A",
		});
		expect(payout.decidedAt).toBeNull();
		expect(payout.reference).toBeNull();
		expect(payout.reason).toBeNull();

		let current = await earnings(host.token);
		expect(current.available).toBe(0);
		expect(current.requested).toBe(12.5);
		expect(current.paid).toBe(0);
		expect(current.total).toBe(12.5);
		expect(current.openPayout?.id).toBe(payout.id);
		expect(current.pending + current.available + current.requested + current.paid).toBe(current.total);

		await putMethod(host.token, { kind: "paypal", paypalEmail: "changed@example.com" });
		current = await earnings(host.token);
		expect(current.method).toEqual({ kind: "paypal", paypalEmail: "changed@example.com" });
		expect(current.openPayout?.method).toEqual({
			kind: "bank",
			bankName: "Bank A",
			accountNumber: "1234-5678",
			accountHolder: "Host A",
		});
		expect(current.payouts.find((entry) => entry.id === payout.id)?.method).toEqual(payout.method);

		const rejected = await adminDecision(admin.token, payout.id, "reject", { reason: " wrong account " });
		expect(rejected.status).toBe(200);
		const rejectedBody = (await rejected.json()) as Payout;
		expect(rejectedBody.status).toBe("rejected");
		expect(rejectedBody.reason).toBe("wrong account");
		expect(rejectedBody.reference).toBeNull();
		expect(typeof rejectedBody.decidedAt).toBe("number");

		current = await earnings(host.token);
		expect(current.available).toBe(12.5);
		expect(current.requested).toBe(0);
		expect(current.openPayout).toBeNull();
		expect(current.payouts.find((entry) => entry.id === payout.id)?.reason).toBe("wrong account");
		expect(current.pending + current.available + current.requested + current.paid).toBe(current.total);

		const second = await requestPayout(host.token);
		expect(second.status).toBe(200);
		const secondBody = (await second.json()) as Payout;
		expect(secondBody.id).not.toBe(payout.id);
		expect(secondBody.method).toEqual({ kind: "paypal", paypalEmail: "changed@example.com" });

		const paid = await adminDecision(admin.token, secondBody.id, "paid", { reference: " TXN-1 " });
		expect(paid.status).toBe(200);
		const paidBody = (await paid.json()) as Payout;
		expect(paidBody.status).toBe("paid");
		expect(paidBody.reference).toBe("TXN-1");
		expect(paidBody.reason).toBeNull();
		expect(typeof paidBody.decidedAt).toBe("number");

		current = await earnings(host.token);
		expect(current.available).toBe(0);
		expect(current.requested).toBe(0);
		expect(current.paid).toBe(12.5);
		expect(current.total).toBe(12.5);
		expect(current.openPayout).toBeNull();
		expect(current.pending + current.available + current.requested + current.paid).toBe(current.total);
	});

	test("two concurrent payout requests create at most one payout", async () => {
		const host = await signup();
		const developer = await signup();
		const nodeId = await insertNode(host.account.id);
		const now = Date.now();
		await insertEndedSession({
			nodeId,
			developerId: developer.account.id,
			endedAt: now - HOLD_MS - 60_000,
			hostShareMicro: 15_000_000,
		});
		await putMethod(host.token, { kind: "paypal", paypalEmail: "race@example.com" });

		const responses = await Promise.all([requestPayout(host.token), requestPayout(host.token)]);
		expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
		const conflict = responses.find((response) => response.status === 409)!;
		expect(await conflict.json()).toEqual({ error: "open payout exists" });

		const rows = await env.DB.prepare("SELECT id, amount_micro, status FROM payouts WHERE account_id = ?")
			.bind(host.account.id)
			.all<{ id: string; amount_micro: number; status: string }>();
		expect(rows.results).toHaveLength(1);
		expect(rows.results[0]!.amount_micro).toBe(15_000_000);
		expect(rows.results[0]!.status).toBe("requested");

		const current = await earnings(host.token);
		expect(current.available).toBe(0);
		expect(current.requested).toBe(15);
		expect(current.openPayout?.id).toBe(rows.results[0]!.id);
	});

	test("admin endpoints enforce 401/403, transition once, and list queues", async () => {
		const host = await signup();
		const other = await signup();
		const developer = await signup();
		const admin = await adminAccount();
		const nodeA = await insertNode(host.account.id);
		const nodeB = await insertNode(other.account.id);
		const now = Date.now();
		await insertEndedSession({
			nodeId: nodeA,
			developerId: developer.account.id,
			endedAt: now - HOLD_MS - 60_000,
			hostShareMicro: 11_000_000,
		});
		await insertEndedSession({
			nodeId: nodeB,
			developerId: developer.account.id,
			endedAt: now - HOLD_MS - 60_000,
			hostShareMicro: 14_000_000,
		});
		await putMethod(host.token, {
			kind: "bank",
			bankName: "Bank A",
			accountNumber: "11112222",
			accountHolder: "Host A",
		});
		await putMethod(other.token, { kind: "paypal", paypalEmail: "other@example.com" });

		const meAdmin = await api("/api/me", { headers: bearer(admin.token) });
		expect(await meAdmin.json()).toEqual({ account: admin.account, admin: true });
		const meHost = await api("/api/me", { headers: bearer(host.token) });
		expect(await meHost.json()).toEqual({ account: host.account, admin: false });

		expect((await api("/api/admin/payouts")).status).toBe(401);
		expect((await api("/api/admin/payouts", { headers: bearer(host.token) })).status).toBe(403);

		const first = (await (await requestPayout(host.token)).json()) as Payout;
		const second = (await (await requestPayout(other.token)).json()) as Payout;
		const base = Date.now() - 10_000;
		await env.DB.prepare("UPDATE payouts SET requested_at = ? WHERE id = ?").bind(base - 1000, first.id).run();
		await env.DB.prepare("UPDATE payouts SET requested_at = ? WHERE id = ?").bind(base, second.id).run();

		const queue = await api("/api/admin/payouts?status=requested", { headers: bearer(admin.token) });
		expect(queue.status).toBe(200);
		const queueBody = (await queue.json()) as AdminPayout[];
		const queueFirst = queueBody.find((entry) => entry.id === first.id);
		const queueSecond = queueBody.find((entry) => entry.id === second.id);
		expect(queueFirst).toBeDefined();
		expect(queueSecond).toBeDefined();
		expect(queueFirst!.accountId).toBe(host.account.id);
		expect(queueFirst!.email).toBe(host.account.email);
		expect(queueFirst!.amount).toBe(11);
		expect(queueFirst!.method).toEqual({
			kind: "bank",
			bankName: "Bank A",
			accountNumber: "11112222",
			accountHolder: "Host A",
		});
		expect(queueBody.indexOf(queueFirst!)).toBeLessThan(queueBody.indexOf(queueSecond!));
		expect((await api("/api/admin/payouts?status=bogus", { headers: bearer(admin.token) })).status).toBe(400);

		expect((await adminDecision(null, first.id, "paid", { reference: "ref" })).status).toBe(401);
		expect((await adminDecision(host.token, first.id, "paid", { reference: "ref" })).status).toBe(403);
		expect((await adminDecision(admin.token, first.id, "paid", { reference: "" })).status).toBe(400);
		expect((await adminDecision(admin.token, first.id, "paid", { reference: "x".repeat(201) })).status).toBe(400);
		expect((await adminDecision(admin.token, first.id, "reject", { reason: "" })).status).toBe(400);
		expect((await adminDecision(admin.token, first.id, "reject", { reason: "x".repeat(501) })).status).toBe(400);
		expect((await adminDecision(admin.token, crypto.randomUUID(), "paid", { reference: "ref" })).status).toBe(404);

		const paid = await adminDecision(admin.token, first.id, "paid", { reference: "ref-1" });
		expect(paid.status).toBe(200);
		const paidBody = (await paid.json()) as Payout;
		expect(paidBody.status).toBe("paid");
		expect(paidBody.reference).toBe("ref-1");

		expect((await adminDecision(admin.token, first.id, "paid", { reference: "ref-2" })).status).toBe(409);
		expect((await adminDecision(admin.token, first.id, "reject", { reason: "nope" })).status).toBe(409);
		const rowAfter = await env.DB.prepare("SELECT status, reference, reason FROM payouts WHERE id = ?")
			.bind(first.id)
			.first<{ status: string; reference: string | null; reason: string | null }>();
		expect(rowAfter).toEqual({ status: "paid", reference: "ref-1", reason: null });

		const rejected = await adminDecision(admin.token, second.id, "reject", { reason: "bad details" });
		expect(rejected.status).toBe(200);
		expect(((await rejected.json()) as Payout).status).toBe("rejected");
		expect((await adminDecision(admin.token, second.id, "reject", { reason: "again" })).status).toBe(409);
		expect((await adminDecision(admin.token, second.id, "paid", { reference: "late" })).status).toBe(409);

		const paidQueue = await api("/api/admin/payouts?status=paid", { headers: bearer(admin.token) });
		expect(paidQueue.status).toBe(200);
		const paidQueueBody = (await paidQueue.json()) as AdminPayout[];
		expect(paidQueueBody.find((entry) => entry.id === first.id)?.reference).toBe("ref-1");
		expect(paidQueueBody.some((entry) => entry.id === second.id)).toBe(false);

		const rejectedQueue = await api("/api/admin/payouts?status=rejected", { headers: bearer(admin.token) });
		expect(rejectedQueue.status).toBe(200);
		const rejectedQueueBody = (await rejectedQueue.json()) as AdminPayout[];
		expect(rejectedQueueBody.find((entry) => entry.id === second.id)?.reason).toBe("bad details");
	});

	test("hosts only see their own method, earnings and payout history", async () => {
		const hostA = await signup();
		const hostB = await signup();
		const developer = await signup();
		const nodeA = await insertNode(hostA.account.id);
		const nodeB = await insertNode(hostB.account.id);
		const now = Date.now();
		await insertEndedSession({
			nodeId: nodeA,
			developerId: developer.account.id,
			endedAt: now - HOLD_MS - 60_000,
			hostShareMicro: 12_000_000,
		});
		await insertEndedSession({
			nodeId: nodeB,
			developerId: developer.account.id,
			endedAt: now - HOLD_MS - 60_000,
			hostShareMicro: 20_000_000,
		});
		await putMethod(hostA.token, {
			kind: "bank",
			bankName: "Bank A",
			accountNumber: "9999-1111",
			accountHolder: "Host A",
		});
		await putMethod(hostB.token, { kind: "paypal", paypalEmail: "private-b@example.com" });
		const payoutA = (await (await requestPayout(hostA.token)).json()) as Payout;

		const b = await earnings(hostB.token);
		expect(b.method).toEqual({ kind: "paypal", paypalEmail: "private-b@example.com" });
		expect(b.available).toBe(20);
		expect(b.requested).toBe(0);
		expect(b.openPayout).toBeNull();
		expect(b.payouts.some((entry) => entry.id === payoutA.id)).toBe(false);
		const bText = JSON.stringify(b);
		expect(bText).not.toContain("9999-1111");
		expect(bText).not.toContain(hostA.account.email);

		const a = await earnings(hostA.token);
		expect(a.payouts.map((entry) => entry.id)).toContain(payoutA.id);
		expect(JSON.stringify(a)).not.toContain("private-b@example.com");
		expect((await api("/api/admin/payouts", { headers: bearer(hostA.token) })).status).toBe(403);
	});

	test("earnings payout history pages newest first with nextBefore", async () => {
		const host = await signup();
		const methodJson = JSON.stringify({ kind: "paypal", paypalEmail: "pager@example.com" });
		const base = Date.now() - 10_000;
		const ids: string[] = [];
		for (let index = 0; index < 3; index++) {
			const id = crypto.randomUUID();
			ids.push(id);
			await env.DB.prepare(
				"INSERT INTO payouts (id, account_id, amount_micro, status, method_json, requested_at, decided_at, reason) VALUES (?, ?, ?, 'rejected', ?, ?, ?, 'old')",
			)
				.bind(id, host.account.id, 1_000_000, methodJson, base + index * 1000, base + index * 1000 + 500)
				.run();
		}
		const firstPage = await earnings(host.token, "?limit=2");
		expect(firstPage.payouts.map((entry) => entry.id)).toEqual([ids[2], ids[1]]);
		expect(firstPage.nextBefore).toBe(base + 1000);
		const secondPage = await earnings(host.token, `?before=${base + 1000}&limit=2`);
		expect(secondPage.payouts.map((entry) => entry.id)).toEqual([ids[0]]);
		expect(secondPage.nextBefore).toBeNull();
		expect((await api("/api/earnings?limit=0", { headers: bearer(host.token) })).status).toBe(400);
		expect((await api("/api/earnings?before=abc", { headers: bearer(host.token) })).status).toBe(400);
		expect((await api("/api/earnings")).status).toBe(401);
	});
});
