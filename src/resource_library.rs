use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashSet, fs::File, io::Read, path::Path};
use tauri::{AppHandle, Manager, Webview};

const MAX_FILE: u64 = 1024 * 1024;
const PAGE: i64 = 40;
const DATABASE: &str = "reference-library.sqlite";
const RESOURCE_SCHEMA_VERSION: i64 = 1;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Request {
    Search {
        query: String,
        category: Option<String>,
        offset: Option<i64>,
    },
    Read {
        id: i64,
    },
    SavedLinks {
        urls: Vec<String>,
    },
    Import {
        category: String,
    },
    SaveLink {
        category: String,
        title: String,
        url: String,
        summary: String,
        tags: String,
    },
    Update {
        id: i64,
        category: String,
        title: String,
        summary: String,
        tags: String,
    },
    Remove {
        id: i64,
    },
}

#[derive(Serialize)]
struct Entry {
    id: i64,
    kind: String,
    category: String,
    title: String,
    summary: String,
    tags: String,
    url: Option<String>,
    format: Option<String>,
}

#[derive(Serialize)]
struct Hit {
    #[serde(flatten)]
    entry: Entry,
    snippet: Option<String>,
    line: Option<usize>,
}

fn db_at(dir: &Path) -> Result<Connection, String> {
    std::fs::create_dir_all(dir).map_err(err)?;
    let db = Connection::open(dir.join(DATABASE)).map_err(err)?;
    db.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(err)?;
    db.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY;",
    )
    .map_err(err)?;
    let ver: i64 = db
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap_or(0);
    if ver != RESOURCE_SCHEMA_VERSION {
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS resources(
                id INTEGER PRIMARY KEY, kind TEXT NOT NULL, category TEXT NOT NULL,
                title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '',
                url TEXT UNIQUE, format TEXT, body TEXT NOT NULL DEFAULT '', fingerprint TEXT UNIQUE,
                updated INTEGER NOT NULL DEFAULT (unixepoch())
            );
            CREATE INDEX IF NOT EXISTS idx_resources_cat_updated ON resources(category, updated DESC, id DESC);
            CREATE VIRTUAL TABLE IF NOT EXISTS resources_search USING fts5(
                title, summary, tags, body, content='resources', content_rowid='id', tokenize='trigram'
            );
            CREATE TRIGGER IF NOT EXISTS resources_insert AFTER INSERT ON resources BEGIN
                INSERT INTO resources_search(rowid,title,summary,tags,body)
                VALUES(new.id,new.title,new.summary,new.tags,new.body);
            END;
            CREATE TRIGGER IF NOT EXISTS resources_delete AFTER DELETE ON resources BEGIN
                INSERT INTO resources_search(resources_search,rowid,title,summary,tags,body)
                VALUES('delete',old.id,old.title,old.summary,old.tags,old.body);
            END;
            CREATE TRIGGER IF NOT EXISTS resources_update AFTER UPDATE ON resources BEGIN
                INSERT INTO resources_search(resources_search,rowid,title,summary,tags,body)
                VALUES('delete',old.id,old.title,old.summary,old.tags,old.body);
                INSERT INTO resources_search(rowid,title,summary,tags,body)
                VALUES(new.id,new.title,new.summary,new.tags,new.body);
            END;
            PRAGMA user_version=1;",
        )
        .map_err(err)?;
    }
    Ok(db)
}

fn err(e: impl std::fmt::Display) -> String {
    format!("资料库操作失败：{e}")
}

fn check_category(category: &str) -> Result<&str, String> {
    match category {
        "crawler" | "opensource" | "practice" => Ok(category),
        _ => Err("请选择资料分类。".into()),
    }
}

fn text_field(value: &str, max: usize) -> String {
    value.trim().chars().take(max).collect()
}

fn web_url(input: &str) -> Result<String, String> {
    let url = url::Url::parse(input.trim()).map_err(|_| "请输入完整的 HTTPS 网页链接。")?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > 4096
    {
        return Err("仅支持不含账号凭据的 HTTPS 网页链接。".into());
    }
    Ok(url.into())
}

