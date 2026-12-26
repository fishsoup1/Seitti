use crate::error::CoreError;
use crate::identity;
use crate::scanner::StagedSnapshot;
use crate::store::is_valid_version_name;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

pub const REGISTRY_SCHEMA_VERSION: &str = "2";
pub const READINESS_REGISTERED_NOT_READY: &str = "registered_not_ready";
pub const READINESS_CANDIDATE_NOT_READY: &str = "candidate_not_ready";

/// Frozen C1 projection readiness literal. The projection never reports a
/// registered task as ready to run.
pub const TASK_LIST_READINESS_NOT_READY: &str = "not_ready";

/// Legacy listing row retained for internal compatibility only. New UI hosts
/// must use `ImportCore::list_projection()` and `TaskListProjection`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskListing {
    #[serde(rename = "codeTaskId")]
    pub code_task_id: String,
    pub display_name: String,
    pub version_label: Option<String>,
    pub readiness: String,
}

/// FROZEN PUBLIC DTO CONTRACT FOR C1 (A2).
///
/// JSON keys are exactly: `codeTaskId`, `taskId`, `displayName`, `versionLabel`,
/// `candidateCount`, `readiness`. `readiness` is always `"not_ready"`.
/// `codeTaskId` is the stable opaque UI identity derived from
/// `(verified source identity, uploader taskId)`; it is not the uploader id,
/// a path, or an authorization capability.
/// `versionLabel` is the uploader version when present; otherwise it is formed
/// from the real current revision as `revision-<currentRevisionId>`.
/// `candidateCount` counts SQLite candidate revisions whose private candidate
/// directory currently verifies; invalid/deleted candidate directories are not
/// counted. One project produces exactly one row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskListProjection {
    pub code_task_id: String,
    pub task_id: String,
    pub display_name: String,
    pub version_label: String,
    pub candidate_count: u64,
    pub readiness: String,
}

#[derive(Debug, Clone)]
pub struct ListingRow {
    pub source_id: String,
    pub listing: TaskListing,
    pub version_dir: String,
    pub current_digest: String,
}

#[derive(Debug, Clone)]
pub struct CandidateRevisionRow {
    pub revision_id: i64,
    pub version_dir: String,
    pub digest: String,
}

#[derive(Debug, Clone)]
pub struct ProjectionRow {
    pub source_id: String,
    pub task_id: String,
    pub code_task_id: String,
    pub display_name: String,
    pub current_revision_id: Option<i64>,
    pub current_version_label: Option<String>,
    pub candidates: Vec<CandidateRevisionRow>,
}

