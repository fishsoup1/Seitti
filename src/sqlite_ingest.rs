//! Deterministic local SQLite warehouse ingestion facade for DSL v2 cleaned outputs.
//! Backed 100% by Rust-native `rusqlite` (`crate::storage::warehouse`), with zero Python subprocesses.

pub use crate::storage::warehouse::{
    compare_dataset_runs, export_dataset_sqlite, ingest_to_sqlite, inspect_sqlite_warehouse,
    query_sqlite_datacenter, query_sqlite_datacenter_paged, sqlite_cache_get, sqlite_cache_put,
    valid_table_name,
};

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ingests_upserts_evolves_schema_and_records_run_ledger() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("opensilk.sqlite");
        let dsl = json!({
            "version": "2.0",
            "name": "测试图书入库",
            "enginePolicy": "auto",
            "settings": { "timeoutSec": 15, "disableImages": true, "dedupFields": ["书名"] },
            "root": {
                "id": "nav1",
                "type": "navigate",
                "name": "打开",
                "url": "https://books.example.invalid/",
                "children": [{
                    "id": "ext1",
                    "type": "extract_data",
                    "name": "提取",
                    "fields": [{"id": "f1", "name": "书名"}]
                }]
            }
        });
        let batch1 = json!({
            "columns": ["书名", "价格"],
            "rows": [
                ["分布式系统", "89.00"],
                ["共识算法", "108.00"],
                ["分布式系统", "89.00"]
            ]
        });
        let r1 = ingest_to_sqlite(&db, "books_catalog", &dsl, &batch1).unwrap();
        assert_eq!(r1["rowsUpserted"], 2);
        assert_eq!(r1["totalRowsInTable"], 2);

        // Second run adds a new column ("分类") and updates an existing book + inserts 1 new book
        let batch2 = json!({
            "columns": ["书名", "价格", "分类"],
            "rows": [
                ["分布式系统", "85.00", "系统架构"],
                ["搜索引擎内核", "76.00", "信息检索"]
            ]
        });
        let r2 = ingest_to_sqlite(&db, "books_catalog", &dsl, &batch2).unwrap();
        assert_eq!(r2["totalRowsInTable"], 3);
        assert_eq!(r2["addedColumns"], json!(["分类"]));
        assert_eq!(r2["changeTracking"]["new"], 1);
        assert_eq!(r2["changeTracking"]["changed"], 1);

        // Verify TTL cache put/get & Data Center query
        let put_res = sqlite_cache_put(&db, "pages", "https://books.example.invalid/", &json!({"ok": 1}), 300).unwrap();
        assert!(put_res["ok"].as_bool().unwrap());
        let get_res = sqlite_cache_get(&db, "pages", "https://books.example.invalid/").unwrap();
        assert_eq!(get_res["hit"], true);
        assert_eq!(get_res["value"]["ok"], 1);

        let dc = query_sqlite_datacenter(&db, Some("books_catalog"), Some("搜索引擎"), 20).unwrap();
        assert_eq!(dc["rows"].as_array().unwrap().len(), 1);
        assert!(!dc["recentChanges"].as_array().unwrap().is_empty());

        let inspected = inspect_sqlite_warehouse(&db).unwrap();
        assert_eq!(inspected["runs"].as_array().unwrap().len(), 2);
        assert_eq!(inspected["tables"]["books_catalog"]["count"], 3);
        // Core system tables must never pollute user dataset list
        assert!(inspected["tables"].get("tasks").is_none());
        assert!(inspected["tables"].get("templates_fts").is_none());
    }
}
