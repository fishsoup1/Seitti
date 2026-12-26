use std::path::{Component, Path};

use serde::{Deserialize, Serialize};

pub const RUNTIME_LAUNCH_SCHEMA_VERSION: u32 = 1;

/// Trusted R3 launch description passed from the local backend to the Phase 3
/// worker inside the hello message. It carries only the R1-validated executable,
/// window mode and app-owned per-run profile directory; no shell args or
/// connection endpoints are accepted here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeLaunchSpec {
    pub schema_version: u32,
    pub snapshot_id: String,
    pub environment_id: String,
    pub environment_name: String,
    #[serde(default = "default_launch_mode")]
    pub mode: String,
    pub browser_kind: String,
    pub executable: String,
    pub window_mode: String,
    pub profile_dir: String,
    #[serde(default)]
    pub cdp_endpoint: Option<String>,
}

fn default_launch_mode() -> String {
    "standard".to_string()
}

fn loopback_cdp_endpoint(value: &str) -> Option<u16> {
    let rest = value
        .strip_prefix("http://")
        .or_else(|| value.strip_prefix("https://"))?;
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    if authority.contains('/') || authority.contains('@') || authority.contains('?') || authority.contains('#') {
        return None;
    }
    let (host, port_raw) = authority.rsplit_once(':')?;
    if !matches!(host, "127.0.0.1" | "localhost") {
        return None;
    }
    let port: u16 = port_raw.parse().ok()?;
    (port > 0).then_some(port)
}

fn printable(value: &str, field: &str, limit: usize) -> Result<(), String> {
    if value.is_empty() || value.chars().count() > limit {
        return Err(format!("{field} must be 1..={limit} characters"));
    }
    if value.trim() != value || value.chars().any(char::is_control) {
        return Err(format!("{field} must not contain control characters or outer spaces"));
    }
    Ok(())
}

fn absolute_without_parent(value: &str, field: &str) -> Result<(), String> {
    printable(value, field, 1024)?;
    let path = Path::new(value);
    if !path.is_absolute() {
        return Err(format!("{field} must be an absolute path"));
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(format!("{field} must not contain parent traversal components"));
    }
    Ok(())
}

