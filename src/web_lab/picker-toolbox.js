const OP_PANEL_CSS=`
:host{all:initial}
[hidden]{display:none !important}
.tooltips{position:fixed;top:12px;right:12px;width:380px;max-width:calc(100vw - 16px);box-sizing:border-box;font-family:"PingFang SC","Microsoft YaHei","Noto Sans SC",system-ui,sans-serif;background:#fff;color:#27272a;border:1px solid #e4e4e7;border-radius:10px;box-shadow:0 12px 32px rgba(15,23,42,.16);z-index:2147483647;overflow:hidden;user-select:none}
.tooldrag{display:flex;align-items:center;justify-content:space-between;height:40px;box-sizing:border-box;padding:0 10px 0 16px;background:#f6f7f8;color:#18181b;border-bottom:1px solid #e4e4e7;cursor:move}
.op-title{display:inline-flex;align-items:center;gap:7px;font-size:13px;font-weight:600;letter-spacing:.02em;color:#18181b}
.op-title svg{width:15px;height:15px;display:block;fill:#18181b}
.header-buttons{display:flex;align-items:center;gap:6px}
.header-buttons button{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;cursor:pointer;border-radius:6px;color:#52525b}
.header-buttons button:hover{background:#e6e8ec;color:#18181b}
.header-buttons svg{width:13px;height:13px;display:block;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.realcontent{background:#fff;padding:14px 16px 16px}
.op-message{margin:0 0 10px;font-size:13.5px;line-height:1.7;color:#3f3f46;word-break:break-word}
.op-count-badge{display:inline-flex;align-items:center;justify-content:center;min-width:28px;height:20px;padding:0 5px;margin:0 1px;box-sizing:border-box;border:1px solid #36a54a;border-radius:2px;color:#218b32;font-weight:700;font-size:14px;line-height:18px;vertical-align:-2px;background:#fff}
.op-actions{display:block;margin-top:2px}
.op-complete{display:block;margin-top:2px}
.op-line{display:flex;align-items:center;flex-wrap:wrap;gap:0 30px;min-height:31px}
.action-link{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;font-size:13.5px;line-height:30px;color:#18181b;cursor:pointer;white-space:nowrap}
.action-link::before{content:"";display:inline-block;width:0;height:0;border-top:4px solid transparent;border-bottom:4px solid transparent;border-left:5px solid #71717a;flex:none}
.action-link:hover{color:#000;text-decoration:underline}
.action-link:disabled{opacity:.42;cursor:not-allowed;text-decoration:none}
.op-divider{height:1px;background:#e6e6e6;margin:11px 0 14px;border:0}
.op-footer,.op-pager-footer{display:flex;align-items:center;gap:14px}
.op-footer button,.op-pager-footer button{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:106px;height:34px;border:1px solid #d4d4d8;border-radius:8px;background:#fff;color:#18181b;font-size:13px;line-height:32px;cursor:pointer;white-space:nowrap}
.op-footer button:hover,.op-pager-footer button:hover{background:#f4f4f5}
.op-footer button:disabled,.op-pager-footer button:disabled{opacity:.45;cursor:not-allowed}
.op-choice{display:block}
.op-section{margin:11px 0 2px}
.op-section-title{display:flex;align-items:center;gap:6px;margin:0 0 5px;font-size:14px;font-weight:600;line-height:20px;color:#3d3d3d}
.op-info{display:inline-flex;align-items:center;justify-content:center;width:12px;height:12px;box-sizing:border-box;border:1px solid #9a9a9a;border-radius:50%;font-size:9px;font-style:normal;font-weight:400;line-height:1;color:#8a8a8a}
.op-options{display:flex;align-items:center;flex-wrap:wrap;gap:5px 30px;padding:0 0 2px 20px}
.op-option{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;gap:7px;font-size:14px;line-height:28px;color:#18181b;cursor:pointer;white-space:nowrap}
.op-option:hover{color:#000000;text-decoration:underline}
.op-option svg{width:16px;height:16px;display:block;fill:none;stroke:#18181b;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round;flex:none}
.op-crumb-row{display:flex;align-items:center;gap:8px;margin:14px 0 16px;min-height:22px;font-size:13px;color:#555}
.op-crumb-lead{color:#8d8d8d;font-size:14px;line-height:1;letter-spacing:1px}
.op-crumb{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;letter-spacing:.2px}
.op-crumb-reset{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;font-size:16px;line-height:1;color:#777;cursor:pointer;border-radius:3px;flex:none}
.op-crumb-reset:hover{background:#f2f2f2;color:#333}
.op-footer-choice{display:flex;align-items:center;gap:8px}
.op-footer-choice button{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;flex:1;height:32px;border:1px solid #d6d6d6;border-radius:3px;background:#fff;color:#333;font-size:14px;line-height:30px;cursor:pointer;white-space:nowrap}
.op-footer-choice button:hover{background:#f7f7f7}
.op-welcome{display:block;padding:2px 0 0}
.op-welcome-lead{display:block;line-height:1.72}
.op-welcome-sub{display:block;margin-top:12px;font-size:13px;line-height:1.7;color:#585858}
.op-welcome-actions{display:flex;flex-direction:column;align-items:stretch;gap:2px;padding-left:14px}
.op-welcome-item{all:unset;box-sizing:border-box;display:flex;align-items:center;gap:10px;min-height:34px;font-size:14px;line-height:32px;color:#18181b;cursor:pointer;white-space:nowrap;border-radius:3px}
.op-welcome-item:hover{color:#000000;text-decoration:underline}
.op-welcome-item svg{width:17px;height:17px;display:block;fill:none;stroke:#18181b;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round;flex:none}
.op-match-badge{display:inline-flex;align-items:center;justify-content:center;min-width:28px;height:20px;padding:0 5px;margin:0 2px;box-sizing:border-box;border:1px dashed #dd6b6b;border-radius:2px;color:#cf4747;font-weight:700;font-size:14px;line-height:18px;vertical-align:-2px;background:#fff}
.op-single{display:block}
.op-single-top{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 0 2px;min-height:30px}
.op-single-link{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;gap:8px;font-size:14px;line-height:30px;color:#18181b;cursor:pointer;white-space:nowrap}
.op-single-link:hover{color:#000000;text-decoration:underline}
.op-single-link svg{width:16px;height:16px;display:block;fill:none;stroke:#18181b;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round;flex:none}
.op-single-extra{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;font-size:13px;line-height:28px;color:#18181b;cursor:pointer;white-space:nowrap}
.op-single-extra:hover{color:#000000;text-decoration:underline}
.op-single-section{margin:13px 0 2px}
.op-single-section .op-section-title{padding-left:2px;margin-bottom:6px}
.op-single-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:2px 14px;padding-left:20px}
.op-single-grid .op-option{min-width:0;line-height:28px}
.op-single .op-crumb-row{margin:15px 0 12px}
.op-single-footer button{all:unset;box-sizing:border-box;display:flex;align-items:center;justify-content:center;width:100%;height:34px;border:1px solid #d4d4d4;border-radius:4px;background:#fff;color:#333;font-size:14px;line-height:32px;cursor:pointer;white-space:nowrap}
.op-single-footer button:hover{background:#f7f7f7}
`;
const mountPickerToolbox=(vendorCss,ask,author,pagerMode)=>{
  const host=document.createElement("div");
  host.setAttribute("data-cc-picker-toolbox","");
  const shadow=host.attachShadow({mode:"open"});
  const style=document.createElement("style");
  const authorCss=typeof pickerAuthorCss==="string"?pickerAuthorCss:"";
  style.textContent=OP_PANEL_CSS+"\n"+(vendorCss||"")+"\n"+authorCss;
  const wrap=document.createElement("section");
  wrap.className="tooltips";
  wrap.setAttribute("role","dialog");
  wrap.setAttribute("aria-label","操作提示");
  wrap.innerHTML=`<div class="tooldrag" data-drag>
    <span class="op-title"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 1.8l2.5 6.8 6.9 2.5-6.9 2.5L12 20.5l-2.5-6.9L2.6 11.1l6.9-2.5L12 1.8z"/></svg><span>操作提示</span></span>
    <span class="header-buttons">
      <button type="button" data-cmd="collapse" aria-label="折叠操作提示" aria-expanded="true"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 10l4.5-4.5L12.5 10"/></svg></button>
      <button type="button" data-cmd="stop" aria-label="关闭操作提示"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg></button>
    </span>
  </div>
  <div class="realcontent">
    <p class="op-message" role="status" aria-live="polite">请通过鼠标点选网页内容，配置采集</p>
    <div class="op-pager" hidden>
      <p class="op-message" data-pager-message role="status" aria-live="polite">请在网页中选择翻页按钮</p>
      <div class="op-pager-footer"><button type="button" data-cmd="stop">取消设置翻页</button></div>
    </div>
    <div class="op-actions">
      <div class="op-line" data-line="1"><button type="button" class="action-link" data-cmd="preview">采集所选字段数据</button><button type="button" class="action-link" data-cmd="selectall">选中全部相似元素</button></div>
      <div class="op-line" data-line="2"><button type="button" class="action-link" data-cmd="children">选中全部子元素</button><button type="button" class="action-link" data-cmd="siblings">选中同级元素</button></div>
      <div class="op-line" data-line="3"><button type="button" class="action-link" data-cmd="parent">选择父级元素</button><button type="button" class="action-link" data-cmd="resetpick">重新选择</button></div>
      <div class="op-line" data-line="4"><button type="button" class="action-link" data-cmd="undo">返回选择</button></div>
    </div>
    <div class="op-pager-suggest" hidden>
      <div class="op-section">
        <div class="op-section-title">设置翻页，采集多页 <span class="op-info" aria-hidden="true">i</span></div>
        <div class="op-options">
          <button type="button" class="op-option" data-cmd="setpager"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5h8M2.5 8h8M2.5 11.5h5M12 5.5l2 2.5-2 2.5"/></svg><span>翻页按钮</span></button>
          <button type="button" class="op-option" data-cmd="setpagerload"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5v8M5 7.5l3 3 3-3M3 12.5h10"/></svg><span>加载更多按钮</span></button>
        </div>
      </div>
      <div class="op-line">
        <button type="button" class="action-link" data-cmd="preview">采集所选字段数据</button>
        <button type="button" class="action-link" data-cmd="resetpick">重新选择</button>
        <button type="button" class="action-link" data-cmd="undo">返回选择</button>
      </div>
    </div>
    <div class="op-complete" hidden><button type="button" class="action-link" data-cmd="saveandrun">保存并启动任务</button></div>
    <div class="op-divider" role="separator"></div>
    <div class="op-welcome" hidden>
      <div class="op-welcome-actions">
        <button type="button" class="op-welcome-item" data-cmd="prelogin"><svg viewBox="0 0 18 18" aria-hidden="true"><path d="M9 2l5.2 2v4.2c0 3.4-2.2 5.8-5.2 7.3-3-1.5-5.2-3.9-5.2-7.3V4L9 2z"/><path d="M6.7 8.8l1.6 1.7 3-3.2"/></svg><span>登录网站</span></button>
        <button type="button" class="op-welcome-item" data-cmd="autorecognize"><svg viewBox="0 0 18 18" aria-hidden="true"><path d="M3 6.5V4.4c0-.8.6-1.4 1.4-1.4h2.1M11.5 3h2.1c.8 0 1.4.6 1.4 1.4v2.1M15 11.5v2.1c0 .8-.6 1.4-1.4 1.4h-2.1M6.5 15H4.4C3.6 15 3 14.4 3 13.6v-2.1M5.5 7h7M5.5 9h7M5.5 11h4"/></svg><span>自动识别网页内容</span></button>
      </div>
    </div>
    <div class="op-footer">
      <button type="button" data-cmd="switchMode">仅选单项</button>
      <button type="button" data-cmd="fieldtype">文本内容</button>
    </div>
    <div class="op-choice" hidden>
      <div class="op-section" data-choice-section="extract">
        <div class="op-section-title">提取数据 <span class="op-info" aria-hidden="true">i</span></div>
        <div class="op-options">
          <button type="button" class="op-option" data-cmd="picktext"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 13L7.2 3h1.6L13.5 13M4.5 9.5h7"/></svg><span>文本内容</span></button>
          <button type="button" class="op-option" data-cmd="picklink"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.6 9.4l2.8-2.8M6.2 4.7l1-1a2.6 2.6 0 013.7 3.7l-1 1M9.8 11.3l-1 1a2.6 2.6 0 01-3.7-3.7l1-1"/></svg><span>链接地址</span></button>
        </div>
      </div>
      <div class="op-section" data-choice-section="mouse">
        <div class="op-section-title">鼠标操作 <span class="op-info" aria-hidden="true">i</span></div>
        <div class="op-options">
          <button type="button" class="op-option" data-cmd="loopclick"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 7.3A5.1 5.1 0 004.1 4.4L3 5.6M3 5.6V2.9M3 5.6h2.7M3 8.7a5.1 5.1 0 008.9 2.9l1.1-1.2M13 10.4v2.7M13 10.4h-2.7"/></svg><span>循环点击每个链接</span></button>
        </div>
      </div>
      <div class="op-crumb-row" aria-label="元素层级路径">
        <span class="op-crumb-lead" aria-hidden="true">«</span>
        <span class="op-crumb" data-crumb></span>
        <button type="button" class="op-crumb-reset" data-cmd="crumbreset" title="清除当前选择" aria-label="清除当前选择">↶</button>
      </div>
      <div class="op-footer-choice">
        <button type="button" data-cmd="choiceundo">返回选择</button>
        <button type="button" data-cmd="cancelpick">取消</button>
      </div>
    </div>
    <div class="op-single" hidden>
      <div class="op-single-top">
        <button type="button" class="op-single-link" data-cmd="selectall"><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.2" y="2.2" width="4.2" height="4.2" rx=".7"/><rect x="9.6" y="2.2" width="4.2" height="4.2" rx=".7"/><rect x="2.2" y="9.6" width="4.2" height="4.2" rx=".7"/><rect x="9.6" y="9.6" width="4.2" height="4.2" rx=".7"/></svg><span>选中全部相似元素</span><span class="op-info" aria-hidden="true">i</span></button>
        <button type="button" class="op-single-extra" data-cmd="siblings" hidden>选中同级元素</button>
      </div>
      <div class="op-single-section">
        <div class="op-section-title">提取数据 <span class="op-info" aria-hidden="true">i</span></div>
        <div class="op-single-grid">
          <button type="button" class="op-option" data-cmd="picktext"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13L7 3h2l4 10M4.8 9.5h6.4M13 5h2.5M14.2 5v2.2"/></svg><span>文本内容</span></button>
          <button type="button" class="op-option" data-cmd="picklink" data-single-link><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.6 9.4l2.8-2.8M6.2 4.7l1-1a2.6 2.6 0 013.7 3.7l-1 1M9.8 11.3l-1 1a2.6 2.6 0 01-3.7-3.7l1-1"/></svg><span>链接地址</span></button>
          <button type="button" class="op-option" data-cmd="pickboth" data-single-link><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 12.5L5.2 4h1.6L10 12.5M3.4 9.5h5M10.5 7.2l1.8-1.8a1.9 1.9 0 012.7 2.7l-1.8 1.8M11.6 9.6l-1.4 1.4a1.9 1.9 0 11-2.7-2.7l1.4-1.4"/></svg><span>文本+链接</span></button>
          <button type="button" class="op-option" data-cmd="pickinnerhtml"><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.2"/><path d="M5.2 6.4L3.8 8l1.4 1.6M10.8 6.4L12.2 8l-1.4 1.6M8.9 5.6L7.1 10.4"/></svg><span>InnerHtml</span></button>
          <button type="button" class="op-option" data-cmd="pickouterhtml"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.8 3.2H3.6c-.5 0-.8.3-.8.8v2.2M10.2 3.2h2.2c.5 0 .8.3.8.8v2.2M5.8 12.8H3.6c-.5 0-.8-.3-.8-.8V9.8M10.2 12.8h2.2c.5 0 .8-.3.8-.8V9.8M5.3 6.2h5.4M5.3 8h5.4M5.3 9.8h3.4"/></svg><span>OuterHtml</span></button>
        </div>
      </div>
      <div class="op-single-section">
        <div class="op-section-title">鼠标操作 <span class="op-info" aria-hidden="true">i</span></div>
        <div class="op-single-grid">
          <button type="button" class="op-option" data-cmd="clicklink" data-single-link><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5l8.3 4-3.3 1.3-2.2 3.3L4 2.5zM8.8 9.3l3.2 3.2"/></svg><span>点击该链接</span></button>
          <button type="button" class="op-option" data-cmd="hoverlink"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.8l7.2 3.6-2.7 1.1-1.7 2.8L4 2.8zM9 9.6l2.9 2.9M11.9 8.2v2.4h-2.4M12.2 11.4l1.4 1.4"/></svg><span>移动到元素上</span></button>
          <button type="button" class="op-option" data-cmd="loopclick" data-single-link><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 7.3A5.1 5.1 0 004.1 4.4L3 5.6M3 5.6V2.9M3 5.6h2.7M3 8.7a5.1 5.1 0 008.9 2.9l1.1-1.2M13 10.4v2.7M13 10.4h-2.7"/></svg><span>循环点击</span></button>
        </div>
      </div>
      <div class="op-crumb-row" aria-label="元素层级路径">
        <span class="op-crumb-lead" aria-hidden="true">«</span>
        <span class="op-crumb" data-crumb></span>
        <button type="button" class="op-crumb-reset" data-cmd="crumbreset" title="取消选择" aria-label="取消选择">↶</button>
      </div>
      <div class="op-single-footer">
        <button type="button" data-cmd="cancelselect">取消选择</button>
      </div>
    </div>
  </div>`;
  shadow.append(style,wrap);
  document.documentElement.append(host);
  const state={mode:"open",data:{}};
  const $=cmd=>shadow.querySelector(`[data-cmd="${cmd}"]`);
  const content=wrap.querySelector(".realcontent");
  const message=wrap.querySelector(".realcontent > .op-message");
  const lines=[...wrap.querySelectorAll(".op-actions .op-line")];
  const close=()=>{try{host.remove()}catch{}};
  const setHintVisible=visible=>{wrap.hidden=!visible};
  const click=(ev,action)=>{
    ev.preventDefault();ev.stopPropagation();
    if(ev.isTrusted)action()
  };
  const bind=(cmd,action)=>{
    for(const el of shadow.querySelectorAll(`[data-cmd="${cmd}"]`)){
      el.addEventListener("click",ev=>click(ev,action));
    }
  };
  bind("collapse",()=>{
    state.mode=state.mode==="closed"?"open":"closed";
    content.hidden=state.mode==="closed";
    const btn=$("collapse");
    btn.setAttribute("aria-expanded",state.mode==="closed"?"false":"true");
    btn.setAttribute("aria-label",state.mode==="closed"?"展开操作提示":"折叠操作提示");
  });
  bind("stop",()=>ask("stop"));
  bind("preview",()=>ask("preview"));
  bind("saveandrun",()=>ask("saveandrun"));
  bind("selectall",()=>ask("selectall"));
  bind("children",()=>ask("children"));
  bind("siblings",()=>ask("siblings"));
  bind("parent",()=>ask("parent"));
  bind("resetpick",()=>ask("resetpick"));
  bind("undo",()=>ask("undo"));
  bind("switchMode",()=>ask(state.data.mode==="single"?"batch":"single"));
  bind("fieldtype",()=>ask("fieldtype"));
  bind("picktext",()=>ask("picktext"));
  bind("picklink",()=>ask("picklink"));
  bind("pickboth",()=>ask("pickboth"));
  bind("pickinnerhtml",()=>ask("pickinnerhtml"));
  bind("pickouterhtml",()=>ask("pickouterhtml"));
  bind("clicklink",()=>ask("clicklink"));
  bind("hoverlink",()=>ask("hoverlink"));
  bind("loopclick",()=>ask("loopclick"));
  bind("setpager",()=>ask("setpager"));
  bind("setpagerload",()=>ask("setpagerload"));
  bind("crumbreset",()=>ask("crumbreset"));
  bind("choiceundo",()=>ask("undo"));
  bind("cancelpick",()=>ask("stop"));
  bind("cancelselect",()=>ask("resetpick"));
  bind("prelogin",()=>ask("prelogin"));
  bind("autorecognize",()=>ask("autorecognize"));
  const dragHeader=wrap.querySelector("[data-drag]");
  dragHeader.addEventListener("pointerdown",ev=>{
    if(!ev.isTrusted||ev.button!==0||ev.target.closest("button"))return;
    const rect=wrap.getBoundingClientRect();
    const start={x:ev.clientX,y:ev.clientY,left:rect.left,top:rect.top};
    const move=moveEv=>{
      const w=window.innerWidth,h=window.innerHeight;
      const left=Math.max(4,Math.min(w-wrap.offsetWidth-4,start.left+moveEv.clientX-start.x));
      const top=Math.max(4,Math.min(h-40,start.top+moveEv.clientY-start.y));
      wrap.style.left=left+"px";wrap.style.top=top+"px";wrap.style.right="auto";wrap.style.bottom="auto";
    };
    const up=()=>{window.removeEventListener("pointermove",move,true);window.removeEventListener("pointerup",up,true)};
    window.addEventListener("pointermove",move,true);window.addEventListener("pointerup",up,true);
  });
  const setVisible=(el,show)=>{
    if(!el)return;
    el.hidden=!show;
    el.disabled=!show;
  };
  function paint(data={}){
    const d=data||{};
    state.data=d;
    content.hidden=state.mode==="closed";
    const actions=wrap.querySelector(".op-actions");
    const genericFooter=wrap.querySelector(".realcontent > .op-footer");
    const choiceBox=wrap.querySelector(".op-choice");
    const singleBox=wrap.querySelector(".op-single");
    const welcome=wrap.querySelector(".op-welcome");
    const completeBox=wrap.querySelector(".op-complete");
    const divider=wrap.querySelector(".op-divider");
    const pagerBox=wrap.querySelector(".op-pager");
    const pagerSuggest=wrap.querySelector(".op-pager-suggest");
    const choiceLink=$("picklink");
    const mouseSection=wrap.querySelector('[data-choice-section="mouse"]');
    const crumbs=[...wrap.querySelectorAll("[data-crumb]")];
    const singleLinkEls=[...wrap.querySelectorAll("[data-single-link]")];
    const singleSibling=wrap.querySelector(".op-single-extra");
    welcome.hidden=true;
    completeBox.hidden=true;
    singleBox.hidden=true;
    pagerBox.hidden=true;
    pagerSuggest.hidden=true;
    message.hidden=false;
    divider.hidden=false;
    if(pagerMode){
      const pagerSelected=Number(d.selected)||0;
      message.hidden=true;
      actions.hidden=true;
      genericFooter.hidden=true;
      choiceBox.hidden=true;
      singleBox.hidden=true;
      welcome.hidden=true;
      completeBox.hidden=true;
      divider.hidden=true;
      pagerSuggest.hidden=true;
      pagerBox.hidden=false;
      wrap.querySelector("[data-pager-message]").textContent=pagerSelected>0
        ?"已识别翻页按钮，如识别有误请在网页中点击选中翻页按钮"
        :"请在网页中选择翻页按钮";
      return;
    }
    if(d.multiple){
      message.textContent="检测到多个可点选的网页文档，请缩小页面后重试。";
      for(const el of wrap.querySelectorAll(".action-link,.op-footer button,.op-option,.op-welcome-item,.op-single-link,.op-single-extra,.op-single-footer button"))setVisible(el,false);
      for(const line of lines)line.hidden=true;
      genericFooter.hidden=true;
      actions.hidden=true;
      choiceBox.hidden=true;
      singleBox.hidden=true;
      divider.hidden=true;
      return;
    }
    if(d.complete===true){
      const fields=Number(d.fields)||0;
      const kind=typeof d.completeKind==="string"?d.completeKind:"extract";
      if(kind==="click")message.textContent="完成点击设置，进入下级页面。您可以点击网页内容采集数据，或继续点选其他元素";
      else if(kind==="loopclick")message.textContent="完成循环点击设置，进入下级页面。您可以点击网页内容采集数据，或继续点选其他元素";
      else if(kind==="hover")message.textContent="已成功设置鼠标移动。您可以继续点击网页内容，配置采集。";
      else if(d.loop===true)message.textContent=`配置提取成功 ${fields} 个字段，您可以进行以下操作进行深入采集`;
      else message.textContent=`完成数据提取 ${fields} 个字段，您可以继续通过鼠标选中需要抓取的网页内容`;
      actions.hidden=true;
      genericFooter.hidden=true;
      choiceBox.hidden=true;
      singleBox.hidden=true;
      welcome.hidden=true;
      divider.hidden=true;
      completeBox.hidden=false;
      setVisible(completeBox.querySelector(".action-link"),true);
      return;
    }
    if(typeof d.canSiblings==="boolean")state.canSiblings=d.canSiblings;
    if(typeof d.pendingChoice==="boolean"){
      state.pendingChoice=d.pendingChoice;
      state.choiceKind=typeof d.choiceKind==="string"?d.choiceKind:"";
      state.breadcrumb=Array.isArray(d.breadcrumb)?d.breadcrumb.slice():[];
      state.canPickLink=d.canPickLink===true;
    }else if(typeof state.pendingChoice!=="boolean"){
      state.pendingChoice=false;state.choiceKind="";state.breadcrumb=[];state.canPickLink=false;
    }
    if(typeof d.singleKind==="string")state.singleKind=d.singleKind;
    if(typeof d.singleChoice==="boolean"&&d.singleChoice)state.singleChoice=true;
    const selected=Number(d.selected)||0,matched=Math.max(selected,Number(d.matched)||0),fields=Number(d.fields)||0;
    if(selected===0){
      message.textContent="";
      const lead=document.createElement("span");
      lead.className="op-welcome-lead";
      lead.textContent="请通过鼠标点选网页内容，或点击下方“自动识别网页内容”，配置采集";
      const sub=document.createElement("span");
      sub.className="op-welcome-sub";
      sub.textContent="（如采集网站数据需要登录，请配置“登录网站”）";
      message.append(lead,sub);
      actions.hidden=true;
      genericFooter.hidden=true;
      choiceBox.hidden=true;
      singleBox.hidden=true;
      welcome.hidden=false;
      return;
    }
    const singleChoice=selected===1&&matched>selected&&fields===0&&state.pendingChoice!==true&&d.mode!=="single";
    const pagerCandidate=!pagerMode&&d.pagerCandidate===true&&selected===1&&fields===0;
    if(pagerCandidate){
      message.textContent="已选中 1 个元素，识别为翻页按钮，您可以：";
      actions.hidden=true;
      genericFooter.hidden=true;
      choiceBox.hidden=true;
      singleBox.hidden=true;
      welcome.hidden=true;
      completeBox.hidden=true;
      divider.hidden=true;
      pagerSuggest.hidden=false;
      return;
    }
    if(singleChoice){
      const isLink=state.singleKind==="link"||d.singleKind==="link"||state.canPickLink===true||d.canPickLink===true;
      message.textContent="";
      const badge=document.createElement("span");
      badge.className="op-count-badge";badge.textContent="1";
      const matchBadge=document.createElement("span");
      matchBadge.className="op-match-badge";matchBadge.textContent=String(matched);
      message.append("已选中 ",badge,` 个${isLink?"文本链接":"元素"}，识别到 `,matchBadge," 个同类元素列表，您可以进行以下操作：");
      actions.hidden=true;
      genericFooter.hidden=true;
      choiceBox.hidden=true;
      welcome.hidden=true;
      singleBox.hidden=false;
      divider.hidden=false;
      for(const el of singleLinkEls)setVisible(el,isLink);
      setVisible(singleSibling,state.canSiblings===true&&d.mode!=="single");
      for(const crumb of crumbs)crumb.textContent=(state.breadcrumb||[]).join(" > ");
      return;
    }
    if(state.pendingChoice===true&&selected>0){
      const isLink=state.choiceKind==="link"||state.canPickLink===true;
      message.textContent="";
      message.append("已选中 ");
      const badge=document.createElement("span");
      badge.className="op-count-badge";badge.textContent=String(selected);
      message.append(badge,` 个${isLink?"链接":"元素"}，请选择要提取的内容：`);
      actions.hidden=true;
      genericFooter.hidden=true;
      choiceBox.hidden=false;
      setVisible(choiceLink,isLink);
      mouseSection.hidden=!isLink;
      for(const crumb of crumbs)crumb.textContent=(state.breadcrumb||[]).join(" > ");
      return;
    }
    actions.hidden=false;
    choiceBox.hidden=true;
    genericFooter.hidden=false;
    const committed=d.committed===true,hasChildren=d.hasChildren===true;
    let text="请通过鼠标点选网页内容，配置采集";
    if(selected>0&&fields>0&&committed){
      text=`完成数据提取 ${fields} 个字段，您可以继续通过鼠标选中需要抓取的网页内容`;
    }else if(matched>selected){
      text=selected>1
        ?`已选中 ${selected} 个元素，识别到 ${matched} 个同类元素列表，您可以进行以下操作：`
        :`已选中 1 个元素，识别到 ${matched} 个同类元素列表，您可以进行以下操作：`;
    }else if(selected>1){
      text=fields>0
        ?`完成数据提取 ${fields} 个字段，您可以继续通过鼠标选中需要抓取的网页内容`
        :`已选中 ${selected} 个元素，您可以进行以下操作：`;
    }else if(selected===1&&fields>0){
      text="已选中 1 个元素，您可以继续选择页面其他元素，或：";
    }else if(selected===1&&hasChildren&&fields===0){
      text="已选中 1 个元素，同时发现里面有子元素，您可以：";
    }else if(selected===1){
      text="已选中 1 个元素，您可以继续选择页面其他元素，或：";
    }
    message.textContent=text;
    const canSiblings=state.canSiblings===true;
    const preview=$("preview"),selectAll=$("selectall"),children=$("children"),siblings=$("siblings"),parent=$("parent"),resetPick=$("resetpick"),undo=$("undo");
    setVisible(preview,selected>0);
    preview.disabled=selected<=0||matched<=0;
    setVisible(selectAll,selected>0&&matched>selected);
    setVisible(children,selected>0&&hasChildren);
    setVisible(siblings,selected>0&&canSiblings&&d.mode!=="single");
    setVisible(parent,selected>0&&d.canPromote===true);
    setVisible(resetPick,selected>0||d.canReset===true);
    setVisible(undo,selected>0&&d.canUndo!==false);
    const footer=$("switchMode"),field=$("fieldtype");
    setVisible(footer,true);setVisible(field,true);
    footer.textContent=d.mode==="single"?"识别同类":"仅选单项";
    field.textContent=d.fieldType==="href"?"链接地址":d.fieldType==="src"?"图片链接":"文本内容";
    for(const line of lines)line.hidden=![...line.querySelectorAll(".action-link")].some(el=>!el.hidden);
  }
  paint({});
  return {host,paint,close,setHintVisible};
};