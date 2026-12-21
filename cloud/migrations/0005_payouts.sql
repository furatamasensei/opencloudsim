CREATE TABLE payout_methods (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id),
  kind TEXT NOT NULL CHECK (kind IN ('bank', 'paypal')),
  bank_name TEXT,
  account_number TEXT,
  account_holder TEXT,
  paypal_email TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE payouts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  amount_micro INTEGER NOT NULL CHECK (amount_micro > 0),
  status TEXT NOT NULL CHECK (status IN ('requested', 'paid', 'rejected')),
  method_json TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  decided_at INTEGER,
  reference TEXT,
  reason TEXT
);

CREATE INDEX idx_payouts_account_requested ON payouts(account_id, requested_at DESC);
CREATE INDEX idx_payouts_status_requested ON payouts(status, requested_at);
CREATE UNIQUE INDEX idx_payouts_one_open ON payouts(account_id) WHERE status = 'requested';
