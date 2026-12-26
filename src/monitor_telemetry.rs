//! Read-only host telemetry and bounded historical aggregates for the monitor dashboard.
use serde_json::{Value, json};
use rusqlite::{Connection, OpenFlags, params};
use std::{path::Path, time::{SystemTime, UNIX_EPOCH}};

#[cfg(windows)]
fn cpu_times() -> Option<(u64, u64)> {
    #[repr(C)] struct FileTime { low: u32, high: u32 }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetSystemTimes(idle: *mut FileTime, kernel: *mut FileTime, user: *mut FileTime) -> i32;
    }
    let mut idle = FileTime {low: 0, high: 0};
    let mut kernel = FileTime {low: 0, high: 0};
    let mut user = FileTime {low: 0, high: 0};
    if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 { return None; }
    let ticks = |t: FileTime| u64::from(t.low) | (u64::from(t.high) << 32);
    let idle = ticks(idle);
    let total = ticks(kernel).checked_add(ticks(user))?;
    (total >= idle && total > 0).then_some((idle, total))
}

#[cfg(target_os = "linux")]
fn cpu_times() -> Option<(u64, u64)> {
    let text = std::fs::read_to_string("/proc/stat").ok()?;
    let values: Vec<u64> = text.lines().next()?.strip_prefix("cpu ")?
        .split_whitespace().take(8).map(str::parse).collect::<Result<_, _>>().ok()?;
    if values.len() < 4 { return None; }
    let idle = values[3].checked_add(values.get(4).copied().unwrap_or(0))?;
    let total = values.into_iter().try_fold(0u64, u64::checked_add)?;
    (total >= idle && total > 0).then_some((idle, total))
}

#[cfg(not(any(windows, target_os = "linux")))]
fn cpu_times() -> Option<(u64, u64)> { None }

pub(super) fn host_sample() -> Value {
    let sampled_at_ms = SystemTime::now().duration_since(UNIX_EPOCH)
        .map(|v| v.as_millis() as u64).unwrap_or(0);
    let cpu = cpu_times().map(|(idle,total)| json!({
        "idleTicks": idle.to_string(), "totalTicks": total.to_string(),
    }));
    let memory = crate::memory_guard::sample_os_memory()
        .filter(|(_,total,available)| *total > 0 && *available <= *total)
        .map(|(_,total,available)| json!({"totalMb":total,"availableMb":available}));
    json!({"ok":true,"sampledAtMs":sampled_at_ms,"cpu":cpu,"memory":memory})
}

