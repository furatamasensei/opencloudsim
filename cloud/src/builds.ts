import { authenticateRequest, json } from "./auth";
import {
	GITHUB_INSTALL_URL,
	GitHubApiError,
	GitHubNotConnectedError,
	getGitHubStatus,
	isGitHubRepoFullName,
	listBranches,
	listGrantedRepos,
} from "./github";
import { parsePaging } from "./market";

const REPO_PAGE_SIZE = 30;
export const BUILD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const LOG_MAX_BYTES = 2 * 1024 * 1024;
const LOG_CHUNK_BYTES = 64 * 1024;
const LOG_TRUNCATED_LINE = "log truncated\n";
const encoder = new TextEncoder();

function charByteLength(codePoint: number): number {
	return codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
}

function truncateUtf8(text: string, maxBytes: number): string {
	let bytes = 0;
	let index = 0;
	while (index < text.length) {
		const codePoint = text.codePointAt(index)!;
		const units = codePoint > 0xffff ? 2 : 1;
		const size = charByteLength(codePoint);
		if (bytes + size > maxBytes) break;
		bytes += size;
		index += units;
	}
	return text.slice(0, index);
}

function splitLogChunks(text: string, maxBytes = LOG_CHUNK_BYTES): string[] {
	const chunks: string[] = [];
	let start = 0;
	let bytes = 0;
	let index = 0;
	while (index < text.length) {
		const codePoint = text.codePointAt(index)!;
		const units = codePoint > 0xffff ? 2 : 1;
		const size = charByteLength(codePoint);
		if (bytes + size > maxBytes && index > start) {
			chunks.push(text.slice(start, index));
			start = index;
			bytes = 0;
		}
		bytes += size;
		index += units;
	}
	if (index > start) chunks.push(text.slice(start, index));
	return chunks;
}

export async function appendBuildLog(
	db: D1Database,
	buildId: string,
	lines: string[],
): Promise<{ truncated: boolean }> {
	if (lines.length === 0) return { truncated: false };
	const text = lines.map((line) => (line.endsWith("\n") ? line : `${line}\n`)).join("");
	if (text.length === 0) return { truncated: false };
	const stats = await db
		.prepare(
			"SELECT COALESCE(MAX(seq), -1) AS max_seq, COALESCE(SUM(LENGTH(CAST(text AS BLOB))), 0) AS bytes FROM build_logs WHERE build_id = ?",
		)
		.bind(buildId)
		.first<{ max_seq: number; bytes: number }>();
	const last = await db
		.prepare("SELECT text FROM build_logs WHERE build_id = ? ORDER BY seq DESC LIMIT 1")
		.bind(buildId)
		.first<{ text: string }>();
	if (last?.text === LOG_TRUNCATED_LINE) return { truncated: true };
	let seq = (stats?.max_seq ?? -1) + 1;
	const totalBytes = stats?.bytes ?? 0;
	if (totalBytes >= LOG_MAX_BYTES) {
		await db
			.prepare("INSERT INTO build_logs (build_id, seq, text) VALUES (?, ?, ?)")
			.bind(buildId, seq, LOG_TRUNCATED_LINE)
			.run();
		return { truncated: true };
	}
	const textBytes = encoder.encode(text).byteLength;
	const remaining = LOG_MAX_BYTES - totalBytes;
	let truncated = false;
	let storedText = text;
	if (textBytes > remaining) {
		storedText = truncateUtf8(text, remaining);
		truncated = true;
	}
	const chunks = splitLogChunks(storedText);
	const statements: D1PreparedStatement[] = [];
	for (let index = 0; index < chunks.length; index++) {
		statements.push(
			db
				.prepare("INSERT INTO build_logs (build_id, seq, text) VALUES (?, ?, ?)")
				.bind(buildId, seq + index, chunks[index]!),
		);
	}
	seq += chunks.length;
	if (truncated) {
		statements.push(
			db
				.prepare("INSERT INTO build_logs (build_id, seq, text) VALUES (?, ?, ?)")
				.bind(buildId, seq, LOG_TRUNCATED_LINE),
		);
	}
	if (statements.length > 0) await db.batch(statements);
	return { truncated };
}

export async function cleanupExpiredBuilds(db: D1Database, now = Date.now()): Promise<void> {
	const cutoff = now - BUILD_RETENTION_MS;
	await db.batch([
		db
			.prepare(
				"DELETE FROM build_logs WHERE build_id IN (SELECT id FROM builds WHERE started_at < ?)",
			)
			.bind(cutoff),
		db.prepare("DELETE FROM builds WHERE started_at < ?").bind(cutoff),
	]);
}

export async function handleGitHubStatus(request: Request, env: Env): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const status = await getGitHubStatus(env.DB, auth.account.id);
	return json({
		connected: status.connected,
		login: status.login,
		installUrl: GITHUB_INSTALL_URL,
	});
}

