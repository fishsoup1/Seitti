//! Core desktop window session state and native confirmation helper.
use opensilk::{
    Result,
    engine::{Job, Report},
    store::Library,
};
use rfd::{MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
use serde_json::Value;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard},
};

pub struct Session {
    pub base: PathBuf,
    pub lib: Library,
    pub job: Option<(u32, Job)>,
    pub report: Option<(u32, Report)>,
    pub flow_dirty: bool,
    pub cancelled: Option<u32>,
    pub stage: u8,
    pub result: Option<Value>,
    pub closing: bool,
}

pub type Host = Arc<Mutex<Session>>;

impl Session {
    pub fn open(base: PathBuf, stage: u8) -> Result<Self> {
        Ok(Self {
            lib: Library::open(&base)?,
            base,
            stage,
            result: None,
            flow_dirty: false,
            job: None,
            report: None,
            cancelled: None,
            closing: false,
        })
    }
}

pub fn lock(host: &Host) -> Result<MutexGuard<'_, Session>> {
    let session = host.lock().map_err(|_| "窗口状态不可用，请重开")?;
    if session.closing {
        return Err("正在关闭".into());
    }
    Ok(session)
}

pub fn confirm(title: &str, message: &str) -> bool {
    MessageDialog::new()
        .set_level(MessageLevel::Warning)
        .set_title(title)
        .set_description(message)
        .set_buttons(MessageButtons::YesNo)
        .show()
        == MessageDialogResult::Yes
}
