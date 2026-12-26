//! Raw WebView2 as a clipped child of the trusted workbench HWND. It lives on the
//! UI STA but has its own Edge environment, controller and disposable profile.
//! Do not replace it with an app webview or forward page data across Tauri.
use super::{Bounds, Update, web_address};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
use windows::{
    Win32::{
        Foundation::{CloseHandle, E_POINTER, HINSTANCE, HWND, LPARAM, WPARAM},
        Graphics::Gdi::*,
        System::{
            LibraryLoader::GetModuleHandleW,
            Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject},
        },
        UI::{
            Controls::{EM_SETCUEBANNER, EM_SETLIMITTEXT},
            Input::KeyboardAndMouse::{EnableWindow, GetKeyState},
            Shell::SetWindowSubclass,
            WindowsAndMessaging::*,
        },
    },
    core::{BOOL, HSTRING, Interface, PCWSTR, PWSTR, w},
};

const SAMPLE: &str = include_str!("sample.html");
const DEVTOOLS: u32 = WM_APP + 37;
const OPEN_LINK: u32 = WM_APP + 38;
const FOCUS_MENU: u32 = WM_APP + 39;
const FOCUS_KEY: u32 = WM_APP + 40;
const TAB_COUNT: usize = 4;
const SUBCLASS: usize = 0xcc02_1ab1;
mod chrome;
pub(super) mod element_capture;
use chrome::{edit_proc, local_rect, parent_proc, proc};
#[cfg(test)]
use chrome::clipped_rect;
#[cfg(test)]
use windows::Win32::Foundation::RECT;

mod appearance;
use appearance::{apply_appearance,bind_document_appearance};

struct State {
    parent: HWND,
    seq: u64,
    pane: Option<Rc<Pane>>,
    focus_event: Option<Rc<dyn Fn(FocusCommand)>>,
}

thread_local! {
    static STATE: RefCell<State> = const { RefCell::new(State {
        parent: HWND(std::ptr::null_mut()), seq: 0, pane: None, focus_event: None,
    }) };
}

#[derive(Clone,Copy)]
pub(super) enum FocusCommand{ Single, Batch, Preview, SelectAll, Undo, Escape, Return }

pub(super) fn bind_focus(raw:isize, f:impl Fn(FocusCommand)+'static){
    STATE.with(|s|{
        let mut s=s.borrow_mut();
        if s.parent.0.is_null()||s.parent.0 as isize==raw{s.focus_event=Some(Rc::new(f));}
    });
}
fn notify_focus(action:FocusCommand){
    if let Some(send)=STATE.with(|s|s.borrow().focus_event.clone()){send(action);}
}

#[cfg(test)]
fn update(raw:isize,request:Update)->std::result::Result<(),String>{
    update_with_appearance(raw,request,crate::WORKBENCH_THEME==tauri::Theme::Dark)
}
pub(super) fn theme_changed(raw:isize,dark:bool)->Result<()>{
    let pane=STATE.with(|s|{
        let state=s.borrow();
        state.pane.clone().filter(|p|p.parent.0 as isize==raw)
    });
    if let Some(pane)=pane { pane.set_appearance(dark)?; }
    Ok(())
}
pub(super) fn update_with_appearance(raw: isize, request: Update, dark:bool) -> std::result::Result<(), String> {
    let parent = HWND(raw as _);
    if !unsafe { IsWindow(Some(parent)).as_bool() } {
        return Err("工作台窗口已经关闭".into());
    }
    let Some(old) = STATE.with(|slot| {
        let mut state = slot.borrow_mut();
        // The main HWND is unique. Do not move an active controller to a different window.
        if (!state.parent.0.is_null() && state.parent != parent) || request.seq() <= state.seq {
            return None;
        }
        state.parent = parent;
        state.seq = request.seq();
        Some(state.pane.clone())
    }) else {
        return Ok(());
    };
    let outcome = match request {
        Update::Hide { .. } => old.map_or(Ok(()), |pane| pane.place(None)),
        Update::Close { .. } => {
            STATE.with(|slot| slot.borrow_mut().pane = None);
            if let Some(pane) = old {
                pane.close();
            }
            Ok(())
        }
        Update::Show { bounds, address, full, .. } => {
            let address = address.as_deref().map(|s| web_address(s).ok_or_else(|| fault("请输入不含账号或密码的 HTTP(S) 网址。"))).transpose();
            address.and_then(|address| show(parent, bounds, old, address, full, dark))
        },
    };
    outcome.map_err(|err| match err {
        Error::CallbackError(text) => text,
        _ => "无法打开内嵌网页，请确认 Edge WebView2 已更新。".into(),
    })
}


type FrameBook = Rc<RefCell<Vec<(usize, ICoreWebView2Frame)>>>;
fn browser_key(web:&ICoreWebView2)->usize {web.as_raw() as usize}

unsafe fn track_frame(book:&FrameBook,owner:usize,frame:ICoreWebView2Frame,depth:usize)->Result<()> {
    if depth>5 || book.borrow().iter().filter(|(key,_)|*key==owner).count()>=24 {return Ok(())}
    let key=frame.as_raw() as usize;
    let weak=Rc::downgrade(book);
    let mut token=0;
    unsafe {
        frame.add_Destroyed(&FrameDestroyedEventHandler::create(Box::new(move |_,_|{
            if let Some(book)=weak.upgrade(){book.borrow_mut().retain(|(tab,f)|*tab!=owner||f.as_raw() as usize!=key);}
            Ok(())
        })),&mut token)?;
        if let Ok(nested)=frame.cast::<ICoreWebView2Frame7>() {
            let weak=Rc::downgrade(book);
            let _=nested.add_FrameCreated(&FrameChildFrameCreatedEventHandler::create(Box::new(move |_,args|{
                if let (Some(book),Some(args))=(weak.upgrade(),args){let _=track_frame(&book,owner,args.Frame()?,depth+1);}
                Ok(())
            })),&mut token);
        }
    }
    book.borrow_mut().push((owner,frame));
    Ok(())
}

