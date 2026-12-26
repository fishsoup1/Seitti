use crate::error::AppError;
use crate::model::{EnvironmentMode, WindowMode};
use crate::util::display_path;
use serde_json::json;
use std::path::Path;

/// R1 只允许两种启动目标：空白页，或健康探测自带的本地静态夹具。
/// 不接受任意 URL，避免自动外站访问。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StartTarget<'a> {
    AboutBlank,
    LocalProbe { port: u16, token: &'a str },
}

impl StartTarget<'_> {
    pub fn url(&self) -> Result<String, AppError> {
        match self {
            StartTarget::AboutBlank => Ok("about:blank".to_string()),
            StartTarget::LocalProbe { port, token } => {
                if *port == 0 {
                    return Err(AppError::internal("本地探测端口非法"));
                }
                let token_ok = !token.is_empty()
                    && token.len() <= 64
                    && token
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-');
                if !token_ok {
                    return Err(AppError::internal("本地探测令牌非法"));
                }
                Ok(format!("http://127.0.0.1:{port}/probe?run={token}"))
            }
        }
    }
}

/// 极小固定参数集合：不包含任何会改变浏览器安全/隐私/网络策略或开启调试/扩展的开关。
/// 启动参数完全由后端构造，环境配置与 IPC 均不提供自定义参数入口。
pub const FIXED_MINIMAL_FLAGS: &[&str] = &[
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
];

#[cfg(test)]
pub fn build_launch_args(
    profile_dir: &Path,
    window_mode: WindowMode,
    target: &StartTarget<'_>,
) -> Result<Vec<String>, AppError> {
    build_launch_args_for_mode(profile_dir, window_mode, target, EnvironmentMode::Standard)
}

pub fn build_launch_args_for_mode(
    profile_dir: &Path,
    window_mode: WindowMode,
    target: &StartTarget<'_>,
    mode: EnvironmentMode,
) -> Result<Vec<String>, AppError> {
    // Firefox 与 Camoucat 指纹模式由 Playwright / Camoucat 原生启动器构造参数，
// 不接受也不生成 Chromium 命令行开关；快照中的 launch_args 保持为空。
    if matches!(
        mode,
        EnvironmentMode::Firefox | EnvironmentMode::Fingerprint
    ) {
        let _ = target.url()?;
        return Ok(Vec::new());
    }
    if !profile_dir.is_absolute() {
        return Err(AppError::internal("运行配置目录必须是绝对路径"));
    }
    let profile_display = display_path(profile_dir);
    if profile_display.chars().any(|c| c.is_control()) {
        return Err(AppError::internal("运行配置目录包含控制字符"));
    }

    let mut args = Vec::with_capacity(FIXED_MINIMAL_FLAGS.len() + 3);
    args.push(format!("--user-data-dir={profile_display}"));
    for flag in FIXED_MINIMAL_FLAGS {
        args.push((*flag).to_string());
    }
    if window_mode == WindowMode::Headless {
        args.push("--headless=new".to_string());
    }
    args.push(target.url()?);
    Ok(args)
}

/// 探测进程的进程树所有权封装：
/// 1. 以 `CREATE_SUSPENDED` 创建子进程，加入带 `KILL_ON_JOB_CLOSE` 的 Job Object，再恢复主线程，
///    确保浏览器在进入 Job 之前不能执行任何指令或派生子进程；
/// 2. 终止时仅调用 `TerminateJobObject` 结束该 Job 内的进程树，绝不按进程名查杀；
/// 3. 任何步骤失败都关闭句柄并终止已创建的子进程（fail closed）。
#[cfg(windows)]
pub(crate) struct OwnedProcessTree {
    job: windows_sys::Win32::Foundation::HANDLE,
    child: std::process::Child,
    terminated: bool,
}

#[cfg(windows)]
impl OwnedProcessTree {
    pub fn spawn(program: &str, args: &[String]) -> Result<Self, AppError> {
        Self::spawn_with_env(program, args, &[])
    }

