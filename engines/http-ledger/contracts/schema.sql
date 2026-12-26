-- OpenSilk Phase 1 local ordinary-HTTP ledger schema.
-- All tables are prefixed phase1_ so this schema never touches existing
-- OpenSilk tables or any historical "acceleration mode" state.

CREATE TABLE IF NOT EXISTS phase1_schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO phase1_schema_meta(key, value) VALUES ('schema_version', '1');

CREATE TABLE IF NOT EXISTS phase1_runs (
  run_id TEXT PRIMARY KEY,
  flow_version TEXT NOT NULL,
  plan_hash TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  requested_concurrency INTEGER NOT NULL CHECK (requested_concurrency BETWEEN 1 AND 16),
  status TEXT NOT NULL CHECK (status IN (
    'ready', 'running', 'paused', 'cancelled', 'blocked_needs_human',
    'completed', 'completed_with_failures', 'disk_error'
  )),
  pause_requested INTEGER NOT NULL DEFAULT 0 CHECK (pause_requested IN (0, 1)),
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  acceleration_enabled INTEGER NOT NULL DEFAULT 0 CHECK (acceleration_enabled IN (0, 1)),
  acceleration_ever_enabled INTEGER NOT NULL DEFAULT 0 CHECK (acceleration_ever_enabled IN (0, 1)),
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  finalized_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS phase1_items (
  run_id TEXT NOT NULL REFERENCES phase1_runs(run_id) ON DELETE CASCADE,
  input_index INTEGER NOT NULL CHECK (input_index >= 0),
  item_id TEXT NOT NULL,
  url TEXT NOT NULL,
  site_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'leased', 'committed', 'failed', 'needs_human')),
  current_attempt_id TEXT,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (run_id, item_id),
  UNIQUE (run_id, input_index)
);

CREATE TABLE IF NOT EXISTS phase1_attempts (
  attempt_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
  state TEXT NOT NULL CHECK (state IN ('leased', 'committed', 'failed', 'blocked', 'abandoned')),
  claimed_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  http_status INTEGER,
  result_count INTEGER NOT NULL DEFAULT 0 CHECK (result_count >= 0),
  content_hash TEXT,
  error_code TEXT,
  error_message TEXT,
  UNIQUE (run_id, item_id, attempt_no),
  FOREIGN KEY (run_id, item_id) REFERENCES phase1_items(run_id, item_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_phase1_attempts_run_item ON phase1_attempts(run_id, item_id);
CREATE INDEX IF NOT EXISTS idx_phase1_attempts_state ON phase1_attempts(state);

CREATE TABLE IF NOT EXISTS phase1_results (
  run_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  input_index INTEGER NOT NULL CHECK (input_index >= 0),
  page_order INTEGER NOT NULL CHECK (page_order >= 0),
  row_index INTEGER NOT NULL CHECK (row_index >= 0),
  business_key TEXT,
  external_id TEXT,
  name TEXT,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (run_id, item_id, page_order, row_index),
  FOREIGN KEY (run_id, item_id) REFERENCES phase1_items(run_id, item_id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES phase1_attempts(attempt_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_phase1_results_output
  ON phase1_results(run_id, input_index, page_order, row_index);
CREATE INDEX IF NOT EXISTS idx_phase1_results_business_key
  ON phase1_results(run_id, business_key);

CREATE TABLE IF NOT EXISTS phase1_failures (
  run_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  input_index INTEGER NOT NULL,
  kind TEXT NOT NULL,
  http_status INTEGER,
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  body_preview TEXT NOT NULL DEFAULT '',
  headers_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (run_id, item_id),
  FOREIGN KEY (run_id, item_id) REFERENCES phase1_items(run_id, item_id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES phase1_attempts(attempt_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS phase1_site_blocks (
  site_key TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  http_status INTEGER,
  body_preview TEXT NOT NULL DEFAULT '',
  created_at_ms INTEGER NOT NULL,
  resolved_at_ms INTEGER,
  resolved_note TEXT
);

CREATE TABLE IF NOT EXISTS phase1_site_quotas (
  site_key TEXT PRIMARY KEY,
  max_in_flight INTEGER NOT NULL CHECK (max_in_flight BETWEEN 1 AND 16),
  min_interval_ms INTEGER NOT NULL CHECK (min_interval_ms >= 0),
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS phase1_site_dispatch (
  site_key TEXT PRIMARY KEY,
  last_start_ms INTEGER,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS phase1_site_leases (
  lease_id TEXT PRIMARY KEY,
  site_key TEXT NOT NULL,
  run_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  acquired_at_ms INTEGER NOT NULL,
  FOREIGN KEY (attempt_id) REFERENCES phase1_attempts(attempt_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_phase1_leases_site ON phase1_site_leases(site_key);
CREATE INDEX IF NOT EXISTS idx_phase1_leases_run ON phase1_site_leases(run_id);

CREATE TABLE IF NOT EXISTS phase1_run_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES phase1_runs(run_id) ON DELETE CASCADE,
  ts_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,
  item_id TEXT,
  attempt_id TEXT,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_phase1_events_run ON phase1_run_events(run_id, event_id);

-- Deterministic read model: preserving every committed row, explicit
-- business_key rows are deduplicated by input order then page order.
-- NULL business_key rows are always kept (only work-unit retry idempotency).
CREATE VIEW IF NOT EXISTS phase1_output_rows AS
WITH ranked AS (
  SELECT
    r.run_id,
    r.item_id,
    r.attempt_id,
    r.input_index,
    r.page_order,
    r.row_index,
    r.business_key,
    r.external_id,
    r.name,
    r.payload_json,
    CASE
      WHEN r.business_key IS NULL THEN 1
      ELSE ROW_NUMBER() OVER (
        PARTITION BY r.run_id, r.business_key
        ORDER BY r.input_index, r.page_order, r.row_index, r.item_id
      )
    END AS kept_rank
  FROM phase1_results AS r
)
SELECT
  run_id, item_id, attempt_id, input_index, page_order, row_index,
  business_key, external_id, name, payload_json
FROM ranked
WHERE kept_rank = 1;