fn frame_scripts(pane:&Pane, web:&ICoreWebView2) -> Vec<ICoreWebView2Frame2> {
    let key=browser_key(web);
    pane.frames.borrow().iter().filter(|(owner,_)|*owner==key)
        .filter_map(|(_,frame)|frame.cast::<ICoreWebView2Frame2>().ok()).collect()
}

fn clear_pick(web:&ICoreWebView2, frames:&[ICoreWebView2Frame2]) {
    let done=ExecuteScriptCompletedHandler::create(Box::new(|_,_|Ok(())));
    let cancel=HSTRING::from(PICK_CANCEL);
    unsafe {
        let _=web.ExecuteScript(&cancel,&done);
        for frame in frames {let _=frame.ExecuteScript(&cancel,&done);}
    }
}

const PICK_CANCEL: &str = "(() => { window.__ccVisiblePick?.clear(); return true; })()";
const PICKER: &str = concat!("(function(pickMode){\n",
    include_str!("xpath_merge.js"),
    "\nconst pickerToolboxCss=`\n",include_str!("picker_overlay.css"),"\n`;\n",
    "\nconst pickerAuthorCss=`\n",include_str!("../../web/theme-colors.css"),include_str!("../../web/picker-author.css"),"\n`;\n",
    include_str!("picker-toolbox.js"),"\nreturn ",include_str!("picker.js"),"\n})");

fn picker_pulse(answers:&[String])->(serde_json::Value,Option<&'static str>){
    let mut states=Vec::new();
    let mut commands=Vec::new();
    for payload in answers {
        let Ok(value)=serde_json::from_str::<serde_json::Value>(payload) else{continue};
        let command=match value["action"].as_str(){
            Some("selectall")=>Some("selectall"),Some("children")=>Some("children"),Some("undo")=>Some("undo"),
            Some("preview")=>Some("preview"),Some("setpager")=>Some("setpager"),Some("single")=>Some("single"),Some("batch")=>Some("batch"),Some("stop")=>Some("stop"),
            Some("prelogin")=>Some("prelogin"),Some("autorecognize")=>Some("autorecognize"),Some("saveandrun")=>Some("saveandrun"),_=>None
        };
        if let Some(cmd)=command {commands.push(cmd);}
        if let Some(status)=value["status"].as_object(){
            let count=|key:&str,limit|status.get(key).and_then(serde_json::Value::as_u64).unwrap_or(0).min(limit);
            let flag=|key:&str|status.get(key).and_then(serde_json::Value::as_bool).unwrap_or(false);
            let selected=count("selected",1000);
            let text=|key:&str,allowed:&[&str]|status.get(key).and_then(serde_json::Value::as_str).filter(|v|allowed.contains(v)).unwrap_or("");
            let strings=|key:&str|status.get(key).and_then(serde_json::Value::as_array).map(|a|a.iter().filter_map(|v|v.as_str().map(String::from)).take(8).collect::<Vec<_>>()).unwrap_or_default();
            if selected>0 {states.push(serde_json::json!({
                "selected":selected,"matched":count("matched",1000),"fields":count("fields",16),
                "committed":flag("committed"),"hasChildren":flag("hasChildren"),"canUndo":flag("canUndo"),
                "canPromote":flag("canPromote"),"canReset":flag("canReset"),"canSiblings":flag("canSiblings"),"canPickLink":flag("canPickLink"),
                "pendingChoice":flag("pendingChoice"),"choiceKind":text("choiceKind",&["link","element"]),
                "singleChoice":flag("singleChoice"),"singleKind":text("singleKind",&["link","element"]),
                "pagerCandidate":flag("pagerCandidate"),
                "breadcrumb":strings("breadcrumb"),
                "mode":status.get("mode").and_then(serde_json::Value::as_str).filter(|m|*m=="single"||*m=="batch").unwrap_or("batch"),
                "fieldType":status.get("fieldType").and_then(serde_json::Value::as_str).filter(|t|*t=="text"||*t=="href"||*t=="src").unwrap_or("text")
            }));} else if flag("complete") {
                states.push(serde_json::json!({
                    "selected":0,"matched":0,"fields":count("fields",16),
                    "committed":true,"complete":true,"loop":flag("loop"),
                    "completeKind":text("completeKind",&["extract","click","hover","loopclick"]),
                    "mode":"batch",
                    "fieldType":status.get("fieldType").and_then(serde_json::Value::as_str).filter(|t|*t=="text"||*t=="href"||*t=="src").unwrap_or("text")
                }));
            }
        }
    }
    let status=if states.len()>1 {serde_json::json!({"multiple":true,"canUndo":true})}
        else {states.pop().unwrap_or(serde_json::json!({}))};
    (status,if commands.len()==1{commands.pop()}else{None})
}