    pub fn spawn_with_env(
        program: &str,
        args: &[String],
        envs: &[(String, String)],
    ) -> Result<Self, AppError> {
        use std::ffi::c_void;
        use std::os::windows::io::AsRawHandle;
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JobObjectExtendedLimitInformation,
            SetInformationJobObject, TerminateJobObject,
        };
        use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED};

        // 挂起启动：子进程在 AssignProcessToJobObject 完成前不会运行任何代码。
        let mut child = Command::new(program)
            .args(args)
            .envs(envs.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW)
            .spawn()
            .map_err(|err| {
                AppError::launch_failed(format!("无法启动浏览器进程: {err}"))
                    .with_details(json!({ "executable": program }))
            })?;
        let pid = child.id();
        let fail_cleanup = |child: &mut std::process::Child| {
            let _ = child.kill();
            let _ = child.wait();
        };

        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                let err = std::io::Error::last_os_error();
                fail_cleanup(&mut child);
                return Err(AppError::launch_failed(format!(
                    "CreateJobObjectW 失败: {err}"
                )));
            }

            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                let err = std::io::Error::last_os_error();
                CloseHandle(job);
                fail_cleanup(&mut child);
                return Err(AppError::launch_failed(format!(
                    "SetInformationJobObject 失败: {err}"
                )));
            }

            let process_handle: HANDLE = child.as_raw_handle() as HANDLE;
            if AssignProcessToJobObject(job, process_handle) == 0 {
                let err = std::io::Error::last_os_error();
                CloseHandle(job);
                fail_cleanup(&mut child);
                return Err(AppError::launch_failed(format!(
                    "AssignProcessToJobObject 失败: {err}"
                )));
            }

            // 仅当主线程成功恢复后才允许浏览器执行；挂起进程此时只有主线程。
            if let Err(reason) = resume_primary_thread(pid) {
                let _ = TerminateJobObject(job, 1);
                CloseHandle(job);
                fail_cleanup(&mut child);
                return Err(AppError::launch_failed(format!(
                    "恢复挂起的主线程失败，已终止并清理: {reason}"
                ))
                .with_details(json!({ "executable": program })));
            }

            Ok(Self {
                job,
                child,
                terminated: false,
            })
        }
    }

    #[cfg(test)]
    pub fn process_id(&self) -> u32 {
        self.child.id()
    }

    pub fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        self.child.try_wait()
    }

    /// 终止该探测拥有的整棵进程树并回收主进程；返回是否确认主进程已退出且 Job 终止调用成功。
    pub fn terminate_tree(&mut self) -> bool {
        if self.terminated {
            return true;
        }
        let job_terminated =
            unsafe { windows_sys::Win32::System::JobObjects::TerminateJobObject(self.job, 1) } != 0;
        let wait_ok = self.child.wait().is_ok();
        if !wait_ok {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        let gone = matches!(self.child.try_wait(), Ok(Some(_)));
        self.terminated = true;
        job_terminated && gone
    }
}

#[cfg(windows)]
impl Drop for OwnedProcessTree {
    fn drop(&mut self) {
        if !self.terminated {
            unsafe {
                let _ = windows_sys::Win32::System::JobObjects::TerminateJobObject(self.job, 1);
            }
            let _ = self.child.kill();
            let _ = self.child.wait();
            self.terminated = true;
        }
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.job);
        }
    }
}

/// 打开挂起进程的主线程并恢复。失败时返回原因，由调用方终止并清理该进程。
#[cfg(windows)]
unsafe fn resume_primary_thread(pid: u32) -> Result<(), String> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
    };
    use windows_sys::Win32::System::Threading::{
        OpenThread, ResumeThread, THREAD_SUSPEND_RESUME,
    };

    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snapshot.is_null() || snapshot == INVALID_HANDLE_VALUE {
        return Err(format!(
            "CreateToolhelp32Snapshot 失败: {}",
            std::io::Error::last_os_error()
        ));
    }
    let mut entry: THREADENTRY32 = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;

    let mut result: Result<(), String> = Err("未在快照中找到挂起进程的主线程".to_string());
    if unsafe { Thread32First(snapshot, &mut entry) } != 0 {
        loop {
            if entry.th32OwnerProcessID == pid {
                let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
                if thread.is_null() {
                    result = Err(format!(
                        "OpenThread 失败: {}",
                        std::io::Error::last_os_error()
                    ));
                } else {
                    let previous = unsafe { ResumeThread(thread) };
                    let resume_error = if previous == u32::MAX {
                        Some(std::io::Error::last_os_error().to_string())
                    } else {
                        None
                    };
                    unsafe { CloseHandle(thread) };
                    result = match (resume_error, previous) {
                        (Some(err), _) => Err(format!("ResumeThread 失败: {err}")),
                        (None, 1) => Ok(()),
                        (None, other) => Err(format!(
                            "ResumeThread 返回意外挂起计数 {other}（预期 1）"
                        )),
                    };
                }
                break;
            }
            if unsafe { Thread32Next(snapshot, &mut entry) } == 0 {
                break;
            }
        }
    }
    unsafe { CloseHandle(snapshot) };
    result
}