fn entry(row: &rusqlite::Row) -> rusqlite::Result<Entry> {
    Ok(Entry {
        id: row.get(0)?,
        kind: row.get(1)?,
        category: row.get(2)?,
        title: row.get(3)?,
        summary: row.get(4)?,
        tags: row.get(5)?,
        url: row.get(6)?,
        format: row.get(7)?,
    })
}

fn find_ascii_ci(haystack: &str, needle: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || n.len() > h.len() {
        return None;
    }
    h.windows(n.len()).position(|w| w.eq_ignore_ascii_case(n))
}

fn excerpt(body: &str, query: &str) -> Option<(String, usize)> {
    if query.is_empty() {
        return None;
    }
    let start = find_ascii_ci(body, query)?;
    let end = start + query.len();
    let line = body[..start].bytes().filter(|b| *b == b'\n').count() + 1;
    let left: String = body[..start]
        .chars()
        .rev()
        .take(40)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let right: String = body[end..].chars().take(70).collect();
    let context = format!(
        "{}{}{}{}{}",
        if start > left.len() { "…" } else { "" },
        left,
        &body[start..end],
        right,
        if end + right.len() < body.len() {
            "…"
        } else {
            ""
        }
    );
    Some((
        context.split_whitespace().collect::<Vec<_>>().join(" "),
        line,
    ))
}

fn search(
    db: &Connection,
    query: &str,
    category: Option<String>,
    offset: i64,
) -> Result<Value, String> {
    let query = text_field(query, 160).to_ascii_lowercase();
    let category = category.as_deref().map(check_category).transpose()?;
    let mut items = if query.is_empty() {
        let mut statement = db
            .prepare(
                "SELECT id,kind,category,title,summary,tags,url,format
                 FROM resources
                 WHERE (?1 IS NULL OR category=?1)
                 ORDER BY updated DESC, id DESC
                 LIMIT ?2 OFFSET ?3",
            )
            .map_err(err)?;
        let rows = statement
            .query_map(params![category, PAGE + 1, offset.max(0)], |r| {
                Ok(Hit {
                    entry: entry(r)?,
                    snippet: None,
                    line: None,
                })
            })
            .map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)?
    } else {
        let phrase = format!("\"{}\"", query.replace('"', "\"\""));
        let mut statement = db.prepare(
            "SELECT id,kind,category,title,summary,tags,url,format,
              CASE WHEN instr(lower(body),?1)>0 THEN body ELSE '' END
             FROM resources
             WHERE (?2 IS NULL OR category=?2) AND
              ((?3<3 OR id IN (SELECT rowid FROM resources_search WHERE resources_search MATCH ?4)) AND
                  (instr(lower(title),?1)>0 OR instr(lower(summary),?1)>0 OR instr(lower(tags),?1)>0 OR instr(lower(body),?1)>0))
             ORDER BY (CASE WHEN instr(lower(title),?1)>0 THEN 0 ELSE 1 END), updated DESC, id DESC
             LIMIT ?5 OFFSET ?6",
        ).map_err(err)?;
        let rows = statement
            .query_map(
                params![
                    query,
                    category,
                    query.chars().count(),
                    phrase,
                    PAGE + 1,
                    offset.max(0)
                ],
                |r| {
                    let body: String = r.get(8)?;
                    let found = excerpt(&body, &query);
                    Ok(Hit {
                        entry: entry(r)?,
                        snippet: found.as_ref().map(|v| v.0.clone()),
                        line: found.map(|v| v.1),
                    })
                },
            )
            .map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)?
    };
    let more = items.len() > PAGE as usize;
    items.truncate(PAGE as usize);
    Ok(json!({ "items": items, "more": more }))
}

