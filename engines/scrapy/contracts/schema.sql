-- OpenSilk Phase 2 isolated local ordinary-HTTP control-plane schema.
-- Only phase2_ objects exist here. The Rust control plane is the sole writer.
-- Completion authority lives in phase2_items.state combined with the matching
-- phase2_attempts row and phase2_results rows in one SQLite transaction. There
-- is no second completed-item ledger; phase2_checkpoints stores cursors and
-- counters only and is never consulted to decide dedupe or retry eligibility.

CREATE TABLE IF NOT EXISTS phase2_schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO phase2_schema_meta(key, value) VALUES ('schema_version', '2');
INSERT OR IGNORE INTO phase2_schema_meta(key, value) VALUES ('contract_version', 'opensilk.phase2.contract/v1');
INSERT OR IGNORE INTO phase2_schema_meta(key, value) VALUES ('protocol_version', '1');
INSERT OR IGNORE INTO phase2_schema_meta(key, value) VALUES ('adapter_version', '1');

CREATE TABLE IF NOT EXISTS phase2_runs (
  run_id TEXT PRIMARY KEY,
  contract_version TEXT NOT NULL,
  plan_schema TEXT NOT NULL,
  flow_version TEXT NOT NULL,
  plan_hash TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  requested_concurrency INTEGER NOT NULL CHECK (requested_concurrency BETWEEN 1 AND 16),
  status TEXT NOT NULL CHECK (status IN (
    'ready', 'running', 'paused', 'blocked_needs_human', 'cancelled',
    'completed', 'completed_with_failures', 'disk_error'
  )),
  pause_requested INTEGER NOT NULL DEFAULT 0 CHECK (pause_requested IN (0, 1)),
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  active_worker_id TEXT,
  worker_pid INTEGER,
  worker_epoch INTEGER NOT NULL DEFAULT 0 CHECK (worker_epoch >= 0),
  worker_started_at_ms INTEGER,
  worker_heartbeat_at_ms INTEGER,
  last_worker_seq INTEGER,
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  finalized_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_phase2_runs_status ON phase2_runs(status);

CREATE TABLE IF NOT EXISTS phase2_items (
  run_id TEXT NOT NULL REFERENCES phase2_runs(run_id) ON DELETE CASCADE,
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
CREATE INDEX IF NOT EXISTS idx_phase2_items_pending ON phase2_items(run_id, state, input_index);
CREATE INDEX IF NOT EXISTS idx_phase2_items_site ON phase2_items(run_id, site_key, state);

CREATE TABLE IF NOT EXISTS phase2_attempts (
  attempt_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
  worker_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('leased', 'committed', 'failed', 'blocked', 'abandoned')),
  claimed_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  http_status INTEGER,
  result_count INTEGER NOT NULL DEFAULT 0 CHECK (result_count >= 0),
  content_hash TEXT,
  error_code TEXT,
  error_message TEXT,
  UNIQUE (run_id, item_id, attempt_no),
  FOREIGN KEY (run_id, item_id) REFERENCES phase2_items(run_id, item_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_phase2_attempts_run_item ON phase2_attempts(run_id, item_id);
CREATE INDEX IF NOT EXISTS idx_phase2_attempts_state ON phase2_attempts(state);

CREATE TABLE IF NOT EXISTS phase2_results (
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
  FOREIGN KEY (run_id, item_id) REFERENCES phase2_items(run_id, item_id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES phase2_attempts(attempt_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_phase2_results_output
  ON phase2_results(run_id, input_index, page_order, row_index);
CREATE INDEX IF NOT EXISTS idx_phase2_results_business_key
  ON phase2_results(run_id, business_key);

CREATE TABLE IF NOT EXISTS phase2_failures (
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
  FOREIGN KEY (run_id, item_id) REFERENCES phase2_items(run_id, item_id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES phase2_attempts(attempt_id) ON DELETE CASCADE
);

-- Explicit per-site baseline authorization. Absence means 1 in-flight / 1000 ms.
-- Cross-task quotas are separate and always apply on top of these values.
CREATE TABLE IF NOT EXISTS phase2_site_authorizations (
  site_key TEXT PRIMARY KEY,
  max_in_flight INTEGER NOT NULL CHECK (max_in_flight BETWEEN 1 AND 16),
  min_interval_ms INTEGER NOT NULL CHECK (min_interval_ms >= 0),
  explicit_authorized INTEGER NOT NULL DEFAULT 1 CHECK (explicit_authorized IN (0, 1)),
  owned_local_demo INTEGER NOT NULL DEFAULT 0 CHECK (owned_local_demo IN (0, 1)),
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS phase2_site_quotas (
  site_key TEXT PRIMARY KEY,
  max_in_flight INTEGER NOT NULL CHECK (max_in_flight BETWEEN 1 AND 16),
  min_interval_ms INTEGER NOT NULL CHECK (min_interval_ms >= 0),
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS phase2_site_dispatch (
  site_key TEXT PRIMARY KEY,
  last_start_ms INTEGER,
  grant_seq INTEGER NOT NULL DEFAULT 0 CHECK (grant_seq >= 0),
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS phase2_site_leases (
  attempt_id TEXT PRIMARY KEY,
  site_key TEXT NOT NULL,
  run_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  acquired_at_ms INTEGER NOT NULL,
  FOREIGN KEY (attempt_id) REFERENCES phase2_attempts(attempt_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_phase2_leases_site ON phase2_site_leases(site_key);
CREATE INDEX IF NOT EXISTS idx_phase2_leases_run ON phase2_site_leases(run_id);

CREATE TABLE IF NOT EXISTS phase2_run_site_state (
  run_id TEXT NOT NULL REFERENCES phase2_runs(run_id) ON DELETE CASCADE,
  site_key TEXT NOT NULL,
  last_grant_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_grant_seq >= 0),
  last_grant_at_ms INTEGER,
  last_grant_input_index INTEGER,
  PRIMARY KEY (run_id, site_key)
);

-- Static acceleration is an explicit local-demo override frozen into the plan.
-- source is pinned so historical/application acceleration settings can never be
-- read or mixed into this row. Baseline authorization stays untouched.
CREATE TABLE IF NOT EXISTS phase2_run_acceleration (
  run_id TEXT PRIMARY KEY REFERENCES phase2_runs(run_id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source = 'static_phase2'),
  max_in_flight INTEGER NOT NULL CHECK (max_in_flight BETWEEN 1 AND 16),
  min_interval_ms INTEGER NOT NULL CHECK (min_interval_ms >= 0),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  created_at_ms INTEGER NOT NULL,
  disabled_at_ms INTEGER,
  disabled_reason TEXT
);

-- Cursors/counters only; this table holds no set of completed item IDs.
CREATE TABLE IF NOT EXISTS phase2_checkpoints (
  run_id TEXT PRIMARY KEY REFERENCES phase2_runs(run_id) ON DELETE CASCADE,
  plan_hash TEXT NOT NULL,
  cursor_input_index INTEGER NOT NULL DEFAULT 0 CHECK (cursor_input_index >= 0),
  checkpoint_seq INTEGER NOT NULL DEFAULT 0 CHECK (checkpoint_seq >= 0),
  worker_epoch INTEGER NOT NULL DEFAULT 0 CHECK (worker_epoch >= 0),
  last_worker_id TEXT,
  last_worker_seq INTEGER,
  dispatch_count INTEGER NOT NULL DEFAULT 0 CHECK (dispatch_count >= 0),
  recovery_count INTEGER NOT NULL DEFAULT 0 CHECK (recovery_count >= 0),
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS phase2_site_blocks (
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

CREATE TABLE IF NOT EXISTS phase2_run_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES phase2_runs(run_id) ON DELETE CASCADE,
  ts_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,
  item_id TEXT,
  attempt_id TEXT,
  seq INTEGER,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_phase2_events_run ON phase2_run_events(run_id, event_id);

-- Deterministic read model. Raw rows stay intact; explicit non-null business
-- keys keep the first committed row by frozen input/page/row order. Rows with
-- no business key are always kept (retry idempotency is per work unit).
CREATE VIEW IF NOT EXISTS phase2_output_rows AS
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
  FROM phase2_results AS r
)
SELECT
  run_id, item_id, attempt_id, input_index, page_order, row_index,
  business_key, external_id, name, payload_json
FROM ranked
WHERE kept_rank = 1;