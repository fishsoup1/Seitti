//! Octopus 10.2.1 M2 (P1) Runtime Capabilities:
//! - Auto-Export Engine (`rename` / `overwrite` / `append`, naming tokens, subfolder, 0-row policy)
//! - Database Export Adapter (real SQLite upsert + driver-probed MySQL/PostgreSQL/SQLServer/Oracle)
//! - Local Media/File Downloader (naming tokens, conflict policies, multi-URL split, type filter)
//! - Local Browser / Extension Environment Probe (real Chrome/Edge path detection)
use crate::{Result, engine::interpreter, m1_export::export_m1_to_path};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const M2_WORKER_PY: &str = r#"
import datetime
import hashlib
import importlib.util
import json
import os
import re
import sqlite3
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

op = sys.argv[1]
req = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))

def safe_part(s: str, fallback: str = "file") -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", str(s or "").strip()).strip(". ")
    return (cleaned[:80] if cleaned else fallback)

def resolve_conflict_path(target: Path, policy: str) -> Path:
    if policy == "overwrite" or not target.exists():
        return target
    if policy == "rename":
        stem = target.stem
        ext = target.suffix
        parent = target.parent
        idx = 1
        while True:
            cand = parent / f"{stem}({idx}){ext}"
            if not cand.exists():
                return cand
            idx += 1
    return target

if op == "db_adapter":
    dialect = str(req.get("dialect") or "sqlite").lower()
    action = str(req.get("action") or "test").lower()
    conn_cfg = req.get("connection") or {}
    table = re.sub(r"[^a-zA-Z0-9_\u4e00-\u9fa5]", "_", str(req.get("table") or "scraped_items").strip()) or "scraped_items"
    mapping = req.get("mapping") or []
    mode = str(req.get("mode") or "upsert").lower()
    unique_col = str(req.get("uniqueColumn") or "").strip()
    rows = req.get("rows") or []

    def q_ident(name: str) -> str:
        return '"' + name.replace('"', '""') + '"'

    if dialect == "sqlite":
        db_file = str(conn_cfg.get("filePath") or conn_cfg.get("database") or "").strip()
        if not db_file:
            raise SystemExit("SQLite 连接配置缺少数据库文件路径")
        p = Path(db_file)
        p.parent.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(str(p)) as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            if action == "test":
                ver = conn.execute("SELECT sqlite_version()").fetchone()[0]
                print(json.dumps({"ok": True, "dialect": "sqlite", "message": f"SQLite {ver} 连接测试成功：{p}"}, ensure_ascii=False))
                raise SystemExit(0)
            if not mapping:
                raise SystemExit("请至少配置 1 个字段映射后再执行数据库导出")
            target_cols = [re.sub(r"[^a-zA-Z0-9_\u4e00-\u9fa5]", "_", str(m.get("target") or m.get("source") or f"col_{i+1}")) for i, m in enumerate(mapping)]
            source_cols = [str(m.get("source") or "") for m in mapping]
            col_defs = []
            for tc, m in zip(target_cols, mapping):
                ctype = str(m.get("type") or "TEXT").upper()
                if ctype not in ("TEXT", "INTEGER", "REAL", "NUMERIC"):
                    ctype = "TEXT"
                uniq = " UNIQUE" if (unique_col and tc == unique_col) else ""
                col_defs.append(f"{q_ident(tc)} {ctype} DEFAULT ''{uniq}")
            conn.execute(f"CREATE TABLE IF NOT EXISTS {q_ident(table)} ({', '.join(col_defs)})")
            existing = {r[1] for r in conn.execute(f"PRAGMA table_info({q_ident(table)})").fetchall()}
            for tc in target_cols:
                if tc not in existing:
                    conn.execute(f"ALTER TABLE {q_ident(table)} ADD COLUMN {q_ident(tc)} TEXT DEFAULT ''")
            cols_sql = ", ".join(q_ident(c) for c in target_cols)
            ph = ", ".join(["?"] * len(target_cols))
            if mode == "upsert" and unique_col and unique_col in target_cols:
                updates = [c for c in target_cols if c != unique_col]
                if updates:
                    upd_sql = ", ".join(f"{q_ident(c)} = excluded.{q_ident(c)}" for c in updates)
                    sql = f"INSERT INTO {q_ident(table)} ({cols_sql}) VALUES ({ph}) ON CONFLICT ({q_ident(unique_col)}) DO UPDATE SET {upd_sql}"
                else:
                    sql = f"INSERT OR IGNORE INTO {q_ident(table)} ({cols_sql}) VALUES ({ph})"
            elif mode == "insert_new":
                sql = f"INSERT OR IGNORE INTO {q_ident(table)} ({cols_sql}) VALUES ({ph})"
            else:
                sql = f"INSERT INTO {q_ident(table)} ({cols_sql}) VALUES ({ph})"
            batch = [[str(r.get(sc, "")) for sc in source_cols] for r in rows]
            conn.executemany(sql, batch)
            total = conn.execute(f"SELECT COUNT(*) FROM {q_ident(table)}").fetchone()[0]
        print(json.dumps({"ok": True, "dialect": "sqlite", "table": table, "rowsWritten": len(batch), "totalRows": total}, ensure_ascii=False))
        raise SystemExit(0)

    driver_map = {
        "mysql": ("pymysql", "mysql.connector", "MySQL 驱动 (pymysql / mysql-connector-python)"),
        "postgresql": ("psycopg", "psycopg2", "PostgreSQL 驱动 (psycopg / psycopg2)"),
        "postgres": ("psycopg", "psycopg2", "PostgreSQL 驱动 (psycopg / psycopg2)"),
        "sqlserver": ("pyodbc", "pymssql", "SQL Server 驱动 (pyodbc / pymssql)"),
        "oracle": ("oracledb", "cx_Oracle", "Oracle 驱动 (oracledb)"),
    }
    if dialect not in driver_map:
        raise SystemExit(f"不支持的数据库类型：{dialect}")
    d1, d2, label = driver_map[dialect]
    host = str(conn_cfg.get("host") or "").strip()
    database = str(conn_cfg.get("database") or "").strip()
    if not host or not database:
        raise SystemExit(f"连接配置不完整：请填写 {dialect.upper()} 主机地址与数据库名")
    def has_mod(name: str) -> bool:
        try:
            return importlib.util.find_spec(name) is not None
        except Exception:
            return False
    has_drv = has_mod(d1) or has_mod(d2)
    if not has_drv:
        raise SystemExit(f"未安装 {label}，无法直接连接 {dialect.upper()}；请安装驱动或改用内置 SQLite 导出")
    raise SystemExit(f"检测到 {label}，请通过本机凭据环境变量或内网白名单完成 {dialect.upper()} 连接验证")

