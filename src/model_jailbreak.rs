//! Per-model jailbreak overlays. Each model owns exactly one prompt + injection method,
//! keyed by its resolved target so one model's overlay never leaks into another.
use crate::{Result, store::write_atomic};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

const STORE: &str = "model-jailbreaks.json";
const MAX_KEY_CHARS: usize = 300;
const MAX_PROMPT_CHARS: usize = 20_000;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct JailbreakConfig {
    pub enabled: bool,
    pub prompt: String,
    pub method: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DiskStore {
    #[serde(default = "schema_version")]
    schema: u8,
    #[serde(default)]
    configs: BTreeMap<String, JailbreakConfig>,
}

fn schema_version() -> u8 {
    1
}

fn store_path(base: &Path) -> PathBuf {
    base.join(STORE)
}

fn load_store(base: &Path) -> Result<DiskStore> {
    let path = store_path(base);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(DiskStore {
                schema: schema_version(),
                configs: BTreeMap::new(),
            });
        }
        Err(err) => return Err(format!("无法读取模型破甲配置：{err}")),
    };
    serde_json::from_str::<DiskStore>(&raw).map_err(|_| "模型破甲配置文件已损坏，请修复或删除后重试。".into())
}

fn save_store(base: &Path, store: &DiskStore) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(store).map_err(|e| e.to_string())?;
    write_atomic(&store_path(base), &bytes)
}

fn valid_key(value: &str) -> Result<String> {
    let key = value.trim();
    if key.is_empty() || key.chars().count() > MAX_KEY_CHARS || key.chars().any(char::is_control) {
        return Err("模型标识无效。".into());
    }
    Ok(key.to_owned())
}

fn normalize_config(mut config: JailbreakConfig) -> Result<JailbreakConfig> {
    config.method = config.method.trim().to_ascii_lowercase();
    if !matches!(config.method.as_str(), "system" | "user" | "both") {
        return Err("注入方法仅支持 system、user 或 both。".into());
    }
    config.prompt = config.prompt.trim().to_owned();
    if config.prompt.chars().count() > MAX_PROMPT_CHARS {
        return Err(format!("破甲提示词不能超过 {MAX_PROMPT_CHARS} 个字符。"));
    }
    if config.enabled && config.prompt.is_empty() {
        return Err("启用破甲时必须填写提示词。".into());
    }
    Ok(config)
}

pub fn list(base: &Path) -> Result<BTreeMap<String, JailbreakConfig>> {
    Ok(load_store(base)?.configs)
}

pub fn save(base: &Path, model_key: &str, config: JailbreakConfig) -> Result<BTreeMap<String, JailbreakConfig>> {
    let key = valid_key(model_key)?;
    let config = normalize_config(config)?;
    let mut store = load_store(base)?;
    store.configs.insert(key, config);
    save_store(base, &store)?;
    Ok(store.configs)
}

pub fn remove(base: &Path, model_key: &str) -> Result<BTreeMap<String, JailbreakConfig>> {
    let key = valid_key(model_key)?;
    let mut store = load_store(base)?;
    store.configs.remove(&key);
    save_store(base, &store)?;
    Ok(store.configs)
}

/// Attaches only the config owned by each candidate's own `modelKey`.
pub fn attach_to_model_configs(
    base: &Path,
    model_cfg: &mut Value,
    model_chain: &mut [Value],
) -> Result<()> {
    let configs = list(base)?;
    for candidate in model_chain.iter_mut().chain(std::iter::once(model_cfg)) {
        let Some(obj) = candidate.as_object_mut() else { continue };
        let Some(key) = obj
            .get("modelKey")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            obj.remove("jailbreak");
            continue;
        };
        match configs.get(key) {
            Some(cfg) if cfg.enabled && !cfg.prompt.trim().is_empty() => {
                obj.insert(
                    "jailbreak".into(),
                    json!({
                        "enabled": true,
                        "prompt": cfg.prompt,
                        "method": cfg.method,
                    }),
                );
            }
            _ => {
                obj.remove("jailbreak");
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configs_are_isolated_per_model_key() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let a = JailbreakConfig {
            enabled: true,
            prompt: "prompt-a".into(),
            method: "system".into(),
        };
        let b = JailbreakConfig {
            enabled: true,
            prompt: "prompt-b".into(),
            method: "user".into(),
        };
        save(base, "profile:p1::model-a", a.clone()).unwrap();
        save(base, "cli:doubao::model-b", b.clone()).unwrap();

        let all = list(base).unwrap();
        assert_eq!(all.get("profile:p1::model-a"), Some(&a));
        assert_eq!(all.get("cli:doubao::model-b"), Some(&b));
        assert_eq!(all.len(), 2);

        let mut first = json!({"modelKey": "profile:p1::model-a", "model": "model-a"});
        let second = json!({"modelKey": "cli:doubao::model-b", "model": "model-b"});
        let third = json!({"modelKey": "profile:p1::model-c", "model": "model-c"});
        let mut chain = vec![second, third];
        attach_to_model_configs(base, &mut first, &mut chain).unwrap();
        assert_eq!(first["jailbreak"]["prompt"], "prompt-a");
        assert_eq!(first["jailbreak"]["method"], "system");
        assert_eq!(chain[0]["jailbreak"]["prompt"], "prompt-b");
        assert_eq!(chain[0]["jailbreak"]["method"], "user");
        assert!(chain[1].get("jailbreak").is_none());

        remove(base, "profile:p1::model-a").unwrap();
        assert!(!list(base).unwrap().contains_key("profile:p1::model-a"));
        assert!(list(base).unwrap().contains_key("cli:doubao::model-b"));
    }

    #[test]
    fn disabled_config_is_not_attached_and_invalid_method_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let bad = JailbreakConfig {
            enabled: true,
            prompt: "x".into(),
            method: "other".into(),
        };
        assert!(save(base, "profile:p1::model-a", bad).is_err());

        let off = JailbreakConfig {
            enabled: false,
            prompt: "kept-for-later".into(),
            method: "both".into(),
        };
        save(base, "profile:p1::model-a", off).unwrap();
        let mut cfg = json!({"modelKey": "profile:p1::model-a"});
        let mut chain = Vec::new();
        attach_to_model_configs(base, &mut cfg, &mut chain).unwrap();
        assert!(cfg.get("jailbreak").is_none());
    }
}