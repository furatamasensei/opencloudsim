# Contract: Host payouts (amounts in USD numbers = micro / 1e6)

## GET /api/earnings   (auth)
200 `{ "pending", "available", "requested", "paid", "total", "minimumPayout": 10, "holdDays": 14,
       "nextAvailableAt": number|null, "method": null | { "kind": "bank", "bankName", "accountNumber", "accountHolder" } | { "kind": "paypal", "paypalEmail" },
       "openPayout": null | Payout, "payouts": [Payout], "nextBefore": number|null }`
`Payout = { "id", "amount", "status", "method", "requestedAt", "decidedAt"|null, "reference"|null, "reason"|null }`
`payouts` paged newest first with `before`, `limit` (1..50, default 20). `nextAvailableAt` = earliest time a pending share matures.

## PUT /api/earnings/method   (auth)
Body bank `{ "kind": "bank", "bankName", "accountNumber", "accountHolder" }` or `{ "kind": "paypal", "paypalEmail" }`.
200 the saved method; 400 invalid with `error` naming the field.

## POST /api/earnings/payouts   (auth)
No body. Requests the whole available amount. 200 Payout; 409 `{ "error": "open payout exists" }`;
400 `{ "error": "no payout method" }` or `{ "error": "below minimum", "available" }`.

## GET /api/admin/payouts?status=requested|paid|rejected   (admin)
200 `[ { ...Payout, "accountId", "email" } ]` requested oldest first; others newest first, max 200. 403 for non-admin, 401 signed out.

## POST /api/admin/payouts/:id/paid   (admin)  body `{ "reference": string }`  → 200 Payout; 409 if not `requested`.
## POST /api/admin/payouts/:id/reject (admin)  body `{ "reason": string }`     → 200 Payout; 409 if not `requested`.

## GET /api/me   gains `"admin": boolean`.
