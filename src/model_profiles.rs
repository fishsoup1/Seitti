//! App-owned model profiles. Metadata stays in this workspace; API keys
//! only live in the OS credential vault and never cross IPC on reads.
use crate::{Result, store::write_atomic};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{File, OpenOptions},
    io::Read,
    path::{Path, PathBuf},
};
use url::{Host, Url};
use zeroize::Zeroize;

const REGISTRY: &str = "model-connections.json";
const LOCK: &str = "model-connections.lock";
const MAX_BYTES: usize = 96 * 1024;
const MAX_PROFILES: usize = 16;
const STORED: &str = "本地模型连接配置无法读取，请检查工作区。";
const CHANGED: &str = "模型连接已变化，请刷新并重新选择。";
const VAULT: &str = "Windows 凭据管理器不可用，未将密钥写入配置文件。";

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    Openai,
    Anthropic,
    Gemini,
    Ollama,
}
impl Protocol {
    pub fn label(self) -> &'static str {
        match self {
            Self::Openai => "OpenAI 兼容",
            Self::Anthropic => "Anthropic Messages",
            Self::Gemini => "Gemini generateContent",
            Self::Ollama => "Ollama 原生",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Selection {
    pub profile_id: String,
    pub model: String,
}
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Connection {
    pub id: String,
    pub label: String,
    pub protocol: Protocol,
    pub endpoint: String,
    pub models: Vec<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Saved {
    connection: Connection,
    key_slot: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Registry {
    schema: u8,
    revision: String,
    entries: Vec<Saved>,
    preferred: Option<Selection>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    fallbacks: Vec<Selection>,
}
impl Default for Registry {
    fn default() -> Self {
        Self {
            schema: 1,
            revision: String::new(),
            entries: Vec::new(),
            preferred: None,
            fallbacks: Vec::new(),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileView {
    #[serde(flatten)]
    connection: Connection,
    key_saved: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    revision: String,
    profiles: Vec<ProfileView>,
    preferred: Option<Selection>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fallbacks: Vec<Selection>,
    warning: Option<&'static str>,
}
#[derive(Deserialize)]
#[serde(transparent)]
pub struct Secret(String);
impl Drop for Secret {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Change {
    revision: String,
    profile_id: Option<String>,
    label: String,
    protocol: Protocol,
    endpoint: String,
    models: Vec<String>,
    key: Option<Secret>,
}

pub(crate) trait Vault {
    fn add(&self, id: &str, secret: &str) -> Result<()>;
    fn read(&self, id: &str) -> Result<Secret>;
    fn remove(&self, id: &str) -> Result<()>;
}
pub struct SystemVault;
#[cfg(windows)]
impl SystemVault {
    fn entry(id: &str) -> Result<keyring::Entry> {
        keyring::Entry::new_with_target(
            &format!("local.ccscrapy.workbench/models/v1/{id}"),
            "CC Scrapy model connection",
            "local.ccscrapy.workbench",
        )
        .map_err(|_| VAULT.into())
    }
}
impl Vault for SystemVault {
    #[cfg(windows)]
    fn add(&self, id: &str, secret: &str) -> Result<()> {
        Self::entry(id)?
            .set_password(secret)
            .map_err(|_| VAULT.into())
    }
    #[cfg(windows)]
    fn read(&self, id: &str) -> Result<Secret> {
        Self::entry(id)?
            .get_password()
            .map(Secret)
            .map_err(|err| match err {
                keyring::Error::NoEntry => "模型密钥不存在，请在连接设置里重新录入。".into(),
                _ => VAULT.into(),
            })
    }
    #[cfg(windows)]
    fn remove(&self, id: &str) -> Result<()> {
        match Self::entry(id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(VAULT.into()),
        }
    }

    #[cfg(not(windows))]
    fn add(&self, _: &str, _: &str) -> Result<()> {
        Err(VAULT.into())
    }
    #[cfg(not(windows))]
    fn read(&self, _: &str) -> Result<Secret> {
        Err(VAULT.into())
    }
    #[cfg(not(windows))]
    fn remove(&self, _: &str) -> Result<()> {
        Err(VAULT.into())
    }
}

fn token_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}
// Bind the vault target to both its owner and its exact configured destination.
// Editing or copying the workspace JSON cannot reattach an existing credential
// to another provider or base address.
fn key_target(connection: &Connection, slot: &str) -> String {
    let digest = Sha256::digest(connection.endpoint.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    format!(
        "{}/{:?}/{digest}/{slot}",
        connection.id, connection.protocol
    )
}
fn valid_id(s: &str) -> bool {
    s.len() == 32
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn label(value: &str) -> Result<String> {
    let value = value.trim();
    if !(1..=40).contains(&value.chars().count())
        || value.chars().any(|c| {
            !(c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.' | '(' | ')' | '（' | '）'))
        })
    {
        return Err("填写 1–40 个字符的连接名称。".into());
    }
    Ok(value.into())
}
fn models(kind: Protocol, names: &[String]) -> Result<Vec<String>> {
    if !(1..=16).contains(&names.len()) {
        return Err("每条连接填写 1–16 个模型 ID。".into());
    }
    let result = names
        .iter()
        .map(|s| s.trim())
        .map(|s| {
            if kind == Protocol::Gemini {
                s.strip_prefix("models/").unwrap_or(s)
            } else {
                s
            }
        })
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let mut seen = HashSet::new();
    if result.iter().any(|s| {
        s.is_empty()
            || s.len() > 150
            || s.contains("::")
            || !s.bytes().all(|b| {
                b.is_ascii_alphanumeric()
                    || (if kind == Protocol::Gemini {
                        b"-._".as_slice()
                    } else {
                        b"-._/:+".as_slice()
                    })
                    .contains(&b)
            })
            || !s.split('/').all(|p| !matches!(p, "" | "." | ".."))
            || !seen.insert(s)
    }) {
        return Err("模型 ID 无效或重复。请填写服务商所提供的准确模型 ID。".into());
    }
    Ok(result)
}
fn local(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(addr)) => addr == std::net::Ipv4Addr::LOCALHOST,
        Some(Host::Ipv6(addr)) => addr.is_loopback(),
        _ => false,
    }
}
fn endpoint(kind: Protocol, input: &str) -> Result<String> {
    const BAD_URL: &str = "填写不含账号、令牌、查询参数的服务基础 URL，不要填写具体请求路径。";
    let s = input.trim();
    if s.len() > 240
        || s.bytes()
            .any(|b| b.is_ascii_control() || b"%?#@\\".contains(&b))
    {
        return Err(BAD_URL.into());
    }
    let mut url = Url::parse(s).map_err(|_| BAD_URL)?;
    if url.host().is_none()
        || url.password().is_some()
        || !url.username().is_empty()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url
            .path()
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/-._".contains(&b))
        || url.path().contains("//")
    {
        return Err(BAD_URL.into());
    }
    let path = url.path().trim_end_matches('/');
    if [
        "/chat/completions",
        "/messages",
        "/models",
        "/api/chat",
        "/responses",
    ]
    .iter()
    .any(|suffix| path.ends_with(suffix))
    {
        return Err(BAD_URL.into());
    }
    match kind {
        Protocol::Ollama
            if !local(&url) || !path.is_empty() || !matches!(url.scheme(), "http" | "https") =>
        {
            return Err("Ollama 只接受本机回环根地址，例如 http://127.0.0.1:11434/。".into());
        }
        Protocol::Ollama => (),
        Protocol::Openai if url.scheme() == "http" && local(&url) => (),
        _ if url.scheme() != "https" => {
            return Err(
                "模型服务须使用 HTTPS；只有本机 OpenAI 兼容和 Ollama 可用回环 HTTP。".into(),
            );
        }
        _ => (),
    }
    if !url.path().ends_with('/') {
        url.set_path(&format!("{}/", url.path()));
    }
    Ok(url.into())
}
fn requires_key(conn: &Connection) -> bool {
    // genai's OpenAI Chat adapter requires an explicit key even when the
    // approved compatible endpoint is a local server.
    conn.protocol != Protocol::Ollama
}
fn valid_key(s: &str) -> bool {
    (1..=2048).contains(&s.len()) && s.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

pub(crate) struct Store<'a, V> {
    base: &'a Path,
    vault: V,
}
impl<'a, V: Vault> Store<'a, V> {
    pub fn new(base: &'a Path, vault: V) -> Self {
        Self { base, vault }
    }

    fn guard(&self) -> Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.base.join(LOCK))
            .map_err(|_| "本地模型配置锁不可用。")?;
        file.try_lock()
            .map_err(|_| "另一个窗口正在修改模型连接，请重试。")?;
        Ok(file)
    }
    fn registry(&self) -> Result<Registry> {
        let file = match File::open(self.base.join(REGISTRY)) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Registry::default()),
            _ => return Err(STORED.into()),
        };
        let metadata = file.metadata().map_err(|_| STORED)?;
        if !metadata.is_file() || metadata.len() > MAX_BYTES as u64 {
            return Err(STORED.into());
        }
        let mut raw = Vec::new();
        file.take((MAX_BYTES + 1) as u64)
            .read_to_end(&mut raw)
            .map_err(|_| STORED)?;
        if raw.len() > MAX_BYTES {
            return Err(STORED.into());
        }
        let reg: Registry = serde_json::from_slice(&raw).map_err(|_| STORED)?;
        let mut ids = HashSet::new();
        let mut slots = HashSet::new();
        if reg.schema != 1
            || !valid_id(&reg.revision)
            || reg.entries.len() > MAX_PROFILES
            || reg.entries.iter().any(|p| {
                let c = &p.connection;
                !valid_id(&c.id)
                    || !ids.insert(&c.id)
                    || label(&c.label).as_ref() != Ok(&c.label)
                    || endpoint(c.protocol, &c.endpoint).as_ref() != Ok(&c.endpoint)
                    || models(c.protocol, &c.models).as_ref() != Ok(&c.models)
                    || p.key_slot.as_ref().is_some_and(|k| {
                        !valid_id(k) || !slots.insert(k) || c.protocol == Protocol::Ollama
                    })
                    || (requires_key(c) && p.key_slot.is_none())
            })
        {
            return Err(STORED.into());
        }
        if let Some(selected) = &reg.preferred {
            Self::lookup(&reg, selected).map_err(|_| STORED)?;
        }
        Ok(reg)
    }
    fn write(&self, reg: &mut Registry) -> Result<()> {
        reg.revision = token_id();
        let bytes = serde_json::to_vec_pretty(reg).map_err(|_| STORED)?;
        write_atomic(&self.base.join(REGISTRY), &bytes).map_err(|_| "无法保存本地模型连接。".into())
    }
    fn view(reg: Registry, warning: Option<&'static str>) -> Snapshot {
        Snapshot {
            revision: reg.revision,
            preferred: reg.preferred,
            fallbacks: reg.fallbacks,
            warning,
            profiles: reg
                .entries
                .into_iter()
                .map(|p| ProfileView {
                    connection: p.connection,
                    key_saved: p.key_slot.is_some(),
                })
                .collect(),
        }
    }
    fn verify(reg: &Registry, revision: &str) -> Result<()> {
        if reg.revision != revision {
            return Err(CHANGED.into());
        }
        Ok(())
    }
    fn lookup<'r>(reg: &'r Registry, target: &Selection) -> Result<&'r Saved> {
        reg.entries
            .iter()
            .find(|p| {
                p.connection.id == target.profile_id && p.connection.models.contains(&target.model)
            })
            .ok_or_else(|| CHANGED.into())
    }
    pub fn list(&self) -> Result<Snapshot> {
        Ok(Self::view(self.registry()?, None))
    }
    pub fn save(&self, change: Change) -> Result<Snapshot> {
        let _lock = self.guard()?;
        let mut reg = self.registry()?;
        Self::verify(&reg, &change.revision)?;
        let index = change
            .profile_id
            .as_ref()
            .map(|id| {
                reg.entries
                    .iter()
                    .position(|p| p.connection.id == *id)
                    .ok_or(CHANGED)
            })
            .transpose()?;
        if index.is_none() && reg.entries.len() >= MAX_PROFILES {
            return Err("最多保存 16 条模型连接。".into());
        }
        let old = index.map(|i| &reg.entries[i]);
        let p = Connection {
            id: change.profile_id.clone().unwrap_or_else(token_id),
            label: label(&change.label)?,
            protocol: change.protocol,
            endpoint: endpoint(change.protocol, &change.endpoint)?,
            models: models(change.protocol, &change.models)?,
        };
        if let Some(old) = old
            && (old.connection.endpoint != p.endpoint || old.connection.protocol != p.protocol)
        {
            return Err("地址与协议不可直接改动。请新建连接，不会沿用原密钥。".into());
        }
        let old_slot = old.and_then(|v| v.key_slot.clone());
        if change.key.is_some() && p.protocol == Protocol::Ollama {
            return Err("本机 Ollama 不需要 API Key。".into());
        }
        if requires_key(&p) && change.key.is_none() && old_slot.is_none() {
            return Err("请填写此连接专用 API Key。".into());
        }
        let replacement = if let Some(key) = change.key.as_ref() {
            let key = key.0.trim();
            if !valid_key(key)
                || p.label.contains(key)
                || p.endpoint.contains(key)
                || p.models.iter().any(|m| m.contains(key))
            {
                return Err("API Key 为空、格式无效，或被误填进其他字段。".into());
            }
            let slot = token_id();
            self.vault.add(&key_target(&p, &slot), key)?;
            Some(slot)
        } else {
            None
        };
        let entry = Saved {
            connection: p.clone(),
            key_slot: replacement.clone().or_else(|| old_slot.clone()),
        };
        if let Some(i) = index {
            reg.entries[i] = entry
        } else {
            reg.entries.push(entry)
        }
        if reg
            .preferred
            .as_ref()
            .is_some_and(|s| Self::lookup(&reg, s).is_err())
        {
            reg.preferred = None
        }
        if let Err(err) = self.write(&mut reg) {
            if let Some(slot) = replacement.as_ref() {
                let _ = self.vault.remove(&key_target(&p, slot));
            }
            return Err(err);
        }
        let warning = if replacement.is_some()
            && old_slot.is_some_and(|s| self.vault.remove(&key_target(&p, &s)).is_err())
        {
            Some("新密钥已保存；旧的本应用凭据未能自动清理。")
        } else {
            None
        };
        Ok(Self::view(reg, warning))
    }
    pub fn remove(&self, revision: &str, profile_id: &str) -> Result<Snapshot> {
        let _lock = self.guard()?;
        let mut reg = self.registry()?;
        Self::verify(&reg, revision)?;
        let index = reg
            .entries
            .iter()
            .position(|p| p.connection.id == profile_id)
            .ok_or(CHANGED)?;
        // Fail closed on vault errors. If disk save fails, the missing credential
        // is reported on use and can be re-entered without changing the endpoint.
        if let Some(slot) = reg.entries[index].key_slot.as_ref() {
            self.vault
                .remove(&key_target(&reg.entries[index].connection, slot))?;
        }
        reg.entries.remove(index);
        if reg
            .preferred
            .as_ref()
            .is_some_and(|s| s.profile_id == profile_id)
        {
            reg.preferred = None
        }
        reg.fallbacks.retain(|s| s.profile_id != profile_id);
        self.write(&mut reg)?;
        Ok(Self::view(reg, None))
    }
    pub fn prefer(&self, revision: &str, target: Option<Selection>) -> Result<Snapshot> {
        let _lock = self.guard()?;
        let mut reg = self.registry()?;
        Self::verify(&reg, revision)?;
        if let Some(s) = target.as_ref() {
            Self::lookup(&reg, s)?;
        }
        reg.preferred = target;
        self.write(&mut reg)?;
        Ok(Self::view(reg, None))
    }
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn plan(&self, revision: &str, target: &Selection) -> Result<Connection> {
        let reg = self.registry()?;
        Self::verify(&reg, revision)?;
        Ok(Self::lookup(&reg, target)?.connection.clone())
    }
    pub fn set_fallbacks(&self, revision: &str, chain: Vec<Selection>) -> Result<Snapshot> {
        if chain.len() > 4 {
            return Err("备用故障转移链最多支持 4 个候选模型。".into());
        }
        let _lock = self.guard()?;
        let mut reg = self.registry()?;
        Self::verify(&reg, revision)?;
        let mut seen = HashSet::new();
        let mut deduped = Vec::new();
        for s in chain {
            Self::lookup(&reg, &s)?;
            if seen.insert((s.profile_id.clone(), s.model.clone())) {
                deduped.push(s);
            }
        }
        reg.fallbacks = deduped;
        self.write(&mut reg)?;
        Ok(Self::view(reg, None))
    }
    pub fn plan_with_fallbacks(
        &self,
        revision: &str,
        primary: &Selection,
    ) -> Result<Vec<(Selection, Connection)>> {
        let reg = self.registry()?;
        Self::verify(&reg, revision)?;
        let mut out = vec![(primary.clone(), Self::lookup(&reg, primary)?.connection.clone())];
        for fb in &reg.fallbacks {
            if fb != primary
                && let Ok(saved) = Self::lookup(&reg, fb)
            {
                out.push((fb.clone(), saved.connection.clone()));
            }
        }
        Ok(out)
    }
    pub fn authorized_key(
        &self,
        revision: &str,
        target: &Selection,
        reviewed: &Connection,
    ) -> Result<Option<Secret>> {
        let _lock = self.guard()?;
        let reg = self.registry()?;
        Self::verify(&reg, revision)?;
        let p = Self::lookup(&reg, target)?;
        if p.connection != *reviewed {
            return Err(CHANGED.into());
        }
        let key = p
            .key_slot
            .as_ref()
            .map(|slot| self.vault.read(&key_target(reviewed, slot)))
            .transpose()?;
        if key.as_ref().is_some_and(|k| !valid_key(&k.0)) {
            return Err("凭据格式无效，请重新录入。".into());
        }
        Ok(key)
    }
}

pub fn list(base: PathBuf) -> Result<Snapshot> {
    Store::new(&base, SystemVault).list()
}
pub fn save(base: PathBuf, change: Change) -> Result<Snapshot> {
    Store::new(&base, SystemVault).save(change)
}
pub fn remove(base: PathBuf, revision: String, id: String) -> Result<Snapshot> {
    Store::new(&base, SystemVault).remove(&revision, &id)
}
pub fn prefer(base: PathBuf, revision: String, target: Option<Selection>) -> Result<Snapshot> {
    Store::new(&base, SystemVault).prefer(&revision, target)
}
pub fn set_fallbacks(base: PathBuf, revision: String, chain: Vec<Selection>) -> Result<Snapshot> {
    Store::new(&base, SystemVault).set_fallbacks(&revision, chain)
}
pub fn probe_target(base: &Path, profile_id: &str) -> Result<(Connection, Option<Secret>)> {
    let store = Store::new(base, SystemVault);
    let reg = store.registry()?;
    let saved = reg
        .entries
        .iter()
        .find(|p| p.connection.id == profile_id)
        .ok_or_else(|| CHANGED.to_string())?;
    let key = saved
        .key_slot
        .as_ref()
        .map(|slot| store.vault.read(&key_target(&saved.connection, slot)))
        .transpose()?;
    if key.as_ref().is_some_and(|k| !valid_key(&k.0)) {
        return Err("凭据格式无效，请重新录入。".into());
    }
    Ok((saved.connection.clone(), key))
}
pub fn upsert_openrouter_key(base: &Path, mut key: String) -> Result<String> {
    const OR_ENDPOINT: &str = "https://openrouter.ai/api/v1/";
    let store = Store::new(base, SystemVault);
    let existing = store.registry()?;
    let matched = existing
        .entries
        .iter()
        .find(|e| e.connection.protocol == Protocol::Openai && e.connection.endpoint == OR_ENDPOINT);
    let before_ids: HashSet<String> = existing.entries.iter().map(|e| e.connection.id.clone()).collect();
    let change = if let Some(entry) = matched {
        Change {
            revision: existing.revision.clone(),
            profile_id: Some(entry.connection.id.clone()),
            label: entry.connection.label.clone(),
            protocol: Protocol::Openai,
            endpoint: OR_ENDPOINT.to_owned(),
            models: entry.connection.models.clone(),
            key: Some(Secret(std::mem::take(&mut key))),
        }
    } else {
        Change {
            revision: existing.revision.clone(),
            profile_id: None,
            label: "OpenRouter".to_owned(),
            protocol: Protocol::Openai,
            endpoint: OR_ENDPOINT.to_owned(),
            models: vec![
                "openai/gpt-4o".to_owned(),
                "anthropic/claude-sonnet-4".to_owned(),
            ],
            key: Some(Secret(std::mem::take(&mut key))),
        }
    };
    let snap = store.save(change)?;
    let target_id = matched
        .map(|e| e.connection.id.clone())
        .or_else(|| {
            snap.profiles
                .iter()
                .find(|p| !before_ids.contains(&p.connection.id))
                .map(|p| p.connection.id.clone())
        })
        .or_else(|| snap.profiles.last().map(|p| p.connection.id.clone()))
        .ok_or_else(|| "无法定位已保存的 OpenRouter 连接。".to_string())?;
    Ok(target_id)
}
pub fn resolve_preferred_for_agent(base: &Path) -> Result<serde_json::Value> {
    let store = Store::new(base, SystemVault);
    let reg = store.registry()?;
    let sel = reg
        .preferred
        .clone()
        .or_else(|| {
            reg.entries.first().and_then(|e| {
                e.connection.models.first().map(|m| Selection {
                    profile_id: e.connection.id.clone(),
                    model: m.clone(),
                })
            })
        })
        .ok_or_else(|| "未配置默认模型连接".to_string())?;
    let saved = Store::<SystemVault>::lookup(&reg, &sel)?;
    let key = store.authorized_key(&reg.revision, &sel, &saved.connection)?;
    let proto = match saved.connection.protocol {
        Protocol::Openai => "openai",
        Protocol::Anthropic => "anthropic",
        Protocol::Gemini => "gemini",
        Protocol::Ollama => "ollama",
    };
    Ok(serde_json::json!({
        "profileId": sel.profile_id,
        "modelKey": format!("profile:{}::{}", sel.profile_id, sel.model),
        "protocol": proto,
        "endpoint": saved.connection.endpoint,
        "model": sel.model,
        "apiKey": key.as_ref().map(|k| k.expose()).unwrap_or(""),
    }))
}
pub fn resolve_failover_chain_for_agent(base: &Path) -> Result<Vec<serde_json::Value>> {
    let store = Store::new(base, SystemVault);
    let reg = store.registry()?;
    let mut ordered: Vec<Selection> = Vec::new();
    if let Some(p) = &reg.preferred {
        ordered.push(p.clone());
    }
    for fb in &reg.fallbacks {
        if !ordered.contains(fb) {
            ordered.push(fb.clone());
        }
    }
    for entry in &reg.entries {
        if let Some(m) = entry.connection.models.first() {
            let sel = Selection {
                profile_id: entry.connection.id.clone(),
                model: m.clone(),
            };
            if !ordered.contains(&sel) {
                ordered.push(sel);
            }
        }
    }
    let mut chain = Vec::new();
    for sel in ordered {
        if let Ok(saved) = Store::<SystemVault>::lookup(&reg, &sel) {
            let key = store.authorized_key(&reg.revision, &sel, &saved.connection).ok().flatten();
            let proto = match saved.connection.protocol {
                Protocol::Openai => "openai",
                Protocol::Anthropic => "anthropic",
                Protocol::Gemini => "gemini",
                Protocol::Ollama => "ollama",
            };
            chain.push(serde_json::json!({
                "profileId": sel.profile_id,
                "modelKey": format!("profile:{}::{}", sel.profile_id, sel.model),
                "protocol": proto,
                "endpoint": saved.connection.endpoint,
                "model": sel.model,
                "apiKey": key.as_ref().map(|k| k.expose()).unwrap_or(""),
            }));
        }
    }
    if chain.is_empty() {
        return Err("未配置可用模型连接".into());
    }
    Ok(chain)
}
impl Secret {
    pub(crate) fn expose(&self) -> &str {
        &self.0
    }
}

#[cfg(test)]
#[path = "model_profiles_tests.rs"]
mod tests;
