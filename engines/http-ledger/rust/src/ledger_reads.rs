//! Read models and summaries for the Phase 1 SQLite ledger.

use rusqlite::{params, OptionalExtension};

use crate::errors::Phase1Error;
use crate::ledger::{
    item_counts, require_run, EventRecord, FailureRow, Ledger, OutputRow, RunSummary, SiteBlock,
};

impl Ledger {
    pub fn get_run(&self, run_id: &str) -> Result<RunSummary, Phase1Error> {
        let run = require_run(&self.conn, run_id)?;
        let counts = item_counts(&self.conn, run_id)?;
        let raw_result_count: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM phase1_results WHERE run_id = ?1",
            params![run_id],
            |row| row.get(0),
        )?;
        let output_count: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM phase1_output_rows WHERE run_id = ?1",
            params![run_id],
            |row| row.get(0),
        )?;
        let active_leases: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM phase1_site_leases WHERE run_id = ?1",
            params![run_id],
            |row| row.get(0),
        )?;
        let last_error: Option<String> = self.conn.query_row(
            "SELECT last_error FROM phase1_runs WHERE run_id = ?1",
            params![run_id],
            |row| row.get(0),
        )?;
        Ok(RunSummary {
            run_id: run.run_id,
            flow_version: run.flow_version,
            plan_hash: run.plan_hash,
            requested_concurrency: run.requested_concurrency,
            status: run.status,
            pause_requested: run.pause_requested,
            cancel_requested: run.cancel_requested,
            acceleration_enabled: run.acceleration_enabled,
            acceleration_ever_enabled: run.acceleration_ever_enabled,
            last_error,
            pending: counts["pending"],
            leased: counts["leased"],
            committed: counts["committed"],
            failed: counts["failed"],
            needs_human: counts["needs_human"],
            raw_result_count,
            output_count,
            active_leases,
        })
    }

    pub fn fetch_output(&self, run_id: &str) -> Result<Vec<OutputRow>, Phase1Error> {
        let mut stmt = self.conn.prepare(
            "SELECT run_id, item_id, attempt_id, input_index, page_order, row_index,
                    business_key, external_id, name, payload_json
             FROM phase1_output_rows WHERE run_id = ?1
             ORDER BY input_index, page_order, row_index",
        )?;
        let rows = stmt.query_map(params![run_id], |row| {
            Ok(OutputRow {
                run_id: row.get(0)?,
                item_id: row.get(1)?,
                attempt_id: row.get(2)?,
                input_index: row.get(3)?,
                page_order: row.get(4)?,
                row_index: row.get(5)?,
                business_key: row.get(6)?,
                external_id: row.get(7)?,
                name: row.get(8)?,
                payload_json: row.get(9)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn fetch_failures(&self, run_id: &str) -> Result<Vec<FailureRow>, Phase1Error> {
        let mut stmt = self.conn.prepare(
            "SELECT run_id, item_id, attempt_id, input_index, kind, http_status,
                    code, message, body_preview
             FROM phase1_failures WHERE run_id = ?1 ORDER BY input_index, item_id",
        )?;
        let rows = stmt.query_map(params![run_id], |row| {
            Ok(FailureRow {
                run_id: row.get(0)?,
                item_id: row.get(1)?,
                attempt_id: row.get(2)?,
                input_index: row.get(3)?,
                kind: row.get(4)?,
                http_status: row.get(5)?,
                code: row.get(6)?,
                message: row.get(7)?,
                body_preview: row.get(8)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn get_site_block(&self, site_key: &str) -> Result<Option<SiteBlock>, Phase1Error> {
        self.conn
            .query_row(
                "SELECT site_key, run_id, item_id, attempt_id, reason, http_status,
                        created_at_ms, resolved_at_ms, resolved_note
                 FROM phase1_site_blocks WHERE site_key = ?1",
                params![site_key],
                |row| {
                    Ok(SiteBlock {
                        site_key: row.get(0)?,
                        run_id: row.get(1)?,
                        item_id: row.get(2)?,
                        attempt_id: row.get(3)?,
                        reason: row.get(4)?,
                        http_status: row.get(5)?,
                        created_at_ms: row.get(6)?,
                        resolved_at_ms: row.get(7)?,
                        resolved_note: row.get(8)?,
                    })
                },
            )
            .optional()
            .map_err(Phase1Error::from)
    }

    pub fn get_attempt_state(&self, attempt_id: &str) -> Result<Option<String>, Phase1Error> {
        self.conn
            .query_row(
                "SELECT state FROM phase1_attempts WHERE attempt_id = ?1",
                params![attempt_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(Phase1Error::from)
    }

    pub fn count_events(&self, run_id: &str, kind: &str) -> Result<i64, Phase1Error> {
        Ok(self.conn.query_row(
            "SELECT COUNT(*) FROM phase1_run_events WHERE run_id = ?1 AND kind = ?2",
            params![run_id, kind],
            |row| row.get(0),
        )?)
    }

    pub fn count_leases(&self, run_id: &str) -> Result<i64, Phase1Error> {
        Ok(self.conn.query_row(
            "SELECT COUNT(*) FROM phase1_site_leases WHERE run_id = ?1",
            params![run_id],
            |row| row.get(0),
        )?)
    }

    pub fn list_events(&self, run_id: &str) -> Result<Vec<EventRecord>, Phase1Error> {
        let mut stmt = self.conn.prepare(
            "SELECT event_id, ts_ms, kind, item_id, attempt_id, payload_json
             FROM phase1_run_events WHERE run_id = ?1 ORDER BY event_id",
        )?;
        let rows = stmt.query_map(params![run_id], |row| {
            Ok(EventRecord {
                event_id: row.get(0)?,
                ts_ms: row.get(1)?,
                kind: row.get(2)?,
                item_id: row.get(3)?,
                attempt_id: row.get(4)?,
                payload_json: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }
}