#[derive(Debug, Clone)]
pub enum RegisterOutcome {
    Registered {
        revision_id: i64,
        digest: String,
    },
    CandidateAdded {
        current_revision_id: Option<i64>,
        current_digest: Option<String>,
    },
    SkippedDuplicate {
        current_revision_id: Option<i64>,
        current_digest: Option<String>,
    },
    FailedRollback {
        detail: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Precheck {
    NewProject,
    Candidate,
    Duplicate,
}

pub fn open_database(path: &Path) -> Result<Connection, CoreError> {
    crate::winfs::validate_host_absolute_dir_path(path)?;
    if path.exists() {
        let (handle, _stat) = crate::winfs::open_file_path_exact(path)?;
        drop(handle);
    }
    let mut connection = Connection::open(path)
        .map_err(|error| CoreError::Database(format!("could not open SQLite registry: {error}")))?;
    connection
        .busy_timeout(Duration::from_secs(5))
        .map_err(|error| CoreError::Database(error.to_string()))?;
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .map_err(|error| CoreError::Database(error.to_string()))?;
    connection
        .pragma_update(None, "journal_mode", "WAL")
        .map_err(|error| CoreError::Database(error.to_string()))?;
    connection
        .pragma_update(None, "synchronous", "FULL")
        .map_err(|error| CoreError::Database(error.to_string()))?;
    ensure_schema(&mut connection)?;
    Ok(connection)
}

fn ensure_schema(connection: &mut Connection) -> Result<(), CoreError> {
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| CoreError::Database(error.to_string()))?;
    let meta_exists: i64 = transaction
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master
             WHERE type = 'table' AND name = 'opensilk_native_meta'",
            [],
            |row| row.get(0),
        )
        .map_err(|error| CoreError::Database(error.to_string()))?;
    if meta_exists > 0 {
        let existing: Option<String> = transaction
            .query_row(
                "SELECT value FROM opensilk_native_meta WHERE key = 'schema_version'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| CoreError::Database(error.to_string()))?;
        if let Some(version) = existing {
            if version != REGISTRY_SCHEMA_VERSION {
                return Err(CoreError::Database(format!(
                    "unsupported native registry schema {version}; refusing migration"
                )));
            }
        }
    }

    transaction
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS opensilk_native_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS opensilk_native_projects (
                source_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                code_task_id TEXT NOT NULL UNIQUE,
                display_name TEXT NOT NULL,
                current_revision_id INTEGER,
                current_digest TEXT,
                readiness TEXT NOT NULL CHECK(readiness IN ('registered_not_ready')),
                PRIMARY KEY(source_id, task_id)
            );
            CREATE TABLE IF NOT EXISTS opensilk_native_revisions (
                revision_id INTEGER PRIMARY KEY AUTOINCREMENT,
                source_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                display_name TEXT NOT NULL,
                version_label TEXT,
                digest TEXT NOT NULL,
                manifest_json TEXT NOT NULL,
                entry_path TEXT NOT NULL,
                file_count INTEGER NOT NULL CHECK(file_count > 0),
                total_bytes INTEGER NOT NULL CHECK(total_bytes >= 0),
                is_active INTEGER NOT NULL CHECK(is_active IN (0, 1)),
                version_dir TEXT NOT NULL,
                readiness TEXT NOT NULL CHECK(readiness IN ('registered_not_ready', 'candidate_not_ready')),
                UNIQUE(source_id, task_id, digest),
                FOREIGN KEY(source_id, task_id)
                    REFERENCES opensilk_native_projects(source_id, task_id) ON DELETE CASCADE
            );
            CREATE UNIQUE INDEX IF NOT EXISTS opensilk_native_one_active
                ON opensilk_native_revisions(source_id, task_id) WHERE is_active = 1;",
        )
        .map_err(|error| CoreError::Database(error.to_string()))?;

    let existing: Option<String> = transaction
        .query_row(
            "SELECT value FROM opensilk_native_meta WHERE key = 'schema_version'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| CoreError::Database(error.to_string()))?;
    if let Some(version) = existing {
        if version != REGISTRY_SCHEMA_VERSION {
            return Err(CoreError::Database(format!(
                "unsupported native registry schema {version}; refusing migration"
            )));
        }
    } else {
        transaction
            .execute(
                "INSERT INTO opensilk_native_meta(key, value) VALUES ('schema_version', ?1)",
                params![REGISTRY_SCHEMA_VERSION],
            )
            .map_err(|error| CoreError::Database(error.to_string()))?;
    }
    transaction
        .commit()
        .map_err(|error| CoreError::Database(error.to_string()))?;
    Ok(())
}

pub fn referenced_versions(connection: &Connection) -> Result<HashSet<String>, CoreError> {
    let mut statement = connection
        .prepare("SELECT version_dir FROM opensilk_native_revisions")
        .map_err(|error| CoreError::Database(error.to_string()))?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| CoreError::Database(error.to_string()))?;
    let mut set = HashSet::new();
    for row in rows {
        set.insert(row.map_err(|error| CoreError::Database(error.to_string()))?);
    }
    Ok(set)
}

