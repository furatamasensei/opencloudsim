# Contract: build HTTP API (auth required)

- `GET /api/github/status` → `{ connected: boolean, login: string|null, installUrl: "https://github.com/apps/opencloudsim/installations/new" }`
- `GET /api/github/repos?q=&page=` → `{ repos:[{ fullName, private, defaultBranch, installationId }], nextPage:number|null }` (granted repos only; 409 `{error:"github not connected"}`)
- `GET /api/github/branches?repo=owner/name` → `{ branches:[string] }` (repo must be granted; 404 otherwise)
- `GET /api/builds?before=&limit=` → `{ builds:[{ id, sessionId, sourceKind, source, branch, scheme, status, compiled, errorCount, startedAt, endedAt }], nextBefore }` (own builds, 7 days)
- `GET /api/builds/:id` → build + `errors` ; `GET /api/builds/:id/log` → `text/plain` concatenated chunks (own builds only, 404 otherwise)