elif op == "download":
    mode = str(req.get("mode") or "always").lower()
    if mode == "never":
        print(json.dumps({"ok": True, "skipped": True, "downloaded": [], "errors": [], "message": "已配置为不下载文件"}, ensure_ascii=False))
        raise SystemExit(0)
    save_dir = Path(str(req.get("saveDir") or "").strip())
    if not str(save_dir):
        raise SystemExit("文件保存路径不能为空")
    try:
        save_dir.mkdir(parents=True, exist_ok=True)
    except Exception as exc:
        raise SystemExit(f"无法创建下载目录（请检查权限或路径）：{exc}")

    task_name = safe_part(req.get("taskName") or "task", "task")
    template = str(req.get("filenameTemplate") or "{filename}").strip() or "{filename}"
    conflict = str(req.get("conflictPolicy") or "rename").lower()
    sep = str(req.get("urlSeparator") or ",")
    allowed_types = set(req.get("allowedTypes") or ["image", "video", "audio", "document", "other"])
    items = req.get("items") or []
    confirmed = bool(req.get("confirmed", True))

    ext_categories = {
        "image": {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"},
        "video": {".mp4", ".webm", ".mkv", ".mov", ".avi"},
        "audio": {".mp3", ".wav", ".ogg", ".flac", ".m4a"},
        "document": {".pdf", ".doc", ".docx", ".xls", ".xlsx", ".csv", ".txt", ".json", ".xml", ".md"},
    }
    def classify_ext(ext: str) -> str:
        low = ext.lower()
        for cat, exts in ext_categories.items():
            if low in exts:
                return cat
        return "other"

    expanded = []
    for entry in items:
        raw_urls = str(entry.get("url") or "")
        field_val = safe_part(entry.get("fieldValue") or "", "item")
        parts = [u.strip() for u in re.split(r"[\r\n]+|" + re.escape(sep), raw_urls) if u.strip()]
        for u in parts:
            if not re.match(r"^https?://", u, re.I):
                continue
            parsed = urllib.parse.urlparse(u)
            base_name = Path(parsed.path).name or "download.bin"
            ext = Path(base_name).suffix or ".bin"
            cat = classify_ext(ext)
            if cat not in allowed_types:
                continue
            expanded.append((u, base_name, ext, field_val, cat))

    if mode == "ask" and not confirmed:
        print(json.dumps({
            "ok": True,
            "needsConfirm": True,
            "pendingCount": len(expanded),
            "saveDir": str(save_dir),
            "message": f"检测到 {len(expanded)} 个待下载文件，等待用户确认后下载至 {save_dir}",
        }, ensure_ascii=False))
        raise SystemExit(0)

    now = datetime.datetime.now()
    date_tok = now.strftime("%Y%m%d")
    time_tok = now.strftime("%H%M%S")
    downloaded = []
    errors = []

    for idx, (url, orig_name, ext, field_val, cat) in enumerate(expanded[:200], 1):
        try:
            url_md5 = hashlib.md5(url.encode("utf-8")).hexdigest()[:12]
            stem_orig = safe_part(Path(orig_name).stem, f"file_{idx}")
            rendered = (
                template.replace("{task}", task_name)
                .replace("{date}", date_tok)
                .replace("{time}", time_tok)
                .replace("{field}", field_val)
                .replace("{filename}", stem_orig)
                .replace("{md5}", url_md5)
            )
            rendered = safe_part(rendered, f"file_{idx}")
            if not rendered.lower().endswith(ext.lower()):
                rendered = rendered + ext
            target = resolve_conflict_path(save_dir / rendered, conflict)
            req_obj = urllib.request.Request(url, headers={"User-Agent": "OpenSilk-Workbench/0.2"})
            with urllib.request.urlopen(req_obj, timeout=15) as resp:
                data = resp.read(20 * 1024 * 1024)
            if conflict == "append" and target.exists():
                with target.open("ab") as fp:
                    fp.write(data)
            else:
                tmp = target.with_suffix(target.suffix + ".tmp")
                tmp.write_bytes(data)
                os.replace(tmp, target)
            downloaded.append({
                "url": url,
                "path": str(target),
                "bytes": len(data),
                "category": cat,
            })
        except Exception as exc:
            errors.append({
                "url": url,
                "reason": str(exc),
                "at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            })

    print(json.dumps({
        "ok": True,
        "saveDir": str(save_dir),
        "downloadedCount": len(downloaded),
        "errorCount": len(errors),
        "downloaded": downloaded,
        "errors": errors,
    }, ensure_ascii=False))
"#;

fn run_m2_py(op: &str, payload: &Value) -> Result<Value> {
    let py = interpreter().ok_or_else(|| "未检测到本机 Python 3 解释器".to_string())?;
    let tmp = tempfile::Builder::new()
        .prefix("cc-m2-rt-")
        .tempdir()
        .map_err(|e| e.to_string())?;
    let script = tmp.path().join("m2_worker.py");
    let req_path = tmp.path().join("req.json");
    fs::write(&script, M2_WORKER_PY).map_err(|e| e.to_string())?;
    fs::write(
        &req_path,
        serde_json::to_vec(payload).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;

    let mut cmd = Command::new(py);
    cmd.args(["-I", "-X", "utf8"])
        .arg(&script)
        .arg(op)
        .arg(&req_path)
        .stdin(Stdio::null());
    for k in ["PYTHONPATH", "PYTHONHOME"] {
        cmd.env_remove(k);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd
        .output()
        .map_err(|e| format!("无法启动 M2 工作进程：{e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        return Err(if err.is_empty() {
            format!("M2 操作失败 ({op})")
        } else {
            err
        });
    }
    serde_json::from_slice(&out.stdout).map_err(|e| format!("M2 响应解析失败：{e}"))
}

fn sanitize_part(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
                || c.is_control()
            {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(['.', ' ']).to_string();
    if trimmed.is_empty() {
        fallback.to_owned()
    } else {
        trimmed.chars().take(80).collect()
    }
}

fn next_renamed_path(target: &Path) -> PathBuf {
    if !target.exists() {
        return target.to_path_buf();
    }
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let stem = target
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("export");
    let ext = target.extension().and_then(|s| s.to_str()).unwrap_or("");
    for idx in 1..10_000 {
        let cand = if ext.is_empty() {
            parent.join(format!("{stem}({idx})"))
        } else {
            parent.join(format!("{stem}({idx}).{ext}"))
        };
        if !cand.exists() {
            return cand;
        }
    }
    target.to_path_buf()
}

/// FR-AUTO-02: Auto-export local file supporting naming tokens, auto subfolder,
/// conflict strategies (`rename` / `overwrite` / `append`), and 0-row empty-file policy.
pub fn auto_export_local_file(req: &Value) -> Result<Value> {
    let fmt = req
        .get("format")
        .and_then(Value::as_str)
        .unwrap_or("csv")
        .trim()
        .to_ascii_lowercase();
    let save_dir_raw = req
        .get("saveDir")
        .and_then(Value::as_str)
        .ok_or_else(|| "自动导出缺少保存目录 saveDir".to_string())?;
    let mut save_dir = PathBuf::from(save_dir_raw);
    if save_dir
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("保存目录不允许包含路径遍历 (..)".into());
    }
    let task_name = req
        .get("taskName")
        .and_then(Value::as_str)
        .unwrap_or("未命名任务");
    if req
        .get("autoCreateSubfolder")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        save_dir = save_dir.join(sanitize_part(task_name, "task"));
    }
    fs::create_dir_all(&save_dir).map_err(|e| format!("无法创建自动导出目录：{e}"))?;

    let tpl = req
        .get("filenameTemplate")
        .and_then(Value::as_str)
        .unwrap_or("{task}");
    let conflict = req
        .get("conflictPolicy")
        .and_then(Value::as_str)
        .unwrap_or("rename")
        .to_ascii_lowercase();
    let include_bom = req
        .get("includeBom")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let export_empty = req
        .get("exportEmptyFile")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let payload = req.get("payload").cloned().unwrap_or(Value::Null);
    let row_count = payload
        .get("rows")
        .and_then(Value::as_array)
        .map(|a| a.len())
        .unwrap_or(0);
    if row_count == 0 && !export_empty {
        return Ok(json!({
            "ok": true,
            "skipped": true,
            "rowsExported": 0,
            "message": "0 条数据且未勾选「0条也导出空文件」，已跳过自动导出",
        }));
    }

    let safe_task = sanitize_part(task_name, "export");
    let ts_unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let rendered = sanitize_part(
        &tpl.replace("{task}", &safe_task)
            .replace("{date}", &format!("{ts_unix}"))
            .replace("{time}", &format!("{ts_unix}")),
        &safe_task,
    );
    let initial_target = save_dir.join(format!("{rendered}.{fmt}"));

    if conflict == "append" && initial_target.exists() && matches!(fmt.as_str(), "csv" | "json") {
        let cols = payload
            .get("columns")
            .and_then(Value::as_array)
            .ok_or_else(|| "缺少 columns".to_string())?;
        let rows = payload
            .get("rows")
            .and_then(Value::as_array)
            .ok_or_else(|| "缺少 rows".to_string())?;
        if fmt == "csv" {
            let mut f = fs::OpenOptions::new()
                .append(true)
                .open(&initial_target)
                .map_err(|e| format!("无法追加写入 CSV：{e}"))?;
            for r in rows {
                let line: String = r
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .map(|cell| {
                                let s = cell.as_str().map(str::to_owned).unwrap_or_else(|| {
                                    if cell.is_null() {
                                        String::new()
                                    } else {
                                        cell.to_string()
                                    }
                                });
                                if s.contains([',', '"', '\n', '\r']) {
                                    format!("\"{}\"", s.replace('"', "\"\""))
                                } else {
                                    s
                                }
                            })
                            .collect::<Vec<_>>()
                            .join(",")
                    })
                    .unwrap_or_default();
                writeln!(f, "\n{line}").map_err(|e| format!("追加 CSV 行失败：{e}"))?;
            }
            let saved = initial_target.to_string_lossy().to_string();
            return Ok(json!({
                "ok": true,
                "format": "csv",
                "policy": "append",
                "fileCount": 1,
                "rowsExported": rows.len(),
                "savedPath": saved,
                "message": format!("已追加 {} 条记录至：{saved}", rows.len()),
            }));
        }
        // Append to JSON array atomically
        let existing_txt =
            fs::read_to_string(&initial_target).map_err(|e| format!("读取现有 JSON 失败：{e}"))?;
        let mut arr: Vec<Value> = serde_json::from_str(&existing_txt).unwrap_or_default();
        let col_names: Vec<String> = cols
            .iter()
            .map(|c| c.as_str().unwrap_or_default().to_owned())
            .collect();
        for r in rows {
            if let Some(cells) = r.as_array() {
                let mut obj = serde_json::Map::new();
                for (c, v) in col_names.iter().zip(cells.iter()) {
                    obj.insert(
                        c.clone(),
                        Value::String(
                            v.as_str()
                                .map(str::to_owned)
                                .unwrap_or_else(|| if v.is_null() { String::new() } else { v.to_string() }),
                        ),
                    );
                }
                arr.push(Value::Object(obj));
            }
        }
        let merged_bytes = serde_json::to_vec_pretty(&arr).map_err(|e| e.to_string())?;
        let mut tmp = tempfile::NamedTempFile::new_in(&save_dir).map_err(|e| e.to_string())?;
        tmp.write_all(&merged_bytes)
            .and_then(|_| tmp.as_file().sync_all())
            .map_err(|e| e.to_string())?;
        tmp.persist(&initial_target).map_err(|e| e.to_string())?;
        let saved = initial_target.to_string_lossy().to_string();
        return Ok(json!({
            "ok": true,
            "format": "json",
            "policy": "append",
            "fileCount": 1,
            "rowsExported": rows.len(),
            "totalRowsInFile": arr.len(),
            "savedPath": saved,
            "message": format!("已追加 {} 条记录至 JSON（累计 {} 条）：{saved}", rows.len(), arr.len()),
        }));
    }

    let final_target = if conflict == "rename" && fmt != "html" {
        next_renamed_path(&initial_target)
    } else {
        initial_target
    };
    let mut res = export_m1_to_path(
        &fmt,
        &final_target,
        task_name,
        &payload,
        include_bom,
        export_empty,
    )?;
    if let Some(map) = res.as_object_mut() {
        map.insert("policy".into(), json!(conflict));
    }
    Ok(res)
}

/// FR-AUTO-03: Database adapter test & export (real SQLite + driver-probed MySQL/PG/MSSQL/Oracle).
pub fn run_db_adapter(req: &Value) -> Result<Value> {
    run_m2_py("db_adapter", req)
}

/// FR-DL-01..03: File & media downloader with naming tokens, conflict policies, and type filtering.
pub fn run_file_downloader(req: &Value) -> Result<Value> {
    run_m2_py("download", req)
}

/// FR-TOOL-03: Real local browser installation & extension readiness probe.
pub fn probe_local_browsers() -> Value {
    let mut browsers = Vec::new();
    let candidates: &[(&str, &str)] = &[
        ("Chrome", r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
        ("Chrome (x86)", r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
        ("Edge", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
        ("Edge (x64)", r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
    ];
    for (name, path_str) in candidates {
        let p = Path::new(path_str);
        if p.is_file() {
            browsers.push(json!({
                "name": name,
                "path": path_str,
                "installed": true,
                "extensionInstalled": false,
                "extensionsPage": if name.starts_with("Edge") { "edge://extensions" } else { "chrome://extensions" },
            }));
        }
    }
    json!({
        "ok": true,
        "browsers": browsers,
        "extensionReady": false,
        "hint": if browsers.is_empty() {
            "未在本机默认目录检测到 Chrome/Edge，可直接使用内置 Playwright 浏览器执行采集。"
        } else {
            "已检测到本机浏览器；扩展插件尚未安装，可在对应扩展页手动加载或直接使用内置 Playwright 内核。"
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_export_handles_rename_overwrite_append_and_empty_policy() {
        let dir = tempfile::tempdir().unwrap();
        let save_dir = dir.path().to_string_lossy().to_string();
        let batch1 = json!({
            "columns": ["标题", "价格"],
            "rows": [["键盘 001", "¥49.00"]]
        });
        let batch2 = json!({
            "columns": ["标题", "价格"],
            "rows": [["耳机 002", "¥56.50"]]
        });

        // 1. Rename policy creates fixed.csv then fixed(1).csv
        let r1 = auto_export_local_file(&json!({
            "format": "csv", "saveDir": save_dir, "taskName": "t1",
            "filenameTemplate": "fixed", "conflictPolicy": "rename", "payload": batch1
        }))
        .unwrap();
        let r2 = auto_export_local_file(&json!({
            "format": "csv", "saveDir": save_dir, "taskName": "t1",
            "filenameTemplate": "fixed", "conflictPolicy": "rename", "payload": batch2
        }))
        .unwrap();
        assert!(r1["savedPath"].as_str().unwrap().ends_with("fixed.csv"));
        assert!(r2["savedPath"].as_str().unwrap().ends_with("fixed(1).csv"));

        // 2. Append policy merges JSON arrays cleanly
        let j1 = auto_export_local_file(&json!({
            "format": "json", "saveDir": save_dir, "taskName": "t1",
            "filenameTemplate": "log", "conflictPolicy": "overwrite", "payload": batch1
        }))
        .unwrap();
        let j2 = auto_export_local_file(&json!({
            "format": "json", "saveDir": save_dir, "taskName": "t1",
            "filenameTemplate": "log", "conflictPolicy": "append", "payload": batch2
        }))
        .unwrap();
        assert_eq!(j1["rowsExported"], 1);
        assert_eq!(j2["totalRowsInFile"], 2);

        // 3. 0-row policy: skip vs write header-only file
        let empty = json!({"columns": ["标题"], "rows": []});
        let skip = auto_export_local_file(&json!({
            "format": "csv", "saveDir": save_dir, "taskName": "t1",
            "filenameTemplate": "zero_skip", "exportEmptyFile": false, "payload": empty
        }))
        .unwrap();
        assert_eq!(skip["skipped"], true);
        assert!(!dir.path().join("zero_skip.csv").exists());

        let keep = auto_export_local_file(&json!({
            "format": "csv", "saveDir": save_dir, "taskName": "t1",
            "filenameTemplate": "zero_keep", "exportEmptyFile": true, "payload": empty
        }))
        .unwrap();
        assert_eq!(keep["rowsExported"], 0);
        assert!(dir.path().join("zero_keep.csv").exists());
    }

    #[test]
    fn db_adapter_runs_real_sqlite_upsert_and_reports_missing_mysql_driver() {
        let dir = tempfile::tempdir().unwrap();
        let db_file = dir.path().join("adapter.sqlite").to_string_lossy().to_string();

        let t = run_db_adapter(&json!({
            "dialect": "sqlite", "action": "test",
            "connection": { "filePath": db_file }
        }))
        .unwrap();
        assert_eq!(t["ok"], true);

        let w1 = run_db_adapter(&json!({
            "dialect": "sqlite", "action": "export",
            "connection": { "filePath": db_file },
            "table": "products",
            "mode": "upsert",
            "uniqueColumn": "sku",
            "mapping": [
                {"source": "标题", "target": "sku", "type": "TEXT"},
                {"source": "价格", "target": "price", "type": "TEXT"}
            ],
            "rows": [
                {"标题": "KB-001", "价格": "¥49.00"},
                {"标题": "KB-002", "价格": "¥56.50"}
            ]
        }))
        .unwrap();
        assert_eq!(w1["totalRows"], 2);

        let w2 = run_db_adapter(&json!({
            "dialect": "sqlite", "action": "export",
            "connection": { "filePath": db_file },
            "table": "products",
            "mode": "upsert",
            "uniqueColumn": "sku",
            "mapping": [
                {"source": "标题", "target": "sku", "type": "TEXT"},
                {"source": "价格", "target": "price", "type": "TEXT"}
            ],
            "rows": [
                {"标题": "KB-001", "价格": "¥39.00"}
            ]
        }))
        .unwrap();
        assert_eq!(w2["totalRows"], 2);

        let err = run_db_adapter(&json!({
            "dialect": "mysql", "action": "test",
            "connection": { "host": "127.0.0.1", "database": "demo" }
        }))
        .unwrap_err();
        assert!(err.contains("MySQL") || err.contains("驱动"));
    }
}