pub fn current_reference(
    connection: &Connection,
    source_id: &str,
    task_id: &str,
) -> Result<(Option<i64>, Option<String>), CoreError> {
    connection
        .query_row(
            "SELECT current_revision_id, current_digest FROM opensilk_native_projects
             WHERE source_id = ?1 AND task_id = ?2",
            params![source_id, task_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map(|value| value.unwrap_or((None, None)))
        .map_err(|error| CoreError::Database(error.to_string()))
}

pub fn precheck(
    connection: &Connection,
    source_id: &str,
    task_id: &str,
    digest: &str,
) -> Result<Precheck, CoreError> {
    let project_exists: Option<i64> = connection
        .query_row(
            "SELECT 1 FROM opensilk_native_projects WHERE source_id = ?1 AND task_id = ?2",
            params![source_id, task_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| CoreError::Database(error.to_string()))?;
    if project_exists.is_none() {
        return Ok(Precheck::NewProject);
    }
    let existing: Option<i64> = connection
        .query_row(
            "SELECT revision_id FROM opensilk_native_revisions
             WHERE source_id = ?1 AND task_id = ?2 AND digest = ?3",
            params![source_id, task_id, digest],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| CoreError::Database(error.to_string()))?;
    if existing.is_some() {
        Ok(Precheck::Duplicate)
    } else {
        Ok(Precheck::Candidate)
    }
}

pub fn register_revision(
    connection: &mut Connection,
    snapshot: &StagedSnapshot,
    version_dir: &str,
) -> RegisterOutcome {
    if !is_valid_version_name(version_dir) {
        return RegisterOutcome::FailedRollback {
            detail: "invalid_version_name".to_string(),
        };
    }
    let source_id = snapshot.source_id.as_str();
    let task_id = snapshot.id.as_str();
    let code_task_id = identity::code_task_id(source_id, task_id);
    let begin = connection.execute_batch("BEGIN IMMEDIATE");
    if let Err(error) = begin {
        return RegisterOutcome::FailedRollback {
            detail: format!("begin_failed:{error}"),
        };
    }

    let result = (|| -> Result<RegisterOutcome, rusqlite::Error> {
        let project: Option<(Option<i64>, Option<String>, String, String, String)> = connection
            .query_row(
                "SELECT p.current_revision_id, p.current_digest, p.display_name,
                        p.code_task_id, p.readiness
                 FROM opensilk_native_projects p
                 WHERE p.source_id = ?1 AND p.task_id = ?2",
                params![source_id, task_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .optional()?;
        if project.is_none() {
            connection.execute(
                "INSERT INTO opensilk_native_projects(
                    source_id, task_id, code_task_id, display_name,
                    current_revision_id, current_digest, readiness
                 ) VALUES (?1, ?2, ?3, ?4, NULL, NULL, ?5)",
                params![
                    source_id,
                    task_id,
                    &code_task_id,
                    &snapshot.name,
                    READINESS_REGISTERED_NOT_READY
                ],
            )?;
            connection.execute(
                "INSERT INTO opensilk_native_revisions(
                    source_id, task_id, display_name, version_label, digest, manifest_json,
                    entry_path, file_count, total_bytes, is_active, version_dir, readiness
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, ?10, ?11)",
                params![
                    source_id,
                    task_id,
                    &snapshot.name,
                    &snapshot.version_label,
                    &snapshot.digest,
                    &snapshot.manifest_json,
                    &snapshot.entry_path,
                    snapshot.file_count as i64,
                    snapshot.total_bytes as i64,
                    version_dir,
                    READINESS_REGISTERED_NOT_READY
                ],
            )?;
            let revision_id = connection.last_insert_rowid();
            connection.execute(
                "UPDATE opensilk_native_projects
                 SET current_revision_id = ?1, current_digest = ?2
                 WHERE source_id = ?3 AND task_id = ?4",
                params![revision_id, &snapshot.digest, source_id, task_id],
            )?;
            connection.execute_batch("COMMIT")?;
            return Ok(RegisterOutcome::Registered {
                revision_id,
                digest: snapshot.digest.clone(),
            });
        }
        let (current_revision_id, current_digest, _display_name, stored_code_task_id, _readiness) =
            project.unwrap();
        if stored_code_task_id != code_task_id {
            connection.execute_batch("ROLLBACK")?;
            return Ok(RegisterOutcome::FailedRollback {
                detail: "code_task_identity_conflict".to_string(),
            });
        }
        let existing: Option<i64> = connection
            .query_row(
                "SELECT revision_id FROM opensilk_native_revisions
                 WHERE source_id = ?1 AND task_id = ?2 AND digest = ?3",
                params![source_id, task_id, &snapshot.digest],
                |row| row.get(0),
            )
            .optional()?;
        if existing.is_some() {
            connection.execute_batch("ROLLBACK")?;
            return Ok(RegisterOutcome::SkippedDuplicate {
                current_revision_id,
                current_digest,
            });
        }
        connection.execute(
            "INSERT INTO opensilk_native_revisions(
                source_id, task_id, display_name, version_label, digest, manifest_json,
                entry_path, file_count, total_bytes, is_active, version_dir, readiness
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, ?10, ?11)",
            params![
                source_id,
                task_id,
                &snapshot.name,
                &snapshot.version_label,
                &snapshot.digest,
                &snapshot.manifest_json,
                &snapshot.entry_path,
                snapshot.file_count as i64,
                snapshot.total_bytes as i64,
                version_dir,
                READINESS_CANDIDATE_NOT_READY
            ],
        )?;
        connection.execute_batch("COMMIT")?;
        Ok(RegisterOutcome::CandidateAdded {
            current_revision_id,
            current_digest,
        })
    })();

    match result {
        Ok(outcome) => outcome,
        Err(error) => {
            let _ = connection.execute_batch("ROLLBACK");
            RegisterOutcome::FailedRollback {
                detail: format!("db_error:{error}"),
            }
        }
    }
}

/// Legacy listing query. Returns one row per project's current revision, with
/// `code_task_id` still holding the uploader task id for old callers.
pub fn list_rows(connection: &Connection) -> Result<Vec<ListingRow>, CoreError> {
    let mut statement = connection
        .prepare(
            "SELECT p.source_id, p.task_id, p.display_name, r.version_label, p.readiness,
                    r.version_dir, r.digest
             FROM opensilk_native_projects p
             JOIN opensilk_native_revisions r
               ON r.revision_id = p.current_revision_id
              AND r.source_id = p.source_id
              AND r.task_id = p.task_id
             ORDER BY p.task_id, p.code_task_id",
        )
        .map_err(|error| CoreError::Database(error.to_string()))?;
    let rows = statement
        .query_map([], |row| {
            Ok(ListingRow {
                source_id: row.get(0)?,
                listing: TaskListing {
                    code_task_id: row.get(1)?,
                    display_name: row.get(2)?,
                    version_label: row.get(3)?,
                    readiness: row.get(4)?,
                },
                version_dir: row.get(5)?,
                current_digest: row.get(6)?,
            })
        })
        .map_err(|error| CoreError::Database(error.to_string()))?;
    let mut result = Vec::new();
    for row in rows {
        result.push(row.map_err(|error| CoreError::Database(error.to_string()))?);
    }
    Ok(result)
}

/// Read-only RUN-B row: the registered current revision selected strictly by
/// the platform-derived `code_task_id`. Candidates are never returned here.
#[derive(Debug, Clone)]
pub struct RunCurrentRevisionRow {
    pub source_id: String,
    pub task_id: String,
    pub code_task_id: String,
    pub revision_id: i64,
    pub display_name: String,
    pub version_label: Option<String>,
    pub version_dir: String,
    pub digest: String,
    pub manifest_json: String,
    pub entry_path: String,
    pub file_count: i64,
    pub total_bytes: i64,
    pub is_active: bool,
    pub readiness: String,
}

/// Look up only the registered current revision by `codeTaskId`. This is a
/// pure SELECT used by the RUN-B qualification gate; it never promotes or
/// mutates candidates and never returns a candidate row.
pub fn current_revision_for_run(
    connection: &Connection,
    code_task_id: &str,
) -> Result<Option<RunCurrentRevisionRow>, CoreError> {
    connection
        .query_row(
            "SELECT p.source_id, p.task_id, p.code_task_id, r.revision_id,
                    r.display_name, r.version_label, r.version_dir, r.digest,
                    r.manifest_json, r.entry_path, r.file_count, r.total_bytes,
                    r.is_active, r.readiness
             FROM opensilk_native_projects p
             JOIN opensilk_native_revisions r
               ON r.revision_id = p.current_revision_id
              AND r.source_id = p.source_id
              AND r.task_id = p.task_id
             WHERE p.code_task_id = ?1
               AND r.is_active = 1",
            params![code_task_id],
            |row| {
                Ok(RunCurrentRevisionRow {
                    source_id: row.get(0)?,
                    task_id: row.get(1)?,
                    code_task_id: row.get(2)?,
                    revision_id: row.get(3)?,
                    display_name: row.get(4)?,
                    version_label: row.get(5)?,
                    version_dir: row.get(6)?,
                    digest: row.get(7)?,
                    manifest_json: row.get(8)?,
                    entry_path: row.get(9)?,
                    file_count: row.get(10)?,
                    total_bytes: row.get(11)?,
                    is_active: row.get::<_, i64>(12)? != 0,
                    readiness: row.get(13)?,
                })
            },
        )
        .optional()
        .map_err(|error| CoreError::Database(error.to_string()))
}

/// One row per registered project with its SQLite candidate revision records.
/// The caller verifies candidate directories before counting them as valid.
pub fn projection_rows(connection: &Connection) -> Result<Vec<ProjectionRow>, CoreError> {
    let mut rows: Vec<ProjectionRow> = {
        let mut statement = connection
            .prepare(
                "SELECT p.source_id, p.task_id, p.code_task_id, p.display_name,
                        p.current_revision_id, r.version_label
                 FROM opensilk_native_projects p
                 LEFT JOIN opensilk_native_revisions r
                   ON r.revision_id = p.current_revision_id
                  AND r.source_id = p.source_id
                  AND r.task_id = p.task_id
                 ORDER BY p.code_task_id",
            )
            .map_err(|error| CoreError::Database(error.to_string()))?;
        let mapped = statement
            .query_map([], |row| {
                Ok(ProjectionRow {
                    source_id: row.get(0)?,
                    task_id: row.get(1)?,
                    code_task_id: row.get(2)?,
                    display_name: row.get(3)?,
                    current_revision_id: row.get(4)?,
                    current_version_label: row.get(5)?,
                    candidates: Vec::new(),
                })
            })
            .map_err(|error| CoreError::Database(error.to_string()))?;
        let mut collected = Vec::new();
        for row in mapped {
            collected.push(row.map_err(|error| CoreError::Database(error.to_string()))?);
        }
        collected
    };

    let mut candidate_statement = connection
        .prepare(
            "SELECT revision_id, version_dir, digest
             FROM opensilk_native_revisions
             WHERE source_id = ?1 AND task_id = ?2 AND is_active = 0
             ORDER BY revision_id",
        )
        .map_err(|error| CoreError::Database(error.to_string()))?;
    for row in &mut rows {
        let mapped = candidate_statement
            .query_map(params![&row.source_id, &row.task_id], |row| {
                Ok(CandidateRevisionRow {
                    revision_id: row.get(0)?,
                    version_dir: row.get(1)?,
                    digest: row.get(2)?,
                })
            })
            .map_err(|error| CoreError::Database(error.to_string()))?;
        for candidate in mapped {
            row.candidates
                .push(candidate.map_err(|error| CoreError::Database(error.to_string()))?);
        }
    }
    Ok(rows)
}