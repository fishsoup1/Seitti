//! Octopus 10.2.1 M1 5-Format Atomic Local Exporter (`xlsx`, `csv`, `json`, `html`, `xml`).
//! Enforces D-04 (UTF-8 BOM + LF CSV), D-06 (per-record HTML files without local path in <title>),
//! D-09 (safe XML tag sanitization & entity escaping), D-12 (0-row guard), and atomic rename writes.
use crate::{Result, engine::interpreter};
use serde::{Serialize, Serializer, ser::SerializeSeq};
use serde_json::{Value, json};
use std::borrow::Cow;
use std::{
    collections::HashSet,
    fs,
    io::{self, BufWriter, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const MAX_EXPORT_ROWS: usize = 100_000;
const MAX_CELL_LEN: usize = 65_536;

const XLSX_SHEET1_PY: &str = r#"
import json
import sys
from pathlib import Path

in_path = Path(sys.argv[1])
out_path = Path(sys.argv[2])
payload = json.loads(in_path.read_text(encoding="utf-8"))
cols = payload["columns"]
rows = payload["rows"]
sheet_name = payload.get("sheetName") or "Sheet1"

try:
    import xlsxwriter
except ImportError:
    raise SystemExit("本机 Python 缺少 xlsxwriter，请先安装或导出 CSV/JSON/XML/HTML")

with xlsxwriter.Workbook(
    str(out_path),
    {"constant_memory": True, "strings_to_formulas": False, "strings_to_urls": False},
) as book:
    ws = book.add_worksheet(sheet_name)
    for c_idx, col_name in enumerate(cols):
        if ws.write_string(0, c_idx, str(col_name)) != 0:
            raise SystemExit('列名超出 Excel 工作表限制，未写入目标文件。')
    ws.freeze_panes(1, 0)
    for r_idx, row in enumerate(rows, 1):
        for c_idx, val in enumerate(row):
            if ws.write_string(r_idx, c_idx, "" if val is None else str(val)) != 0:
                raise SystemExit(f'数据第 {r_idx} 行、第 {c_idx+1} 列超出 Excel 单元格限制，未写入目标文件。请改用 JSON。')
"#;

fn atomic_write_file(target: &Path, bytes: &[u8]) -> Result<()> {
    atomic_write(target, |out| out.write_all(bytes))
}

fn atomic_write(target: &Path, write: impl FnOnce(&mut BufWriter<&mut fs::File>) -> io::Result<()>) -> Result<()> {
    let parent = target
        .parent()
        .ok_or_else(|| "目标导出路径无效（缺少父目录）".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("无法创建导出目录：{e}"))?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)
        .map_err(|e| format!("导出目录不可写或无权限：{e}"))?;
    {
        let mut out = BufWriter::new(tmp.as_file_mut());
        write(&mut out).and_then(|_| out.flush())
            .map_err(|e| format!("写入导出临时文件失败：{e}"))?;
    }
    tmp.as_file().sync_all()
        .map_err(|e| format!("写入导出临时文件失败：{e}"))?;
    tmp.persist(target)
        .map_err(|e| format!("原子重命名导出文件失败：{e}"))?;
    Ok(())
}

fn atomic_write_noclobber(
    target: &Path,
    write: impl FnOnce(&mut BufWriter<&mut fs::File>) -> io::Result<()>,
) -> Result<()> {
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "export-parent-unavailable".to_string())?;
    if !parent.is_dir() || target.file_name().is_none() {
        return Err("export-parent-unavailable".into());
    }
    if fs::symlink_metadata(target).is_ok() {
        return Err("export-target-exists".into());
    }
    let mut tmp = tempfile::NamedTempFile::new_in(parent)
        .map_err(|_| "export-write-failed".to_string())?;
    {
        let mut out = BufWriter::new(tmp.as_file_mut());
        write(&mut out)
            .and_then(|_| out.flush())
            .map_err(|_| "export-write-failed".to_string())?;
    }
    tmp.as_file()
        .sync_all()
        .map_err(|_| "export-write-failed".to_string())?;
    match tmp.persist_noclobber(target) {
        Ok(_) => Ok(()),
        Err(err) => {
            let kind = err.error.kind();
            drop(err.file);
            Err(if kind == io::ErrorKind::AlreadyExists {
                "export-target-exists"
            } else {
                "export-write-failed"
            }
            .into())
        }
    }
}

fn sanitize_filename_stem(raw: &str) -> String {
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
        "export".to_string()
    } else {
        trimmed.chars().take(80).collect()
    }
}