export async function handleGitHubRepos(request: Request, env: Env): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const url = new URL(request.url);
	const query = (url.searchParams.get("q") ?? "").trim();
	if (query.length > 200) return json({ error: "invalid query" }, 400);
	const pageParam = url.searchParams.get("page");
	let page = 1;
	if (pageParam !== null) {
		if (!/^\d+$/.test(pageParam)) return json({ error: "invalid page" }, 400);
		const parsed = Number(pageParam);
		if (!Number.isSafeInteger(parsed) || parsed < 1) {
			return json({ error: "invalid page" }, 400);
		}
		page = parsed;
	}
	try {
		const repos = await listGrantedRepos(env, env.DB, auth.account.id, query);
		const start = (page - 1) * REPO_PAGE_SIZE;
		const pageRepos = repos.slice(start, start + REPO_PAGE_SIZE);
		return json({
			repos: pageRepos.map((repo) => ({
				fullName: repo.fullName,
				private: repo.private,
				defaultBranch: repo.defaultBranch,
				installationId: repo.installationId,
			})),
			nextPage: start + REPO_PAGE_SIZE < repos.length ? page + 1 : null,
		});
	} catch (error) {
		if (error instanceof GitHubNotConnectedError) {
			return json({ error: "github not connected" }, 409);
		}
		return json({ error: "github unavailable" }, 502);
	}
}

export async function handleGitHubBranches(request: Request, env: Env): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const repo = new URL(request.url).searchParams.get("repo") ?? "";
	if (!isGitHubRepoFullName(repo)) return json({ error: "not found" }, 404);
	try {
		const branches = await listBranches(env, env.DB, auth.account.id, repo);
		if (!branches) return json({ error: "not found" }, 404);
		return json({ branches });
	} catch (error) {
		if (error instanceof GitHubApiError) {
			return json({ error: "github unavailable" }, 502);
		}
		return json({ error: "not found" }, 404);
	}
}

interface BuildListRow {
	id: string;
	session_id: string;
	source_kind: string;
	source: string;
	branch: string | null;
	scheme: string | null;
	status: string;
	compiled: number;
	error_count: number;
	started_at: number;
	ended_at: number | null;
}

interface BuildDetailRow extends BuildListRow {
	errors_json: string | null;
	bundle_id: string | null;
}

export async function handleBuildsList(request: Request, env: Env): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const paging = parsePaging(new URL(request.url));
	if ("error" in paging) return json({ error: paging.error }, 400);
	const cutoff = Date.now() - BUILD_RETENTION_MS;
	const result = await env.DB.prepare(
		`SELECT id, session_id, source_kind, source, branch, scheme, status, compiled, error_count, started_at, ended_at
		 FROM builds
		 WHERE account_id = ? AND started_at >= ? AND (? IS NULL OR started_at < ?)
		 ORDER BY started_at DESC, id DESC
		 LIMIT ?`,
	)
		.bind(auth.account.id, cutoff, paging.before, paging.before, paging.limit + 1)
		.all<BuildListRow>();
	const rows = result.results;
	const hasMore = rows.length > paging.limit;
	const page = hasMore ? rows.slice(0, paging.limit) : rows;
	return json({
		builds: page.map((row) => ({
			id: row.id,
			sessionId: row.session_id,
			sourceKind: row.source_kind,
			source: row.source,
			branch: row.branch,
			scheme: row.scheme,
			status: row.status,
			compiled: row.compiled,
			errorCount: row.error_count,
			startedAt: row.started_at,
			endedAt: row.ended_at,
		})),
		nextBefore: hasMore && page.length > 0 ? page[page.length - 1]!.started_at : null,
	});
}

export async function handleBuildDetail(
	request: Request,
	env: Env,
	buildId: string,
): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const cutoff = Date.now() - BUILD_RETENTION_MS;
	const row = await env.DB.prepare(
		`SELECT id, session_id, source_kind, source, branch, scheme, status, compiled, error_count, errors_json, bundle_id, started_at, ended_at
		 FROM builds WHERE id = ? AND account_id = ? AND started_at >= ?`,
	)
		.bind(buildId, auth.account.id, cutoff)
		.first<BuildDetailRow>();
	if (!row) return json({ error: "not found" }, 404);
	let errors: unknown[] = [];
	if (row.errors_json) {
		try {
			const parsed = JSON.parse(row.errors_json) as unknown;
			if (Array.isArray(parsed)) errors = parsed;
		} catch {}
	}
	return json({
		id: row.id,
		sessionId: row.session_id,
		sourceKind: row.source_kind,
		source: row.source,
		branch: row.branch,
		scheme: row.scheme,
		status: row.status,
		compiled: row.compiled,
		errorCount: row.error_count,
		errors,
		bundleId: row.bundle_id,
		startedAt: row.started_at,
		endedAt: row.ended_at,
	});
}

export async function handleBuildLog(request: Request, env: Env, buildId: string): Promise<Response> {
	const auth = await authenticateRequest(request, env.DB);
	if (!auth) return json({ error: "unauthorized" }, 401);
	const cutoff = Date.now() - BUILD_RETENTION_MS;
	const owned = await env.DB.prepare(
		"SELECT id FROM builds WHERE id = ? AND account_id = ? AND started_at >= ?",
	)
		.bind(buildId, auth.account.id, cutoff)
		.first<{ id: string }>();
	if (!owned) return json({ error: "not found" }, 404);
	const rows = await env.DB.prepare(
		"SELECT text FROM build_logs WHERE build_id = ? ORDER BY seq ASC",
	)
		.bind(buildId)
		.all<{ text: string }>();
	const body = rows.results.map((row) => row.text).join("");
	return new Response(body, {
		status: 200,
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});
}
