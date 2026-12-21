# Tasks: Credits

## Phase 1: Cloud (agent: cloud-credits)
- [x] T001 Migration `0004_credits.sql`; env typings + cloudflare.config.ts vars/secrets per plan
- [x] T002 [US1] `GET /api/credits`, `POST /api/credits/checkout` (Dodo checkout session)
- [x] T003 [US1] `POST /api/webhooks/dodo`: verify raw body, dedupe, credit once in one batch
- [x] T004 [US2] Relay: 4402 when balance ≤ 0; `allowedMs` + `cutoffAt` alarm; `credits_exhausted` end; debit in finishSession (one batch)
- [x] T005 Tests first: signature reject, duplicate delivery, unknown product, ledger invariant, 4402, cutoff ends ~allowedMs with cost ≤ balance, pause moves cutoff, debit once

## Phase 2: Web (agent: web-credits)
- [x] T006 [US1][US3] `app/stores/credits.ts` + `CreditsView.vue` (`/?credits=1`): balance, packs → redirect to checkoutUrl, `paid=1` processing state polling balance, paged history
- [x] T007 [US2] Balance in MarketList (rent disabled at ≤ 0) and session badge; 4402 / `credits-exhausted` messages with a Top up link
- [x] T008 Tests first for the credits store and the 4402 handling

## Phase 3: Parent
- [x] T009 Run tests, typecheck; apply migration; Dodo test-mode products + webhook; deploy; live test-card check; README
