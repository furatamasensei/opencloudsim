# Contract: Session metering

Credits in JSON are numbers = micro / 1e6. Times are ms since epoch; durations ms.

## Relay → developer messages (new)
- `{ "type": "session", "sessionId", "startedAt", "pricePerHour", "pausedMs": 0, "paused": false, "now" }` right after accept.
- `{ "type": "meter", "pausedMs", "paused": true|false, "pausedSince": number|null, "now" }` on every pause and resume.
- `now` is the server clock (ms) when sent; the client uses `Date.now() - now` as clock skew for all server times.
- Client running cost: `billable = (paused ? pausedSince : now) - startedAt - pausedMs`; `cost = billable * pricePerHour / 3_600_000`.

## GET /api/my/nodes/:id/sessions  (existing, owner) — each session gains
`"billableMs": number|null, "costCredits": number|null, "hostShareCredits": number|null` (null while ongoing or unpriced).

## GET /api/my/sessions?before=&limit=  (auth) — sessions where caller is the developer
200 `{ "sessions": [ { "id", "nodeId", "nodeName", "startedAt", "endedAt"|null, "billableMs"|null,
       "pricePerHour"|null, "costCredits"|null, "endReason"|null } ], "nextBefore": number|null }`
Same paging rules as node history (limit 1..50, default 20). No host identity.

## GET /api/my/usage  (auth)
200 `{ "developer": { "month": { "sessions", "billableMs", "costCredits" }, "allTime": { ... } },
       "host": { "month": { "sessions", "billableMs", "earningsCredits" }, "allTime": { ... } } }`
Only ended sessions with a cost. Month = current UTC calendar month by `ended_at`.