#[cfg(not(windows))]
pub(crate) struct OwnedProcessTree {
    child: std::process::Child,
    terminated: bool,
}

#[cfg(not(windows))]
impl OwnedProcessTree {
    pub fn spawn(program: &str, args: &[String]) -> Result<Self, AppError> {
        Self::spawn_with_env(program, args, &[])
    }

    pub fn spawn_with_env(
        program: &str,
        args: &[String],
        envs: &[(String, String)],
    ) -> Result<Self, AppError> {
        let child = std::process::Command::new(program)
            .args(args)
            .envs(envs.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|err| AppError::launch_failed(format!("无法启动浏览器进程: {err}")))?;
        Ok(Self {
            child,
            terminated: false,
        })
    }

    pub fn process_id(&self) -> u32 {
        self.child.id()
    }

    pub fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        self.child.try_wait()
    }

    pub fn terminate_tree(&mut self) -> bool {
        if self.terminated {
            return true;
        }
        let _ = self.child.kill();
        let wait_ok = self.child.wait().is_ok();
        self.terminated = true;
        wait_ok
    }
}

#[cfg(not(windows))]
impl Drop for OwnedProcessTree {
    fn drop(&mut self) {
        if !self.terminated {
            let _ = self.child.kill();
            let _ = self.child.wait();
            self.terminated = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const ALLOWED_EQUALITY_FLAGS: &[&str] = &[
        "--headless=new",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
    ];

    fn assert_args_within_tiny_allowlist(args: &[String], profile: &Path, expect_headless: bool) {
        let profile_arg = format!("--user-data-dir={}", display_path(profile));
        assert_eq!(args.first().map(String::as_str), Some(profile_arg.as_str()));
        let (flags, tail) = args.split_at(args.len() - 1);
        for flag in &flags[1..] {
            assert!(
                ALLOWED_EQUALITY_FLAGS.contains(&flag.as_str()),
                "flag not in tiny equality allowlist: {flag}"
            );
            if flag == "--headless=new" {
                assert!(expect_headless);
            }
        }
        if expect_headless {
            assert!(flags.iter().any(|f| f == "--headless=new"));
        } else {
            assert!(flags.iter().all(|f| f != "--headless=new"));
        }
        assert_eq!(tail, ["about:blank".to_string()]);
    }

    #[test]
    fn launch_args_are_tiny_equality_allowlisted() {
        let profile = PathBuf::from(
            r"C:\Users\tester\AppData\Local\OpenSilk\runtime-environments\profiles\run-abc",
        );
        let headless =
            build_launch_args(&profile, WindowMode::Headless, &StartTarget::AboutBlank).unwrap();
        assert_args_within_tiny_allowlist(&headless, &profile, true);
        assert_eq!(
            headless,
            vec![
                format!("--user-data-dir={}", display_path(&profile)),
                "--no-first-run".to_string(),
                "--no-default-browser-check".to_string(),
                "--disable-extensions".to_string(),
                "--disable-background-networking".to_string(),
                "--headless=new".to_string(),
                "about:blank".to_string(),
            ]
        );

        let visible =
            build_launch_args(&profile, WindowMode::Visible, &StartTarget::AboutBlank).unwrap();
        assert_args_within_tiny_allowlist(&visible, &profile, false);
        for removed in [
            "--no-proxy-server",
            "--disable-features=Translate",
            "--disable-client-side-phishing-detection",
            "--disable-component-update",
            "--disable-sync",
            "--disable-crash-reporter",
            "--disable-gpu",
            "--hide-scrollbars",
            "--remote-debugging-port=0",
            "--load-extension=x",
            "--proxy-server=x",
            "--user-agent=x",
            "--profile-directory=Default",
        ] {
            assert!(
                !headless.iter().chain(visible.iter()).any(|a| a == removed
                    || a.starts_with("--remote-debugging")
                    || a.starts_with("--load-extension")
                    || a.starts_with("--proxy-server")
                    || a.starts_with("--user-agent")
                    || a.starts_with("--profile-directory")),
                "forbidden flag must not be present: {removed}"
            );
        }
    }

    #[test]
    fn local_probe_target_is_loopback_only() {
        let profile = PathBuf::from(r"C:\tmp\profiles\probe-1");
        let args = build_launch_args(
            &profile,
            WindowMode::Headless,
            &StartTarget::LocalProbe {
                port: 51234,
                token: "abc-123",
            },
        )
        .unwrap();
        assert_eq!(
            args.last().unwrap(),
            "http://127.0.0.1:51234/probe?run=abc-123"
        );
        let (flags, _) = args.split_at(args.len() - 1);
        for flag in &flags[1..] {
            assert!(ALLOWED_EQUALITY_FLAGS.contains(&flag.as_str()));
        }
        assert!(StartTarget::LocalProbe {
            port: 0,
            token: "abc"
        }
        .url()
        .is_err());
        assert!(StartTarget::LocalProbe {
            port: 8080,
            token: "bad token/../x"
        }
        .url()
        .is_err());
    }

    #[cfg(windows)]
    mod windows_process_tests {
        use super::super::*;
        use std::ffi::c_void;
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        use std::thread;
        use std::time::{Duration, Instant};
        use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
        use windows_sys::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32, Process32First, Process32Next,
            TH32CS_SNAPPROCESS,
        };
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, WaitForSingleObject,
        };

        const WAIT_TIMEOUT_MS: u32 = 258;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        fn process_alive(pid: u32) -> bool {
            const SYNCHRONIZE: u32 = 0x0010_0000;
            unsafe {
                let handle: HANDLE = OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
                    0,
                    pid,
                );
                if handle.is_null() {
                    return false;
                }
                let wait = WaitForSingleObject(handle, 0);
                CloseHandle(handle);
                wait == WAIT_TIMEOUT_MS
            }
        }

