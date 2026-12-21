ALTER TABLE nodes ADD COLUMN name TEXT NOT NULL DEFAULT '';
ALTER TABLE nodes ADD COLUMN listed INTEGER NOT NULL DEFAULT 1;

CREATE TABLE device_prices (
  device_model TEXT PRIMARY KEY,
  micro_credits_per_hour INTEGER NOT NULL
);

INSERT INTO device_prices (device_model, micro_credits_per_hour) VALUES ('*', 500000);

CREATE INDEX idx_node_sessions_node_started ON node_sessions(node_id, started_at DESC);
