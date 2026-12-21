# Tasks: Host payouts

## Phase 1: Cloud (agent: cloud-payouts)
- [ ] T001 Migration `0005_payouts.sql`; `ADMIN_EMAILS` secret in cloudflare.config.ts + Env; test value in vitest config
- [ ] T002 [US1] `GET /api/earnings` with the computed buckets and payout history paging
- [ ] T003 [US2] `PUT /api/earnings/method` with validation; `POST /api/earnings/payouts` guarded insert (minimum, method, one open request, snapshot)
- [ ] T004 [US3] Admin endpoints and `admin` flag on `/api/me`
- [ ] T005 Tests first: buckets around the 14-day boundary, SC-001 invariant, below minimum, no method, concurrent double request → one payout, snapshot kept after method change, admin 403/401, paid/reject once, reject returns to available, no leaks of other hosts' details

## Phase 2: Web (agent: web-payouts)
- [ ] T006 [US1][US2] `app/stores/earnings.ts` + `EarningsView.vue` (`/?earnings=1`): buckets in USD, next available date, method form (bank | PayPal), request button with reasons when disabled, history
- [ ] T007 [US3] `app/stores/admin.ts` + `AdminPayouts.vue` (`/?admin=1`): queue by status, mark paid (reference), reject (reason); link shown only when `/api/me` says admin
- [ ] T008 Links to Earnings from MyNodes/UsageView; tests first for both stores

## Phase 3: Parent
- [ ] T009 Run tests, typecheck; apply migration; set ADMIN_EMAILS secret; deploy; live check; README
