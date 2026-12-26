use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;

fn find_git_root(base: &Path) -> Option<PathBuf> {
    let mut current = base.canonicalize().unwrap_or_else(|_| base.to_path_buf());
    for _ in 0..64 {
        if current.join(".git").exists() {
            return Some(current);
        }
        if !current.pop() {
            break;
        }
    }
    None
}

fn git_stdout(root: &Path, args: &[&str]) -> Option<String> {
    let mut command = Command::new("git");
    command.arg("-C").arg(root).args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() { None } else { Some(text) }
}

/// Extracts `owner/repo` from the GitHub remote forms the desktop app can hand off to a browser.
pub fn github_slug(remote: &str) -> Option<String> {
    let trimmed = remote.trim().trim_end_matches('/');
    let rest = trimmed
        .strip_prefix("https://github.com/")
        .or_else(|| trimmed.strip_prefix("http://github.com/"))
        .or_else(|| trimmed.strip_prefix("ssh://git@github.com/"))
        .or_else(|| trimmed.strip_prefix("git@github.com:"))?;
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let mut parts = rest.split('/').filter(|part| !part.is_empty());
    let owner = parts.next()?;
    let repo = parts.next()?;
    if parts.next().is_some() || owner.contains(' ') || repo.contains(' ') {
        return None;
    }
    Some(format!("{owner}/{repo}"))
}

fn encode_branch(branch: &str) -> String {
    let mut encoded = String::with_capacity(branch.len());
    for byte in branch.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                encoded.push(byte as char);
            }
            other => encoded.push_str(&format!("%{other:02X}")),
        }
    }
    encoded
}

fn display_path(path: &Path) -> String {
    let text = path.display().to_string();
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_string()
}

fn count_dirty(root: &Path) -> u64 {
    git_stdout(root, &["status", "--porcelain"])
        .map(|text| text.lines().filter(|line| !line.trim().is_empty()).count() as u64)
        .unwrap_or(0)
}

fn sync_counts(root: &Path) -> (u64, u64) {
    let Some(text) = git_stdout(root, &["rev-list", "--left-right", "--count", "@{upstream}...HEAD"]) else {
        return (0, 0);
    };
    let mut numbers = text.split_whitespace().filter_map(|part| part.parse::<u64>().ok());
    let behind = numbers.next().unwrap_or(0);
    let ahead = numbers.next().unwrap_or(0);
    (ahead, behind)
}

pub fn workspace_pr_status(base: &Path) -> Value {
    let Some(root) = find_git_root(base) else {
        return json!({
            "ok": true,
            "isRepo": false,
            "root": display_path(base),
        });
    };
    let branch = git_stdout(&root, &["symbolic-ref", "--short", "-q", "HEAD"])
        .or_else(|| git_stdout(&root, &["rev-parse", "--short", "HEAD"]))
        .unwrap_or_default();
    let remote = git_stdout(&root, &["remote", "get-url", "origin"]).unwrap_or_default();
    let dirty_count = count_dirty(&root);
    let (ahead, behind) = sync_counts(&root);
    let slug = github_slug(&remote);
    let base_branch = git_stdout(&root, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
        .map(|name| name.strip_prefix("origin/").unwrap_or(&name).to_string())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "main".to_string());
    let compare_url = match (&slug, branch.is_empty()) {
        (Some(slug), false) => Some(format!(
            "https://github.com/{slug}/compare/{}...{}?expand=1",
            encode_branch(&base_branch),
            encode_branch(&branch),
        )),
        _ => None,
    };
    let pr_list_url = slug.as_ref().map(|slug| format!("https://github.com/{slug}/pulls"));
    json!({
        "ok": true,
        "isRepo": true,
        "root": display_path(&root),
        "branch": branch,
        "baseBranch": base_branch,
        "remote": remote,
        "dirtyCount": dirty_count,
        "ahead": ahead,
        "behind": behind,
        "compareUrl": compare_url,
        "prListUrl": pr_list_url,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_github_remotes() {
        assert_eq!(github_slug("https://github.com/opensilk/opensilk.git").as_deref(), Some("opensilk/opensilk"));
        assert_eq!(github_slug("https://github.com/opensilk/opensilk/").as_deref(), Some("opensilk/opensilk"));
        assert_eq!(github_slug("git@github.com:opensilk/opensilk.git").as_deref(), Some("opensilk/opensilk"));
        assert_eq!(github_slug("ssh://git@github.com/opensilk/opensilk.git").as_deref(), Some("opensilk/opensilk"));
        assert_eq!(github_slug("https://gitlab.com/opensilk/opensilk.git"), None);
        assert_eq!(github_slug("git@github.com:opensilk.git"), None);
        assert_eq!(github_slug("https://github.com/opensilk/opensilk/extra"), None);
    }

    #[test]
    fn encodes_branch_path_segments() {
        assert_eq!(encode_branch("feature/sidebar-dock"), "feature/sidebar-dock");
        assert_eq!(encode_branch("fix #12"), "fix%20%2312");
    }

    #[test]
    fn detects_git_root_and_missing_repo() {
        let temp = std::env::temp_dir().join(format!("opensilk-git-pr-{}", std::process::id()));
        let nested = temp.join("workspace").join("inner");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir_all(temp.join(".git")).unwrap();
        assert_eq!(find_git_root(&nested), Some(temp.canonicalize().unwrap()));
        std::fs::remove_dir_all(&temp).unwrap();

        let plain = std::env::temp_dir().join(format!("opensilk-git-pr-plain-{}", std::process::id()));
        std::fs::create_dir_all(&plain).unwrap();
        let status = workspace_pr_status(&plain);
        assert_eq!(status["isRepo"], json!(false));
        assert_eq!(status["ok"], json!(true));
        std::fs::remove_dir_all(&plain).unwrap();
    }
}