fn load_text(path: &Path) -> Result<String, String> {
    let file = File::open(path).map_err(err)?;
    let mut bytes = Vec::new();
    file.take(MAX_FILE + 1)
        .read_to_end(&mut bytes)
        .map_err(err)?;
    if bytes.len() as u64 > MAX_FILE {
        return Err("单个文档不可超过 1 MiB。".into());
    }
    let text = if let Some(bom) = bytes
        .get(..2)
        .filter(|v| *v == [255, 254] || *v == [254, 255])
    {
        let raw = &bytes[2..];
        if raw.len() % 2 != 0 {
            return Err("UTF-16 文档的编码不完整。".into());
        }
        let units = raw
            .chunks_exact(2)
            .map(|p| {
                if bom[0] == 255 {
                    u16::from_le_bytes([p[0], p[1]])
                } else {
                    u16::from_be_bytes([p[0], p[1]])
                }
            })
            .collect::<Vec<_>>();
        String::from_utf16(&units).map_err(|_| "UTF-16 文档的编码无效。")?
    } else {
        String::from_utf8(bytes).map_err(|_| "请将文档另存为 UTF-8 或带 BOM 的 UTF-16。")?
    };
    if text.contains('\0') {
        return Err("这不是受支持的文本文件。".into());
    }
    let text = text
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    if text.trim().is_empty() {
        return Err("文档没有可导入的内容。".into());
    }
    Ok(text)
}

fn import_doc(db: &Connection, path: &Path, category: &str) -> Result<(i64, bool), String> {
    check_category(category)?;
    let format = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(format.as_str(), "md" | "markdown" | "txt") {
        return Err("只支持 Markdown 和 TXT。".into());
    }
    let body = load_text(path)?;
    let title = text_field(&path.file_stem().unwrap_or_default().to_string_lossy(), 160);
    let fingerprint = opensilk::storage::sha256_hex(format!("{format}\0{body}").as_bytes());
    let inserted = db.execute(
        "INSERT INTO resources(kind,category,title,format,body,fingerprint) VALUES('document',?1,?2,?3,?4,?5)
         ON CONFLICT(fingerprint) DO NOTHING",
        params![category, title, format, body, fingerprint],
    ).map_err(err)?;
    let id = db
        .query_row(
            "SELECT id FROM resources WHERE fingerprint=?1",
            [&fingerprint],
            |r| r.get(0),
        )
        .map_err(err)?;
    Ok((id, inserted == 0))
}

fn matching_bookmarks(dir: &Path, urls: Vec<String>) -> Result<Value, String> {
    if urls.len() > 100 || urls.iter().any(|url| url.len() > 4096) {
        return Err("待核对的资料链接过多或过长。".into());
    }
    let path = dir.join(DATABASE);
    // The built-in catalog can open without creating or reading personal documents.
    if urls.is_empty() || !path.try_exists().map_err(err)? {
        return Ok(json!([]));
    }
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(err)?;
    db.busy_timeout(std::time::Duration::from_secs(5)).map_err(err)?;
    let mut normalized_pairs = Vec::with_capacity(urls.len());
    let mut unique_norm = Vec::with_capacity(urls.len());
    let mut seen = HashSet::with_capacity(urls.len());
    for url in urls {
        let normalized = web_url(&url)?;
        if seen.insert(normalized.clone()) {
            unique_norm.push(normalized.clone());
        }
        normalized_pairs.push((url, normalized));
    }
    let placeholders = std::iter::repeat("?")
        .take(unique_norm.len())
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!("SELECT url FROM resources WHERE kind='link' AND url IN ({placeholders})");
    let mut stmt = db.prepare(&sql).map_err(err)?;
    let found: HashSet<String> = stmt
        .query_map(params_from_iter(unique_norm.iter()), |row| row.get::<_, String>(0))
        .map_err(err)?
        .collect::<Result<_, _>>()
        .map_err(err)?;
    let matched: Vec<String> = normalized_pairs
        .into_iter()
        .filter_map(|(raw, norm)| found.contains(&norm).then_some(raw))
        .collect();
    Ok(json!(matched))
}

