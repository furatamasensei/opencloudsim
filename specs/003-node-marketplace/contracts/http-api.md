# HTTP + relay contract: Node marketplace

Prices are returned as `pricePerHour` in credits (number, micro-credits / 1e6, e.g. 0.5).

## GET /api/market/nodes?model=&ios=   (public, no auth)
200 `{ "nodes": [ { "id", "name", "deviceModel", "iosVersion", "status": "free"|"busy", "pricePerHour" } ],
       "filters": { "models": [string], "iosVersions": [string] } }`
- Only nodes with status != 'offline', listed = 1, and a price. `name` is the device model when empty.
- `status` maps 'online-free' → "free", 'online-busy' → "busy".
- `model`/`ios` are exact-match filters; `filters` lists distinct values across all listed nodes (ignoring the filters).
- Sorted: free first, then name. Max 200 nodes.

## GET /api/my/nodes   (auth: Bearer or cookie)
200 `[ { "id", "name", "deviceModel", "iosVersion", "status": "offline"|"free"|"busy", "listed": bool,
        "pricePerHour": number|null, "lastSeenAt" } ]`  (replaces the stage 1 shape; adds fields)

## PATCH /api/my/nodes/:id   (auth)
Body `{ "name"?: string, "listed"?: boolean }` (at least one).
- 200 the updated node (same shape as above). 400 invalid body or name > 60 chars after trim.
- 404 if the node does not exist or is not owned by the caller (no ownership leak).

## GET /api/my/nodes/:id/sessions?before=<startedAt ms>&limit=<1..50, default 20>   (auth, owner only)
200 `{ "sessions": [ { "id", "startedAt", "endedAt": number|null, "durationMs": number|null, "endReason": string|null } ],
       "nextBefore": number|null }`  newest first; no developer identity. 404 when not owner.

## Relay change
`/relay/dev/<nodeId>` on an unlisted node closes with **4410 "unlisted"** before creating a session.
A running session is not affected by unlisting.