pub(super) fn pick(raw: isize, action: super::PickAction, tx: tokio::sync::mpsc::Sender<super::PickResult>) {
    use super::PickAction::{Arm, Single, AuthorArm, AuthorSingle, Pager, SelectAll, Children, Undo, Pulse, Read, Cancel, Verify, Sync, Hint, Spot};
    let res = (|| -> Result<()> {
        let pane = STATE.with(|s| {
            let s = s.borrow();
            if s.parent.0 as isize != raw { return None; }
            s.pane.clone()
        }).ok_or_else(|| fault("网页未打开。"))?;
        if !matches!(&action, Cancel | Spot { .. }) && pane.desired.get().is_none() {
            return Err(fault("请先切换到网页标签。"));
        }
        if matches!(&action, Verify) {
            if pane.pick_review.take() != Some(pane.pick_epoch.get()) {return Err(fault("页面已切换，请重新点选。"));}
            let _ = tx.try_send(Ok(serde_json::Value::Bool(true)));return Ok(());
        }
        if !matches!(&action,Pulse|Hint{..}|Spot{..}){pane.pick_review.set(None);}
        match &action {
            Read | SelectAll | Children | Undo | Pulse | Sync { .. } | Hint { .. } if pane.pick_armed.get()!=Some(pane.pick_epoch.get()) => return Err(fault("页面已切换或点选已结束，请重新开启。")),
            AuthorArm | AuthorSingle | Pager if !pane.full.get() => return Err(fault("只能在任务编辑器中开启点选模式。")),
            Arm | Single | AuthorArm | AuthorSingle | Pager | Cancel => pane.pick_armed.set(None),
            _ => {},
        }
        let (_, web) = pane.browser.borrow().clone().ok_or_else(|| fault("请等待网页加载。"))?;
        let mut p = PWSTR::null();
        unsafe { web.Source(&mut p)?; }
        let source = take_pwstr(p);
        let embedded_sample = pane.initial_pick_sample.get() && matches!(source.as_str(), "" | "about:blank");
        let clean_url = if embedded_sample || source.starts_with("data:text/html;charset=utf-8;base64,")
            && source.len() == "data:text/html;charset=utf-8;base64,".len() + SAMPLE.len().div_ceil(3) * 4 {
            "https://example.invalid/visible-picker".to_owned()
        } else if let Some(mut url) = web_address(&source) {
            url.set_query(None); url.set_fragment(None); url.to_string()
        } else if matches!(&action, Cancel | Spot { .. }) { String::new() }
        else { return Err(fault("请先打开获授权的 HTTP(S) 网页。")); };
        let frames=frame_scripts(&pane,&web);
        if matches!(&action,Cancel) {
            clear_pick(&web,&frames);
            let _=tx.try_send(Ok(serde_json::Value::Bool(true)));
            return Ok(());
        }
        let script=HSTRING::from(match &action {
            Arm => format!("{PICKER}(\"batch\")"),
            Single => format!("{PICKER}(\"single\")"),
            AuthorArm => format!("{PICKER}(\"author-batch\")"),
            AuthorSingle => format!("{PICKER}(\"author-single\")"),
            Pager => format!("{PICKER}(\"pager\")"),
            SelectAll => "(() => window.__ccVisiblePick?.selectAll() ?? null)()".to_owned(),
            Undo => "(() => window.__ccVisiblePick?.undo() ?? null)()".to_owned(),
            Children => "(() => window.__ccVisiblePick?.children() ?? null)()".to_owned(),
            Pulse => "(() => window.__ccVisiblePick?.pulse() ?? null)()".to_owned(),
            Read => "(() => window.__ccVisiblePick?.read() ?? null)()".to_owned(),
            Sync { fields, is_loop } => format!(
                "(() => window.__ccVisiblePick?.syncState({fields},{}) ?? null)()",
                if *is_loop { "true" } else { "false" }
            ),
            Hint { visible } => format!(
                "(() => window.__ccVisiblePick?.setHintVisible({}) ?? null)()",
                if *visible { "true" } else { "false" }
            ),
            Spot { selectors } => super::spot_script(selectors).map_err(|err| fault(&err))?,
            _ => unreachable!(),
        });
        let initial=pane.pick_epoch.get();
        let generation=pane.pick_epoch.clone();
        let review=pane.pick_review.clone();
        let armed=pane.pick_armed.clone();
        let remaining=Rc::new(Cell::new(frames.len()+1));
        let responses=Rc::new(RefCell::new(Vec::new()));
        let sender=tx.clone();
        let tab=web.clone();
        let targets=frames.clone();
        let is_spot=matches!(&action, Spot{..});
        let is_arm=matches!(&action, Arm|Single|AuthorArm|AuthorSingle|Pager);
        let is_sync_hint=matches!(&action, Sync{..}|Hint{..});
        let is_pulse=matches!(&action, Pulse);
        let is_select_all=matches!(&action, SelectAll);
        let is_children=matches!(&action, Children);
        let is_undo=matches!(&action, Undo);
        let settle=Rc::new(move |json:Option<String>| {
            if let Some(json)=json {responses.borrow_mut().push(json);}
            remaining.set(remaining.get()-1);
            if remaining.get()!=0{return}
            let responses=responses.borrow();
            let result=if is_spot {
                let mut matched=0u64;
                let mut scrolled=false;
                for json in responses.iter() {
                    if let Ok(value)=serde_json::from_str::<serde_json::Value>(json) {
                        if value.is_object() {
                            matched=matched.saturating_add(value.get("matched").and_then(serde_json::Value::as_u64).unwrap_or(0));
                            scrolled |= value.get("scrolled").and_then(serde_json::Value::as_bool).unwrap_or(false);
                        }
                    }
                }
                Ok(serde_json::json!({"matched":matched,"scrolled":scrolled}))
            } else if generation.get()!=initial {Err("页面或标签已切换，请重新点选。".into())}
            else if responses.iter().any(|json|json.len()>192_000){Err("点选结果过大，请减少字段。".into())}
            else if is_arm {
                if responses.iter().any(|json|json=="true"){armed.set(Some(initial));Ok(serde_json::Value::Bool(true))}
                else{Err("无法启用网页点选。".into())}
            } else if is_sync_hint {
                Ok(serde_json::Value::Bool(true))
            } else if is_pulse {
                let (status,command)=picker_pulse(&responses);
                let render=HSTRING::from(format!("window.__ccVisiblePick?.renderStatus({status});"));
                let done=ExecuteScriptCompletedHandler::create(Box::new(|_,_|Ok(())));
                let _=unsafe{tab.ExecuteScript(&render,&done)};
                Ok(serde_json::json!({"command":command}))
            } else {
                let mut values=responses.iter().filter_map(|json|serde_json::from_str::<serde_json::Value>(json).ok()).filter(serde_json::Value::is_object);
                match (values.next(),values.next()) {
                    (Some(_),Some(_))=>{armed.set(None);clear_pick(&tab,&targets);Err("已在多个页面框架中点选，请重新开启并只选一个框架。".into())}
                    (value,None) if is_select_all||is_children||is_undo => {
                        match value {
                            Some(data) if is_select_all => match data.get("matched").and_then(serde_json::Value::as_u64) {
                                Some(n @ 2..=1000) => Ok(serde_json::json!({"matched":n})),
                                _ => Err("未发现可确认的同类项，请重选列表中的一项。".into()),
                            },
                            Some(data) if is_children => match data.get("fields").and_then(serde_json::Value::as_u64) {
                                Some(n @ 1..=16) => Ok(serde_json::json!({"fields":n})),
                                _ => Err("没有新的可见子字段。".into()),
                            },
                            Some(data) if is_undo && data.get("undone").and_then(serde_json::Value::as_bool)==Some(true) =>
                                Ok(serde_json::json!({"undone":true})),
                            _ if is_select_all => Err("请先点列表里的一项。".into()),
                            _ if is_children => Err("请先点选一个网页元素。".into()),
                            _ => Err("没有可撤销的点选。".into()),
                        }
                    }
                    (Some(data),None)=>match data.get("hint").and_then(serde_json::Value::as_str){
                        Some("confirm") => Err("请在操作台「选中全部」后再预览。".into()),
                        Some("fields") => Err("请点选要提取的文字字段后再预览。".into()),
                        Some("choice") => Ok(serde_json::json!({"hint":"choice"})),
                        Some(_) => Err("列表内容已变化，请重新选。".into()),
                        None => {
                            // Keep the Octoparse-style completion prompt armed after
                            // preview is applied: the live selection is cleared, so the
                            // next click starts a fresh field. Users can still cancel
                            // or close the picker explicitly.
                            review.set(Some(initial));
                            Ok(serde_json::json!({"url":clean_url,"selection":data}))
                        }
                    },
                    _=>Err("没有可用点选。单项请点有文字的元素；同类请点列表中的一个字段。".into()),
                }
            };
            let _=sender.try_send(result);
        });
        let done=||{
            let settle=settle.clone();
            ExecuteScriptCompletedHandler::create(Box::new(move |status,json|{settle(status.is_ok().then_some(json));Ok(())}))
        };
        unsafe{
            if web.ExecuteScript(&script,&done()).is_err(){settle(None);}
            for frame in frames {if frame.ExecuteScript(&script,&done()).is_err(){settle(None);}}
        }
        Ok(())
    })();
    if let Err(error) = res {
        let _ = tx.try_send(Err(match error {
            Error::CallbackError(reason) => reason,
            _ => "网页尚未就绪。".into(),
        }));
    }
}

