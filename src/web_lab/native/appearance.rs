//! Native browser appearance. Only a local window theme selects the WebView2 profile and paint.
use webview2_com::{
    CallDevToolsProtocolMethodCompletedHandler, NavigationCompletedEventHandler, Result,
    Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_COLOR, COREWEBVIEW2_PREFERRED_COLOR_SCHEME_DARK, COREWEBVIEW2_PREFERRED_COLOR_SCHEME_LIGHT,
        ICoreWebView2, ICoreWebView2Controller, ICoreWebView2Controller2, ICoreWebView2Profile,
    },
};
use std::{cell::Cell,rc::Rc};
use windows::core::{BOOL,Interface,w};

pub(super) fn apply_appearance(ctrl:&ICoreWebView2Controller,profile:&ICoreWebView2Profile,dark:bool)->Result<()>{
    let scheme=if dark {COREWEBVIEW2_PREFERRED_COLOR_SCHEME_DARK} else {COREWEBVIEW2_PREFERRED_COLOR_SCHEME_LIGHT};
    let rgb=if dark {15} else {255};
    // Set the browser feature and pre-navigation paint, not the website's authored styles.
    unsafe {
        ctrl.cast::<ICoreWebView2Controller2>()?.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR{A:255,R:rgb,G:rgb,B:rgb})?;
        profile.SetPreferredColorScheme(scheme)?;
    }
    Ok(())
}


pub(super) fn bind_document_appearance(web:&ICoreWebView2,dark:Rc<Cell<bool>>)->Result<()>{
    // Profile preference alone can leave this runtime rendering with the Windows setting.
    // On natural navigation, pass the local window's scheme to the renderer (no reload,
    // script injection or caller-controlled protocol operations).
    let preferred=dark.clone();
    let event=NavigationCompletedEventHandler::create(Box::new(move |sender,args|{
        let mut loaded=BOOL::default();
        if let (Some(web),Some(args))=(sender,args) {
            if unsafe{args.IsSuccess(&mut loaded)}.is_ok()&&loaded.as_bool() {
                let _=set_document_scheme(&web,preferred.get());
            }
        }
        Ok(())
    }));
    let mut token=0;
    unsafe {web.add_NavigationCompleted(&event,&mut token)?;}
    let _=set_document_scheme(web,dark.get());
    Ok(())
}

fn set_document_scheme(web:&ICoreWebView2,dark:bool)->Result<()>{
    let parameters=if dark {
        w!(r#"{"features":[{"name":"prefers-color-scheme","value":"dark"}]}"#)
    } else {
        w!(r#"{"features":[{"name":"prefers-color-scheme","value":"light"}]}"#)
    };
    let done=CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_,_|Ok(())));
    unsafe {web.CallDevToolsProtocolMethod(w!("Emulation.setEmulatedMedia"),parameters,&done)?;}
    Ok(())
}