impl RuntimeLaunchSpec {
    pub fn validate(&self) -> Result<(), String> {
        if self.schema_version != RUNTIME_LAUNCH_SCHEMA_VERSION {
            return Err("unsupported runtime launch schema_version".to_string());
        }
        printable(&self.snapshot_id, "snapshot_id", 128)?;
        printable(&self.environment_id, "environment_id", 128)?;
        printable(&self.environment_name, "environment_name", 128)?;
        if !matches!(self.window_mode.as_str(), "headless" | "visible") {
            return Err(format!("unsupported window_mode: {}", self.window_mode));
        }
        match self.mode.as_str() {
            "standard" | "firefox" | "fingerprint" => {
                if self.cdp_endpoint.is_some() {
                    return Err("cdp_endpoint is only allowed in attach mode".to_string());
                }
                let expected_executable = match self.mode.as_str() {
                    "fingerprint" => {
                        if self.browser_kind != "firefox" {
                            return Err("fingerprint mode requires browser_kind=firefox".to_string());
                        }
                        "camoucat.exe"
                    }
                    "firefox" => {
                        if self.browser_kind != "firefox" {
                            return Err("firefox mode requires browser_kind=firefox".to_string());
                        }
                        "firefox.exe"
                    }
                    _ => match self.browser_kind.as_str() {
                        "chrome" => "chrome.exe",
                        "edge" => "msedge.exe",
                        other => return Err(format!("unsupported browser_kind: {other}")),
                    },
                };
                absolute_without_parent(&self.executable, "executable")?;
                let executable_name = Path::new(&self.executable)
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or_default();
                if executable_name.to_ascii_lowercase() != expected_executable {
                    return Err(format!(
                        "executable basename must match runtime mode ({expected_executable})"
                    ));
                }
                absolute_without_parent(&self.profile_dir, "profile_dir")?;
                let profile_name = Path::new(&self.profile_dir)
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or_default();
                let expected_prefix = if self.mode == "fingerprint" { "fp-" } else { "run-" };
                if !profile_name.starts_with(expected_prefix) {
                    return Err(format!(
                        "profile_dir must be an app-owned {expected_prefix}* directory"
                    ));
                }
            }
            "attach" => {
                if !matches!(self.browser_kind.as_str(), "chrome" | "edge") {
                    return Err("attach mode requires browser_kind=chrome or edge".to_string());
                }
                if !self.profile_dir.is_empty() {
                    return Err("attach mode must not carry a profile_dir".to_string());
                }
                if loopback_cdp_endpoint(&self.executable).is_none() {
                    return Err("attach executable must be a loopback CDP endpoint".to_string());
                }
                let endpoint = self
                    .cdp_endpoint
                    .as_deref()
                    .ok_or_else(|| "attach mode requires cdp_endpoint".to_string())?;
                if loopback_cdp_endpoint(endpoint).is_none() {
                    return Err("attach cdp_endpoint must be a loopback HTTP endpoint".to_string());
                }
            }
            other => return Err(format!("unsupported runtime mode: {other}")),
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid() -> RuntimeLaunchSpec {
        RuntimeLaunchSpec {
            schema_version: 1,
            snapshot_id: "snap-1".to_string(),
            environment_id: "env-1".to_string(),
            environment_name: "本机 Chrome".to_string(),
            mode: "standard".to_string(),
            browser_kind: "chrome".to_string(),
            executable: r"C:\Program Files\Google\Chrome\Application\chrome.exe".to_string(),
            window_mode: "headless".to_string(),
            profile_dir: r"C:\Users\tester\AppData\Roaming\local.opensilk.workbench\runtime-environments\profiles\run-abc".to_string(),
            cdp_endpoint: None,
        }
    }

    #[test]
    fn accepts_valid_spec_and_rejects_wrong_basename_or_relative_paths() {
        assert!(valid().validate().is_ok());

        let mut wrong_kind = valid();
        wrong_kind.browser_kind = "edge".to_string();
        assert!(wrong_kind.validate().is_err());

        let mut firefox = valid();
        firefox.mode = "firefox".to_string();
        firefox.browser_kind = "firefox".to_string();
        firefox.executable = r"C:\Users\tester\AppData\Local\ms-playwright\firefox-1538\firefox\firefox.exe".to_string();
        assert!(firefox.validate().is_ok());

        let mut camoucat = valid();
        camoucat.mode = "fingerprint".to_string();
        camoucat.browser_kind = "firefox".to_string();
        camoucat.executable = r"C:\Users\tester\AppData\Local\OpenSilk\runtime-environments\engines\camoucat\159.0-beta.48\camoucat.exe".to_string();
        camoucat.profile_dir = r"C:\Users\tester\AppData\Roaming\local.opensilk.workbench\runtime-environments\profiles\fp-abc".to_string();
        assert!(camoucat.validate().is_ok());

        let mut camoucat_wrong_profile = camoucat.clone();
        camoucat_wrong_profile.profile_dir = r"C:\Users\tester\AppData\Roaming\local.opensilk.workbench\runtime-environments\profiles\run-abc".to_string();
        assert!(camoucat_wrong_profile.validate().is_err());

        let mut browser_profile = firefox.clone();
        browser_profile.profile_dir = r"C:\Users\tester\AppData\Roaming\local.opensilk.workbench\runtime-environments\profiles\fp-abc".to_string();
        assert!(browser_profile.validate().is_err());

        let mut relative = valid();
        relative.executable = r"chrome.exe".to_string();
        assert!(relative.validate().is_err());

        let mut parent = valid();
        parent.profile_dir = r"C:\tmp\profiles\run-x\..\run-y".to_string();
        assert!(parent.validate().is_err());

        let mut bad_profile = valid();
        bad_profile.profile_dir = r"C:\tmp\profiles\Default".to_string();
        assert!(bad_profile.validate().is_err());
    }

    #[test]
    fn serde_rejects_unknown_shell_or_endpoint_fields() {
        let value = serde_json::json!({
            "schema_version": 1,
            "snapshot_id": "s",
            "environment_id": "e",
            "environment_name": "n",
            "browser_kind": "chrome",
            "executable": "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            "window_mode": "headless",
            "profile_dir": "C:\\tmp\\profiles\\run-a",
            "shell_args": ["--no-sandbox"]
        });
        let parsed: Result<RuntimeLaunchSpec, _> = serde_json::from_value(value);
        assert!(parsed.is_err());
    }
}