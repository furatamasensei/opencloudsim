import {
	authenticateBearer,
	authenticateRequest,
	handleLogin,
	handleLogout,
	handleMe,
	handleSignup,
	json,
} from "./auth";
import {
	cleanupExpiredBuilds,
	handleBuildDetail,
	handleBuildLog,
	handleBuildsList,
	handleGitHubBranches,
	handleGitHubRepos,
	handleGitHubStatus,
} from "./builds";
import { handleCredits, handleCreditsCheckout, handleDodoWebhook } from "./credits";
import {
	handleAdminPayoutDecision,
	handleAdminPayouts,
	handleEarnings,
	handleRequestPayout,
	handleUpdatePayoutMethod,
} from "./payouts";
import {
	handleMarketNodes,
	handleMyNodes,
	handleMySessions,
	handleMyUsage,
	handleNodeSessions,
	handlePatchMyNode,
} from "./market";
import {
	handleIdentities,
	handleOAuthCallback,
	handleOAuthProviders,
	handleOAuthStart,
	handleSetPassword,
	handleUnlinkIdentity,
} from "./oauth";

export { NodeRelay } from "./node-relay";

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const { pathname } = url;
		const method = request.method;

		if (pathname === "/api/auth/signup" && method === "POST") return handleSignup(request, env);
		if (pathname === "/api/auth/login" && method === "POST") return handleLogin(request, env);
		if (pathname === "/api/auth/logout" && method === "POST") return handleLogout(request, env);
		if (pathname === "/api/auth/providers" && method === "GET") return handleOAuthProviders(request, env);
		if (pathname === "/api/auth/identities" && method === "GET") return handleIdentities(request, env);
		if (pathname === "/api/auth/password" && method === "POST") return handleSetPassword(request, env);
		if (pathname.startsWith("/api/auth/identities/") && method === "DELETE") {
			const rawProvider = decodePathPart(pathname.slice("/api/auth/identities/".length));
			if (rawProvider && !rawProvider.includes("/")) {
				return handleUnlinkIdentity(request, env, rawProvider);
			}
		}
		if (pathname.startsWith("/api/auth/") && method === "GET") {
			const match = /^\/api\/auth\/([^/]+)\/(start|callback)$/.exec(pathname);
			if (match) {
				const rawProvider = decodePathPart(match[1]!);
				if (rawProvider && !rawProvider.includes("/")) {
					if (match[2] === "start") return handleOAuthStart(request, env, rawProvider);
					return handleOAuthCallback(request, env, rawProvider);
				}
			}
		}
		if (pathname === "/api/me" && method === "GET") return handleMe(request, env);
		if (pathname === "/api/github/status" && method === "GET") return handleGitHubStatus(request, env);
		if (pathname === "/api/github/repos" && method === "GET") return handleGitHubRepos(request, env);
		if (pathname === "/api/github/branches" && method === "GET") {
			return handleGitHubBranches(request, env);
		}
		if (pathname === "/api/builds" && method === "GET") return handleBuildsList(request, env);
		if (pathname.startsWith("/api/builds/") && method === "GET") {
			const rest = pathname.slice("/api/builds/".length);
			if (rest.endsWith("/log")) {
				const buildId = decodePathPart(rest.slice(0, -"/log".length));
				if (buildId && !buildId.includes("/")) return handleBuildLog(request, env, buildId);
			} else {
				const buildId = decodePathPart(rest);
				if (buildId && !buildId.includes("/")) return handleBuildDetail(request, env, buildId);
			}
		}

		if (pathname === "/api/market/nodes" && method === "GET") return handleMarketNodes(request, env);
		if (pathname === "/api/my/nodes" && method === "GET") return handleMyNodes(request, env);
		if (pathname === "/api/my/sessions" && method === "GET") return handleMySessions(request, env);
		if (pathname === "/api/my/usage" && method === "GET") return handleMyUsage(request, env);
		if (pathname === "/api/credits" && method === "GET") return handleCredits(request, env);
		if (pathname === "/api/credits/checkout" && method === "POST") return handleCreditsCheckout(request, env);
		if (pathname === "/api/webhooks/dodo" && method === "POST") return handleDodoWebhook(request, env);
		if (pathname === "/api/earnings" && method === "GET") return handleEarnings(request, env);
		if (pathname === "/api/earnings/method" && method === "PUT") return handleUpdatePayoutMethod(request, env);
		if (pathname === "/api/earnings/payouts" && method === "POST") return handleRequestPayout(request, env);
		if (pathname === "/api/admin/payouts" && method === "GET") return handleAdminPayouts(request, env);
		if (pathname.startsWith("/api/admin/payouts/") && method === "POST") {
			const match = /^([^/]+)\/(paid|reject)$/.exec(pathname.slice("/api/admin/payouts/".length));
			if (match) {
				return handleAdminPayoutDecision(request, env, match[1]!, match[2] as "paid" | "reject");
			}
		}
		if (pathname.startsWith("/api/my/nodes/")) {
			const rest = pathname.slice("/api/my/nodes/".length);
			const isSessions = rest.endsWith("/sessions");
			const rawNodeId = isSessions ? rest.slice(0, -"/sessions".length) : rest;
			if (rawNodeId && !rawNodeId.includes("/")) {
				if (method === "PATCH" && !isSessions) return handlePatchMyNode(request, env, rawNodeId);
				if (method === "GET" && isSessions) return handleNodeSessions(request, env, rawNodeId);
			}
		}

		if (pathname.startsWith("/api/nodes/") && method === "GET") {
			const auth = await authenticateRequest(request, env.DB);
			if (!auth) return json({ error: "unauthorized" }, 401);
			const nodeId = decodePathPart(pathname.slice("/api/nodes/".length));
			if (!nodeId || nodeId.includes("/")) return json({ error: "not found" }, 404);
			const row = await env.DB.prepare("SELECT id, status, device_model, ios_version FROM nodes WHERE id = ?")
				.bind(nodeId)
				.first<{ id: string; status: string; device_model: string; ios_version: string }>();
			if (!row) return json({ error: "node not found" }, 404);
			return json({
				id: row.id,
				status: row.status,
				deviceModel: row.device_model,
				iosVersion: row.ios_version,
			});
		}

		if (pathname === "/relay/node") return handleNodeRelay(request, env);
		if (pathname.startsWith("/relay/dev/")) return handleDeveloperRelay(request, env, pathname.slice("/relay/dev/".length));

		if (pathname.startsWith("/api/")) return json({ error: "not found" }, 404);
		return json({ error: "not found" }, 404);
	},
	async scheduled(
		controller: ScheduledController,
		env: Env,
		_ctx: ExecutionContext,
	): Promise<void> {
		const now =
			typeof controller.scheduledTime === "number" && controller.scheduledTime > 0
				? controller.scheduledTime
				: Date.now();
		await cleanupExpiredBuilds(env.DB, now);
	},
} satisfies ExportedHandler<Env>;

