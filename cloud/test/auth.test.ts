import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { signup, api, jsonHeaders, bearer } from "./helpers";

describe("auth", () => {
	test("signup creates an account, hashes the password, stores a hashed token and sets the session cookie", async () => {
		const email = `Signup-${crypto.randomUUID()}@Example.com`;
		const response = await api("/api/auth/signup", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({ email, password: "password123" }),
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as { token: string; account: { id: string; email: string } };
		expect(body.account.email).toBe(email.toLowerCase());
		expect(body.token).toMatch(/^[0-9a-f]{64}$/);

		const cookie = response.headers.get("Set-Cookie") ?? "";
		expect(cookie).toContain(`ocs_session=${body.token}`);
		expect(cookie).toContain("HttpOnly");
		expect(cookie).toContain("Secure");
		expect(cookie).toContain("SameSite=Strict");

		const account = await env.DB.prepare("SELECT * FROM accounts WHERE id = ?")
			.bind(body.account.id)
			.first<{ email: string; password_hash: string; password_salt: string; created_at: number }>();
		expect(account?.email).toBe(email.toLowerCase());
		expect(account?.password_hash).not.toContain("password123");
		expect(atob(account!.password_salt).length).toBe(16);
		expect(Number.isInteger(account?.created_at)).toBe(true);

		const tokenRow = await env.DB.prepare("SELECT token_hash, expires_at FROM auth_tokens WHERE account_id = ?")
			.bind(body.account.id)
			.first<{ token_hash: string; expires_at: number }>();
		expect(tokenRow?.token_hash).toMatch(/^[0-9a-f]{64}$/);
		expect(tokenRow?.token_hash).not.toBe(body.token);
		const days = (tokenRow!.expires_at - Date.now()) / 86_400_000;
		expect(days).toBeGreaterThan(89.9);
		expect(days).toBeLessThan(90.1);
	});

	test("signup rejects duplicate email and short passwords", async () => {
		const { account } = await signup();
		const duplicate = await api("/api/auth/signup", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({ email: account.email.toUpperCase(), password: "password123" }),
		});
		expect(duplicate.status).toBe(409);
		expect(await duplicate.json()).toEqual({ error: expect.any(String) });

		const short = await api("/api/auth/signup", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({ email: `short-${crypto.randomUUID()}@example.com`, password: "short" }),
		});
		expect(short.status).toBe(400);
	});

	test("login succeeds with the right password and rejects a wrong one", async () => {
		const email = `login-${crypto.randomUUID()}@example.com`;
		const created = await signup(email, "password123");

		const wrong = await api("/api/auth/login", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({ email, password: "wrongpassword" }),
		});
		expect(wrong.status).toBe(401);

		const login = await api("/api/auth/login", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({ email: email.toUpperCase(), password: "password123" }),
		});
		expect(login.status).toBe(200);
		const body = (await login.json()) as { token: string; account: { id: string; email: string } };
		expect(body.account.id).toBe(created.account.id);
		expect(body.token).not.toBe(created.token);
		expect(login.headers.get("Set-Cookie") ?? "").toContain("ocs_session=");
	});

	test("me returns the signed-in account and rejects missing or expired tokens", async () => {
		const { token, account } = await signup();
		const me = await api("/api/me", { headers: bearer(token) });
		expect(me.status).toBe(200);
		expect(await me.json()).toEqual({ account, admin: false });

		expect((await api("/api/me")).status).toBe(401);
		expect((await api("/api/me", { headers: bearer("not-a-token") })).status).toBe(401);

		await env.DB.prepare("UPDATE auth_tokens SET expires_at = ? WHERE account_id = ?")
			.bind(Date.now() - 1, account.id)
			.run();
		expect((await api("/api/me", { headers: bearer(token) })).status).toBe(401);
	});

	test("logout revokes the bearer token and clears the cookie", async () => {
		const { token } = await signup();
		const logout = await api("/api/auth/logout", { method: "POST", headers: bearer(token) });
		expect(logout.status).toBe(200);
		expect(await logout.json()).toEqual({ ok: true });
		expect(logout.headers.get("Set-Cookie") ?? "").toContain("Max-Age=0");
		expect((await api("/api/me", { headers: bearer(token) })).status).toBe(401);
		expect((await api("/api/auth/logout", { method: "POST" })).status).toBe(401);
	});
});
