use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::Value;

use opensilk_phase2::process::ChildOptions;
use opensilk_phase3::adapter::{
    adapter_authorize_site, adapter_create, adapter_output, adapter_pause,
    adapter_resolve_block, adapter_resume, adapter_set_memory_recommendation, adapter_status,
    adapter_stop, adapter_stop_acceleration, start_run, Phase3StartOptions,
};

use crate::error::{PhaseError, PhaseResult};
use crate::r3_runtime::{build_launch_spec, RuntimeBinding};
use crate::spec::{SitePolicyRows, WorkerKind};

#[derive(Debug, Clone)]
pub struct StartRunParams {
    pub db_path: PathBuf,
    pub run_id: String,
    pub worker_kind: WorkerKind,
    pub python_exe: PathBuf,
    pub worker_script: PathBuf,
    pub idle_timeout_ms: u64,
    pub shutdown_grace_ms: u64,
    pub stale_worker_ms: i64,
    /// Internal test hook only. Never accepted from the product IPC surface.
    pub demo_fault: Option<String>,
    /// R3 trusted runtime binding (runtime data root + immutable run snapshot).
    /// `None` keeps the historical legacy browser launch path untouched.
    pub runtime_binding: Option<(PathBuf, RuntimeBinding)>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct ItemStateRow {
    pub input_index: u32,
    pub state: String,
}

/// Narrow adapter boundary. Production uses `Phase3Backend`, which calls the
/// real Phase 3 adapter/SQLite single-writer control plane. The trait exists so
/// tests can prove zero calls when the feature is disabled and can inject
/// failures without touching a real user database.
pub trait AdapterBackend: Send + Sync {
    fn authorize_site(
        &self,
        db_path: &Path,
        site_key: &str,
        max_in_flight: u32,
        min_interval_ms: u64,
        owned_local_demo: bool,
    ) -> PhaseResult<Value>;

    fn create_run(
        &self,
        db_path: &Path,
        plan_bytes: &[u8],
        run_id: &str,
        worker_kind: WorkerKind,
    ) -> PhaseResult<Value>;

    fn set_memory_recommendation(
        &self,
        db_path: &Path,
        run_id: &str,
        recommendation: u32,
        source: &str,
    ) -> PhaseResult<Value>;

    fn start_run(&self, params: StartRunParams) -> PhaseResult<Value>;

    fn status(&self, db_path: &Path, run_id: &str) -> PhaseResult<Value>;

    fn output(&self, db_path: &Path, run_id: &str) -> PhaseResult<Value>;

    fn pause(&self, db_path: &Path, run_id: &str) -> PhaseResult<Value>;

    fn resume(&self, db_path: &Path, run_id: &str) -> PhaseResult<Value>;

    fn stop(&self, db_path: &Path, run_id: &str) -> PhaseResult<Value>;

    fn stop_acceleration(&self, db_path: &Path, run_id: &str) -> PhaseResult<Value>;

    fn resolve_block(
        &self,
        db_path: &Path,
        site_key: &str,
        note: &str,
    ) -> PhaseResult<Value>;

    fn site_policy_rows(&self, db_path: &Path, site_key: &str) -> PhaseResult<SitePolicyRows>;

    fn item_states(&self, db_path: &Path, run_id: &str) -> PhaseResult<Vec<ItemStateRow>>;
}

#[derive(Debug, Default)]
pub struct Phase3Backend;

fn open_read_only(db_path: &Path) -> PhaseResult<Connection> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_FULL_MUTEX,
    )?;
    conn.busy_timeout(Duration::from_secs(5))?;
    Ok(conn)
}

fn value_of<T: serde::Serialize>(value: T) -> PhaseResult<Value> {
    serde_json::to_value(value).map_err(PhaseError::from)
}

impl AdapterBackend for Phase3Backend {
    fn authorize_site(
        &self,
        db_path: &Path,
        site_key: &str,
        max_in_flight: u32,
        min_interval_ms: u64,
        owned_local_demo: bool,
    ) -> PhaseResult<Value> {
        let db_path = db_path.to_path_buf();
        let result = adapter_authorize_site(
            &db_path,
            site_key,
            max_in_flight,
            min_interval_ms,
            owned_local_demo,
        )?;
        value_of(result)
    }

    fn create_run(
        &self,
        db_path: &Path,
        plan_bytes: &[u8],
        run_id: &str,
        worker_kind: WorkerKind,
    ) -> PhaseResult<Value> {
        let db_path = db_path.to_path_buf();
        let result = adapter_create(
            &db_path,
            plan_bytes,
            Some(run_id),
            worker_kind.as_str(),
        )?;
        value_of(result)
    }

    fn set_memory_recommendation(
        &self,
        db_path: &Path,
        run_id: &str,
        recommendation: u32,
        source: &str,
    ) -> PhaseResult<Value> {
        let db_path = db_path.to_path_buf();
        let result = adapter_set_memory_recommendation(
            &db_path,
            run_id,
            recommendation,
            source,
        )?;
        value_of(result)
    }

    fn start_run(&self, params: StartRunParams) -> PhaseResult<Value> {
        let worker_script = params.worker_script.clone();
        // Revalidate the bound immutable snapshot (executable trust/revocation and
        // app-owned profile) immediately before the worker is spawned. Errors here
        // happen before the Phase 3 reserve/spawn step and never fall back.
        let runtime_launch = match params.runtime_binding.as_ref() {
            Some((runtime_root, binding)) => Some(build_launch_spec(runtime_root, binding)?),
            None => None,
        };
        let options = Phase3StartOptions {
            db_path: params.db_path,
            run_id: params.run_id,
            child: ChildOptions {
                python_exe: params.python_exe,
                worker_script,
                demo_fault: params.demo_fault,
            },
            idle_timeout_ms: params.idle_timeout_ms,
            shutdown_grace_ms: params.shutdown_grace_ms,
            stale_worker_ms: params.stale_worker_ms,
            runtime_launch,
        };
        let (result, _exit_code) = start_run(options)?;
        value_of(result)
    }

