//! Unified local secret vault for OpenSilk (`docs/PRD.md` §5.3 & §6).
//!
//! Stores sensitive credentials (proxy auth, SMTP passwords, API keys) in Windows
//! Credential Manager (`keyring`) when compiled with `model-client` on Windows.
//! Never persists plaintext secrets into `opensilk.sqlite` or workspace JSON.

use crate::Result;
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
};

static MEMORY_VAULT: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

fn mem_vault() -> &'static Mutex<HashMap<String, String>> {
    MEMORY_VAULT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn use_memory_vault() -> bool {
    cfg!(test)
        || std::env::var_os("OPENSILK_TEST_VAULT").is_some()
        || cfg!(not(all(windows, feature = "model-client")))
}

fn valid_secret_ref(secret_ref: &str) -> Result<&str> {
    let trimmed = secret_ref.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err("凭据引用标识无效".into());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'/'))
    {
        return Err("凭据引用包含非法字符".into());
    }
    Ok(trimmed)
}

#[cfg(all(windows, feature = "model-client"))]
fn os_entry(secret_ref: &str) -> Result<keyring::Entry> {
    keyring::Entry::new_with_target(
        &format!("local.opensilk.workbench/secrets/v1/{secret_ref}"),
        "OpenSilk Credential",
        "local.opensilk.workbench",
    )
    .map_err(|_| "Windows 凭据管理器不可用".into())
}

pub fn set_secret(secret_ref: &str, secret: &str) -> Result<()> {
    let key = valid_secret_ref(secret_ref)?;
    if secret.is_empty() {
        return delete_secret(key);
    }
    if use_memory_vault() {
        mem_vault()
            .lock()
            .map_err(|_| "内存凭据库锁不可用".to_string())?
            .insert(key.to_owned(), secret.to_owned());
        return Ok(());
    }
    #[cfg(all(windows, feature = "model-client"))]
    {
        os_entry(key)?
            .set_password(secret)
            .map_err(|_| "写入 Windows 凭据管理器失败".into())
    }
    #[cfg(not(all(windows, feature = "model-client")))]
    {
        Ok(())
    }
}

pub fn get_secret(secret_ref: &str) -> Result<Option<String>> {
    let key = valid_secret_ref(secret_ref)?;
    if use_memory_vault() {
        if let Some(v) = mem_vault()
            .lock()
            .map_err(|_| "内存凭据库锁不可用".to_string())?
            .get(key)
            .cloned()
        {
            return Ok(Some(v));
        }
        let env_key = format!(
            "OPENSILK_SECRET_{}",
            key.to_ascii_uppercase()
                .replace(['-', '.', '/'], "_")
        );
        return Ok(std::env::var(env_key).ok().filter(|s| !s.is_empty()));
    }
    #[cfg(all(windows, feature = "model-client"))]
    {
        match os_entry(key)?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("读取 Windows 凭据管理器失败".into()),
        }
    }
    #[cfg(not(all(windows, feature = "model-client")))]
    {
        Ok(None)
    }
}

pub fn delete_secret(secret_ref: &str) -> Result<()> {
    let key = valid_secret_ref(secret_ref)?;
    if use_memory_vault() {
        mem_vault()
            .lock()
            .map_err(|_| "内存凭据库锁不可用".to_string())?
            .remove(key);
        return Ok(());
    }
    #[cfg(all(windows, feature = "model-client"))]
    {
        match os_entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("删除 Windows 凭据管理器凭据失败".into()),
        }
    }
    #[cfg(not(all(windows, feature = "model-client")))]
    {
        Ok(())
    }
}

/// Redacts `scheme://user:pass@host` credentials from any URL string.
pub fn redact_url_credentials(raw: &str) -> String {
    let Ok(mut parsed) = url::Url::parse(raw) else {
        return crate::live_runner::sanitize_log_text(raw);
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        let _ = parsed.set_username("***");
        let _ = parsed.set_password(Some("***"));
    }
    let out = parsed.to_string();
    crate::live_runner::sanitize_log_text(&out)
}
