use std::env;
use std::io::{BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::contract::MAX_MESSAGE_BYTES;
use crate::errors::{err, AppError, AppResult};
use crate::protocol::{read_bounded_line, LineReadError};

#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
#[cfg(windows)]
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
#[cfg(windows)]
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{
    GetExitCodeProcess, OpenProcess, CREATE_NO_WINDOW, PROCESS_QUERY_LIMITED_INFORMATION,
};

#[derive(Debug, Clone)]
pub struct ChildOptions {
    pub python_exe: PathBuf,
    pub worker_script: PathBuf,
    pub demo_fault: Option<String>,
}

#[derive(Debug)]
pub enum PipeEvent {
    Line(String),
    Eof,
    TooLarge,
    InvalidUtf8,
    Io(String),
}

#[derive(Debug, Clone, Copy)]
pub struct ExitInfo {
    pub exit_code: Option<i32>,
    pub reaped: bool,
    pub forced_termination: bool,
}

#[cfg(windows)]
struct JobHandle(HANDLE);

#[cfg(windows)]
impl Drop for JobHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

pub struct WorkerProcess {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    rx: Receiver<PipeEvent>,
    reader: Option<JoinHandle<()>>,
    stderr_reader: Option<JoinHandle<()>>,
    stderr_buf: Arc<Mutex<Vec<u8>>>,
    #[cfg(windows)]
    job: Option<JobHandle>,
    pid: u32,
    exit_info: Option<ExitInfo>,
}

impl WorkerProcess {
    pub fn spawn(options: &ChildOptions) -> AppResult<Self> {
        if !options.python_exe.is_file() {
            return err(
                "python_not_found",
                format!("python executable not found: {}", options.python_exe.display()),
            );
        }
        if !options.worker_script.is_file() {
            return err(
                "worker_script_not_found",
                format!("worker script not found: {}", options.worker_script.display()),
            );
        }
        let mut command = Command::new(&options.python_exe);
        command
            .arg("-I")
            .arg("-B")
            .arg(&options.worker_script)
            .arg("--protocol-version")
            .arg(crate::contract::PROTOCOL_VERSION.to_string());
        if let Some(fault) = options.demo_fault.as_deref() {
            command.arg("--demo-fault").arg(fault);
        }
        let work_dir = options
            .worker_script
            .parent()
            .unwrap_or_else(|| std::path::Path::new("."));
        command.current_dir(work_dir);
        // Least-privilege environment: no DB path, credentials, proxy variables,
        // or parent project environment are forwarded to the worker.
        command.env_clear();
        for key in ["SystemRoot", "WINDIR", "TEMP", "TMP"] {
            if let Ok(value) = env::var(key) {
                command.env(key, value);
            }
        }
        command.env("PYTHONDONTWRITEBYTECODE", "1");
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command.spawn().map_err(|exc| {
            AppError::new(
                "worker_spawn_failed",
                format!("failed to spawn isolated worker: {exc}"),
            )
        })?;
        let pid = child.id();
        #[cfg(windows)]
        let job = match create_job_for_child(&child) {
            Ok(job) => Some(job),
            Err(exc) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(exc);
            }
        };
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| AppError::new("worker_spawn_failed", "worker stdin unavailable"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AppError::new("worker_spawn_failed", "worker stdout unavailable"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| AppError::new("worker_spawn_failed", "worker stderr unavailable"))?;
        let (tx, rx) = mpsc::channel();
        let reader = thread::Builder::new()
            .name("phase2-worker-stdout".to_string())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                loop {
                    match read_bounded_line(&mut reader, MAX_MESSAGE_BYTES) {
                        Ok(Some(line)) => {
                            if tx.send(PipeEvent::Line(line)).is_err() {
                                break;
                            }
                        }
                        Ok(None) => {
                            let _ = tx.send(PipeEvent::Eof);
                            break;
                        }
                        Err(LineReadError::TooLarge) => {
                            let _ = tx.send(PipeEvent::TooLarge);
                            break;
                        }
                        Err(LineReadError::InvalidUtf8) => {
                            let _ = tx.send(PipeEvent::InvalidUtf8);
                            break;
                        }
                        Err(LineReadError::Io(message)) => {
                            let _ = tx.send(PipeEvent::Io(message));
                            break;
                        }
                    }
                }
            })?;
        let stderr_buf = Arc::new(Mutex::new(Vec::new()));
        let stderr_for_thread = Arc::clone(&stderr_buf);
        let stderr_reader = thread::Builder::new()
            .name("phase2-worker-stderr".to_string())
            .spawn(move || {
                let mut stderr = stderr;
                let mut buffer = [0u8; 4096];
                loop {
                    match stderr.read(&mut buffer) {
                        Ok(0) | Err(_) => break,
                        Ok(len) => {
                            if let Ok(mut guard) = stderr_for_thread.lock() {
                                if guard.len() < 8192 {
                                    let remaining = 8192 - guard.len();
                                    guard.extend_from_slice(&buffer[..len.min(remaining)]);
                                }
                            }
                        }
                    }
                }
            })?;
        Ok(Self {
            child: Some(child),
            stdin: Some(stdin),
            rx,
            reader: Some(reader),
            stderr_reader: Some(stderr_reader),
            stderr_buf,
            #[cfg(windows)]
            job,
            pid,
            exit_info: None,
        })
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn send_line(&mut self, line: &[u8]) -> AppResult<()> {
        if line.len() > MAX_MESSAGE_BYTES {
            return err("message_too_large", "outbound message exceeds 256 KiB");
        }
        let Some(stdin) = self.stdin.as_mut() else {
            return err("worker_pipe_closed", "worker stdin is closed");
        };
        stdin.write_all(line).map_err(|exc| {
            AppError::new(
                "worker_pipe_closed",
                format!("failed to write worker message: {exc}"),
            )
        })?;
        stdin.flush().map_err(|exc| {
            AppError::new(
                "worker_pipe_closed",
                format!("failed to flush worker message: {exc}"),
            )
        })
    }

    pub fn close_stdin(&mut self) {
        self.stdin.take();
    }

    pub fn recv_timeout(&self, timeout: Duration) -> Result<PipeEvent, RecvTimeoutError> {
        self.rx.recv_timeout(timeout)
    }

    pub fn try_wait(&mut self) -> AppResult<Option<i32>> {
        if let Some(info) = self.exit_info {
            return Ok(info.exit_code);
        }
        let Some(child) = self.child.as_mut() else {
            return Ok(self.exit_info.and_then(|info| info.exit_code));
        };
        match child.try_wait()? {
            Some(status) => {
                let info = ExitInfo {
                    exit_code: status.code(),
                    reaped: true,
                    forced_termination: false,
                };
                self.exit_info = Some(info);
                Ok(info.exit_code)
            }
            None => Ok(None),
        }
    }

    /// Wait up to `grace` for the owned child to exit. If it does not, terminate
    /// only this child's Windows Job Object (then the child handle as fallback).
    pub fn wait_or_terminate(&mut self, grace: Duration) -> AppResult<ExitInfo> {
        if let Some(info) = self.exit_info {
            self.close_stdin();
            self.join_threads();
            return Ok(info);
        }
        let deadline = Instant::now() + grace;
        loop {
            if let Some(code) = self.try_wait()? {
                let info = self.exit_info.unwrap_or(ExitInfo {
                    exit_code: Some(code),
                    reaped: true,
                    forced_termination: false,
                });
                self.close_stdin();
                self.join_threads();
                return Ok(info);
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        let info = self.terminate_owned()?;
        Ok(info)
    }

    pub fn terminate_owned(&mut self) -> AppResult<ExitInfo> {
        self.close_stdin();
        #[cfg(windows)]
        if let Some(job) = self.job.take() {
            unsafe {
                TerminateJobObject(job.0, 1);
            }
            drop(job);
        }
        let mut exit_code = None;
        if let Some(child) = self.child.as_mut() {
            match child.try_wait() {
                Ok(Some(status)) => exit_code = status.code(),
                _ => {
                    let _ = child.kill();
                    match child.wait() {
                        Ok(status) => exit_code = status.code(),
                        Err(_) => exit_code = None,
                    }
                }
            }
        }
        let info = ExitInfo {
            exit_code,
            reaped: true,
            forced_termination: true,
        };
        self.exit_info = Some(info);
        self.join_threads();
        Ok(info)
    }

    fn join_threads(&mut self) {
        if let Some(handle) = self.reader.take() {
            let _ = handle.join();
        }
        if let Some(handle) = self.stderr_reader.take() {
            let _ = handle.join();
        }
    }

    pub fn stderr_tail(&self, max_chars: usize) -> String {
        let text = self
            .stderr_buf
            .lock()
            .map(|guard| String::from_utf8_lossy(&guard).to_string())
            .unwrap_or_default();
        let trimmed = text.trim();
        let chars: Vec<char> = trimmed.chars().collect();
        if chars.len() <= max_chars {
            chars.into_iter().collect()
        } else {
            chars[chars.len() - max_chars..].iter().collect()
        }
    }

    pub fn exit_info(&self) -> Option<ExitInfo> {
        self.exit_info
    }
}

impl Drop for WorkerProcess {
    fn drop(&mut self) {
        self.close_stdin();
        #[cfg(windows)]
        if let Some(job) = self.job.take() {
            unsafe {
                TerminateJobObject(job.0, 1);
            }
            drop(job);
        }
        if let Some(child) = self.child.as_mut() {
            if self.exit_info.is_none() {
                let _ = child.kill();
                let _ = child.wait();
                self.exit_info = Some(ExitInfo {
                    exit_code: None,
                    reaped: true,
                    forced_termination: true,
                });
            }
        }
        self.join_threads();
    }
}

#[cfg(windows)]
fn create_job_for_child(child: &Child) -> AppResult<JobHandle> {
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return err(
                "job_object_failed",
                format!("CreateJobObjectW failed: {}", std::io::Error::last_os_error()),
            );
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if configured == 0 {
            let error = std::io::Error::last_os_error();
            CloseHandle(job);
            return err(
                "job_object_failed",
                format!("SetInformationJobObject failed: {error}"),
            );
        }
        let process_handle = child.as_raw_handle() as HANDLE;
        let assigned = AssignProcessToJobObject(job, process_handle);
        if assigned == 0 {
            let error = std::io::Error::last_os_error();
            CloseHandle(job);
            return err(
                "job_assign_failed",
                format!("AssignProcessToJobObject failed: {error}"),
            );
        }
        Ok(JobHandle(job))
    }
}

pub fn pid_is_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(windows)]
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        ok != 0 && code == 259 // STILL_ACTIVE
    }
    #[cfg(not(windows))]
    {
        std::path::Path::new(&format!("/proc/{pid}")).exists()
    }
}