//! Narrow trusted-caller predicate mirroring the R2 Settings origin guard.
//!
//! Tauri commands can receive `Webview`/`AppHandle`; the pure predicate here is
//! unit-testable with fixed harmless values and rejects foreign webviews or
//! external origins before any browser launch or database mutation.

/// Mirrors `runtime_environments_commands::ensure_main_origin`:
/// only the primary local webview document (`main`, local Tauri origin, no
/// explicit port, root or `/index.html`) may drive desktop browser runs.
pub fn is_trusted_main_origin(
    label: &str,
    scheme: &str,
    host: Option<&str>,
    port: Option<u16>,
    path: &str,
) -> bool {
    let local = matches!(
        (scheme, host),
        ("http" | "https", Some("tauri.localhost")) | ("tauri", Some("localhost"))
    );
    label == "main" && local && port.is_none() && matches!(path, "/" | "/index.html")
}

pub fn ensure_trusted_main_origin(
    label: &str,
    scheme: &str,
    host: Option<&str>,
    port: Option<u16>,
    path: &str,
) -> Result<(), &'static str> {
    if is_trusted_main_origin(label, scheme, host, port, path) {
        Ok(())
    } else {
        Err("只允许在 OpenSilk 主窗口启动或恢复浏览器任务。")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_local_primary_document_origins() {
        assert!(is_trusted_main_origin("main", "http", Some("tauri.localhost"), None, "/"));
        assert!(is_trusted_main_origin(
            "main",
            "https",
            Some("tauri.localhost"),
            None,
            "/index.html"
        ));
        assert!(is_trusted_main_origin(
            "main",
            "tauri",
            Some("localhost"),
            None,
            "/"
        ));
    }

    #[test]
    fn rejects_external_origins_foreign_views_ports_and_paths() {
        // External origins.
        assert!(!is_trusted_main_origin("main", "https", Some("example.com"), None, "/"));
        assert!(!is_trusted_main_origin("main", "http", Some("127.0.0.1"), None, "/"));
        assert!(!is_trusted_main_origin("main", "http", Some("localhost"), None, "/"));
        assert!(!is_trusted_main_origin("main", "file", None, None, "/"));
        // Foreign webview labels.
        assert!(!is_trusted_main_origin(
            "settings",
            "http",
            Some("tauri.localhost"),
            None,
            "/"
        ));
        assert!(!is_trusted_main_origin(
            "main-2",
            "tauri",
            Some("localhost"),
            None,
            "/"
        ));
        // Explicit port / unexpected document path.
        assert!(!is_trusted_main_origin(
            "main",
            "http",
            Some("tauri.localhost"),
            Some(1420),
            "/"
        ));
        assert!(!is_trusted_main_origin(
            "main",
            "http",
            Some("tauri.localhost"),
            None,
            "/evil.html"
        ));
        assert!(!is_trusted_main_origin(
            "main",
            "tauri",
            Some("localhost"),
            None,
            "/index.html/"
        ));
        assert!(ensure_trusted_main_origin(
            "main",
            "https",
            Some("example.com"),
            None,
            "/"
        )
        .is_err());
    }
}