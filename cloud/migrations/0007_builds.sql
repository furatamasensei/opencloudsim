ALTER TABLE identities ADD COLUMN access_token_enc TEXT;
ALTER TABLE identities ADD COLUMN refresh_token_enc TEXT;
ALTER TABLE identities ADD COLUMN token_expires_at INTEGER;

CREATE TABLE builds (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES node_sessions(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  node_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('github', 'git', 'zip')),
  source TEXT NOT NULL,
  branch TEXT,
  scheme TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'fetching', 'listing', 'building', 'installing', 'launching', 'succeeded', 'failed', 'cancelled')),
  compiled INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  errors_json TEXT,
  bundle_id TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);

CREATE INDEX idx_builds_account_started ON builds(account_id, started_at DESC);
CREATE INDEX idx_builds_session ON builds(session_id);

CREATE TABLE build_logs (
  build_id TEXT NOT NULL REFERENCES builds(id),
  seq INTEGER NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (build_id, seq)
);
