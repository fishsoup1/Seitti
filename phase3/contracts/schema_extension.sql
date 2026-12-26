-- OpenSilk Phase 3 additive control-plane schema for the standard Playwright
-- worker. All objects are prefixed phase3_ and only the Rust adapter writes
-- them. Completion authority remains the Phase 2 ledger (phase2_items,
-- phase2_attempts, phase2_results, phase2_failures); no second completed-item
-- ledger exists here. phase3_resource_* records per-network-request quota
-- leases and timing audit only.

CREATE TABLE IF NOT EXISTS phase3_schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO phase3_schema_meta(key, value) VALUES ('schema_version', '1');
INSERT OR IGNORE INTO phase3_schema_meta(key, value) VALUES ('contract_version', 'opensilk.phase3.contract/v1');
INSERT OR IGNORE INTO phase3_schema_meta(key, value) VALUES ('protocol_version', '1');
INSERT OR IGNORE INTO phase3_schema_meta(key, value) VALUES ('adapter_version', '1');
INSERT OR IGNORE INTO phase3_schema_meta(key, value) VALUES ('feature_flag_default', 'off');
INSERT OR IGNORE INTO phase3_schema_meta(key, value) VALUES ('resource_metering', 'per_network_request');

CREATE TABLE IF NOT EXISTS phase3_run_meta (
  run_id TEXT PRIMARY KEY REFERENCES phase2_runs(run_id) ON DELETE CASCADE,
  worker_kind TEXT NOT NULL CHECK (worker_kind IN ('http', 'browser')),
  context_target INTEGER NOT NULL CHECK (context_target BETWEEN 0 AND 3),
  created_at_ms INTEGER NOT NULL
);

-- 0 means stop claiming new work and drain in-flight work; 1..16 caps the
-- run's active page leases. Signals are injected through the Rust CLI.
CREATE TABLE IF NOT EXISTS phase3_run_memory (
  run_id TEXT PRIMARY KEY REFERENCES phase2_runs(run_id) ON DELETE CASCADE,
  recommendation INTEGER NOT NULL CHECK (recommendation BETWEEN 0 AND 16),
  source TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS phase3_resource_leases (
  run_id TEXT NOT NULL REFERENCES phase2_runs(run_id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL REFERENCES phase2_attempts(attempt_id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  site_key TEXT NOT NULL,
  request_url TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  is_navigation INTEGER NOT NULL CHECK (is_navigation IN (0, 1)),
  acquired_at_ms INTEGER NOT NULL,
  PRIMARY KEY (run_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_phase3_resource_leases_site
  ON phase3_resource_leases(site_key);
CREATE INDEX IF NOT EXISTS idx_phase3_resource_leases_attempt
  ON phase3_resource_leases(attempt_id);
CREATE INDEX IF NOT EXISTS idx_phase3_resource_leases_run
  ON phase3_resource_leases(run_id);

CREATE TABLE IF NOT EXISTS phase3_resource_requests (
  audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES phase2_runs(run_id) ON DELETE CASCADE,
  worker_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  site_key TEXT NOT NULL,
  request_url TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  is_navigation INTEGER NOT NULL CHECK (is_navigation IN (0, 1)),
  authorized_at_ms INTEGER NOT NULL,
  released_at_ms INTEGER,
  release_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_phase3_resource_requests_site
  ON phase3_resource_requests(site_key, authorized_at_ms);
CREATE INDEX IF NOT EXISTS idx_phase3_resource_requests_run
  ON phase3_resource_requests(run_id, audit_id);
CREATE INDEX IF NOT EXISTS idx_phase3_resource_requests_open
  ON phase3_resource_requests(run_id, worker_id, request_id) WHERE released_at_ms IS NULL;