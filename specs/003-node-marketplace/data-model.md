# Data model: Node marketplace

## nodes (existing, altered)
| column | type | rule |
|---|---|---|
| name | TEXT NOT NULL DEFAULT '' | 0–60 chars after trim; '' means show device_model |
| listed | INTEGER NOT NULL DEFAULT 1 | 1 listed, 0 unlisted |

## device_prices (new)
| column | type | rule |
|---|---|---|
| device_model | TEXT PRIMARY KEY | exact model string, or `*` for the default |
| micro_credits_per_hour | INTEGER NOT NULL | > 0; 1 credit = 1,000,000 micro-credits = 1 USD |

Seed: `('*', 500000)`. Price of a node = row for its model, else the `*` row, else unpriced (not listed).

## node_sessions (existing, read only here)
History reads `id, started_at, ended_at, end_reason`; `duration_ms = ended_at - started_at` (null while ongoing).
Index `(node_id, started_at DESC)` added for paging.