fn execute(dir: &Path, request: Request) -> Result<Value, String> {
    let request = match request {
        Request::SavedLinks { urls } => return matching_bookmarks(dir, urls),
        other => other,
    };
    let db = db_at(dir)?;
    match request {
        Request::SavedLinks { .. } => unreachable!(),
        Request::Search { query, category, offset } => search(&db, &query, category, offset.unwrap_or(0)),
        Request::Read { id } => db.query_row(
            "SELECT id,kind,category,title,summary,tags,url,format,body FROM resources WHERE id=?1",
            [id], |r| Ok((entry(r)?, r.get::<_, String>(8)?)),
        ).optional().map_err(err)?.map(|(entry, body)| json!({"entry":entry,"body":body}))
            .ok_or_else(|| "资料已经移除。".into()),
        Request::Import { category } => {
            check_category(&category)?;
            let Some(path) = rfd::FileDialog::new().set_title("导入本地文档")
                .add_filter("Markdown / TXT", &["md","markdown","txt"]).pick_file() else { return Ok(Value::Null); };
            let (id, duplicate) = import_doc(&db, &path, &category)?;
            Ok(json!({ "id": id, "duplicate": duplicate }))
        }
        Request::SaveLink { category, title, url, summary, tags } => {
            let category = check_category(&category)?;
            let url = web_url(&url)?;
            let title = text_field(&title, 160);
            if title.is_empty() { return Err("请填写资料标题。".into()); }
            let inserted = db.execute(
                "INSERT INTO resources(kind,category,title,url,summary,tags) VALUES('link',?1,?2,?3,?4,?5)
                 ON CONFLICT(url) DO NOTHING",
                params![category, title, url, text_field(&summary, 500), text_field(&tags, 200)],
            ).map_err(err)?;
            let id: i64 = db.query_row("SELECT id FROM resources WHERE url=?1", [&url], |r| r.get(0)).map_err(err)?;
            Ok(json!({ "id": id, "duplicate": inserted == 0 }))
        }
        Request::Update { id, category, title, summary, tags } => {
            let category = check_category(&category)?;
            let title = text_field(&title, 160);
            if title.is_empty() { return Err("请填写资料标题。".into()); }
            let count = db.execute(
                "UPDATE resources SET category=?1,title=?2,summary=?3,tags=?4,updated=unixepoch() WHERE id=?5",
                params![category, title, text_field(&summary,500), text_field(&tags,200), id],
            ).map_err(err)?;
            if count == 0 { return Err("资料已经移除。".into()); }
            Ok(Value::Null)
        }
        Request::Remove { id } => {
            db.execute("DELETE FROM resources WHERE id=?1", [id]).map_err(err)?;
            Ok(Value::Null)
        }
    }
}

#[tauri::command]
pub async fn resource_library(
    app: AppHandle,
    webview: Webview,
    request: Value,
) -> Result<Value, String> {
    let url = webview.url().map_err(err)?;
    if webview.label() != "main" || !opensilk::is_local_tauri_url(&url) {
        return Err("只允许在 OpenSilk 主窗口访问本地资料。".into());
    }
    let request = serde_json::from_value(request).map_err(|_| "无效的资料操作。")?;
    let dir = app.path().app_local_data_dir().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || execute(&dir, request))
        .await
        .map_err(err)?
}