fn show(parent: HWND, bounds: Bounds, old: Option<Rc<Pane>>, address: Option<url::Url>, full: bool, dark:bool) -> Result<()> {
    if local_rect(parent, bounds, full).is_none() {
        if address.is_some(){return Err(fault("空间不足，请拉宽工作台后再打开网址。"));}
        return Ok(());
    }
    if let Some(pane) = old {
        pane.set_appearance(dark)?;
        pane.set_full(full);
        pane.place(Some(bounds))?;
        if let Some(address)=address {pane.go_to(address)?;}
        return Ok(());
    }
    let pane = Rc::new(Pane::new(parent,dark)?);
    pane.set_full(full);
    *pane.initial_address.borrow_mut()=address;
    STATE.with(|state| state.borrow_mut().pane = Some(pane.clone()));
    if let Err(error) = pane.place(Some(bounds)) {
        STATE.with(|state| state.borrow_mut().pane = None);
        pane.close();
        return Err(error);
    }
    if let Err(error) = pane.start() {
        pane.fail(error);
    }
    Ok(())
}

fn pane_for(hwnd: HWND) -> Option<Rc<Pane>> {
    STATE
        .try_with(|s| s.try_borrow().ok()?.pane.clone())
        .ok()
        .flatten()
        .filter(|p| p.host.0 == hwnd)
}


struct Frame(HWND);

impl Drop for Frame {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyWindow(self.0);
        }
    }
}

type Browser = (ICoreWebView2Controller, ICoreWebView2);

struct Pane {
    host: Frame,
    dark: Rc<Cell<bool>>,
    parent: HWND,
    address: HWND,
    back: HWND,
    reload: HWND,
    go: HWND,
    tools: HWND,
    status: HWND,
    closed: Cell<bool>,
    desired: Cell<Option<Bounds>>,
    full: Cell<bool>,
    focus_chrome: Cell<bool>,
    browser: RefCell<Option<Browser>>,
    initial_address: RefCell<Option<url::Url>>,
    profile: Option<tempfile::TempDir>,
    browser_pid: Cell<u32>,
    pending_link: RefCell<Option<(u64, ICoreWebView2NewWindowRequestedEventArgs, ICoreWebView2Deferral)>>,
    env: RefCell<Option<ICoreWebView2Environment10>>,
    parked: RefCell<[Option<Browser>; TAB_COUNT]>,
    active: Cell<usize>,
    opening_tab: Cell<bool>,
    frames: FrameBook,
    tabs: [HWND; TAB_COUNT],
    close_tab: HWND,
    pick_epoch: Rc<Cell<u64>>,
    initial_pick_sample: Rc<Cell<bool>>,
    pick_review: Rc<Cell<Option<u64>>>,
    pick_armed: Rc<Cell<Option<u64>>>,
}


