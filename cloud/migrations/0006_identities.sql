CREATE TABLE identities (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  provider TEXT NOT NULL CHECK (provider IN ('google', 'github')),
  provider_user_id TEXT NOT NULL,
  email TEXT NOT NULL,
  login TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, provider_user_id),
  UNIQUE (account_id, provider)
);

CREATE INDEX idx_identities_account ON identities(account_id);