    fn status(&self, db_path: &Path, run_id: &str) -> PhaseResult<Value> {
        let db_path = db_path.to_path_buf();
        let result = adapter_status(&db_path, run_id)?;
        value_of(result)
    }

    fn output(&self, db_path: &Path, run_id: &str) -> PhaseResult<Value> {
        let db_path = db_path.to_path_buf();
        let result = adapter_output(&db_path, run_id)?;
        value_of(result)
    }

    fn pause(&self, db_path: &Path, run_id: &str) -> PhaseResult<Value> {
        let db_path = db_path.to_path_buf();
        let result = adapter_pause(&db_path, run_id)?;
        value_of(result)
    }

    fn resume(&self, db_path: &Path, run_id: &str) -> PhaseResult<Value> {
        let db_path = db_path.to_path_buf();
        let result = adapter_resume(&db_path, run_id)?;
        value_of(result)
    }

    fn stop(&self, db_path: &Path, run_id: &str) -> PhaseResult<Value> {
        let db_path = db_path.to_path_buf();
        let result = adapter_stop(&db_path, run_id)?;
        value_of(result)
    }

    fn stop_acceleration(&self, db_path: &Path, run_id: &str) -> PhaseResult<Value> {
        let db_path = db_path.to_path_buf();
        let result = adapter_stop_acceleration(&db_path, run_id)?;
        value_of(result)
    }

    fn resolve_block(
        &self,
        db_path: &Path,
        site_key: &str,
        note: &str,
    ) -> PhaseResult<Value> {
        let db_path = db_path.to_path_buf();
        let result = adapter_resolve_block(&db_path, site_key, note)?;
        value_of(result)
    }

    fn site_policy_rows(&self, db_path: &Path, site_key: &str) -> PhaseResult<SitePolicyRows> {
        if !db_path.exists() {
            return Ok(SitePolicyRows::default());
        }
        let conn = open_read_only(db_path)?;
        let auth = conn
            .query_row(
                "SELECT max_in_flight, min_interval_ms, explicit_authorized, owned_local_demo
                 FROM phase2_site_authorizations WHERE site_key = ?1",
                [site_key],
                |row| {
                    Ok((
                        row.get::<_, u32>(0)?,
                        row.get::<_, u64>(1)?,
                        row.get::<_, i64>(2)? != 0,
                        row.get::<_, i64>(3)? != 0,
                    ))
                },
            )
            .optional()?;
        let cross = conn
            .query_row(
                "SELECT max_in_flight, min_interval_ms
                 FROM phase2_site_quotas WHERE site_key = ?1",
                [site_key],
                |row| Ok((row.get::<_, u32>(0)?, row.get::<_, u64>(1)?)),
            )
            .optional()?;
        Ok(SitePolicyRows {
            authorized: auth.as_ref().is_some_and(|row| row.2),
            owned_local_demo: auth.as_ref().is_some_and(|row| row.3),
            site_max_in_flight: auth.as_ref().map(|row| row.0),
            site_min_interval_ms: auth.as_ref().map(|row| row.1),
            cross_max_in_flight: cross.as_ref().map(|row| row.0),
            cross_min_interval_ms: cross.as_ref().map(|row| row.1),
        })
    }

    fn item_states(&self, db_path: &Path, run_id: &str) -> PhaseResult<Vec<ItemStateRow>> {
        if !db_path.exists() {
            return Ok(Vec::new());
        }
        let conn = open_read_only(db_path)?;
        let mut stmt = conn.prepare(
            "SELECT input_index, state FROM phase2_items WHERE run_id = ?1 ORDER BY input_index",
        )?;
        let rows = stmt.query_map([run_id], |row| {
            Ok(ItemStateRow {
                input_index: row.get::<_, i64>(0)? as u32,
                state: row.get::<_, String>(1)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_demo_db_reports_default_unconfigured_policy_without_creating_file() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("phase4-demo-ledger.sqlite");
        let backend = Phase3Backend;
        let rows = backend
            .site_policy_rows(&db_path, "http://127.0.0.1:8123")
            .unwrap();
        assert!(!rows.authorized);
        assert!(rows.site_max_in_flight.is_none());
        assert!(!db_path.exists(), "policy read must not create the ledger");
    }

    #[test]
    fn effective_policy_uses_min_of_requested_kind_and_authorized_quota() {
        let rows = SitePolicyRows {
            authorized: true,
            owned_local_demo: true,
            site_max_in_flight: Some(2),
            site_min_interval_ms: Some(120),
            cross_max_in_flight: None,
            cross_min_interval_ms: None,
        };
        let decision = crate::spec::resolve_effective_policy(
            "http://127.0.0.1:8123",
            4,
            &rows,
            None,
        )
        .unwrap();
        assert_eq!(decision.in_flight_limit, 2);
        assert_eq!(decision.min_interval_ms, 120);
        assert!(decision.explicit_quota);

        let default_decision = crate::spec::resolve_effective_policy(
            "http://127.0.0.1:8123",
            3,
            &SitePolicyRows::default(),
            None,
        )
        .unwrap();
        assert_eq!(default_decision.in_flight_limit, 1);
        assert_eq!(default_decision.min_interval_ms, 1000);
        assert!(!default_decision.explicit_quota);
    }
}