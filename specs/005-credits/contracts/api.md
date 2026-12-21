# Contract: Credits

Credits in JSON = micro / 1e6.

## GET /api/credits   (auth)
200 `{ "balance": number, "packs": [ { "id": "pack_10"|"pack_25"|"pack_50"|"pack_100", "credits": 10|25|50|100 } ],
       "entries": [ { "id", "kind", "amount": number, "sessionId"|null, "createdAt" } ], "nextBefore": number|null }`
Query `before`, `limit` (1..50, default 20), same rules as other history endpoints. `packs` lists only packs whose product id is configured.

## POST /api/credits/checkout   (auth)
Body `{ "pack": "pack_10"|"pack_25"|"pack_50"|"pack_100" }` → 200 `{ "checkoutUrl": string }`; 400 unknown/unconfigured pack.
Creates a Dodo checkout session: product = pack's product id, customer email = account email,
`metadata: { account_id }`, `return_url: PUBLIC_BASE_URL + "/?credits=1&paid=1"`.

## POST /api/webhooks/dodo   (no auth; Standard Webhooks signature)
Verifies `webhook-id`, `webhook-signature`, `webhook-timestamp` on the raw body. 401 on failure.
`payment.succeeded` with a known pack product and existing `metadata.account_id` → credit once. Anything else → 200 ignored.

## Relay
- Developer with balance ≤ 0 → close **4402 "no credits"** before a session is created.
- Credits run out → session ends with `end_reason = 'credits_exhausted'`; developer gets `{ "type": "credits-exhausted" }` then close **4402 "credits exhausted"**.
- `session` message gains `"allowedMs"` (billable ms the balance covers at start).