impl Pane {
    fn new(parent: HWND,dark:bool) -> Result<Self> {
        if std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_some()
            || std::env::var_os("WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER").is_some()
            || std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
                .is_ok_and(|s| s.to_ascii_lowercase().contains("remote-debugging"))
        {
            return Err(fault("外部 WebView2 调试或资料目录参数与独立模式冲突。"));
        }
        let profile = tempfile::Builder::new()
            .prefix("cc-web-lab-")
            .tempdir()
            .map_err(|_| fault("无法创建独立临时资料目录。"))?;
        unsafe {
            let instance = HINSTANCE(GetModuleHandleW(None)?.0);
            let class = w!("CcScrapy.WebLab.Embedded");
            RegisterClassW(&WNDCLASSW {
                hInstance: instance,
                lpszClassName: class,
                lpfnWndProc: Some(proc),
                hCursor: LoadCursorW(None, IDC_ARROW)?,
                ..Default::default()
            });
            let frame = Frame(CreateWindowExW(
                Default::default(),
                class,
                w!("网页实验室"),
                WS_CHILD | WS_CLIPSIBLINGS | WS_CLIPCHILDREN,
                0,
                0,
                0,
                0,
                Some(parent),
                None,
                Some(instance),
                None,
            )?);
            let child = |kind, title, style, tabstop| -> windows::core::Result<HWND> {
                let h = CreateWindowExW(
                    Default::default(),
                    kind,
                    title,
                    WS_CHILD | WS_VISIBLE | tabstop | style,
                    0,
                    0,
                    0,
                    0,
                    Some(frame.0),
                    None,
                    Some(instance),
                    None,
                )?;
                let font = GetStockObject(DEFAULT_GUI_FONT);
                SendMessageW(h, WM_SETFONT, Some(WPARAM(font.0 as _)), Some(LPARAM(1)));
                Ok(h)
            };
            let button = |title| {
                child(
                    w!("BUTTON"),
                    title,
                    WINDOW_STYLE(BS_OWNERDRAW as u32),
                    WS_TABSTOP,
                )
            };
            let address = child(
                w!("EDIT"),
                w!(""),
                WINDOW_STYLE(ES_AUTOHSCROLL as u32),
                WS_TABSTOP,
            )?;
            SendMessageW(
                address,
                EM_SETCUEBANNER,
                Some(WPARAM(0)),
                Some(LPARAM(w!("输入 http:// 或 https:// 网址").0 as _)),
            );
            SendMessageW(
                address,
                EM_SETLIMITTEXT,
                Some(WPARAM(8192)),
                Some(LPARAM(0)),
            );
            if !SetWindowSubclass(address, Some(edit_proc), SUBCLASS, 0).as_bool()
                || !SetWindowSubclass(parent, Some(parent_proc), SUBCLASS, 0).as_bool()
            {
                return Err(fault("无法安全嵌入到工作台。"));
            }
            let pane = Self {
                dark:Rc::new(Cell::new(dark)),
                address,
                back: button(w!("后退"))?,
                reload: button(w!("刷新"))?,
                go: button(w!("前往"))?,
                tools: button(w!("开发者工具"))?,
                status: child(
                    w!("STATIC"),
                    w!("正在打开独立浏览会话…"),
                    WINDOW_STYLE(0),
                    WINDOW_STYLE(0),
                )?,

                parent,
                profile: Some(profile),
                closed: Cell::new(false),
                desired: Cell::new(None),
                browser: RefCell::new(None),
                browser_pid: Cell::new(0),
                pending_link: RefCell::new(None),
                env: RefCell::new(None),
                parked: RefCell::new(Default::default()),
                active: Cell::new(0),
                opening_tab: Cell::new(false),
                frames: Rc::new(RefCell::new(Vec::new())),
                tabs: [button(w!("原页"))?,button(w!("标签 2"))?,button(w!("标签 3"))?,button(w!("标签 4"))?],
                close_tab: button(w!("关闭标签"))?,
                host: frame,
                pick_epoch: Rc::new(Cell::new(0)),
                initial_address: RefCell::new(None),
                full:Cell::new(false),
                focus_chrome:Cell::new(false),
                initial_pick_sample: Rc::new(Cell::new(true)),
                pick_review: Rc::new(Cell::new(None)),
                pick_armed: Rc::new(Cell::new(None)),
            };
            for child in pane.controls() {
                let _ = EnableWindow(child, false);
            }
            Ok(pane)
        }
    }