async function handleNodeRelay(request: Request, env: Env): Promise<Response> {
	if ((request.headers.get("Upgrade") ?? "").toLowerCase() !== "websocket") {
		return json({ error: "expected websocket upgrade" }, 426);
	}
	const nodeId = new URL(request.url).searchParams.get("nodeId");
	if (!nodeId || nodeId.length > 128) return json({ error: "nodeId required" }, 400);
	const auth = await authenticateBearer(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const existing = await env.DB.prepare("SELECT owner_id FROM nodes WHERE id = ?")
		.bind(nodeId)
		.first<{ owner_id: string }>();
	if (existing && existing.owner_id !== auth.account.id) {
		return json({ error: "node belongs to another account" }, 403);
	}
	const headers = new Headers(request.headers);
	headers.delete("x-ocs-account-id");
	headers.delete("x-ocs-node-id");
	headers.set("x-ocs-account-id", auth.account.id);
	headers.set("x-ocs-node-id", nodeId);
	const stub = env.NODE_RELAY.getByName(nodeId);
	return stub.fetch(new Request(request, { headers }));
}

function decodePathPart(value: string): string | null {
	try {
		return decodeURIComponent(value);
	} catch {
		return null;
	}
}

async function handleDeveloperRelay(request: Request, env: Env, rawNodeId: string): Promise<Response> {
	if ((request.headers.get("Upgrade") ?? "").toLowerCase() !== "websocket") {
		return json({ error: "expected websocket upgrade" }, 426);
	}
	const nodeId = decodePathPart(rawNodeId);
	if (!nodeId || nodeId.includes("/") || nodeId.length > 128) return json({ error: "not found" }, 404);
	const auth = await authenticateRequest(request, env.DB);
	const headers = new Headers(request.headers);
	headers.delete("x-ocs-account-id");
	headers.delete("x-ocs-node-id");
	if (auth) headers.set("x-ocs-account-id", auth.account.id);
	headers.set("x-ocs-node-id", nodeId);
	const stub = env.NODE_RELAY.getByName(nodeId);
	return stub.fetch(new Request(request, { headers }));
}
