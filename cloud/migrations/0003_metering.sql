ALTER TABLE node_sessions ADD COLUMN price_micro_per_hour INTEGER;
ALTER TABLE node_sessions ADD COLUMN paused_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE node_sessions ADD COLUMN billable_ms INTEGER;
ALTER TABLE node_sessions ADD COLUMN cost_micro INTEGER;
ALTER TABLE node_sessions ADD COLUMN host_share_micro INTEGER;
ALTER TABLE node_sessions ADD COLUMN platform_share_micro INTEGER;

CREATE INDEX idx_node_sessions_developer_started ON node_sessions(developer_id, started_at DESC);