    // This runs on Tauri's native UI STA. Never block or run a nested message
    // loop while WebView2 initializes; both COM callbacks return to this thread.
    fn start(self: &Rc<Self>) -> Result<()> {
        let path = HSTRING::from(self.profile.as_ref().ok_or(E_POINTER)?.path().as_os_str());
        let pending = self.clone();
        let done =
            CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |hr, env| {
                if !pending.closed.get() {
                    let result = (|| {
                        hr?;
                        pending.create_controller(env.ok_or(E_POINTER)?)
                    })();
                    if let Err(error) = result {
                        pending.fail(error);
                    }
                }
                Ok(())
            }));
        unsafe { CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &path, None, &done)? };
        Ok(())
    }

    fn create_controller(self: &Rc<Self>, env: ICoreWebView2Environment) -> Result<()> {
        let mut actual = PWSTR::null();
        unsafe {
            env.cast::<ICoreWebView2Environment7>()?
                .UserDataFolder(&mut actual)?
        };
        let got = std::fs::canonicalize(take_pwstr(actual));
        let expected = std::fs::canonicalize(self.profile.as_ref().ok_or(E_POINTER)?.path());
        if !matches!((got,expected), (Ok(a),Ok(b)) if a==b) {
            return Err(fault("WebView2 未使用独立资料目录，已取消打开。"));
        }
        let env = env.cast::<ICoreWebView2Environment10>()?;
        *self.env.borrow_mut()=Some(env.clone());
        let opts = unsafe { env.CreateCoreWebView2ControllerOptions()? };
        unsafe { opts.SetIsInPrivateModeEnabled(true)? };
        let pending = self.clone();
        let done =
            CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |hr, ctrl| {
                if let Some(ctrl) = ctrl {
                    if let Ok(web) = unsafe { ctrl.CoreWebView2() } {
                        let mut pid = 0;
                        if unsafe { web.BrowserProcessId(&mut pid).is_ok() } {
                            pending.browser_pid.set(pid);
                        }
                    }
                    if pending.closed.get() {
                        let _ = unsafe { ctrl.Close() };
                        return Ok(());
                    }
                    let result = (|| {
                        hr?;
                        pending.ready(ctrl.clone())
                    })();
                    if let Err(error) = result {
                        let _ = unsafe { ctrl.Close() };
                        pending.fail(error);
                    }
                } else if !pending.closed.get() {
                    pending.fail(fault("没有可用的 Edge WebView2 浏览控制器。"));
                }
                Ok(())
            }));
        unsafe { env.CreateCoreWebView2ControllerWithOptions(self.host.0, &opts, &done)? };
        Ok(())
    }

    fn go_to(&self,address:url::Url)->Result<()> {
        self.pick_epoch.set(self.pick_epoch.get().wrapping_add(1));
        if let Some((ctrl,web))=self.browser.borrow().as_ref(){
            clear_pick(web,&frame_scripts(self,web));
            unsafe{
                web.Navigate(&HSTRING::from(address.as_str()))?;
                if self.full.get(){let _=ctrl.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);}
            }
        }else{
            *self.initial_address.borrow_mut()=Some(address);
        }
        Ok(())
    }

    fn ready(&self, ctrl: ICoreWebView2Controller) -> Result<()> {
        let web = unsafe { ctrl.CoreWebView2()? };
        unsafe { ctrl.SetIsVisible(false)? };
        isolate(self, &ctrl, &web, true)?;
        *self.browser.borrow_mut() = Some((ctrl, web.clone()));
        let address=self.initial_address.borrow_mut().take();
        unsafe {
            if let Some(address)=address{web.Navigate(&HSTRING::from(address.as_str()))?;}
            else{web.NavigateToString(&HSTRING::from(SAMPLE))?;}
        }
        unsafe {
            let _ = ShowWindow(self.status, SW_HIDE);
            for child in self.controls() {
                let _ = EnableWindow(child, true);
            }
        }
        self.refresh_position()?;
        if self.full.get()&&self.desired.get().is_some(){
            if let Some((ctrl,_))=self.browser.borrow().as_ref(){unsafe{let _=ctrl.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);}}
        }
        Ok(())
    }

    fn close(&self) {
        if self.closed.replace(true) {
            return;
        }
        unsafe {
            let _ = ShowWindow(self.host.0, SW_HIDE);
        }
        let pending=self.pending_link.borrow_mut().take();
        if let Some((_,_,deferral))=pending {let _=unsafe{deferral.Complete()};}
        for tab in self.parked.borrow_mut().iter_mut() {
            if let Some((ctrl,_))=tab.take(){let _=unsafe{ctrl.Close()};}
        }
        let page = self.browser.borrow_mut().take();
        if let Some((ctrl, _)) = page {
            let _ = unsafe { ctrl.Close() };
        }
    }

    fn open_link(self:&Rc<Self>) {
        let pending=self.pending_link.borrow_mut().take();
        let Some((epoch,args,deferral))=pending else{return};
        let Some(env)=self.env.borrow().clone() else {let _=unsafe{deferral.Complete()};return};
        let slot=(1..TAB_COUNT).find(|i|*i!=self.active.get()&&self.parked.borrow()[*i].is_none());
        let Some(slot)=slot.filter(|_|epoch==self.pick_epoch.get()&&self.desired.get().is_some()&&!self.closed.get()) else {let _=unsafe{deferral.Complete()};return};
        let pane=self.clone();
        let complete=deferral.clone();
        let done=CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |hr, ctrl|{
            pane.opening_tab.set(false);
            if let Some(ctrl)=ctrl {
                let result=(||{
                    hr?;
                    if pane.closed.get()||pane.desired.get().is_none()||pane.pick_epoch.get()!=epoch{return Err(fault("原标签已切换"))}
                    let web=unsafe {ctrl.CoreWebView2()?};
                    unsafe{ctrl.SetIsVisible(false)?};
                    isolate(&pane,&ctrl,&web,false)?;
                    unsafe{args.SetNewWindow(&web)?};
                    pane.parked.borrow_mut()[slot]=Some((ctrl.clone(),web));
                    if pane.select_tab(slot).is_err() {let _=pane.refresh_position();}
                    Ok(())
                })();
                if result.is_err(){let _=unsafe{ctrl.Close()};}
            }
            let _=unsafe{complete.Complete()};
            Ok(())
        }));
        self.opening_tab.set(true);
        let result=unsafe{env.CreateCoreWebView2ControllerOptions().and_then(|opts|{opts.SetIsInPrivateModeEnabled(true)?;env.CreateCoreWebView2ControllerWithOptions(self.host.0,&opts,&done)})};
        if result.is_err(){self.opening_tab.set(false);let _=unsafe{deferral.Complete()};}
    }
}

