/** Only trusted shell geometry and explicitly entered addresses go to the isolated browser. */
import {mountVisiblePicker} from "./visible-picker";
export function mountWebLab({doc=document, win=window, invoke, openStudio, selectTab, currentTab, reportError, applyPick, editorStamp}) {
  const get=id=>doc.getElementById(id), slot=get('webLabViewport'), tab=get('webLabTabButton');
  const close=get('webLabClose'), launch=get('webLab'), status=get('webLabStatus');
  let opened=false, last='', lastMode='', queued=false, prior='sample', sequence=0, address='', request=Promise.resolve();

  const shouldHide=()=>!opened||slot.closest('[hidden]')||doc.hidden||doc.querySelector('dialog[open]');
  const picker=mountVisiblePicker({doc,win,invoke,status:get("pickStatus"),apply:applyPick,stamp:editorStamp,visible:()=>!shouldHide()&&lastMode==="show"});

  function send(mode, bounds, destination='') {
    const payload=bounds?{mode,bounds}:{mode}, key=JSON.stringify(payload);
    if((key===last&&!destination)||(mode==='hide'&&lastMode!=='show'))return request;
    if(mode!=="show"||destination)picker.reset();
    last=key;lastMode=mode;
    if(mode==='show')status.textContent='正在打开网页实验室…';
    const seq=++sequence;
    request=invoke('open_web_lab',{update:{...payload,seq,...(destination?{address:destination}:{})}}).catch(error=>{
      if(seq!==sequence||mode!=='show')return;
      status.textContent=error?.message??String(error);
      reportError(status.textContent);
    });
    return request;
  }

  function sync() {
    if(!opened)return;
    if(shouldHide()){address='';send('hide');return}
    const {left,top,right,bottom}=slot.getBoundingClientRect(), dpr=win.devicePixelRatio||1;
    if(right-left<275||bottom-top<116){
      status.textContent='窗口空间不足，请拉宽工作台。';
      if(address)reportError(status.textContent);
      address='';if(last)send('hide');
      return;
    }
    const destination=address;address='';
    return send('show',{left:Math.round(left*dpr),top:Math.round(top*dpr),right:Math.round(right*dpr),bottom:Math.round(bottom*dpr)},destination);
  }

  function changed(localTab) {
    if(typeof localTab==='string'&&localTab!=='browser')prior=localTab;
    if(!opened)return;
    if(shouldHide()){address='';send('hide');return}
    if(queued)return;
    queued=true;
    win.requestAnimationFrame(()=>{queued=false;sync()});
  }

  function open() {
    if(!opened){
      prior=currentTab();
      opened=true;
      tab.hidden=false;
      close.hidden=false;
    }
    openStudio();
    selectTab('browser');
    launch.setAttribute('aria-pressed','true');
    changed();
  }

  function addressFrom(text){
    const raw=text.trim();
    let url;
    try{
      const explicit=/^https?:\/\//i.test(raw);
      const bare=/^(?:localhost|127\.0\.0\.1|\[[\da-f:]+\]|(?:[\w\u0080-\uffff-]+\.)+[\w\u0080-\uffff-]+)(?::\d+)?(?:[/?#]|$)/i.test(raw);
      if(raw.length>4096||/[\s\\]/.test(raw)||!explicit&&!bare||!/^https?:\/\/[^/]/i.test(explicit?raw:"https://"+raw))throw Error();
      url=new URL(explicit?raw:(/^(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/?#]|$)/i.test(raw)?"http://":"https://")+raw);
      if(url.username||url.password||!url.hostname||raw.replace(/^https?:\/\//i,'').split(/[/?#]/)[0].includes('@')||
        /^(?:tauri|ipc|asset)\.localhost\.?$/i.test(url.hostname))throw Error();
    }catch{return ""}
    return url.href;
  }

  function openAddress(text){
    const destination=addressFrom(text);
    if(!destination){reportError('请输入不含账号或密码的 HTTP(S) 网址。');return false}
    open();address=destination;changed();return true;
  }

  function end() {
    if(!opened)return;
    address='';
    opened=false;
    send('close');
    tab.hidden=true;
    close.hidden=true;
    launch.setAttribute('aria-pressed','false');
    if(currentTab()==='browser')selectTab(prior);
  }

  if(win.ResizeObserver){const observer=new win.ResizeObserver(changed);observer.observe(slot);}
  new win.MutationObserver(changed).observe(doc.body,{
    attributes:true,attributeFilter:['open','hidden'],subtree:true,
  });
  win.addEventListener('resize',changed);
  win.addEventListener('pagehide',end);
  doc.addEventListener('visibilitychange',changed);
  close.onclick=()=>{end();get('tabs').querySelector('.active')?.focus()};
  return {open,openAddress,addressFrom,changed};
}
