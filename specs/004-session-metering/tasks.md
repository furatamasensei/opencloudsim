# Tasks: Session metering

## Phase 1: Cloud (agent: cloud-meter)
- [x] T001 Migration `cloud/migrations/0003_metering.sql` per data-model.md
- [x] T002 [US1] Price snapshot at session insert (model price, else `*`)
- [x] T003 [US1] Pause tracking in NodeRelay: pause on node socket close during a session, resume on hello; send `meter` to the developer
- [x] T004 [US1] One `finishSession(reason, endAt)` for developer_left / host_stopped / node_offline computing billable_ms, cost and shares; node_offline and leave-while-paused end at `pausedSince`
- [x] T005 [US2] Send `session` message on accept
- [x] T006 [US3] Host history gains billing fields; `GET /api/my/sessions`; `GET /api/my/usage`
- [x] T007 Tests (first): formula incl. rounding and shares sum, price snapshot vs later price change, pause excluded, node_offline ends at drop, host_stopped, usage totals, no identity leaks

## Phase 2: Web (agent: web-meter)
- [x] T008 [US2] simulator store: handle `session`/`meter`, expose running cost/billable/paused computed from a 1 s tick; cost badge in SimulatorStage
- [x] T009 [US3] `app/stores/usage.ts` + `UsageView.vue` (`/?usage=1`): developer sessions (paged) and totals, host earnings totals; links from MarketList/MyNodes
- [x] T010 [US3] MyNodes history shows billable time and host share
- [x] T011 Tests (first) for store running-cost math (pause/resume, end), usage store

## Phase 3: Polish (parent)
- [x] T012 Run affected tests, typecheck, apply migration, deploy, live check, README
