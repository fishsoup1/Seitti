use super::*;
use super::chrome::FOCUS_TOP_CSS;
use std::time::{Duration, Instant};
use windows::Win32::{
    Foundation::POINT,
    System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize},
    UI::HiDpi::GetDpiForWindow,
};

fn until(mut check: impl FnMut() -> bool) -> bool {
    let end = Instant::now() + Duration::from_secs(15);
    while Instant::now() < end {
        if check() {
            return true;
        }
        let mut msg = MSG::default();
        unsafe {
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
                if Instant::now() > end {
                    break;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(16));
    }
    false
}

fn picker_call(raw:isize,action:crate::web_lab::PickAction)->super::super::PickResult {
    let (sender, mut receiver)=tokio::sync::mpsc::channel(1);
    pick(raw,action,sender);
    let mut result=None;
    assert!(until(|| { result=receiver.try_recv().ok();result.is_some() }),"picker IPC result");
    result.unwrap()
}

fn point_at(web:&ICoreWebView2, script:&str)->Vec<f64> {
    let (tx,rx)=std::sync::mpsc::channel();
    let done=ExecuteScriptCompletedHandler::create(Box::new(move |status,result| {
        status?;let _=tx.send(result);Ok(())
    }));
    unsafe { web.ExecuteScript(&HSTRING::from(script), &done).unwrap(); }
    let mut xy=String::new();
    assert!(until(|| { if let Ok(r)=rx.try_recv(){ xy=r;true } else {false} }));
    serde_json::from_str(&xy).unwrap()
}

// Used only by the native test harness, never the app. This delivers ordinary
// trusted input and screenshots of the private loopback fixture.
fn cdp(web:&ICoreWebView2, method:&str, params:serde_json::Value)->serde_json::Value{
    let (tx,rx)=std::sync::mpsc::channel();
    let done=CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |status,result| {
        status?;let _=tx.send(result);Ok(())
    }));
    unsafe { web.CallDevToolsProtocolMethod(&HSTRING::from(method),&HSTRING::from(params.to_string()),&done).unwrap(); }
    let mut response=String::new();
    assert!(until(|| {if let Ok(s)=rx.try_recv(){response=s;true}else{false}}),"CDP {method}");
    serde_json::from_str(&response).unwrap()
}
fn mouse(web:&ICoreWebView2,x:f64,y:f64,button:&str){
    for kind in ["mousePressed","mouseReleased"]{
        let _=cdp(web,"Input.dispatchMouseEvent",serde_json::json!({"type":kind,"x":x,"y":y,"button":button,"clickCount":1}));
    }
}
fn click_at(web:&ICoreWebView2,script:&str){let a=point_at(web,script);mouse(web,a[0],a[1],"left")}
fn right_at(web:&ICoreWebView2,script:&str){let a=point_at(web,script);mouse(web,a[0],a[1],"right")}

fn node_with(value:&serde_json::Value,attribute:&str,expected:&str)->Option<i64>{
    if value["attributes"].as_array().is_some_and(|a|a.chunks_exact(2).any(|q|q[0]==attribute&&q[1]==expected)){
        return value["nodeId"].as_i64()
    }
    for key in ["children","shadowRoots"] {
        if let Some(nodes)=value[key].as_array(){
            for child in nodes {if let Some(id)=node_with(child,attribute,expected){return Some(id)}}
        }
    }
    None
}
fn toolbox_style(web:&ICoreWebView2,key:&str,name:&str)->String{
    let _=cdp(web,"DOM.enable",serde_json::json!({}));
    let _=cdp(web,"CSS.enable",serde_json::json!({}));
    let tree=cdp(web,"DOM.getDocument",serde_json::json!({"depth":-1,"pierce":true}));
    let id=node_with(&tree["root"],"class",key).unwrap_or_else(||panic!("missing toolbar element: {key}"));
    let styles=cdp(web,"CSS.getComputedStyleForNode",serde_json::json!({"nodeId":id}));
    styles["computedStyle"].as_array().unwrap().iter().find(|p|p["name"]==name).unwrap()["value"].as_str().unwrap().to_owned()
}
fn toolbox_box(web:&ICoreWebView2,attr:&str,key:&str)->Vec<f64>{
    let tree=cdp(web,"DOM.getDocument",serde_json::json!({"depth":-1,"pierce":true}));
    let id=node_with(&tree["root"],attr,key).unwrap_or_else(||panic!("missing toolbar element: {key}"));
    let result=cdp(web,"DOM.getBoxModel",serde_json::json!({"nodeId":id}));
    serde_json::from_value(result["model"]["border"].clone()).unwrap()
}
fn tool_click(web:&ICoreWebView2,key:&str){
    let a=toolbox_box(web,"data-cmd",key);mouse(web,(a[0]+a[2])/2.,(a[1]+a[5])/2.,"left");
}
fn shot(web:&ICoreWebView2,name:&str){
    if let Some(folder)=std::env::var_os("CC_PICKER_QA_DIR"){
        let val=cdp(web,"Page.captureScreenshot",serde_json::json!({"format":"png","fromSurface":true}));
        let png=val["data"].as_str().unwrap();
        std::fs::write(std::path::PathBuf::from(folder).join(format!("{name}.b64")),png).unwrap();
    }
}