impl Drop for Pane {
    fn drop(&mut self) {
        self.close();
        let profile = self.profile.take();
        let pid = self.browser_pid.get();
        if pid != 0 {
            // Browser shutdown can retain file locks. Never wait on the UI thread.
            let _ = std::thread::Builder::new()
                .name("cc-web-lab-profile-cleanup".into())
                .spawn(move || {
                    unsafe {
                        if let Ok(process) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
                            WaitForSingleObject(process, 2500);
                            let _ = CloseHandle(process);
                        }
                    }
                    drop(profile);
                });
        }
    }
}

fn fault(text: &str) -> Error {
    Error::CallbackError(text.into())
}

fn isolate(pane: &Pane, controller: &ICoreWebView2Controller, web: &ICoreWebView2, root: bool) -> Result<()> {
    unsafe {
        controller
            .cast::<ICoreWebView2Controller4>()?
            .SetAllowExternalDrop(false)?;
        let settings = web.Settings()?;
        settings.SetAreHostObjectsAllowed(false)?;
        settings.SetIsWebMessageEnabled(false)?;
        settings.SetAreDefaultScriptDialogsEnabled(false)?;
        settings.SetAreDevToolsEnabled(true)?;
        settings.SetAreDefaultContextMenusEnabled(false)?;
        settings
            .cast::<ICoreWebView2Settings3>()?
            .SetAreBrowserAcceleratorKeysEnabled(false)?;
        let forms = settings.cast::<ICoreWebView2Settings4>()?;
        forms.SetIsPasswordAutosaveEnabled(false)?;
        forms.SetIsGeneralAutofillEnabled(false)?;
        let mut private = BOOL::default();
        let profile=web.cast::<ICoreWebView2_13>()?.Profile()?;
        profile.IsInPrivateModeEnabled(&mut private)?;
        let mut objects = BOOL::default();
        let mut messages = BOOL::default();
        settings.AreHostObjectsAllowed(&mut objects)?;
        settings.IsWebMessageEnabled(&mut messages)?;
        if !private.as_bool() || objects.as_bool() || messages.as_bool() {
            return Err(fault("无法建立独立浏览会话，已取消打开"));
        }

        apply_appearance(controller,&profile,pane.dark.get())?;
        bind_document_appearance(web,pane.dark.clone())?;

        // Handlers live for the lifetime of this controller and capture no COM references.
        let mut token = 0;
        // WebView2 reports the embedded NavigateToString document as a data URI.
        // Remember only our first static document for reload/back. No web
        // address or later data URI can populate this one-shot allowlist.
        let sample_uri = std::cell::OnceCell::new();
        let initial_sample = pane.initial_pick_sample.clone();
        let nav = NavigationStartingEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let mut ptr = PWSTR::null();
                let valid = args.Uri(&mut ptr).is_ok();
                let s = take_pwstr(ptr);
                let sample = sample_uri
                    .get_or_init(|| {
                        const PREFIX: &str = "data:text/html;charset=utf-8;base64,";
                        (root && valid
                            && s.starts_with(PREFIX)
                            && s.len() == PREFIX.len() + SAMPLE.len().div_ceil(3) * 4)
                            .then(|| s.clone())
                    })
                    .as_deref()
                    == Some(s.as_str());
                if valid && web_address(&s).is_some() { initial_sample.set(false); }
                if !valid
                    || (!sample
                        && !matches!(s.as_str(), "about:blank" | "about:srcdoc")
                        && web_address(&s).is_none())
                {
                    args.SetCancel(true)?;
                }
            }
            Ok(())
        }));
        web.add_NavigationStarting(&nav, &mut token)?;
        let pick_epoch = pane.pick_epoch.clone();
        web.add_NavigationStarting(&NavigationStartingEventHandler::create(Box::new(move |_, _| {
            pick_epoch.set(pick_epoch.get().wrapping_add(1)); Ok(())
        })), &mut token)?;
        web.add_FrameNavigationStarting(&nav, &mut token)?;
        let epoch = pane.pick_epoch.clone();
        web.add_FrameNavigationStarting(&NavigationStartingEventHandler::create(Box::new(move |_, _| {
            epoch.set(epoch.get().wrapping_add(1)); Ok(())
        })), &mut token)?;
        let key=browser_key(web);
        let weak=Rc::downgrade(&pane.frames);
        web.cast::<ICoreWebView2_4>()?.add_FrameCreated(&FrameCreatedEventHandler::create(Box::new(move |_,args|{
            if let (Some(book),Some(args))=(weak.upgrade(),args){let _=track_frame(&book,key,args.Frame()?,1);}
            Ok(())
        })),&mut token)?;
        // Route only user-initiated web links to the isolated browser pane.
        let host = pane.host.0;
        web.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(move |sender, args| {
                if let Some(a) = args {
                    a.SetHandled(true)?;
                    let mut user = BOOL::default();
                    a.IsUserInitiated(&mut user)?;
                    if !user.as_bool() { return Ok(()); }
                    let mut ptr = PWSTR::null();
                    a.Uri(&mut ptr)?;
                    if web_address(&take_pwstr(ptr)).is_some()
                        && let Some(pane) = pane_for(host)
                        && sender.as_ref().is_some_and(|sender|pane.active_is(sender))
                        && pane.desired.get().is_some()
                        && !pane.opening_tab.get()
                        && pane.pending_link.borrow().is_none()
                        && (1..TAB_COUNT).any(|i|i!=pane.active.get()&&pane.parked.borrow()[i].is_none())
                    {
                        let deferral=a.GetDeferral()?;
                        *pane.pending_link.borrow_mut() = Some((pane.pick_epoch.get(), a, deferral.clone()));
                        if PostMessageW(Some(host), OPEN_LINK, WPARAM(0), LPARAM(0)).is_err(){
                            pane.pending_link.borrow_mut().take();let _=deferral.Complete();
                        }
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
        web.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                if let Some(a) = args {
                    a.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                }
                Ok(())
            })),
            &mut token,
        )?;
        web.cast::<ICoreWebView2_4>()?.add_DownloadStarting(
            &DownloadStartingEventHandler::create(Box::new(|_, args| {
                if let Some(a) = args {
                    a.SetCancel(true)?;
                    a.SetHandled(true)?;
                }
                Ok(())
            })),
            &mut token,
        )?;
        web.cast::<ICoreWebView2_18>()?
            .add_LaunchingExternalUriScheme(
                &LaunchingExternalUriSchemeEventHandler::create(Box::new(|_, args| {
                    if let Some(a) = args {
                        a.SetCancel(true)?;
                    }
                    Ok(())
                })),
                &mut token,
            )?;
        web.cast::<ICoreWebView2_5>()?
            .add_ClientCertificateRequested(
                &ClientCertificateRequestedEventHandler::create(Box::new(|_, args| {
                    if let Some(a) = args {
                        a.SetCancel(true)?;
                        a.SetHandled(true)?;
                    }
                    Ok(())
                })),
                &mut token,
            )?;
        web.cast::<ICoreWebView2_10>()?
            .add_BasicAuthenticationRequested(
                &BasicAuthenticationRequestedEventHandler::create(Box::new(|_, args| {
                    if let Some(a) = args {
                        a.SetCancel(true)?;
                    }
                    Ok(())
                })),
                &mut token,
            )?;
        if let Ok(newer) = web.cast::<ICoreWebView2_25>() {
            newer.add_SaveAsUIShowing(
                &SaveAsUIShowingEventHandler::create(Box::new(|_, args| {
                    if let Some(a) = args {
                        a.SetCancel(true)?;
                    }
                    Ok(())
                })),
                &mut token,
            )?;
        }
        if let Ok(newer) = web.cast::<ICoreWebView2_27>() {
            newer.add_ScreenCaptureStarting(
                &ScreenCaptureStartingEventHandler::create(Box::new(|_, args| {
                    if let Some(a) = args {
                        a.SetCancel(true)?;
                        a.SetHandled(true)?;
                    }
                    Ok(())
                })),
                &mut token,
            )?;
        }

        let addr = pane.address;
        let window = pane.host.0;
        web.cast::<ICoreWebView2_11>()?.add_ContextMenuRequested(
            &ContextMenuRequestedEventHandler::create(Box::new(move |_,args|{
                if let Some(args)=args{
                    args.SetHandled(true)?;
                    let _=PostMessageW(Some(window),FOCUS_MENU,WPARAM(0),LPARAM(0));
                }
                Ok(())
            })),&mut token)?;
        // The browser's synchronous accelerator callback must not call back into
        // WebView2. Hand off to our native window procedure after returning.
        controller.add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    let mut key = 0;
                    let mut kind = COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN;
                    args.VirtualKey(&mut key)?;
                    args.KeyEventKind(&mut kind)?;
                    if let Some(pane)=pane_for(window){
                        let shift_ctrl=GetKeyState(0x10)<0&&GetKeyState(0x11)<0;
                        let command=match key{0x1b if pane.full.get()||pane.pick_armed.get()==Some(pane.pick_epoch.get())=>6,0x73 if pane.full.get()=>4,
                            0x31 if shift_ctrl=>1,0x32 if shift_ctrl=>2,0x0d if shift_ctrl=>3,0x41 if shift_ctrl=>7,0x5a if shift_ctrl=>8,_=>0};
                        if command!=0{
                            args.SetHandled(true)?;
                            if kind==COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN{
                                let mut info=COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                                args.PhysicalKeyStatus(&mut info)?;
                                if !info.WasKeyDown.as_bool(){let _=PostMessageW(Some(window),FOCUS_KEY,WPARAM(command),LPARAM(0));}
                            }
                            return Ok(());
                        }
                    }
                    if key == 0x7b {
                        args.SetHandled(true)?;
                        if kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN {
                            let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                            args.PhysicalKeyStatus(&mut status)?;
                            if !status.WasKeyDown.as_bool() {
                                let _ = PostMessageW(Some(window), DEVTOOLS, WPARAM(0), LPARAM(0));
                            }
                        }
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
        let pick_epoch = pane.pick_epoch.clone();
        web.add_SourceChanged(
            &SourceChangedEventHandler::create(Box::new(move |sender, _| {
                if let Some(sender) = sender.filter(|sender|pane_for(window).is_some_and(|p|p.active_is(sender))) {
                    pick_epoch.set(pick_epoch.get().wrapping_add(1));
                    let mut raw = PWSTR::null();
                    sender.Source(&mut raw)?;
                    let value = web_address(&take_pwstr(raw));
                    SetWindowTextW(
                        addr,
                        &HSTRING::from(value.as_ref().map_or("", |u| u.as_str())),
                    )?;
                }
                Ok(())
            })),
            &mut token,
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
