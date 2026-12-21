# Implementation Plan: Node marketplace

**Branch**: `feat/marketplace` | **Date**: 2026-12-21 | **Spec**: [spec.md](spec.md)

## Summary

Add a public marketplace and host node management on top of the stage 1 relay. The Worker gains marketplace and
"my nodes" endpoints backed by two new node columns (`name`, `listed`) and a `device_prices` table with a `*`
default row (0.50 credits/hour). The relay refuses developers on unlisted nodes. The Nuxt client gains a
marketplace view (default `/`) and a My nodes view (`/?mine=1`); `/?node=<id>` stays the session view.

## Technical Context

- **Language/Version**: TypeScript (Cloudflare Workers runtime; Nuxt 4 static client)
- **Primary Dependencies**: existing only: `cf` config, D1, Durable Objects, Vue/Pinia. No new packages.
- **Storage**: D1 (migration `0002_marketplace.sql`)
- **Testing**: `cloud`: vitest with `@cloudflare/vitest-plugin`; web: `bun test ./app/tests`
- **Target Platform**: Workers Free plan
- **Constraints**: prices stored as integer micro-credits per hour (500000 = 0.50) so stage 3 ms metering needs no floats

## Constitution Check

- Real devices only: unchanged, the list only shows real online nodes. PASS
- Separation of UI/logic: new Pinia store `app/stores/market.ts`; components render only. PASS
- Tested changes: cloud endpoint + DO tests, store tests. PASS
- Measurable latency: unaffected (no change to the relay data path). PASS
- Simplicity: no router, no admin UI, no new dependencies; view chosen by query string like `?node=` today. PASS

## Project Structure

```
cloud/migrations/0002_marketplace.sql   nodes.name, nodes.listed, device_prices (+ '*' row)
cloud/src/market.ts                     marketplace + my-nodes handlers
cloud/src/index.ts                      routes
cloud/src/node-relay.ts                 refuse unlisted (4410)
cloud/test/market.test.ts               endpoint tests
app/stores/market.ts                    list, filters, polling, my nodes, rename/list, history paging
app/components/MarketList.vue           marketplace view
app/components/MyNodes.vue              host view
app/app.vue                             view switch by query
app/stores/simulator.ts                 message for close code 4410
app/tests/market.test.ts                store tests
```