fn sample_click(web:&ICoreWebView2, selector:&str) {
    assert!(matches!(selector,"article"|"article h2"));
    right_at(web,&format!("(() => {{ const r=document.querySelector('{selector}').getBoundingClientRect();return [r.left+3,r.top+3]; }})()"));
}

const MEDIA_RGB:&str="(() => {const dark=matchMedia('(prefers-color-scheme: dark)').matches; const bg=getComputedStyle(document.body).backgroundColor; return [Number(dark),...bg.match(/\\d+/g).map(Number)];})()";

fn wait_page_color(web:&ICoreWebView2,code:&str,expected:&[f64]){
    let mut last=Vec::new();
    assert!(until(|| {last=point_at(web,code); last==expected}),"WebView2 theme event not rendered: expected {expected:?}, received {last:?}");
}

fn cross_scheme(pane:&Pane,web:&ICoreWebView2)->Option<Vec<u64>>{
    for frame in frame_scripts(pane,web) {
        let (tx,rx)=std::sync::mpsc::channel();
        let handler=ExecuteScriptCompletedHandler::create(Box::new(move |status,result|{
            status?;let _=tx.send(result);Ok(())
        }));
        let code=format!("location.pathname==='/child'?{MEDIA_RGB}:null");
        if unsafe {frame.ExecuteScript(&HSTRING::from(code),&handler)}.is_err(){continue}
        let mut result=None;
        if until(|| {result=rx.try_recv().ok();result.is_some()}) {
            if let Some(out)=result.and_then(|s|serde_json::from_str::<Vec<u64>>(&s).ok()) {return Some(out);}
        }
    }
    None
}

fn assert_native_appearance(controller:&ICoreWebView2Controller,dark:bool){
    let mut bg=COREWEBVIEW2_COLOR::default();
    let mut scheme=COREWEBVIEW2_PREFERRED_COLOR_SCHEME::default();
    unsafe{
        controller.cast::<ICoreWebView2Controller2>().unwrap().DefaultBackgroundColor(&mut bg).unwrap();
        controller.CoreWebView2().unwrap().cast::<ICoreWebView2_13>().unwrap().Profile().unwrap().PreferredColorScheme(&mut scheme).unwrap();
    }
    assert_eq!(scheme,if dark {COREWEBVIEW2_PREFERRED_COLOR_SCHEME_DARK} else {COREWEBVIEW2_PREFERRED_COLOR_SCHEME_LIGHT});
    let expected=if dark {15} else {255};
    assert_eq!((bg.A,bg.R,bg.G,bg.B),(255,expected,expected,expected),"controller blank paint follows app");
}

fn title_is(web:&ICoreWebView2, expected:&str) -> bool {
    let mut title = PWSTR::null();
    unsafe { web.DocumentTitle(&mut title).is_ok() && take_pwstr(title) == expected }
}

