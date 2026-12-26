//! OpenSilk 任务运行环境 R1 后端（独立 crate，不修改主工程其它文件）。
//!
//! 范围：类型化运行环境配置（SQLite + schema 版本）、不可变运行快照、Program Files 标准本地
//! Edge/Chrome 白名单解析（Authenticode 离线校验）、隔离运行配置目录、健康探测（检测 vs 实际启动）、
//! JSON IPC 契约。非目标（R2 负责）：设置页接线、普通任务执行入口接线。

mod backend;
mod browser;
mod engine;
mod error;
mod ipc;
mod launch;
mod model;
mod probe;
mod profile;
mod store;
mod util;

pub use backend::RuntimeBackend;
pub use engine::PythonRuntime;
pub use error::{AppError, ErrorCode};
pub use ipc::{handle_request, handle_request_json, IpcResponse};
pub use model::{
    BrowserDetectionEntry, BrowserKind, BrowserSource, CreateEnvironmentInput, DetectionStatus,
    EnvironmentMode, LaunchPlan, LaunchStatus, PathMode, ProbeCleanup, ProbeDetection,
    ProbeLaunch, ProbeOverall, ProbeReport, RejectedCandidate, ResolvedBrowser, RunSnapshot,
    RuntimeEnvironment, UpdateEnvironmentInput, WindowMode,
};