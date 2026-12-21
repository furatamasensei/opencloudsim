# Tasks: Node marketplace

## Phase 1: Cloud (agent: cloud-market)
- [ ] T001 Migration `cloud/migrations/0002_marketplace.sql`: nodes.name, nodes.listed, device_prices + '*' 500000 seed, sessions index
- [ ] T002 [US1][US2] `GET /api/market/nodes` with filters and price resolution (test first)
- [ ] T003 [US3] `GET /api/my/nodes` new shape; `PATCH /api/my/nodes/:id` rename/list with owner check (test first)
- [ ] T004 [US4] `GET /api/my/nodes/:id/sessions` paging, no developer identity (test first)
- [ ] T005 [US3] NodeRelay refuses developers on unlisted nodes with 4410; running session unaffected (DO test)

## Phase 2: Web (agent: web-market)
- [ ] T006 [US1][US2] `app/stores/market.ts`: load list + filters, poll every 5 s, filter state (test first)
- [ ] T007 [US1] `MarketList.vue`: cards with name/model/iOS/status/price; free → link `/?node=<id>`; busy disabled; empty state
- [ ] T008 [US3][US4] store actions + `MyNodes.vue`: sign-in gate, rename, list toggle, history with "load older"
- [ ] T009 `app.vue` view switch (`?node` session, `?mine=1` my nodes, else marketplace); 4410 message in simulator store

## Phase 3: Polish (parent)
- [ ] T010 Run affected tests: cloud vitest, `bun run test`, typecheck; apply migration and deploy; check live