        fn child_pids(parent_pid: u32) -> Vec<u32> {
            let mut result = Vec::new();
            unsafe {
                let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
                if snapshot.is_null() || snapshot == -1i32 as *mut c_void as HANDLE {
                    return result;
                }
                let mut entry: PROCESSENTRY32 = std::mem::zeroed();
                entry.dwSize = std::mem::size_of::<PROCESSENTRY32>() as u32;
                if Process32First(snapshot, &mut entry) != 0 {
                    loop {
                        if entry.th32ParentProcessID == parent_pid
                            && entry.th32ProcessID != parent_pid
                        {
                            result.push(entry.th32ProcessID);
                        }
                        if Process32Next(snapshot, &mut entry) == 0 {
                            break;
                        }
                    }
                }
                CloseHandle(snapshot);
            }
            result
        }

        fn wait_until<F: FnMut() -> bool>(timeout: Duration, mut predicate: F) -> bool {
            let deadline = Instant::now() + timeout;
            loop {
                if predicate() {
                    return true;
                }
                if Instant::now() >= deadline {
                    return false;
                }
                thread::sleep(Duration::from_millis(40));
            }
        }

        #[test]
        fn suspended_job_tree_kills_descendants_without_touching_unrelated_process() {
            let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string());
            let args = vec![
                "/C".to_string(),
                "ping -n 30 127.0.0.1 >nul".to_string(),
            ];

            // 无关的哨兵进程：不进入探测 Job，终止时不得受影响。
            let mut sentinel = Command::new(&comspec)
                .args(&args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .expect("spawn sentinel");
            let sentinel_pid = sentinel.id();

            let mut tree = OwnedProcessTree::spawn(&comspec, &args).expect("spawn owned tree");
            let tree_pid = tree.process_id();
            assert_ne!(tree_pid, sentinel_pid);

            // 进程已恢复并派生出 ping 子进程（同一 Job）。
            let saw_child = wait_until(Duration::from_secs(4), || {
                !child_pids(tree_pid).is_empty() && tree.try_wait().ok().flatten().is_none()
            });
            assert!(saw_child, "owned tree should be running with a descendant");
            let descendants = child_pids(tree_pid);
            assert!(!descendants.is_empty());

            assert!(tree.terminate_tree(), "terminate_tree should report success");
            assert!(
                wait_until(Duration::from_secs(3), || {
                    !process_alive(tree_pid)
                        && descendants.iter().all(|pid| !process_alive(*pid))
                }),
                "owned process tree (parent + descendants) must be gone"
            );

            // 无关进程仍然存活。
            assert!(
                sentinel.try_wait().expect("query sentinel").is_none(),
                "unrelated sentinel process must remain alive"
            );
            assert!(process_alive(sentinel_pid));

            let _ = sentinel.kill();
            let _ = sentinel.wait();
        }
    }
}