/// Read existing daily aggregates without opening a writable store, running tasks, or reading task-level records.
pub(super) fn history(db_path: &Path, days: usize) -> Result<Value, String> {
    let days = days.clamp(1, 90);
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "本地指标库暂不可读取".to_owned())?;
    let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
    let offset = format!("-{} days", days - 1);
    let mut stmt = conn.prepare(
        "SELECT day, rows_captured, runs_failed FROM metrics_daily
         WHERE day >= date('now', ?1) AND day <= date('now') ORDER BY day ASC")
        .map_err(|_| "历史指标尚不可用".to_owned())?;
    let rows = stmt.query_map(params![offset], |r| Ok(json!({
        "day":r.get::<_,String>(0)?, "rowsCaptured":r.get::<_,i64>(1)?.max(0),
        "runsFailed":r.get::<_,i64>(2)?.max(0)
    }))).map_err(|_| "历史指标查询失败".to_owned())?;
    let series: Vec<Value> = rows.collect::<Result<_,_>>().map_err(|_| "历史指标读取失败".to_owned())?;
    Ok(json!({"ok":true,"days":days,"series":series}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn host_actual_counters_and_memory_are_valid() {
        let a=host_sample(); std::thread::sleep(std::time::Duration::from_millis(150));
        let b=host_sample();
        assert!(b["sampledAtMs"].as_u64() >= a["sampledAtMs"].as_u64());
        #[cfg(any(windows,target_os="linux"))] {
            let read=|v:&Value,k:&str|v["cpu"][k].as_str().unwrap().parse::<u64>().unwrap();
            assert!(read(&b,"totalTicks") > read(&a,"totalTicks"));
            assert!(read(&b,"idleTicks") >= read(&a,"idleTicks"));
            assert!(b["memory"]["totalMb"].as_u64().unwrap()>0);
            assert!(b["memory"]["availableMb"].as_u64().unwrap()<=b["memory"]["totalMb"].as_u64().unwrap());
        }
    }
    #[test]
    fn reads_only_recent_aggregate_rows() {
        let path=std::env::temp_dir().join(format!("opensilk-monitor-{}-{}.sqlite",std::process::id(),SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        let c=Connection::open(&path).unwrap();
        c.execute_batch("CREATE TABLE metrics_daily(day TEXT,rows_captured INTEGER,runs_failed INTEGER);
          INSERT INTO metrics_daily VALUES(date('now','-20 days'),100,9),(date('now','-1 day'),12,2),(date('now'),5,0);").unwrap();
        drop(c);
        let r=history(&path,7).unwrap();
        let arr=r["series"].as_array().unwrap();
        assert_eq!(arr.len(),2);
        assert_eq!(arr[0]["rowsCaptured"],12);
        assert_eq!(arr[0]["runsFailed"],2);
        let _=std::fs::remove_file(&path);
        assert!(history(&path,7).is_err());
        assert!(!path.exists());
    }
}


fn parallel_demo_sample(root: &Path) -> Result<Value, String> {
    use rusqlite::OptionalExtension;
    let unavailable = || "本地并行试验遥测暂不可读取".to_owned();
    let empty = |state: &str| json!({"ok":true,"state":state,"scope":"local_parallel_demo"});
    let config_path = root.join("phase4-demo-config.json");
    if !config_path.is_file() { return Ok(empty("disabled")); }
    let file = std::fs::File::open(&config_path).map_err(|_| unavailable())?;
    if file.metadata().map_err(|_| unavailable())?.len() > 16384 {
        return Err(unavailable());
    }
    let cfg: Value = serde_json::from_reader(file).map_err(|_| unavailable())?;
    if cfg.get("schema").and_then(Value::as_u64) != Some(1) {
        return Err(unavailable());
    }
    match cfg.get("current").and_then(|v|v.get("enabled")).and_then(Value::as_bool) {
        Some(false) => return Ok(empty("disabled")),
        Some(true) => {},
        None => return Err(unavailable())
    }
    let db = root.join("phase4-demo-ledger.sqlite");
    if !db.is_file() { return Ok(empty("no_run")); }
    let mut conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| unavailable())?;
    conn.busy_timeout(std::time::Duration::from_millis(250)).map_err(|_| unavailable())?;
    let tx=conn.transaction().map_err(|_| unavailable())?;
    let meta: String=tx.query_row(
        "SELECT value FROM phase3_schema_meta WHERE key='contract_version'",[],|r|r.get(0)
    ).map_err(|_|unavailable())?;
    if meta != "opensilk.phase3.contract/v1" { return Err(unavailable()); }
    let recent: Option<(String,String,i64,i64,Option<i64>)> = tx.query_row(
        "SELECT r.run_id,r.status,r.requested_concurrency,r.created_at_ms,m.recommendation
         FROM phase2_runs r JOIN phase3_run_meta b ON b.run_id=r.run_id
         LEFT JOIN phase3_run_memory m ON m.run_id=r.run_id
         ORDER BY r.created_at_ms DESC,r.run_id DESC LIMIT 1", [],
        |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))
    ).optional().map_err(|_| unavailable())?;
    let Some((id,status,requested,created,recommended)) = recent else {
        return Ok(empty("no_run"));
    };
    let (leased, pending): (i64,i64)=tx.query_row(
        "SELECT COALESCE(SUM(state='leased'),0),COALESCE(SUM(state='pending'),0)
         FROM phase2_items WHERE run_id=?1", [&id], |r| Ok((r.get(0)?,r.get(1)?))
    ).map_err(|_| unavailable())?;
    let (raw, kept):(i64,i64)=tx.query_row(
        "SELECT (SELECT COUNT(*) FROM phase2_results WHERE run_id=?1),
                (SELECT COUNT(*) FROM phase2_output_rows WHERE run_id=?1)",
        [&id], |r|Ok((r.get(0)?,r.get(1)?))
    ).map_err(|_| unavailable())?;
    // Items are seeded with the same creation timestamp in the frozen run.
    // Measure each item's first claim, not subsequent retries or network leases.
    let waits: Vec<i64>={
      let mut stmt=tx.prepare(
        "SELECT MIN(claimed_at_ms)-?2 FROM phase2_attempts WHERE run_id=?1
         GROUP BY item_id ORDER BY MIN(claimed_at_ms) LIMIT 102"
      ).map_err(|_| unavailable())?;
      let rows=stmt.query_map(params![id,created], |r|r.get::<_,i64>(0))
        .map_err(|_| unavailable())?;
      rows.collect::<Result<Vec<_>,_>>().map_err(|_| unavailable())?
    };
    if waits.len()>101 || waits.iter().any(|v|*v<0) || raw<kept
       || !(1..=16).contains(&requested) { return Err(unavailable()); }
    let percentile=|p:usize| waits.len().checked_mul(p).map(|n|n.div_ceil(100))
      .and_then(|n|n.checked_sub(1)).and_then(|n|waits.get(n)).copied();
    let failures:i64=tx.query_row("SELECT COUNT(*) FROM phase2_failures WHERE run_id=?1",
        [&id], |r|r.get(0)).map_err(|_|unavailable())?;
    let breakdown:Vec<Value>={
      let mut stmt=tx.prepare("SELECT CASE kind WHEN 'http' THEN 'HTTP' WHEN 'timeout' THEN '超时'
        WHEN 'parse' THEN '解析' WHEN 'network' THEN '网络' ELSE '其他' END AS category,COUNT(*)
        FROM phase2_failures WHERE run_id=?1 GROUP BY category ORDER BY COUNT(*) DESC")
        .map_err(|_|unavailable())?;
      let rows=stmt.query_map([&id], |r|Ok(json!({"label":r.get::<_,String>(0)?,"count":r.get::<_,i64>(1)?})))
        .map_err(|_|unavailable())?;
      rows.collect::<Result<Vec<_>,_>>().map_err(|_|unavailable())?
    };
    Ok(json!({"ok":true,"scope":"local_parallel_demo","state":"observed","createdAtMs":created,
      "runStatus":status,"requested":requested,"recommended":recommended,"leased":leased,"pending":pending,
      "p50Ms":percentile(50),"p95Ms":percentile(95),"waitSamples":waits.len(),"rawRows":raw,
      "keptRows":kept,"failures":failures,"breakdown":breakdown}))
}
pub(super) fn parallel_sample() -> Result<Value,String> {
    parallel_demo_sample(&std::env::temp_dir().join("opensilk-local-parallel-demo"))
}

#[cfg(test)]
mod parallel_tests {
    use super::*;
    #[test]
    fn demo_aggregates_only_when_enabled_and_waits_use_first_claim() {
        let root=std::env::temp_dir().join(format!("opensilk-monitor-parallel-{}-{}",std::process::id(),SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir(&root).unwrap();
        assert_eq!(parallel_demo_sample(&root).unwrap()["state"],"disabled");
        let path=root.join("phase4-demo-config.json");
        std::fs::write(&path,r#"{"schema":1,"current":{"enabled":true}}"#).unwrap();
        assert_eq!(parallel_demo_sample(&root).unwrap()["state"],"no_run");
        let c=Connection::open(root.join("phase4-demo-ledger.sqlite")).unwrap();
        c.execute_batch("
          CREATE TABLE phase3_schema_meta(key TEXT,value TEXT);
          INSERT INTO phase3_schema_meta VALUES('contract_version','opensilk.phase3.contract/v1');
          CREATE TABLE phase3_run_meta(run_id TEXT);
          CREATE TABLE phase3_run_memory(run_id TEXT,recommendation INT);
          CREATE TABLE phase2_runs(run_id TEXT,status TEXT,requested_concurrency INT,created_at_ms INT);
          CREATE TABLE phase2_items(run_id TEXT,state TEXT);
          CREATE TABLE phase2_attempts(run_id TEXT,item_id TEXT,claimed_at_ms INT);
          CREATE TABLE phase2_results(run_id TEXT);
          CREATE TABLE phase2_output_rows(run_id TEXT);
          CREATE TABLE phase2_failures(run_id TEXT,kind TEXT);
          INSERT INTO phase3_run_meta VALUES('older'),('new');
          INSERT INTO phase3_run_memory VALUES('new',2);
          INSERT INTO phase2_runs VALUES('older','completed',1,1),('new','running',3,1000);
          INSERT INTO phase2_items VALUES('new','leased'),('new','pending'),('new','committed');
          INSERT INTO phase2_attempts VALUES('new','a',1500),('new','a',9900),('new','b',3500);
          INSERT INTO phase2_results VALUES('new'),('new'),('new'),('older');
          INSERT INTO phase2_output_rows VALUES('new'),('new'),('older');
          INSERT INTO phase2_failures VALUES('new','http'),('new','network'),('older','timeout');
        ").unwrap();
        let v=parallel_demo_sample(&root).unwrap();
        assert_eq!(v["leased"],1);assert_eq!(v["pending"],1);
        assert_eq!(v["requested"],3);assert_eq!(v["recommended"],2);
        assert_eq!(v["p50Ms"],500);assert_eq!(v["p95Ms"],2500);assert_eq!(v["waitSamples"],2);
        assert_eq!(v["rawRows"],3);assert_eq!(v["keptRows"],2);assert_eq!(v["failures"],2);
        assert_eq!(v["breakdown"].as_array().unwrap().len(),2);
        std::fs::write(&path,r#"{"schema":1,"current":{"enabled":false}}"#).unwrap();
        assert_eq!(parallel_demo_sample(&root).unwrap()["state"],"disabled");
        drop(c);
        std::fs::remove_file(path).unwrap();
        std::fs::remove_file(root.join("phase4-demo-ledger.sqlite")).unwrap();
        std::fs::remove_dir(root).unwrap();
    }
}
