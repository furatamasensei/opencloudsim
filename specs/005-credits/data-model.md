# Data model: Credits (migration 0004_credits.sql)

## accounts (altered)
| balance_micro | INTEGER NOT NULL DEFAULT 0 | always = SUM(credit_entries.amount_micro) for the account |

## credit_entries (new)
| column | type | rule |
|---|---|---|
| id | TEXT PRIMARY KEY | uuid |
| account_id | TEXT NOT NULL REFERENCES accounts(id) | |
| kind | TEXT NOT NULL | 'topup' \| 'session' \| 'adjustment' |
| amount_micro | INTEGER NOT NULL | + for top-up, − for session |
| payment_id | TEXT UNIQUE | Dodo payment id (top-ups) |
| session_id | TEXT UNIQUE REFERENCES node_sessions(id) | session charges |
| created_at | INTEGER NOT NULL | ms |
Index `(account_id, created_at DESC)`.

## webhook_events (new)
| webhook_id | TEXT PRIMARY KEY | | received_at | INTEGER NOT NULL |

## node_sessions
`end_reason` gains `'credits_exhausted'`. DO storage gains `allowedMs`, `cutoffAt`.
