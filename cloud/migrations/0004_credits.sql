ALTER TABLE accounts ADD COLUMN balance_micro INTEGER NOT NULL DEFAULT 0;

CREATE TABLE credit_entries (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL,
  amount_micro INTEGER NOT NULL,
  payment_id TEXT UNIQUE,
  session_id TEXT UNIQUE REFERENCES node_sessions(id),
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_credit_entries_account_created ON credit_entries(account_id, created_at DESC);

CREATE TABLE webhook_events (
  webhook_id TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL
);