fn frame_and_popup_fixture(raw:isize,web:&ICoreWebView2) {
    use std::{io::{Read,Write}, net::{TcpListener,Ipv4Addr}, sync::{Arc,atomic::{AtomicBool,Ordering}}};
    use super::super::PickAction::{Arm,Single,AuthorSingle,Read as PickRead,SelectAll,Children,Undo,Pulse,Verify};
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST,0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let address=listener.local_addr().unwrap();
    let stop=Arc::new(AtomicBool::new(false));
    let stopping=stop.clone();
    let server=std::thread::spawn(move || {
        while !stopping.load(Ordering::Relaxed) {
            let Ok((mut conn,_))=listener.accept() else {std::thread::sleep(Duration::from_millis(10));continue};
            let _=conn.set_read_timeout(Some(Duration::from_secs(1)));
            let mut buf=[0;2048];
            let Ok(n)=conn.read(&mut buf) else {continue};
            let req=String::from_utf8_lossy(&buf[..n]);
            let body=if req.starts_with("GET /child ") {
                "<title>Cross frame</title><style>:root{color-scheme:light dark}body{margin:0;background:rgb(255,255,255);color:rgb(20,20,20)}@media(prefers-color-scheme:dark){body{background:rgb(19,19,19);color:rgb(240,240,240)}}article{height:62px;padding:12px;box-sizing:border-box}h2{margin:0}</style><main><section><article><h2>Cross one</h2></article><article><h2>Cross two</h2></article></section></main>".to_owned()
            }else if req.starts_with("GET /next ") {
                "<meta charset='utf-8'><title>Picker next</title><style>body{margin:0;background:#f5f6f9;color:#222942;font:15px/1.5 system-ui,sans-serif}header{padding:23px 30px;font-weight:700;color:#1d305e;background:#fff;border-bottom:1px solid #d8dce7}main{padding:24px 30px}section{display:grid;grid-template-columns:repeat(2, minmax(115px,1fr));max-width:560px;gap:14px}article{min-height:100px;padding:16px;background:#fff;border:1px solid #e0e4ed;border-radius:6px}h2{font-size:19px}h2,p{margin:0}p{margin-top:9px;color:#4a556c}.promo{background:#ebedf3}span[aria-hidden]{display:none}</style><header>图书目录　/　本机验收样本</header><main><section><article id='first' class='book special'><h2>Next one</h2><p>11<span aria-hidden='true'>hidden</span></p></article><article class='promo'><h2>Ad</h2><p>99</p></article><article id='second' class='book special'><h2>Next two</h2><p>12</p></article><article id='third' class='book normal'><h2>Next three</h2><p>13</p></article></section></main>".to_owned()
            } else {
                "<meta charset='utf-8'><title>Picker initial</title><style>:root{color-scheme:light dark}body{background:rgb(255,255,255);color:rgb(20,20,20);font:15px system-ui}a{color:inherit}@media(prefers-color-scheme:dark){body{background:rgb(19,19,19);color:rgb(240,240,240)}}</style><a href='/next' target='_blank'>打开固定浅色样本</a><br><iframe title='test frame' style='width:360px;height:180px' srcdoc='<style>:root{color-scheme:light dark}body{background:rgb(255,255,255)}@media(prefers-color-scheme:dark){body{background:rgb(19,19,19)}}article{padding:12px}</style><main><section><article><h2>Frame one</h2></article><article><h2>Frame two</h2></article></section></main>'></iframe><br><iframe id='cross' style='width:360px;height:160px' src='CROSS_URL'></iframe><script>addEventListener('load',()=>{window.open('/next');document.title='Picker fixture'})</script>".replace("CROSS_URL",&format!("http://localhost:{}/child",address.port()))
            };
            let _=write!(conn,"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body);
        }
    });
    struct Stop(Arc<AtomicBool>,Option<std::thread::JoinHandle<()>>);
    impl Drop for Stop {fn drop(&mut self){self.0.store(true,Ordering::Relaxed);let _=self.1.take().unwrap().join();}}
    let _stop=Stop(stop,Some(server));
    let pane=STATE.with(|s|s.borrow().pane.clone()).unwrap();
    let mut client=RECT::default();
    unsafe{GetClientRect(pane.parent,&mut client).unwrap();}
    let dpi=unsafe{GetDpiForWindow(pane.parent)}.max(96) as i32;
    let bounds=Bounds{left:(56*dpi+95)/96,top:(FOCUS_TOP_CSS*dpi+95)/96,right:client.right,bottom:client.bottom};
    update(raw,Update::Show{seq:7,bounds,address:Some(format!("http://{address}/")),full:true}).unwrap();
    assert!(until(|| title_is(web,"Picker fixture")),"local fixture did not load");
    assert_geometry(pane.parent,pane.host.0,bounds);
    let ctrl=pane.browser.borrow().as_ref().unwrap().0.clone();
    let palette_js=format!("(() => {{let w=document.querySelector('iframe').contentWindow;return [Number(w.matchMedia('(prefers-color-scheme: dark)').matches), ...w.getComputedStyle(w.document.body).backgroundColor.match(/\\d+/g).map(Number)];}})()");
    assert_eq!(point_at(web,MEDIA_RGB),vec![1.,19.,19.,19.]);
    assert_eq!(point_at(web,&palette_js),vec![1.,19.,19.,19.]);
    assert!(until(||cross_scheme(&pane,web)==Some(vec![1,19,19,19])),"cross-origin fixture did not paint dark");
    assert_native_appearance(&ctrl,true);
    shot(web,"responsive-dark-main-and-iframes");
    let mut area=RECT::default();
    unsafe{
        ctrl.Bounds(&mut area).unwrap();
        assert_eq!(area,RECT{left:0,top:0,right:client.right-bounds.left,bottom:client.bottom-bounds.top},"browser fills only the area right of the sidebar and below the trusted toolbar");
        assert!(!IsWindowVisible(pane.address).as_bool(),"native toolbar is not visible");
        assert!(!IsWindowVisible(pane.status).as_bool(),"native status is not visible");
        let mut menu=BOOL::default();
        web.Settings().unwrap().AreDefaultContextMenusEnabled(&mut menu).unwrap();
        assert!(menu.as_bool(),"WebView2 must allow the host custom menu event");
    }
    let expanded=Bounds{left:(194*dpi+95)/96,..bounds};
    update(raw,Update::Show{seq:8,bounds:expanded,address:None,full:true}).unwrap();
    assert_geometry(pane.parent,pane.host.0,expanded);
    assert!(title_is(web,"Picker fixture"),"rail expansion must not navigate");
    update(raw,Update::Show{seq:9,bounds,address:None,full:true}).unwrap();
    assert_geometry(pane.parent,pane.host.0,bounds);
    let route=Rc::new(Cell::new(false));
    let transferred=route.clone();
    bind_focus(raw,move |event|{if matches!(event,FocusCommand::Escape){transferred.set(true);}});
    unsafe {
        SendMessageW(pane.host.0,FOCUS_KEY,Some(WPARAM(6)),Some(LPARAM(0)));
        assert!(route.get(),"Escape reaches the workbench route");
        SendMessageW(pane.host.0,FOCUS_KEY,Some(WPARAM(4)),Some(LPARAM(0)));
        assert!(IsWindowVisible(pane.address).as_bool(),"native address toolbar works on demand");
        SendMessageW(pane.host.0,FOCUS_KEY,Some(WPARAM(4)),Some(LPARAM(0)));
        assert!(!IsWindowVisible(pane.address).as_bool(),"native address toolbar can be hidden again");
    }
    assert_eq!(picker_call(raw,Arm).unwrap(),true);
    right_at(web,"(() => {const f=document.querySelector('iframe');const r=f.getBoundingClientRect(), t=f.contentDocument.querySelector('article').getBoundingClientRect();return [r.left+f.clientLeft+t.left+3,r.top+f.clientTop+t.top+3]})()");
    assert_eq!(picker_call(raw,SelectAll).unwrap()["matched"],2);
    right_at(web,"(() => {const f=document.querySelector('iframe');const r=f.getBoundingClientRect(), t=f.contentDocument.querySelector('article h2').getBoundingClientRect();return [r.left+f.clientLeft+t.left+3,r.top+f.clientTop+t.top+3]})()");
    let picked=picker_call(raw,PickRead).unwrap();
    assert_eq!(picked["selection"]["inFrame"],true);
    assert_eq!(picked["selection"]["rows"][0]["values"][0],"Frame one");
    assert_eq!(picker_call(raw,Arm).unwrap(),true);
    right_at(web,"(() => {const f=document.querySelector('#cross');const r=f.getBoundingClientRect();return [r.left+f.clientLeft+3,r.top+f.clientTop+3]})()");
    assert_eq!(picker_call(raw,SelectAll).unwrap()["matched"],2);
    right_at(web,"(() => {const f=document.querySelector('#cross');const r=f.getBoundingClientRect();return [r.left+f.clientLeft+16,r.top+f.clientTop+16]})()");
    let cross=picker_call(raw,PickRead).unwrap();
    assert_eq!(cross["selection"]["inFrame"],true);
    assert_eq!(cross["selection"]["rows"][0]["values"][0],"Cross one");
    click_at(web,"(() => {const r=document.querySelector('a').getBoundingClientRect();return [r.left+3,r.top+3]})()");
    let pane=STATE.with(|s|s.borrow().pane.clone()).unwrap();
    assert!(until(|| pane.browser.borrow().as_ref().is_some_and(|(_,page)|title_is(page,"Picker next"))),"user-clicked popup stayed blocked");
    let next=pane.browser.borrow().as_ref().unwrap().1.clone();
    assert_eq!(pane.active.get(),1);
    assert!(title_is(web,"Picker fixture"));
    let next_ctrl=pane.browser.borrow().as_ref().unwrap().0.clone();
    assert_eq!(point_at(&next,MEDIA_RGB),vec![1.,245.,246.,249.],"fixed site preserves authored colors");
    assert_native_appearance(&next_ctrl,true);
    shot(&next,"fixed-light-site-in-dark-app");
    assert_eq!(point_at(web,MEDIA_RGB),vec![1.,19.,19.,19.],"original tab retained its native theme");
    assert_native_appearance(&ctrl,true);
    let original=point_at(&next,"(() => { const s=getComputedStyle(document.body);return s.backgroundColor.match(/\\d+/g).map(Number); })()");
    assert_eq!(picker_call(raw,AuthorSingle).unwrap(),true);
    assert_eq!(toolbox_style(&next,"tooltips","background-color"),"rgb(255, 255, 255)");
    assert_eq!(toolbox_style(&next,"tooldrag","background-color"),"rgb(246, 247, 248)");
    assert_eq!(toolbox_style(&next,"realcontent","color"),"rgb(63, 63, 70)");
    click_at(&next,"(() => {const r=document.querySelector('article h2').getBoundingClientRect();return [r.left+3,r.top+3]})()");
    assert_eq!(point_at(&next,"(() => { const e=document.querySelector('#first h2');return [e.style.outlineStyle==='solid'?1:0,e.style.backgroundColor?1:0]; })()"),vec![1.,0.]);
    assert_eq!(point_at(&next,"(() => { const s=getComputedStyle(document.body);return s.backgroundColor.match(/\\d+/g).map(Number); })()"),original);
    shot(&next,"author-picking");
    let authored=picker_call(raw,PickRead).unwrap();
    assert_eq!(authored["selection"]["rows"][0]["values"][0],"Next one");
    assert_eq!(picker_call(raw,Single).unwrap(),true);
    sample_click(&next,"article h2");
    let single=picker_call(raw,PickRead).unwrap();
    assert_eq!(single["selection"]["single"],true);
    assert_eq!(single["selection"]["rows"].as_array().unwrap().len(),1);
    assert_eq!(single["selection"]["rows"][0]["values"][0],"Next one");
    assert_eq!(picker_call(raw,Arm).unwrap(),true);
    sample_click(&next,"article h2");
    assert!(picker_call(raw,PickRead).unwrap_err().contains("选中全部"));
    let (tx,rx)=std::sync::mpsc::channel();
    let mark=ExecuteScriptCompletedHandler::create(Box::new(move |status,json| {
        status?;let _=tx.send(json);Ok(())
    }));
    unsafe{next.ExecuteScript(w!("Array.from(document.querySelectorAll('article.book h2')).every(e=>e.style.outlineWidth==='2px') && !document.querySelector('.promo h2').style.outline && document.querySelector('#first h2').style.backgroundColor.includes('56, 189, 248') && document.querySelector('#third h2').style.boxShadow.includes('37, 99, 235')"),&mark).unwrap();}
    assert!(until(||rx.try_recv().is_ok_and(|r|r=="true")),"only related candidates should be visibly highlighted");
    shot(&next,"opera-candidates");
    let opened=toolbox_box(&next,"class","tooltips");
    tool_click(&next,"collapse");
    let folded=toolbox_box(&next,"class","tooltips collapsed");
    assert!(folded[5]-folded[1]<opened[5]-opened[1]);
    tool_click(&next,"collapse");
    // Drag the real title bar using Chromium input; the main page stays put.
    let bar=toolbox_box(&next,"class","tooldrag");
    let (x,y)=(bar[0]+24.,bar[1]+12.);
    for (kind,dy) in [("mousePressed",0.),("mouseMoved",-130.),("mouseReleased",-130.)]{
        let _=cdp(&next,"Input.dispatchMouseEvent",serde_json::json!({"type":kind,"x":x,"y":y+dy,"button":"left","buttons":if kind=="mouseReleased"{0}else{1},"clickCount":1}));
    }
    let moved=toolbox_box(&next,"class","tooltips");
    assert!(moved[1]<opened[1]-70.,"title drag must move the panel: start {:?}, end {:?}, bar {:?}",opened,moved,bar);
    let narrow=Bounds{right:bounds.left+290,..bounds};
    pane.place(Some(narrow)).unwrap();
    let narrow_geom=toolbox_box(&next,"class","tooltips");
    assert!(narrow_geom[0]>=0.&&narrow_geom[2]<=291.,"toolbox stays inside narrow pane");
    shot(&next,"opera-narrow");
    pane.place(Some(bounds)).unwrap();
    right_at(&next,"(() => {const r=document.querySelector('#second h2').getBoundingClientRect();return [r.left+3,r.top+3]})()");
    assert_eq!(picker_call(raw,SelectAll).unwrap()["matched"],2);
    assert_eq!(picker_call(raw,Undo).unwrap()["undone"],true);
    assert_eq!(picker_call(raw,Undo).unwrap()["undone"],true);
    assert_eq!(picker_call(raw,SelectAll).unwrap()["matched"],3);
    assert_eq!(picker_call(raw,Undo).unwrap()["undone"],true);
    right_at(&next,"(() => {const r=document.querySelector('#second h2').getBoundingClientRect();return [r.left+3,r.top+3]})()");
    tool_click(&next,"selectall");
    assert_eq!(picker_call(raw,Pulse).unwrap()["command"],"selectall");
    assert_eq!(picker_call(raw,SelectAll).unwrap()["matched"],2);
    tool_click(&next,"children");
    assert_eq!(picker_call(raw,Pulse).unwrap()["command"],"children");
    assert_eq!(picker_call(raw,Children).unwrap()["fields"],2);
    shot(&next,"opera-confirmed");
    tool_click(&next,"preview");
    assert_eq!(picker_call(raw,Pulse).unwrap()["command"],"preview");
    let picked=picker_call(raw,PickRead).unwrap();
    assert_eq!(picked["selection"]["rows"].as_array().unwrap().len(),2);
    assert_eq!(picked["selection"]["rows"][0]["values"][0],"Next one");
    assert_eq!(picked["selection"]["rows"][1]["values"][0],"Next two");
    assert_eq!(picked["selection"]["rows"][0]["values"][1],"11");
    assert_eq!(picked["selection"]["rows"][1]["values"][1],"12");
    assert_eq!(picked["selection"]["groupClass"],"special");
    // Persist the verified CSS shape in a fresh library. The fixture sample is
    // deliberately not part of storage and must be supplied again for a trial.
    let temp=tempfile::tempdir().unwrap();
    let library=opensilk::store::Library::open(temp.path()).unwrap();
    let ir=serde_json::json!({
        "version":"1.0","name":"picker acceptance","startUrl":"https://draft.example.invalid/",
        "nodes":[{"id":"start","type":"navigate","url":"https://draft.example.invalid/"},
                 {"id":"rows","type":"extract","itemSelector":format!("body > :nth-child(1) > :nth-child(1) > article.{}",picked["selection"]["groupClass"].as_str().unwrap()),
                  "selectorType":"css","fields":[{"name":"title","selector":":scope > :nth-child(1)","extract":"text","selectorType":"css"},
                                                 {"name":"price","selector":":scope > :nth-child(2)","extract":"text","selectorType":"css"}]}]
    });
    let saved=library.save(&ir,"","").unwrap();
    let id=saved["id"].as_str().unwrap();
    drop(library);
    let reopened=opensilk::store::Library::open(temp.path()).unwrap().read(id).unwrap();
    assert_eq!(reopened["ir"],ir);
    assert!(reopened.get("sample").is_none());
    assert_eq!(picker_call(raw,Verify).unwrap(),true);
    assert!(picker_call(raw,Verify).is_err(),"preview confirmation must be one-time");
    pane.press(pane.tabs[0]);
    assert!(pane.active_is(web));
    pane.press(pane.tabs[1]);
    assert!(pane.active_is(&next));
    pane.press(pane.close_tab);
    assert!(pane.active_is(web));
    assert!(pane.parked.borrow()[1].is_none());
    println!("rightOfSidebar=true collapsedAndExpanded=true nativeChromeHidden=true onDemandChrome=true escapeRoute=true typedNavigation=true nativeSingle=true nativeBatch=true previewGuard=true highlighted=true toolboxFold=true toolboxDrag=true toolboxNarrow=true refined=true undo=true visibleFields=true oneTimeReview=true rulesReopen=true nativeFrame=true crossOriginFrame=true realNewTab=true sameThemeFrames=true extraTabAndOriginalKeepNativeTheme=true fixedSiteNotInverted=true backgroundPopupBlocked=true originalRetained=true");
}

fn developer_window(pid: u32) -> bool {
    unsafe extern "system" fn scan(hwnd: HWND, arg: LPARAM) -> BOOL {
        unsafe {
            let test = &mut *(arg.0 as *mut (u32, bool));
            let mut owner = 0;
            GetWindowThreadProcessId(hwnd, Some(&mut owner));
            if owner == test.0 && IsWindowVisible(hwnd).as_bool() {
                let mut caption = [0; 256];
                let len = GetWindowTextW(hwnd, &mut caption) as usize;
                let title = String::from_utf16_lossy(&caption[..len]).to_lowercase();
                if title.contains("devtools")
                    || title.contains("开发者工具")
                    || title.contains("开发人员工具")
                {
                    test.1 = true;
                }
            }
            BOOL(1)
        }
    }
    let mut state = (pid, false);
    unsafe {
        let _ = EnumWindows(Some(scan), LPARAM((&mut state as *mut _) as isize));
    }
    state.1
}

fn requested(parent: HWND) -> Bounds {
    let mut r = RECT::default();
    unsafe { GetClientRect(parent, &mut r).unwrap() };
    let dpi = unsafe { GetDpiForWindow(parent) } as i32;
    Bounds {
        left: r.right * 51 / 100,
        top: 97 * dpi / 96,
        right: r.right - 1,
        bottom: r.bottom - 35 * dpi / 96,
    }
}

fn assert_geometry(parent: HWND, child: HWND, expect: Bounds) {
    let mut r = RECT::default();
    let mut at = POINT::default();
    unsafe {
        assert_eq!(GetParent(child).unwrap(), parent);
        assert_ne!(GetWindowLongW(child, GWL_STYLE) as u32 & WS_CHILD.0, 0);
        assert!(IsChild(parent, child).as_bool());
        GetWindowRect(child, &mut r).unwrap();
        assert!(ClientToScreen(parent, &mut at).as_bool());
    }
    assert_eq!(
        Bounds {
            left: r.left - at.x,
            top: r.top - at.y,
            right: r.right - at.x,
            bottom: r.bottom - at.y
        },
        expect
    );
    println!("embeddedBounds={expect:?}");
}

#[test]
#[ignore = "Requires an interactive Windows desktop and Edge WebView2"]
fn web_lab_embeds_resizes_hides_closes_and_opens_native_devtools() {
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().unwrap();
        let _apartment = Apartment;
        let parent = Frame(
            CreateWindowExW(
                Default::default(),
                w!("STATIC"),
                w!("OpenSilk · offline native test"),
                WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
                70,
                70,
                1300,
                840,
                None,
                None,
                Some(HINSTANCE(GetModuleHandleW(None).unwrap().0)),
                None,
            )
            .unwrap(),
        );
        let root = parent.0;
        let raw = root.0 as isize;
        let _ = ShowWindow(root, SW_SHOWNOACTIVATE);
        let first = requested(root);
        update(
            raw,
            Update::Show {
                seq: 1,
                bounds: first,
                address: None,
                full: false,
            },
        )
        .unwrap();
        let p = STATE.with(|s| s.borrow().pane.clone()).unwrap();
        let child = p.host.0;
        assert_geometry(root, child, first);
        assert!(
            until(|| {
                let Some((_, web)) = p.browser.borrow().clone() else {
                    return false;
                };
                let mut title = PWSTR::null();
                web.DocumentTitle(&mut title).is_ok() && take_pwstr(title) == "OpenSilk · 本地示例"
            }),
            "WebView2 did not render the offline sample"
        );
        println!(
            "sameParent=true sample=loaded dpi={}",
            GetDpiForWindow(root)
        );

        {
            use super::super::PickAction::{Arm,Cancel,Read,SelectAll,Verify};
            let (_,web)=p.browser.borrow().clone().unwrap();
            assert_eq!(picker_call(raw,Arm).unwrap(),true);
            assert!(picker_call(raw,Read).is_err());
            sample_click(&web,"article");
            assert_eq!(picker_call(raw,SelectAll).unwrap()["matched"],3);
            sample_click(&web,"article h2");
            let pick=picker_call(raw,Read).unwrap();
            assert_eq!(pick["selection"]["rows"].as_array().unwrap().len(),3);
            assert_eq!(pick["selection"]["rows"][0]["values"][0],"石墨色笔记本");
            p.place(None).unwrap();p.place(Some(first)).unwrap();
            assert!(picker_call(raw,Verify).is_err());
            assert_eq!(picker_call(raw,Arm).unwrap(),true);
            assert_eq!(picker_call(raw,Cancel).unwrap(),true);
            assert!(picker_call(raw,Read).is_err());
            assert_eq!(picker_call(raw,Arm).unwrap(),true);
            p.pick_epoch.set(p.pick_epoch.get().wrapping_add(1));
            assert!(picker_call(raw,Read).unwrap_err().contains("重新开启"));
            assert_eq!(picker_call(raw,Cancel).unwrap(),true);
            println!("nativePicker=3 rows; empty/leave/cancel/history invalidation passed");
        }

        SetWindowPos(
            root,
            None,
            0,
            0,
            1030,
            730,
            SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
        )
        .unwrap();
        let resized = requested(root);
        update(
            raw,
            Update::Show {
                seq: 2,
                bounds: resized,
                address: None,
                full: false,
            },
        )
        .unwrap();
        assert_geometry(root, child, resized);
        let _ = ShowWindow(root, SW_MAXIMIZE);
        let maximized = requested(root);
        update(
            raw,
            Update::Show {
                seq: 3,
                bounds: maximized,
                address: None,
                full: false,
            },
        )
        .unwrap();
        assert_geometry(root, child, maximized);
        let _ = ShowWindow(root, SW_RESTORE);
        let restored = requested(root);
        update(
            raw,
            Update::Show {
                seq: 4,
                bounds: restored,
                address: None,
                full: false,
            },
        )
        .unwrap();
        assert_geometry(root, child, restored);
        let _ = ShowWindow(root, SW_MINIMIZE);
        assert!(!IsWindowVisible(child).as_bool());
        let _ = ShowWindow(root, SW_RESTORE);
        assert!(IsWindowVisible(child).as_bool());
        assert_geometry(root, child, restored);

        update(raw, Update::Hide { seq: 5 }).unwrap();
        update(
            raw,
            Update::Show {
                seq: 4,
                bounds: restored,
                address: None,
                full: false,
            },
        )
        .unwrap();
        assert!(!IsWindowVisible(child).as_bool());
        update(
            raw,
            Update::Show {
                seq: 6,
                bounds: restored,
                address: None,
                full: false,
            },
        )
        .unwrap();
        assert!(IsWindowVisible(child).as_bool());
        assert_geometry(root, child, restored);
        let (ctrl, web) = p.browser.borrow().clone().unwrap();
        let mut objects = BOOL::default();
        let mut messaging = BOOL::default();
        web.Settings()
            .unwrap()
            .AreHostObjectsAllowed(&mut objects)
            .unwrap();
        web.Settings()
            .unwrap()
            .IsWebMessageEnabled(&mut messaging)
            .unwrap();
        assert!(!objects.as_bool() && !messaging.as_bool());
        let mut owner = HWND::default();
        ctrl.ParentWindow(&mut owner).unwrap();
        assert_eq!(owner, child);
        let (sent, done) = std::sync::mpsc::channel();
        let mut token = 0;
        web.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                let mut ok = BOOL::default();
                if let Some(args) = args {
                    args.IsSuccess(&mut ok)?;
                }
                let _ = sent.send(ok.as_bool());
                Ok(())
            })),
            &mut token,
        )
        .unwrap();
        p.press(p.reload);
        assert!(until(|| done.try_recv().is_ok_and(|ok| ok)));
        web.remove_NavigationCompleted(token).unwrap();
        let mut pid = 0;
        web.BrowserProcessId(&mut pid).unwrap();
        assert_ne!(pid, 0);
        assert!(!developer_window(pid));
        // Exercise the actual edit-control F12 handler, not a DevTools protocol.
        SendMessageW(p.address, WM_KEYDOWN, Some(WPARAM(0x7b)), Some(LPARAM(1)));
        assert!(
            until(|| developer_window(pid)),
            "native Edge DevTools did not open"
        );
        println!("nativeF12=verified hostObjects=false webMessages=false");
        frame_and_popup_fixture(raw,&web);
        drop((p, ctrl, web));

        update(raw, Update::Close { seq: 10 }).unwrap();
        assert!(until(
            || !IsWindow(Some(child)).as_bool() && !developer_window(pid)
        ));
        assert!(IsWindow(Some(root)).as_bool());
        update(
            raw,
            Update::Show {
                seq: 11,
                bounds: restored,
                address: None,
                full: false,
            },
        )
        .unwrap();
        update(raw, Update::Close { seq: 12 }).unwrap();
        update(
            raw,
            Update::Show {
                seq: 11,
                bounds: restored,
                address: None,
                full: false,
            },
        )
        .unwrap();
        assert!(STATE.with(|s| s.borrow().pane.is_none()));
        // Exercise the other theme in its own fresh browser session. Existing pages
        // are not forcibly reloaded when a native window theme changes.
        update_with_appearance(raw,Update::Show{seq:13,bounds:restored,address:None,full:false},false).unwrap();
        assert!(until(||STATE.with(|slot|slot.borrow().pane.as_ref().is_some_and(|pane|
            pane.browser.borrow().as_ref().is_some_and(|(_,web)|title_is(web,"OpenSilk · 本地示例"))))));
        let light=STATE.with(|slot|slot.borrow().pane.clone()).unwrap();
        let (light_ctrl,light_web)=light.browser.borrow().clone().unwrap();
        assert_native_appearance(&light_ctrl,false);
        wait_page_color(&light_web,
          "(() => {const a=getComputedStyle(document.documentElement).backgroundColor.match(/\\d+/g).map(Number);return [Number(matchMedia('(prefers-color-scheme: dark)').matches),...a]})()",
          &[0.,248.,248.,248.]);
        shot(&light_web,"fresh-light-browser");
        update(raw,Update::Close{seq:14}).unwrap();
        println!("hiddenRetained=true lateShowRejected=true closeMainUnaffected=true freshLightBrowser=true");
        // Let the canceled startup callback release its temporary profile.
        let mut empty = 0;
        until(|| {
            empty += 1;
            empty >= 42
        });
    }
}

