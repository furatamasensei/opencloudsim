# Data model: Session metering

## node_sessions (existing, altered by 0003_metering.sql)
| column | type | rule |
|---|---|---|
| price_micro_per_hour | INTEGER | set at insert; NOT NULL for new rows (old rows NULL = not billed) |
| paused_ms | INTEGER NOT NULL DEFAULT 0 | total node-outage ms inside the session |
| billable_ms | INTEGER | set at end |
| cost_micro | INTEGER | floor(billable_ms * price / 3,600,000) |
| host_share_micro | INTEGER | floor(cost * 40 / 100) |
| platform_share_micro | INTEGER | cost - host_share |

Index `(developer_id, started_at DESC)` for developer usage paging.
DO storage (per node): `pausedSince` (ms, present while paused), `pausedMs` (running total for the active session).