fn write_csv_row(out: &mut impl Write, cells: &[impl AsRef<str>]) -> io::Result<()> {
    for (i, cell) in cells.iter().enumerate() {
        if i > 0 {
            out.write_all(b",")?;
        }
        let s = cell.as_ref();
        if s.contains([',', '"', '\n', '\r']) {
            write!(out, "\"{}\"", s.replace('"', "\"\""))?;
        } else {
            out.write_all(s.as_bytes())?;
        }
    }
    Ok(())
}

fn write_csv_stream(
    out: &mut impl Write,
    columns: &[String],
    rows: &[Vec<Cow<'_, str>>],
    include_bom: bool,
) -> io::Result<()> {
    if include_bom {
        out.write_all(b"\xef\xbb\xbf")?;
    }
    write_csv_row(out, columns)?;
    for row in rows {
        out.write_all(b"\n")?;
        write_csv_row(out, row)?;
    }
    Ok(())
}

// Borrow each row for the serializer so large exports never need a second JSON tree.
struct JsonRow<'a> {
    columns: &'a [String],
    cells: &'a [Cow<'a, str>],
}

impl Serialize for JsonRow<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.collect_map(self.columns.iter().zip(self.cells))
    }
}

fn write_json_stream(
    out: &mut impl Write,
    columns: &[String],
    rows: &[Vec<Cow<'_, str>>],
) -> io::Result<()> {
    let mut serializer = serde_json::Serializer::pretty(out);
    let mut seq = serializer.serialize_seq(Some(rows.len()))?;
    for cells in rows {
        seq.serialize_element(&JsonRow { columns, cells })?;
    }
    seq.end()?;
    Ok(())
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

pub fn sanitize_xml_tag(raw: &str, used: &mut HashSet<String>) -> String {
    let mut tag: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '_' | '-' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if tag.is_empty() {
        tag.push_str("field");
    }
    let first = tag.chars().next().unwrap_or('_');
    let starts_xml = tag.as_bytes().get(..3).is_some_and(|p| p.eq_ignore_ascii_case(b"xml"));
    if first.is_ascii_digit() || matches!(first, '-' | '.') || starts_xml {
        tag.insert(0, '_');
    }
    let mut candidate = tag.clone();
    let mut suffix = 2usize;
    while !used.insert(candidate.clone()) {
        candidate = format!("{tag}_{suffix}");
        suffix += 1;
    }
    candidate
}

fn validate_export_matrix(
    columns: &[String],
    rows: &[Vec<Cow<'_, str>>],
    allow_empty: bool,
) -> Result<()> {
    if columns.is_empty() || columns.len() > 128 {
        return Err("请至少选择一个导出字段（最多 128 列）。".into());
    }
    if rows.is_empty() && !allow_empty {
        return Err("暂无可导出的数据".into());
    }
    if rows.len() > MAX_EXPORT_ROWS {
        return Err(format!("单次导出超过最大行数上限 ({MAX_EXPORT_ROWS})。"));
    }
    let mut seen_columns = HashSet::new();
    for col in columns {
        if !seen_columns.insert(col) {
            return Err("导出字段重名，未写出文件。".into());
        }
        if col.trim().is_empty() || col.chars().any(char::is_control) {
            return Err("导出字段名无效。".into());
        }
    }
    for row in rows {
        if row.len() != columns.len() {
            return Err("导出行列宽度不一致。".into());
        }
        if row.iter().any(|c| c.len() > MAX_CELL_LEN) {
            return Err("单个导出单元格超过 64 KiB 上限。".into());
        }
    }
    Ok(())
}

type ExportRows<'a> = Vec<Vec<Cow<'a, str>>>;

fn parse_string_matrix(payload: &Value) -> Result<(Vec<String>, ExportRows<'_>)> {
    let cols_arr = payload
        .get("columns")
        .and_then(Value::as_array)
        .ok_or_else(|| "请至少选择一个导出字段。".to_string())?;
    let rows_arr = payload
        .get("rows")
        .and_then(Value::as_array)
        .ok_or_else(|| "导出载荷缺少 rows 数组。".to_string())?;

    let columns: Vec<String> = cols_arr
        .iter()
        .map(|v| v.as_str().unwrap_or_default().to_owned())
        .collect();
    let rows: ExportRows<'_> = rows_arr
        .iter()
        .map(|r| {
            r.as_array()
                .map(|arr| {
                    arr.iter()
                        .map(|cell| {
                            if cell.is_null() {
                                Cow::Borrowed("")
                            } else if let Some(s) = cell.as_str() {
                                Cow::Borrowed(s)
                            } else {
                                Cow::Owned(cell.to_string())
                            }
                        })
                        .collect()
                })
                .unwrap_or_default()
        })
        .collect();
    Ok((columns, rows))
}

fn write_xlsx_atomic(target: &Path, columns: &[String], rows: &[Vec<Cow<'_, str>>]) -> Result<()> {
    let py = interpreter().ok_or_else(|| "未检测到本机 Python 3 解释器".to_string())?;
    let parent = target
        .parent()
        .ok_or_else(|| "目标导出路径无效（缺少父目录）".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("无法创建导出目录：{e}"))?;

    let work = tempfile::Builder::new()
        .prefix("cc-m1-xlsx-")
        .tempdir()
        .map_err(|e| e.to_string())?;
    let script = work.path().join("gen_xlsx.py");
    let input_json = work.path().join("input.json");
    let staged_xlsx = work.path().join("staged.xlsx");
    fs::write(&script, XLSX_SHEET1_PY).map_err(|e| e.to_string())?;
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Sheet<'a> {
        columns: &'a [String],
        rows: &'a [Vec<Cow<'a, str>>],
        sheet_name: &'static str,
    }
    {
        let input = fs::File::create(&input_json).map_err(|e| e.to_string())?;
        let mut out = BufWriter::new(input);
        serde_json::to_writer(&mut out, &Sheet { columns, rows, sheet_name: "Sheet1" })
            .map_err(|e| e.to_string())?;
        out.flush().map_err(|e| e.to_string())?;
    }

    let mut cmd = Command::new(py);
    cmd.args(["-I", "-X", "utf8"])
        .arg(&script)
        .arg(&input_json)
        .arg(&staged_xlsx)
        .stdin(Stdio::null());
    for k in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "PYTHONPATH", "PYTHONHOME"] {
        cmd.env_remove(k);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd
        .output()
        .map_err(|e| format!("无法启动 Excel 导出进程：{e}"))?;
    if !out.status.success() {
        let msg = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        return Err(if msg.is_empty() {
            "Excel 导出失败".into()
        } else {
            msg
        });
    }
    let mut file = fs::File::open(&staged_xlsx).map_err(|e| format!("读取生成的 Excel 失败：{e}"))?;
    atomic_write(target, |out| io::copy(&mut file, out).map(|_| ()))
}

/// Export data to disk atomically according to PRD M1 FR-EXP-04..10 & D-04/D-06/D-09/D-12.
/// Split a bounded, already-collected projection. Every part lives in a new directory exclusively
/// created for this export; on error TempDir removes only that new directory, never the selected parent.
pub fn export_m1_split(
    format:&str, parent:&Path, task:&str, payload:&Value, bom:bool, each:usize
)->Result<Value>{
    if !matches!(format,"xlsx"|"csv"|"json"|"xml") || !(1..=10_000).contains(&each) {return Err("仅支持将表格文件按每份 1–10,000 行拆分。".into());}
    if !parent.is_dir(){return Err("请选择已有的导出父目录。".into());}
    let cols=payload["columns"].as_array().ok_or("缺少输出字段。")?;
    let rows=payload["rows"].as_array().ok_or("缺少输出记录。")?;
    let parts=rows.len().div_ceil(each);
    if cols.is_empty() || cols.len()>128 || rows.is_empty() || rows.len()>100_000 || parts>256 || rows.len().saturating_mul(cols.len())>1_000_000 {
        return Err("请调整范围：最多 100,000 行、128 列、1,000,000 个单元格、256 个分片，且不能导出空数据。".into());
    }
    let mut bytes=0usize;
    for c in cols{let v=c.as_str().ok_or("字段名必须是文字。")?;bytes+=v.len();if v.is_empty()||v.len()>1024{return Err("字段名过长或为空。".into());}}
    for row in rows {
        let cells=row.as_array().ok_or("记录格式错误。")?;
        if cells.len()!=cols.len(){return Err("原始行列数量不一致。".into());}
        for c in cells{let s=c.as_str().ok_or("输出内容须为文本。")?;
            if s.len()>MAX_CELL_LEN{return Err("单元格超过 64 KiB 限制。".into());} bytes=bytes.saturating_add(s.len());}
        if bytes>32*1024*1024{return Err("单次拆分数据超过 32 MiB，请缩小范围。".into());}
    }
    let prefix=format!("{}-分片-",sanitize_filename_stem(task));
    let dir=tempfile::Builder::new().prefix(&prefix).tempdir_in(parent).map_err(|e|format!("无法创建独立导出目录：{e}"))?;
    let mut index=Vec::with_capacity(parts);let mut total=0usize;
    for (i,chunk) in rows.chunks(each).enumerate(){
        let file=format!("part-{:04}.{format}",i+1);
        let doc=json!({"columns":cols,"rows":chunk});
        let res=export_m1_to_path(format,&dir.path().join(&file),task,&doc,bom,false).map_err(|e|format!("第 {} 份未完成；未生成完整批次。{e}",i+1))?;
        if res["ok"]!=true || res["rowsExported"].as_u64()!=Some(chunk.len() as u64){return Err("分片写入回执不完整。".into());}
        index.push(json!({"file":file,"from":total+1,"to":total+chunk.len(),"rows":chunk.len()}));total+=chunk.len();
    }
    let manifest=dir.path().join("清单.json");
    let summary=json!({"schema":"opensilk.export.parts.v1","format":format,"columns":cols,"rows":total,"parts":index});
    let data=serde_json::to_vec_pretty(&summary).map_err(|e|e.to_string())?;
    atomic_write_file(&manifest,&data)?;
    let folder=dir.keep();Ok(json!({"ok":true,"format":format,"splitRows":each,"rowsExported":total,"fileCount":parts,"savedPath":manifest,"folderPath":folder,"message":format!("已写入 {parts} 份数据文件，共 {total} 行；另附分片清单。")}))
}

pub fn export_m1_to_path(
    format: &str,
    target_path: &Path,
    task_name: &str,
    payload: &Value,
    include_bom: bool,
    allow_empty: bool,
) -> Result<Value> {
    let fmt = format.trim().to_ascii_lowercase();
    if !matches!(fmt.as_str(), "xlsx" | "csv" | "json" | "html" | "xml") {
        return Err(format!("不支持的导出格式：{format}"));
    }
    if target_path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("导出路径不允许包含上级目录遍历 (..)".into());
    }

    let (columns, rows) = parse_string_matrix(payload)?;
    validate_export_matrix(&columns, &rows, allow_empty)?;

    match fmt.as_str() {
        "xlsx" => {
            write_xlsx_atomic(target_path, &columns, &rows)?;
            let folder = target_path
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            let saved = target_path.to_string_lossy().to_string();
            Ok(json!({
                "ok": true,
                "format": "xlsx",
                "fileCount": 1,
                "rowsExported": rows.len(),
                "savedPath": saved,
                "folderPath": folder,
                "message": format!("导出完成。共1个文件，数据已保存至：{saved}"),
            }))
        }
        "csv" => {
            atomic_write(target_path, |out| {
                write_csv_stream(out, &columns, &rows, include_bom)
            })?;
            let folder = target_path
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            let saved = target_path.to_string_lossy().to_string();
            Ok(json!({
                "ok": true,
                "format": "csv",
                "fileCount": 1,
                "rowsExported": rows.len(),
                "savedPath": saved,
                "folderPath": folder,
                "message": format!("导出完成。共1个文件，数据已保存至：{saved}"),
            }))
        }
        "json" => {
            atomic_write(target_path, |out| write_json_stream(out, &columns, &rows))?;
            let folder = target_path
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            let saved = target_path.to_string_lossy().to_string();
            Ok(json!({
                "ok": true,
                "format": "json",
                "fileCount": 1,
                "rowsExported": rows.len(),
                "savedPath": saved,
                "folderPath": folder,
                "message": format!("导出完成。共1个文件，数据已保存至：{saved}"),
            }))
        }
        "xml" => {
            let mut used = HashSet::new();
            let safe_tags: Vec<String> = columns
                .iter()
                .map(|c| sanitize_xml_tag(c, &mut used))
                .collect();
            atomic_write(target_path, |out| {
                out.write_all(b"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<root>\n")?;
                for row in &rows {
                    out.write_all(b"  <items>\n")?;
                    for (tag, val) in safe_tags.iter().zip(row) {
                        writeln!(out, "    <{tag}>{}</{tag}>", escape_xml(val))?;
                    }
                    out.write_all(b"  </items>\n")?;
                }
                out.write_all(b"</root>\n")
            })?;
            let folder = target_path
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            let saved = target_path.to_string_lossy().to_string();
            Ok(json!({
                "ok": true,
                "format": "xml",
                "fileCount": 1,
                "rowsExported": rows.len(),
                "savedPath": saved,
                "folderPath": folder,
                "message": format!("导出完成。共1个文件，数据已保存至：{saved}"),
            }))
        }
        "html" => {
            // D-06 & FR-EXP-07: one standalone HTML file per record `<baseName>(1..N).html`
            let folder_path: PathBuf = target_path
                .parent()
                .map(Path::to_path_buf)
                .ok_or_else(|| "HTML 导出目录无效".to_string())?;
            fs::create_dir_all(&folder_path).map_err(|e| format!("无法创建 HTML 导出目录：{e}"))?;
            let stem_raw = target_path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("export");
            let base = sanitize_filename_stem(stem_raw);
            let title_prefix = if task_name.trim().is_empty() {
                base.clone()
            } else {
                task_name.trim().to_owned()
            };

            let mut written_files = Vec::with_capacity(rows.len());
            for (idx, row) in rows.iter().enumerate() {
                let num = idx + 1;
                let file_path = folder_path.join(format!("{base}({num}).html"));
                let title = escape_html(&format!("{title_prefix} - {num}"));
                let mut sections = String::new();
                for (c, v) in columns.iter().zip(row.iter()) {
                    sections.push_str(&format!(
                        "<h3>{}</h3><p>{}</p>",
                        escape_html(c),
                        escape_html(v)
                    ));
                }
                let html = format!(
                    "<!DOCTYPE html>\n<html>\n<head><meta charset='utf-8'><title>{title}</title></head>\n<body><div>{sections}</div></body>\n</html>\n"
                );
                atomic_write_file(&file_path, html.as_bytes())?;
                written_files.push(file_path.to_string_lossy().to_string());
            }
            let folder_str = folder_path.to_string_lossy().to_string();
            let count = written_files.len();
            Ok(json!({
                "ok": true,
                "format": "html",
                "fileCount": count,
                "rowsExported": rows.len(),
                "savedPath": folder_str,
                "folderPath": folder_str,
                "files": written_files,
                "message": format!("导出完成。共{count}个文件，数据已保存至：{folder_str}"),
            }))
        }
        _ => unreachable!(),
    }
}

/// Internal dedicated CSV/JSON writer used only after an opaque snapshot receipt
/// has been consumed. It reuses the exact M1 row encoders and publishes the staged
/// file with atomic no-clobber semantics; it never creates a missing parent directory.
pub(crate) fn export_m1_csv_json_noclobber(
    format: &str,
    target_path: &Path,
    payload: &Value,
    include_bom: bool,
    allow_empty: bool,
) -> Result<Value> {
    let fmt = format.trim().to_ascii_lowercase();
    if !matches!(fmt.as_str(), "csv" | "json") {
        return Err("unsupported-export-format".into());
    }
    if target_path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("导出路径不允许包含上级目录遍历 (..)".into());
    }
    let (columns, rows) = parse_string_matrix(payload)?;
    validate_export_matrix(&columns, &rows, allow_empty)?;
    match fmt.as_str() {
        "csv" => atomic_write_noclobber(target_path, |out| {
            write_csv_stream(out, &columns, &rows, include_bom)
        })?,
        "json" => atomic_write_noclobber(target_path, |out| {
            write_json_stream(out, &columns, &rows)
        })?,
        _ => unreachable!(),
    }
    let folder = target_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let saved = target_path.to_string_lossy().to_string();
    Ok(json!({
        "ok": true,
        "format": fmt,
        "fileCount": 1,
        "rowsExported": rows.len(),
        "savedPath": saved,
        "folderPath": folder,
        "message": format!("导出完成。共1个文件，数据已保存至：{saved}"),
    }))
}