#[cfg(all(test, windows))]
mod native_test;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imports_searches_offline_after_reopen_and_never_deletes_source() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("选择器.md");
        let original = "# 选择器\r\n\r\n普通内容\r\n\r\n## 分页方法\r\n参考游标分页，不重复查询。";
        std::fs::write(&file, original).unwrap();
        let db_dir = tmp.path().join("app-data");
        let (id, duplicate) = import_doc(&db_at(&db_dir).unwrap(), &file, "crawler").unwrap();
        assert!(!duplicate);
        assert_eq!(
            import_doc(&db_at(&db_dir).unwrap(), &file, "practice").unwrap(),
            (id, true)
        );
        for term in ["分页", "游标分页", "选择器"] {
            let result = execute(
                &db_dir,
                Request::Search {
                    query: term.into(),
                    category: Some("crawler".into()),
                    offset: None,
                },
            )
            .unwrap();
            assert_eq!(result["items"][0]["id"], id);
            assert!(
                result["items"][0]["snippet"]
                    .as_str()
                    .unwrap()
                    .contains(term)
            );
        }
        let hit = search(&db_at(&db_dir).unwrap(), "分页", None, 0).unwrap();
        assert_eq!(hit["items"][0]["line"], 5);
        assert_eq!(
            search(&db_at(&db_dir).unwrap(), "分页", Some("practice".into()), 0).unwrap()["items"],
            json!([])
        );
        execute(&db_dir, Request::Remove { id }).unwrap();
        assert_eq!(
            search(&db_at(&db_dir).unwrap(), "游标分页", None, 0).unwrap()["items"],
            json!([])
        );
        assert_eq!(std::fs::read_to_string(file).unwrap(), original);
    }

    #[test]
    fn stores_bookmark_without_fetch_and_searches_metadata() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let result = execute(
            dir,
            Request::SaveLink {
                category: "opensource".into(),
                title: "Parser documentation".into(),
                url: "https://example.invalid/reference".into(),
                summary: "Element reference".into(),
                tags: "选择器 文档".into(),
            },
        )
        .unwrap();
        let id = result["id"].as_i64().unwrap();
        let item = &search(&db_at(dir).unwrap(), "元素", None, 0).unwrap()["items"];
        assert_eq!(*item, json!([]));
        let row = search(&db_at(dir).unwrap(), "选择器", None, 0).unwrap();
        assert_eq!(row["items"][0]["kind"], "link");
        assert!(row["items"][0]["snippet"].is_null());
        assert_eq!(execute(dir, Request::Read { id }).unwrap()["body"], "");
        execute(
            dir,
            Request::Update {
                id,
                category: "practice".into(),
                title: "XPath challenge".into(),
                summary: String::new(),
                tags: "Practice".into(),
            },
        )
        .unwrap();
        let db = db_at(dir).unwrap();
        assert_eq!(
            search(&db, "XPATH", Some("practice".into()), 0).unwrap()["items"][0]["id"],
            id
        );
        assert_eq!(
            search(&db, "reference", None, 0).unwrap()["items"],
            json!([])
        );
        for bad in [
            "javascript:alert(0)",
            "file:///C:/",
            "https://user:secret@example.invalid",
        ] {
            assert!(web_url(bad).is_err());
        }
    }

    #[test]
    fn repeated_recommendation_save_cannot_overwrite_a_personal_bookmark() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let save = |title: &str, category: &str| Request::SaveLink {
            category: category.into(),
            title: title.into(),
            url: "https://example.invalid/bookmark".into(),
            summary: String::new(),
            tags: String::new(),
        };
        let personal = execute(dir, save("My own title", "practice")).unwrap();
        let id = personal["id"].as_i64().unwrap();
        let duplicate = execute(dir, save("Suggested title", "crawler")).unwrap();
        assert_eq!(duplicate, json!({"id": id, "duplicate": true}));
        let actual = execute(dir, Request::Read { id }).unwrap();
        assert_eq!(actual["entry"]["title"], "My own title");
        assert_eq!(actual["entry"]["category"], "practice");
        execute(dir, Request::Remove { id }).unwrap();
        assert!(search(&db_at(dir).unwrap(), "", None, 0).unwrap()["items"].as_array().unwrap().is_empty());
    }

    #[test]
    fn bookmark_status_is_exact_read_only_and_tracks_removal() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("not-created");
        let requested = || Request::SavedLinks {
            urls: vec!["https://example.invalid".into(), "https://example.invalid/guide".into()],
        };
        assert_eq!(execute(&dir, requested()).unwrap(), json!([]));
        assert!(!dir.exists(), "status must not initialize a database");
        let saved = execute(&dir, Request::SaveLink {
            title: "Personal title".into(), category: "opensource".into(),
            url: "https://example.invalid/".into(), tags: String::new(), summary: "my notes".into(),
        }).unwrap();
        let id = saved["id"].as_i64().unwrap();
        let before = execute(&dir, Request::Read { id }).unwrap();
        assert_eq!(execute(&dir, requested()).unwrap(), json!(["https://example.invalid"]));
        assert_eq!(execute(&dir, Request::Read { id }).unwrap(), before);
        execute(&dir, Request::Remove { id }).unwrap();
        assert_eq!(execute(&dir, requested()).unwrap(), json!([]));
    }

    #[test]
    fn imports_utf16_and_treats_punctuation_as_literal_search() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("笔记.TXT");
        let mut bytes = vec![0xff, 0xfe];
        bytes.extend("中文 \"a*b\"".encode_utf16().flat_map(u16::to_le_bytes));
        std::fs::write(&file, bytes).unwrap();
        let db = db_at(tmp.path()).unwrap();
        let (id, _) = import_doc(&db, &file, "crawler").unwrap();
        assert_eq!(
            search(&db, "\"a*b\"", None, 0).unwrap()["items"][0]["id"],
            id
        );
    }
}