#[test]
fn focus_geometry_reserves_the_sidebar_at_each_dpi() {
    for dpi in [96, 106, 120, 144, 192] {
        let area = RECT {left:0,top:0,right:1010*dpi/96,bottom:666*dpi/96};
        let min_focus_top = (FOCUS_TOP_CSS*dpi + 95)/96;
        let max_focus_top = (FOCUS_TOP_CSS*dpi + 95)/96 + 1;
        for rail in [56, 194, 324] {
            let left = (rail*dpi+95)/96;
            for top in [0, min_focus_top, max_focus_top] {
                let b = Bounds {left,top,right:area.right+2,bottom:area.bottom+1};
                assert_eq!(clipped_rect(area,b,dpi,true),Some(RECT{left,top,right:area.right,bottom:area.bottom}));
            }
            let above = Bounds {left,top:min_focus_top-1,right:area.right,bottom:area.bottom};
            assert!(clipped_rect(area,above,dpi,true).is_none());
            let overlap = Bounds {left:left-1,top:min_focus_top,right:area.right,bottom:area.bottom};
            assert!(clipped_rect(area,overlap,dpi,true).is_none());
        }
    }
}

// Real desktop can opt in without opening or reusing the installed application.
#[test]
#[ignore = "Requires the local Edge WebView2 runtime and a Windows desktop"]
fn narrow_preview_keeps_the_same_document_offline() {
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().unwrap();
        let _apartment = Apartment;
        let parent = Frame(
            CreateWindowExW(
                Default::default(),
                w!("STATIC"),
                w!("OpenSilk offline viewport fixture"),
                WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
                -10_000,
                -10_000,
                1300,
                800,
                None,
                None,
                Some(HINSTANCE(GetModuleHandleW(None).unwrap().0)),
                None,
            )
            .unwrap(),
        );
        let root = parent.0;
        let raw = root.0 as isize;
        let _ = ShowWindow(root, SW_SHOWNOACTIVATE);
        let dpi = GetDpiForWindow(root).max(96) as i32;
        let parent_bounds = requested(root);
        let wide = Bounds {
            left: (56 * dpi + 95) / 96,
            top: (FOCUS_TOP_CSS * dpi + 95) / 96,
            ..parent_bounds
        };
        let small = Bounds {
            right: wide.left + (390 * dpi + 95) / 96,
            ..wide
        };
        let show = |seq, bounds| {
            update(raw, Update::Show { seq, bounds, address: None, full: true }).unwrap()
        };
        show(1, wide);
        let pane = STATE.with(|slot| slot.borrow().pane.clone()).unwrap();
        assert!(until(|| {
            pane.browser
                .borrow()
                .as_ref()
                .is_some_and(|(_, web)| title_is(web, "OpenSilk · 本地示例"))
        }), "built-in offline page must render");
        let (_, web) = pane.browser.borrow().clone().unwrap();
        let dimensions = "(() => [innerWidth, Number(matchMedia('(max-width: 430px)').matches), Number(document.body.dataset.viewportFixture=== 'same')])()";
        let loaded = point_at(&web, "(() => {document.body.dataset.viewportFixture='same';return [innerWidth]})()");
        assert!(loaded[0] > 500.0);
        assert_geometry(root, pane.host.0, wide);
        assert_eq!(point_at(&web, "(() => {const choice=confirm('Test fixture only');return [Number(choice)]})()"), vec![0.0]);
        let screen = cdp(&web, "Page.captureScreenshot", serde_json::json!({"format":"png","fromSurface":true}));
        assert!(screen["data"].as_str().is_some_and(|s| s.starts_with("iVBORw0KGgo")));
        let (send_capture, mut receive_capture) = tokio::sync::mpsc::channel(1);
        element_capture::selected(raw, send_capture);
        assert!(receive_capture.try_recv().unwrap().is_err());
        use super::super::PickAction::{Arm, Cancel};
        assert_eq!(picker_call(raw,Arm).unwrap(),true);
        sample_click(&web, "article");
        let target = point_at(&web, "(() => {const r=document.querySelector('article').getBoundingClientRect();return [r.width,r.height]})()");
        let (send_capture, mut receive_capture) = tokio::sync::mpsc::channel(1);
        element_capture::selected(raw, send_capture);
        let mut captured = None;
        assert!(until(|| {captured=receive_capture.try_recv().ok();captured.is_some()}));
        let png = captured.unwrap().unwrap();
        let px = |start:usize| u32::from_be_bytes(png[start..start+4].try_into().unwrap()) as f64;
        assert!((px(16)-target[0]).abs()<=2. && (px(20)-target[1]).abs()<=2.,"the saved image only contains the selected element");
        assert_eq!(picker_call(raw,Cancel).unwrap(),true);
        let dir = tempfile::tempdir().unwrap();
        let session = crate::commands::Session::open(dir.path().to_owned(), 1).unwrap();
        let host = std::sync::Arc::new(std::sync::Mutex::new(session));
        let path = crate::studio::choose_save(&host,"fixture-element","png",&png).unwrap().unwrap();
        assert_eq!(std::fs::read(path).unwrap(),png);
        println!("elementScreenshotSaved=true width={} height={}",px(16),px(20));
        show(2, small);
        assert_geometry(root, pane.host.0, small);
        let reflow = || point_at(&web, dimensions);
        assert!(until(|| {
            let values = reflow();
            (values[0] - 390.0).abs() <= 2.0 && values[1..] == [1.0, 1.0]
        }), "narrow preview must reflow the same site");
        show(3, wide);
        assert_geometry(root, pane.host.0, wide);
        assert!(until(|| {
            let values = reflow();
            values[0] == loaded[0] && values[1..] == [0.0, 1.0]
        }), "restoring desktop size must not reload the site");
        update(raw, Update::Close { seq: 4 }).unwrap();
        println!("offlineWebView2=true dpi={dpi} previewResponsive=true noReload=true plainDialogCancelled=true pageScreenshot=true");
    }
}
