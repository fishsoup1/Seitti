//! No writes to the source plugin, DSH profiles or imported files.
use crate::{Result, read_text, workflow};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
fn time_id() -> String {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
        .to_string()
}
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path.parent().ok_or("目标位置无效")?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    tmp.write_all(bytes)
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    tmp.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}
pub struct Library {
    pub base: PathBuf,
}
impl Library {
    pub fn open(root: &Path) -> Result<Self> {
        let base = root.join("workflows");
        fs::create_dir_all(&base).map_err(|e| e.to_string())?;
        Ok(Self { base })
    }
    fn file(&self, id: &str) -> Result<PathBuf> {
        if !(15..=24).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_digit()) {
            return Err("无效的本地工作流 ID".into());
        }
        Ok(self.base.join(format!("{id}.json")))
    }
    pub fn save(&self, ir: &Value, id: &str, rev: &str) -> Result<Value> {
        let plan = workflow::compile(ir)?;
        let key = if id.is_empty() { time_id() } else { id.into() };
        let file = self.file(&key)?;
        let lock = file.with_extension("lock");
        let guard = fs::File::create_new(&lock)
            .map_err(|_| "此工作流正在被其他窗口保存；请稍后再试或另存。")?;
        let result = (|| {
            if !id.is_empty() && (self.read(id)?["rev"].as_str() != Some(rev) || rev.is_empty()) {
                return Err("其他窗口已更新此工作流。请另存副本或重新载入。".into());
            }
            if id.is_empty() && file.exists() {
                return Err("工作流 ID 冲突，请重试。".into());
            }
            let saved = json!({"id":key,"rev":time_id(),"ir":ir,"name":plan.name});
            let data = serde_json::to_vec_pretty(&saved).map_err(|e| e.to_string())?;
            write_atomic(&file, &data)?;
            Ok(saved)
        })();
        drop(guard);
        let _ = fs::remove_file(lock);
        result
    }
    pub fn read(&self, id: &str) -> Result<Value> {
        let file = self.file(id)?;
        let value: Value =
            serde_json::from_str(&read_text(&file, 600 * 1024)?).map_err(|e| e.to_string())?;
        if value["id"].as_str() != Some(id) {
            return Err("工作流 ID 不匹配".into());
        }
        workflow::compile(&value["ir"])?;
        Ok(value)
    }
    pub fn list(&self) -> Result<Vec<Value>> {
        let mut recent = Vec::new();
        for e in fs::read_dir(&self.base)
            .map_err(|e| e.to_string())?
            .flatten()
        {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) != Some("json") {
                continue;
            }
            if let Some(id) = p.file_stem().and_then(|x| x.to_str())
                && let Ok(d) = self.read(id)
            {
                let mut entry = json!({"id":id,"rev":d["rev"],"name":d["name"]});
                if let Some(group) = d["ir"]["taskGroup"].as_str()
                    && !group.trim().is_empty()
                    && group.chars().count() <= 36
                    && !group.chars().any(char::is_control)
                {
                    entry["group"] = json!(group);
                }
                recent.push(entry)
            }
        }
        recent.sort_by(|a, b| b["rev"].as_str().cmp(&a["rev"].as_str()));
        Ok(recent)
    }
}