/// Safely open an exported local file or reveal its folder in Windows Explorer.
pub fn open_local_export_target(path: &Path, reveal_folder: bool) -> Result<bool> {
    if !path.exists() {
        return Err("目标导出文件或文件夹不存在。".into());
    }
    let canonical = fs::canonicalize(path).map_err(|e| format!("无法解析路径：{e}"))?;
    #[cfg(windows)]
    {
        let mut cmd = Command::new("explorer.exe");
        if reveal_folder && canonical.is_file() {
            cmd.arg(format!("/select,{}", canonical.display()));
        } else {
            cmd.arg(&canonical);
        }
        cmd.spawn()
            .map_err(|e| format!("无法打开本机资源管理器：{e}"))?;
        Ok(true)
    }
    #[cfg(not(windows))]
    {
        let _ = (canonical, reveal_folder);
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streamed_exports_preserve_bytes_and_discard_partial_files() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("out");
        let payload = json!({"columns":["z","a"],"rows":[["a\"b\nc",null],[12,true]]});
        export_m1_to_path("csv", &target, "", &payload, false, false).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "z,a\n\"a\"\"b\nc\",\n12,true");
        export_m1_to_path("json", &target, "", &payload, false, false).unwrap();
        let expected = serde_json::to_vec_pretty(&json!([
            {"z":"a\"b\nc","a":""}, {"z":"12","a":"true"}
        ])).unwrap();
        assert_eq!(fs::read(&target).unwrap(), expected);
        let failure = atomic_write(&target, |out| {
            out.write_all(b"partial")?;
            Err(io::Error::other("interrupted"))
        });
        assert!(failure.is_err());
        assert_eq!(fs::read(&target).unwrap(), expected);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn exports_all_five_m1_formats_atomically_with_decisions_enforced() {
        let dir = tempfile::tempdir().unwrap();
        let payload = json!({
            "columns": ["标题", "价格 & 折扣", "123编号"],
            "rows": [
                ["蓝牙机械键盘 001", "¥49.00 <热销>", ""],
                ["无线垂直鼠标 030", "¥266.50, 限时", "A&B"]
            ]
        });

        // 1. CSV with UTF-8 BOM + LF (D-04)
        let csv_p = dir.path().join("golden.csv");
        let csv_r = export_m1_to_path("csv", &csv_p, "测试商品", &payload, true, false).unwrap();
        assert_eq!(csv_r["fileCount"], 1);
        let csv_bytes = fs::read(&csv_p).unwrap();
        assert!(csv_bytes.starts_with(&[0xEF, 0xBB, 0xBF]));
        let csv_txt = String::from_utf8(csv_bytes[3..].to_vec()).unwrap();
        assert!(!csv_txt.contains('\r'));
        assert!(csv_txt.contains("\"¥266.50, 限时\""));

        // 2. JSON preserving column order and empty string keys
        let json_p = dir.path().join("golden.json");
        export_m1_to_path("json", &json_p, "测试商品", &payload, false, false).unwrap();
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&json_p).unwrap()).unwrap();
        assert_eq!(parsed.as_array().unwrap().len(), 2);
        assert_eq!(parsed[0]["123编号"], "");

        // 3. HTML per-record files without drive path in <title> (D-06, RC-05)
        let html_p = dir.path().join("golden.html");
        let html_r = export_m1_to_path("html", &html_p, "好物优选", &payload, false, false).unwrap();
        assert_eq!(html_r["fileCount"], 2);
        let h1 = fs::read_to_string(dir.path().join("golden(1).html")).unwrap();
        assert!(h1.contains("<title>好物优选 - 1</title>"));
        assert!(!h1.contains(":\\"));
        assert!(h1.contains("&lt;热销&gt;"));
        assert!(h1.contains("<h3>123编号</h3><p></p>"));

        // 4. XML safe tag names & entity escaping (D-09, RC-06)
        let xml_p = dir.path().join("golden.xml");
        export_m1_to_path("xml", &xml_p, "好物优选", &payload, false, false).unwrap();
        let xml_txt = fs::read_to_string(&xml_p).unwrap();
        assert!(xml_txt.starts_with("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"));
        assert!(xml_txt.contains("<标题>蓝牙机械键盘 001</标题>"));
        assert!(xml_txt.contains("<_123编号>A&amp;B</_123编号>"));

        // 5. Excel (.xlsx) with Sheet1 (TC-09)
        let xlsx_p = dir.path().join("golden.xlsx");
        export_m1_to_path("xlsx", &xlsx_p, "好物优选", &payload, false, false).unwrap();
        let xlsx_bytes = fs::read(&xlsx_p).unwrap();
        assert!(xlsx_bytes.starts_with(b"PK\x03\x04"));

        // 6. 0-row guard (D-12)
        let empty = json!({"columns": ["标题"], "rows": []});
        let err = export_m1_to_path("csv", &dir.path().join("empty.csv"), "空", &empty, true, false)
            .unwrap_err();
        assert!(err.contains("暂无可导出的数据"));
        assert!(!dir.path().join("empty.csv").exists());
    }
}
