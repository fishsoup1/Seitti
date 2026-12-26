import "./toolbox.css";
import {looksLikeCurl,inspectCurl,CurlIssue,pythonTemplate} from "./toolboxCurl";
import {extras,modes,makeCatalog,findCoreSelection} from "./toolboxCatalog";
import type {CoreToolSpec,CoreSubAction,ModeId} from "./toolboxCatalog";
import {formatPairs,sqlInsert,compareText,prettyJSON,jsonLinesToArray,pythonDict,formatSource,entityText,jsonText,urlDetails,timeDetails,digest,UtilityIssue} from "./toolboxUtilities";
import type {Dialect} from "./toolboxUtilities";
import {createJsonMirror} from "./toolbox-json-presentation";
import type {JsonMirror} from "./toolbox-json-presentation";

// Names match the existing web/ui.js registry. Conversion stays there: the
// toolbox only ranks eligible actions and handles the input/result lifecycle.
const pretty="JSON · 格式化", mini="JSON · 压缩", lines="JSON 数组 → JSONL", array="JSONL → JSON 数组";
const encode="URL · 编码", decode="URL · 解码", query="URL · 参数拆分";
const to64="Base64 · UTF-8 编码", from64="Base64 · UTF-8 解码", unique="文本 · 去重并移除空行";
const iso="Unix 时间 → ISO 8601", stamp="日期 → 毫秒时间戳";
const curl="解析 cURL",curlQuery="查询参数",curlHeaders="请求头",curlBody="请求体",curlPython="Python 模板";
const names:Record<string,string>={
  [pretty]:"格式化 JSON", [mini]:"压缩 JSON", [lines]:"转 JSONL", [array]:"转 JSON 数组",
  [encode]:"URL 编码", [decode]:"URL 解码", [query]:"拆分 URL 参数", [to64]:"Base64 编码",
  [from64]:"Base64 解码", [unique]:"逐行去重", [iso]:"时间戳转 ISO", [stamp]:"日期转毫秒"
};
const reverse:Record<string,string>={
  [encode]:decode,[decode]:encode,[to64]:from64,[from64]:to64,
  [extras.json]:mini,[pretty]:mini,[mini]:pretty,[lines]:array,[array]:lines,[iso]:stamp
};
const maxSample=1024*1024;
type Tool=(text:string)=>string|Promise<string>;
type Shell={converters:Record<string,Tool>};

function failure(tool:string,raw:string){
  if(tool===array){
    const rows=raw.split(/\r?\n/);
    for(const [i,row] of rows.entries()){
      if(!row.trim())continue;
      try{JSON.parse(row)}catch{return "第 "+(i+1)+" 行不是有效的 JSON，请检查该行。"}
    }
  }
  if(tool===lines)return "请使用 JSON 数组，例如 [{\"id\":1},{\"id\":2}]。";
  if(tool===pretty||tool===mini)return "JSON 格式有误，请检查引号、逗号与括号。";
  if(tool===query)return "请输入包含查询参数的完整网址。";
  if(tool===decode)return "无法解码，请检查 % 后的十六进制字符与 UTF-8 编码。";
  if(tool===from64)return "无法解码，请检查是否为 UTF-8 文本的 Base64 编码。";
  if(tool===iso||tool===stamp)return "时间无效，请检查日期或秒 / 毫秒时间戳。";
  return "无法转换，请检查输入与所选工具。";
}

const get=<T extends HTMLElement>(id:string)=>document.getElementById(id) as T;
function hasOpenModal(){
  if(document.querySelector("dialog[open]"))return true;
  for(const el of document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')){
    let visible=true;
    for(let node:HTMLElement|null=el;node;node=node.parentElement){
      if(node.hidden||(node.tagName==="DIALOG"&&!(node as HTMLDialogElement).open)){visible=false;break}
      const style=getComputedStyle(node);
      if(style.display==="none"||style.visibility==="hidden"||style.visibility==="collapse"){visible=false;break}
    }
    if(visible)return true;
  }
  return false;
}
function button(label:string,id:string){
  const b=document.createElement("button");
  b.type="button";b.textContent=label;b.id=id;
  return b;
}

function makeSvg(d:string){
  const ns="http://www.w3.org/2000/svg",svg=document.createElementNS(ns,"svg"),path=document.createElementNS(ns,"path");
  svg.setAttribute("viewBox","0 0 24 24");svg.setAttribute("aria-hidden","true");
  svg.setAttribute("fill","none");svg.setAttribute("stroke","currentColor");
  svg.setAttribute("stroke-width","1.75");svg.setAttribute("stroke-linecap","round");svg.setAttribute("stroke-linejoin","round");
  path.setAttribute("d",d);svg.append(path);return svg;
}

const SWAP_ICON_D="M7 16V4m0 0L3 8m4-4l4 4M17 8v12m0 0l4-4m-4 4l-4-4";
const COPY_ICON_D="M9 9h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM5 15H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1";
const CHECK_ICON_D="M20 6L9 17l-5-5";
const PASTE_ICON_D="M9 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3M9 5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2H9z";
const SLIDERS_ICON_D="M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4";
const SAMPLE_ICON_D="M12 3v12m0 0l-4-4m4 4l4-4M5 21h14";
const TRASH_ICON_D="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6";
const MAX_GUTTER_LINES=20000;
const encoder=new TextEncoder();

function buildLineNumbers(count:number){
  const shown=Math.min(count,MAX_GUTTER_LINES);
  const lines=new Array<string>(shown);
  for(let i=0;i<shown;i++)lines[i]=String(i+1);
  return count>MAX_GUTTER_LINES?lines.join("\n")+"\n…":lines.join("\n");
}

type EditorHandle={
  wrap:HTMLDivElement;
  gutter:HTMLDivElement;
  surface:HTMLDivElement;
  mirror:HTMLPreElement|null;
  mirrorCtl:JsonMirror|null;
  textarea:HTMLTextAreaElement;
  syncLines:()=>void;
};

function attachEditorWithGutter(textarea:HTMLTextAreaElement,isOutput=false,highlight=false):EditorHandle{
  const wrap=document.createElement("div");
  wrap.className=isOutput?"toolEditorWrap toolEditorOutput":"toolEditorWrap";
  const gutter=document.createElement("div");
  gutter.className="toolGutter";
  gutter.setAttribute("aria-hidden","true");
  gutter.textContent="1";
  const surface=document.createElement("div");
  surface.className="toolEditorSurface";
  let mirror:HTMLPreElement|null=null,mirrorCode:HTMLElement|null=null,mirrorCtl:JsonMirror|null=null;
  if(highlight){
    mirror=document.createElement("pre");
    mirror.className="toolMirror";mirror.setAttribute("aria-hidden","true");
    mirrorCode=document.createElement("code");mirrorCode.className="toolMirrorCode";
    mirror.append(mirrorCode);
    surface.append(mirror);
    mirrorCtl=createJsonMirror(textarea,mirror,mirrorCode);
  }
  surface.append(textarea);
  wrap.append(gutter,surface);
  textarea.setAttribute("wrap","off");
  let lastCount=1;
  const syncLines=()=>{
    const raw=textarea.value;
    let count=1;
    for(let i=0;i<raw.length;i++)if(raw.charCodeAt(i)===10)count++;
    if(count!==lastCount){
      lastCount=count;
      gutter.textContent=buildLineNumbers(count);
    }
    gutter.scrollTop=textarea.scrollTop;
    if(mirror){mirror.scrollTop=textarea.scrollTop;mirror.scrollLeft=textarea.scrollLeft}
  };
  textarea.addEventListener("scroll",()=>{
    gutter.scrollTop=textarea.scrollTop;
    if(mirror){mirror.scrollTop=textarea.scrollTop;mirror.scrollLeft=textarea.scrollLeft}
  });
  return {wrap,gutter,surface,mirror,mirrorCtl,textarea,syncLines};
}

function formatStats(text:string,withBytes=false){
  if(!text)return withBytes?"0 行 · 0 字符 · 0 B":"0 行 · 0 字符";
  let lines=1;
  for(let i=0;i<text.length;i++)if(text.charCodeAt(i)===10)lines++;
  const base=`${lines} 行 · ${text.length} 字符`;
  if(!withBytes)return base;
  const bytes=encoder.encode(text).length;
  const size=bytes<1024?`${bytes} B`:`${(bytes/1024).toFixed(2)} KB`;
  return `${base} · ${size}`;
}

function charsetLabel(text:string){
  const probe=text as unknown as {isWellFormed?:()=>boolean};
  return typeof probe.isWellFormed==="function"&&!probe.isWellFormed()?"UTF-16":"UTF-8";
}

function eolLabel(text:string){
  const crlf=(text.match(/\r\n/g)??[]).length;
  const cr=(text.match(/\r(?!\n)/g)??[]).length;
  const lf=(text.split("\n").length-1)-crlf;
  const kinds:string[]=[];
  if(crlf)kinds.push("CRLF");
  if(cr)kinds.push("CR");
  if(lf)kinds.push("LF");
  return kinds.join(" / ");
}

const requestActions=new Set([curl,curlQuery,curlHeaders,curlBody,curlPython,extras.curlFeapder]);
const readonlyActions=new Set([extras.header,extras.cookie,extras.sql,extras.sqlOnly,extras.sqlParams,extras.diff,...requestActions]);

export function mountToolbox({converters}:Shell){
  const panel=get("tools");
  panel.classList.add("toolboxPanel");
  const header=panel.querySelector("header")!;
  const split=panel.querySelector(".toolSplit")!;
  const input=get<HTMLTextAreaElement>("toolIn"),output=get<HTMLTextAreaElement>("toolOut");
  const leftSection=split.children[0] as HTMLElement|undefined;
  const rightSection=split.children[1] as HTMLElement|undefined;
  if(!leftSection||!rightSection)throw Error("工具箱面板不完整");
  header.classList.add("toolBar");
  const expandBtn=header.querySelector<HTMLButtonElement>(":scope > .expand");
  const legacyStrong=header.querySelector(":scope > strong");
  if(legacyStrong)legacyStrong.remove();
  const headerPush=header.querySelector(":scope > .push");
  if(headerPush)headerPush.remove();

  const [left,right]=split.querySelectorAll(".section-head");
  if(!left||!right)throw Error("工具箱面板不完整");
  const inputTitle=left.querySelector("strong")!;
  const outputTitle=right.querySelector("strong")!;
  inputTitle.id="toolInputTitle";outputTitle.id="toolOutputTitle";
  left.classList.add("toolPaneHead");right.classList.add("toolPaneHead");
  for(const head of [left,right]){
    head.querySelectorAll(":scope > svg").forEach(svg=>svg.remove());
    head.removeAttribute("data-ico");
  }
  leftSection.classList.add("toolPane","toolPaneIn");
  rightSection.classList.add("toolPane","toolPaneOut");
  leftSection.replaceChildren(left);
  rightSection.replaceChildren(right);
  const leftBody=document.createElement("div");leftBody.className="toolPaneBody";
  const rightBody=document.createElement("div");rightBody.className="toolPaneBody";
  leftSection.append(leftBody);
  rightSection.append(rightBody);

  const main=button("转换","convert"),swap=button("交换","swap");
  const copy=button("复制","toolCopy"),clear=button("清空","toolClear"),reveal=button("显示原始值","toolReveal");
  const sampleBtn=button("填入示例","toolSample"),pasteBtn=button("粘贴","toolPaste");
  const status=document.createElement("p");

  const seg=document.createElement("div");
  seg.id="toolModeSeg";seg.className="toolSeg";seg.setAttribute("role","tablist");seg.setAttribute("aria-label","转换模式");
  const indentSelect=document.createElement("select");
  indentSelect.id="toolIndent";indentSelect.className="toolIndentSelect";indentSelect.setAttribute("aria-label","缩进空格数");
  indentSelect.add(new Option("2 空格","2"));indentSelect.add(new Option("4 空格","4"));
  const sqlForm=document.createElement("div"),table=document.createElement("input"),dialect=document.createElement("select");
  sqlForm.id="toolSqlOptions";sqlForm.className="toolSqlForm";
  table.type="text";table.value="items";table.maxLength=127;table.autocomplete="off";table.spellcheck=false;
  table.setAttribute("aria-label","表名");table.placeholder="表名（如 items）";
  dialect.add(new Option("SQLite · ?", "sqlite"));dialect.add(new Option("PostgreSQL · $1","postgres"));
  dialect.setAttribute("aria-label","SQL 方言");sqlForm.append(table,dialect);

  const autoToggle=document.createElement("button");
  autoToggle.type="button";autoToggle.id="toolAutoToggle";autoToggle.className="toolSwitch";
  autoToggle.setAttribute("role","switch");autoToggle.setAttribute("aria-checked","true");autoToggle.setAttribute("aria-label","自动转换");
  const autoThumb=document.createElement("span");autoThumb.className="toolSwitchThumb";autoThumb.setAttribute("aria-hidden","true");
  autoToggle.append(autoThumb);

  const adjustBtn=document.createElement("button");
  adjustBtn.type="button";adjustBtn.id="toolAdjustBtn";adjustBtn.className="toolIconBtn";
  adjustBtn.title="工具选项（自动转换、示例、清空、交换）";adjustBtn.setAttribute("aria-label","工具选项");
  adjustBtn.setAttribute("aria-haspopup","dialog");adjustBtn.setAttribute("aria-expanded","false");adjustBtn.setAttribute("aria-controls","toolOptionsPopover");
  adjustBtn.append(makeSvg(SLIDERS_ICON_D));

  main.className="primary toolRunBtn";
  main.setAttribute("aria-keyshortcuts","Control+Enter Meta+Enter");
  main.title="执行转换（Ctrl + Enter）";

  swap.textContent="";
  swap.className="toolOptionBtn toolSwapBtn";swap.title="交换输入与结果";swap.setAttribute("aria-label",swap.title);
  const swapLabel=document.createElement("span");swapLabel.textContent="交换输入与结果";
  swap.append(makeSvg(SWAP_ICON_D),swapLabel);

  sampleBtn.textContent="";
  sampleBtn.className="toolOptionBtn";sampleBtn.title="填入当前工具的示例数据";
  const sampleLabel=document.createElement("span");sampleLabel.textContent="填入示例";
  sampleBtn.append(makeSvg(SAMPLE_ICON_D),sampleLabel);

  clear.textContent="";
  clear.className="toolOptionBtn";clear.title="清空输入和结果";
  const clearLabel=document.createElement("span");clearLabel.textContent="清空输入和结果";
  clear.append(makeSvg(TRASH_ICON_D),clearLabel);

  const optionsPopover=document.createElement("div");
  optionsPopover.id="toolOptionsPopover";optionsPopover.className="toolOptionsPopover";
  optionsPopover.setAttribute("role","dialog");optionsPopover.setAttribute("aria-label","工具选项");optionsPopover.hidden=true;
  const autoRow=document.createElement("div");autoRow.className="toolOptionRow";
  const autoLabel=document.createElement("span");autoLabel.id="toolAutoLabel";autoLabel.className="toolOptionLabel";autoLabel.textContent="自动转换";
  autoRow.append(autoLabel,autoToggle);
  const actionList=document.createElement("div");actionList.className="toolOptionActions";actionList.append(swap,sampleBtn,clear);
  const modeDesc=document.createElement("p");modeDesc.id="toolToolDesc";modeDesc.className="toolOptionDesc";
  const localNoteMenu=document.createElement("p");localNoteMenu.className="toolOptionNote";
  localNoteMenu.textContent="纯本地处理：不联网，不执行粘贴的代码或模板。";
  optionsPopover.append(autoRow,actionList,modeDesc,localNoteMenu);

  copy.textContent="";
  const copyIconHost=document.createElement("span");copyIconHost.className="toolBtnIcon";copyIconHost.append(makeSvg(COPY_ICON_D));
  const copyLabel=document.createElement("span");copyLabel.textContent="复制";
  copy.className="toolCopyBtn toolHeadBtn";copy.append(copyIconHost,copyLabel);

  reveal.className="toolHeadBtn toolRevealBtn";reveal.hidden=true;reveal.setAttribute("aria-pressed","false");
  reveal.title="只在此输入上显示原始值。切换工具、离开页面或编辑后会恢复隐藏。";
  pasteBtn.textContent="";pasteBtn.className="toolHeadBtn";pasteBtn.title="从剪贴板粘贴文本";
  const pasteLabel=document.createElement("span");pasteLabel.textContent="粘贴";
  const pasteIcon=document.createElement("span");pasteIcon.className="toolBtnIcon";pasteIcon.append(makeSvg(PASTE_ICON_D));
  pasteBtn.append(pasteIcon,pasteLabel);

  const addToHead=(head:Element,...items:HTMLElement[])=>{
    const spacer=document.createElement("span");
    spacer.className="push";head.append(spacer,...items);
  };
  addToHead(left,reveal,pasteBtn);
  addToHead(right,copy);

  const leftEditor=attachEditorWithGutter(input,false,true);
  const rightEditor=attachEditorWithGutter(output,true,true);
  leftBody.append(leftEditor.wrap);
  const second=document.createElement("textarea"),secondLabel=document.createElement("label"),secondBox=document.createElement("div");
  secondBox.id="toolDiffSecond";second.id="toolDiffAfter";second.placeholder="粘贴修改后的文本…";
  secondLabel.textContent="修改后";secondLabel.htmlFor=second.id;
  const secondEditor=attachEditorWithGutter(second,false,false);
  secondBox.hidden=true;
  secondBox.append(secondLabel,secondEditor.wrap);
  leftBody.append(secondBox);
  rightBody.append(rightEditor.wrap);
  for(const area of [input,output,second]){
    area.autocomplete="off";area.spellcheck=false;
    if(area!==second)area.classList.add("toolCodeArea");
  }
  output.placeholder="粘贴或输入内容后，结果将显示在这里";

  const footer=document.createElement("footer");
  footer.id="toolFooter";footer.className="toolFooter";
  status.id="toolStatus";status.setAttribute("role","status");status.setAttribute("aria-live","polite");status.className="toolStatusText";
  const footerSpacer=document.createElement("span");footerSpacer.className="toolFooterSpacer";
  const inStats=document.createElement("span");inStats.id="toolInStats";inStats.className="toolPaneStats";
  const outStats=document.createElement("span");outStats.id="toolOutStats";outStats.className="toolPaneStats";
  const meta=document.createElement("span");meta.id="toolMeta";meta.className="toolMeta";
  const localNote=document.createElement("span");localNote.className="toolLocalNote";localNote.textContent="纯本地处理 · 不执行代码";
  footer.append(status,footerSpacer,inStats,outStats,meta,localNote);
  panel.append(footer);

  const composing=new WeakSet<HTMLTextAreaElement>();
  const refreshHighlights=()=>{
    for(const editor of [leftEditor,rightEditor]){
      if(!editor.mirror||!editor.mirrorCtl)continue;
      if(composing.has(editor.textarea)){editor.wrap.classList.remove("is-mirrored");continue}
      const active=editor.mirrorCtl.update(editor.textarea.value);
      editor.wrap.classList.toggle("is-mirrored",active);
      if(active)editor.mirrorCtl.syncScroll();
    }
  };
  for(const editor of [leftEditor,rightEditor]){
    editor.textarea.addEventListener("compositionstart",()=>{
      composing.add(editor.textarea);
      editor.wrap.classList.remove("is-mirrored");
    });
    editor.textarea.addEventListener("compositionend",()=>{
      composing.delete(editor.textarea);
      refreshHighlights();
    });
  }

  const updateMeta=()=>{
    const text=output.value||input.value;
    meta.textContent=text?[charsetLabel(text),eolLabel(text)].filter(Boolean).join(" · "):"";
    meta.hidden=!meta.textContent;
  };

  const info=(text:string,state:"idle"|"ok"|"error"|"stale"="idle")=>{
    status.textContent=text;
    status.classList.toggle("tool-error",state==="error");
    status.classList.toggle("is-ok",state==="ok");
    status.classList.toggle("is-stale",state==="stale");
  };
  let autoConvert=true;
  let indentSize:2|4=2;
  let copyFlashTimer:ReturnType<typeof setTimeout>|undefined;
  let optionsOpen=false;
  let mode:ModeId="format",chosen="",inverse="",revision=0,current=false,previous="",oldAfter="",lastTool="",lastView="",showPairValues=false;
  let previewTimer:ReturnType<typeof setTimeout>|undefined;
  let activeCore:CoreToolSpec=findCoreSelection("format",extras.json).core;
  let activeSub:CoreSubAction=findCoreSelection("format",extras.json).sub;
  const requestMode=()=>mode==="requests"||mode==="feapder";
  const privacyMode=()=>mode==="header"||mode==="cookie";
  const outputOnly=()=>requestMode()||privacyMode()||mode==="diff"||mode==="sql";
  const currentWord=()=>inverse||chosen||modes[mode].primary;
  const syncEditorsAndStats=()=>{
    leftEditor.syncLines();
    secondEditor.syncLines();
    rightEditor.syncLines();
    inStats.textContent="输入 "+formatStats(input.value,true);
    outStats.textContent="结果 "+formatStats(output.value,false);
    updateMeta();
    refreshHighlights();
  };
  const enable=(ready:boolean)=>{
    current=ready;
    const stale=!ready&&!!output.value;
    output.dataset.stale=String(stale);
    rightEditor.wrap.classList.toggle("is-stale",stale);
    copy.disabled=!ready||!output.value;
    swap.disabled=copy.disabled||outputOnly()||readonlyActions.has(lastTool);
  };
  const live=()=>current&&input.value===previous&&second.value===oldAfter;

  const catalog=makeCatalog((next,action)=>selectMode(next,action),{onOpen:()=>closeOptions(false),onReselect:()=>input.focus()});

  function renderSubTabs(core:CoreToolSpec,selected:CoreSubAction){
    if(core.actions.length<=1){
      seg.hidden=true;
      seg.replaceChildren();
      return;
    }
    seg.hidden=false;
    seg.replaceChildren(...core.actions.map(sub=>{
      const b=document.createElement("button");
      b.type="button";
      b.role="tab";
      b.className="toolSegBtn";
      b.id=sub.domId??("toolSub-"+sub.id);
      b.textContent=sub.label;
      const on=sub.id===selected.id;
      b.setAttribute("aria-selected",String(on));
      b.tabIndex=on?0:-1;
      b.classList.toggle("is-active",on);
      b.onclick=()=>selectSubAction(sub);
      return b;
    }));
  }

  function selectSubAction(sub:CoreSubAction){
    if(sub.mode===mode&&sub.action===currentWord()){input.focus();return}
    mode=sub.mode;chosen=sub.action;showPairValues=false;output.value="";edited();
    const hasContent=mode==="diff"?!!(input.value||second.value):!!input.value.trim();
    if(autoConvert&&hasContent)void convert(currentWord());
    input.focus();
  }

  function selectMode(next:ModeId,action="",preview=true){
    const target=action||modes[next].primary;
    const nextSel=findCoreSelection(next,target);
    const sameCore=nextSel.core.id===activeCore.id;
    catalog.close(false);
    closeOptions(false);
    if(next===mode&&target===currentWord()){input.focus();return}
    mode=next;chosen=target;showPairValues=false;output.value="";edited();
    const hasContent=mode==="diff"?!!(input.value||second.value):!!input.value.trim();
    if(preview&&autoConvert&&hasContent&&(sameCore||(requestMode()&&looksLikeCurl(input.value)))){
      void convert(currentWord());
    }
    input.focus();
  }

  function closeOptions(restore=false){
    if(optionsOpen)setOptionsOpen(false,restore);
    else if(restore&&optionsPopover.contains(document.activeElement))adjustBtn.focus();
  }

  function setOptionsOpen(next:boolean,restore=false){
    if(next===optionsOpen)return;
    optionsOpen=next;
    optionsPopover.hidden=!next;
    adjustBtn.setAttribute("aria-expanded",String(next));
    adjustBtn.classList.toggle("is-open",next);
    if(next){
      catalog.close(false);
      const first=optionsPopover.querySelector<HTMLElement>("button:not([disabled]):not([hidden])");
      first?.focus();
    }else if(restore){
      adjustBtn.focus();
    }
  }

  const rule=document.createElement("span");
  rule.className="toolBarRule";rule.setAttribute("aria-hidden","true");
  const spacer=document.createElement("span");
  spacer.className="toolBarSpacer";
  header.append(...[expandBtn,catalog.trigger,rule,seg,sqlForm,spacer,indentSelect,main,adjustBtn].filter((el):el is HTMLElement=>!!el));
  header.append(catalog.nav,optionsPopover);

  document.addEventListener("keydown",event=>{
    if(event.key!=="/"||event.ctrlKey||event.metaKey||event.altKey||event.isComposing||event.defaultPrevented)return;
    if(panel.hidden||hasOpenModal())return;
    const active=document.activeElement as HTMLElement|null;
    if(active&&(active.tagName==="INPUT"||active.tagName==="TEXTAREA"||active.tagName==="SELECT"||active.isContentEditable))return;
    event.preventDefault();
    catalog.focusSearch();
  });
  panel.addEventListener("keydown",e=>{
    if(!(e.ctrlKey||e.metaKey)||e.key!=="Enter")return;
    if(panel.hidden||e.defaultPrevented||e.isComposing||e.repeat||e.shiftKey||e.altKey||hasOpenModal())return;
    e.stopPropagation();
    e.preventDefault();void convert(currentWord());
  });

  seg.addEventListener("keydown",event=>{
    if(event.key!=="ArrowLeft"&&event.key!=="ArrowRight"&&event.key!=="Home"&&event.key!=="End")return;
    const tabs=[...seg.querySelectorAll<HTMLButtonElement>(".toolSegBtn")];
    if(!tabs.length)return;
    const currentIndex=tabs.findIndex(b=>b.getAttribute("aria-selected")==="true");
    let next=currentIndex<0?0:currentIndex;
    if(event.key==="ArrowRight")next=(next+1)%tabs.length;
    else if(event.key==="ArrowLeft")next=(next-1+tabs.length)%tabs.length;
    else if(event.key==="Home")next=0;
    else next=tabs.length-1;
    event.preventDefault();
    const tab=tabs[next];
    if(!tab)return;
    tab.click();
    // selectSubAction re-renders the tab list; focus the newly rendered active tab.
    const activeTab=seg.querySelector<HTMLButtonElement>('.toolSegBtn[aria-selected="true"]');
    if(activeTab){
      activeTab.focus({preventScroll:true});
      const segRect=seg.getBoundingClientRect(),tabRect=activeTab.getBoundingClientRect();
      if(tabRect.left<segRect.left)seg.scrollLeft-=segRect.left-tabRect.left;
      else if(tabRect.right>segRect.right)seg.scrollLeft+=tabRect.right-segRect.right;
    }
  });

  adjustBtn.onclick=()=>setOptionsOpen(!optionsOpen);
  optionsPopover.addEventListener("focusout",event=>{
    if(!optionsOpen)return;
    const next=(event as FocusEvent).relatedTarget as Node|null;
    if(next&&!optionsPopover.contains(next)&&next!==adjustBtn)closeOptions(false);
  });
  const onOptionsDown=(event:Event)=>{
    if(!optionsOpen)return;
    const target=event.target as Node|null;
    if(!target||optionsPopover.contains(target)||adjustBtn.contains(target))return;
    closeOptions(false);
  };
  const onOptionsKey=(event:KeyboardEvent)=>{
    if(!optionsOpen||event.key!=="Escape"||event.isComposing||hasOpenModal())return;
    event.preventDefault();event.stopPropagation();
    closeOptions(true);
  };
  document.addEventListener("pointerdown",onOptionsDown,true);
  document.addEventListener("mousedown",onOptionsDown,true);
  document.addEventListener("keydown",onOptionsKey,true);

  function copyTextFor(tool=""){
    const python=tool===curlPython||tool===extras.curlFeapder;
    return python?"复制代码":showPairValues?"复制原始值":requestMode()?"复制结果":tool===extras.sqlOnly?"复制 SQL":tool===extras.sqlParams?"复制参数":"复制";
  }
  function updateCopy(tool=""){
    clearTimeout(copyFlashTimer);
    copy.classList.remove("is-copied");
    copyIconHost.replaceChildren(makeSvg(COPY_ICON_D));
    copyLabel.textContent=copyTextFor(tool);
  }
  function showActions(){
    const request=requestMode(),spec=modes[mode];
    const sel=catalog.active(mode,currentWord());
    activeCore=sel.core;activeSub=sel.sub;
    renderSubTabs(sel.core,sel.sub);
    indentSelect.hidden=!sel.sub.indentable;
    const primary=currentWord();
    swap.hidden=outputOnly();
    reveal.hidden=!privacyMode();
    reveal.textContent=showPairValues?"隐藏原始值":"显示原始值";
    reveal.setAttribute("aria-pressed",String(showPairValues));
    sqlForm.hidden=mode!=="sql";secondBox.hidden=mode!=="diff";
    split.classList.toggle("toolDiff",mode==="diff");
    input.setAttribute("aria-label",mode==="diff"?"原文本":"工具输入");
    inputTitle.textContent=sel.sub.inputLabel??(mode==="diff"?"原文本":"原文");
    outputTitle.textContent=sel.sub.outputLabel??"转换结果";
    input.placeholder=sel.sub.placeholder??spec.placeholder;
    output.placeholder=request?"粘贴 cURL 后将在此生成代码或解析结果…":"转换结果将显示在这里…";
    updateCopy(lastView);
    autoToggle.setAttribute("aria-checked",String(autoConvert));
    autoToggle.classList.toggle("is-on",autoConvert);
    main.hidden=autoConvert||!primary;
    main.textContent="转换";
    sampleBtn.disabled=!sel.sub.sample;
    modeDesc.textContent=spec.description;
    syncEditorsAndStats();
  }
  function edited(){
    clearTimeout(previewTimer);revision++;inverse="";previous="";oldAfter="";
    if(lastTool===curl||requestMode()||showPairValues)output.value="";
    lastTool=lastView="";showPairValues=false;
    enable(false);
    showActions();
    const stale=!!output.value;
    info(stale?"输入已变更，右侧是上次结果。":autoConvert?"等待输入，粘贴后自动转换。":"已关闭自动转换，按 Ctrl + Enter 执行。",stale?"stale":"idle");
  }
  function utility(tool:string,raw:string):string|Promise<string>|undefined{
    switch(tool){
      case extras.header:return formatPairs(raw,"header",showPairValues);
      case extras.cookie:return formatPairs(raw,"cookie",showPairValues);
      case extras.json:return prettyJSON(raw,false,indentSize);
      case array:return jsonLinesToArray(raw,indentSize);
      case extras.dict:return pythonDict(raw);
      case extras.sql:case extras.sqlOnly:case extras.sqlParams:{
        const value=sqlInsert(raw,table.value,dialect.value as Dialect);
        return tool===extras.sqlOnly?value.sql:JSON.stringify(tool===extras.sqlParams?value.params:value,null,2);
      }
      case extras.diff:return compareText(raw,second.value);
      case extras.js:return formatSource(raw,"js",indentSize);
      case extras.html:return formatSource(raw,"html",indentSize);
      case extras.css:return formatSource(raw,"css",indentSize);
      case extras.xml:return formatSource(raw,"xml",indentSize);
      case extras.entities:return entityText(raw);
      case extras.jsonText:return jsonText(raw);
      case extras.hex:return digest(raw,"SHA-256");
      case extras.sha512:return digest(raw,"SHA-512");
      case extras.urlInfo:return urlDetails(raw);
      case extras.time:return timeDetails(raw);
    }
  }
  function successLabel(tool:string,text:string){
    if(tool===extras.json||tool===mini||tool===lines||tool===array)return text?"JSON 有效":"结果为空";
    return (names[tool]??activeSub.label??tool)+" · "+(text?"已转换":"结果为空");
  }
  async function convert(tool:string){
    clearTimeout(previewTimer);
    const raw=input.value,after=second.value,version=++revision;
    if(!raw&&tool!==extras.diff&&tool!==extras.hex&&tool!==extras.sha512){info("请先粘贴或输入文本。","idle");input.focus();return}
    const curlOp=requestActions.has(tool);
    if(!tool){
      info("请选择需要的转换。","idle");
      return;
    }
    enable(false);
    try{
      if(raw.length>maxSample||after.length>maxSample)throw new UtilityIssue("输入超过本地处理上限，请分批转换。");
      let result:string|Promise<string>|undefined;
      let message="";
      if(curlOp){
        const request=inspectCurl(raw),python=tool===curlPython||tool===extras.curlFeapder;
        const part=tool===curlQuery?request.query:tool===curlHeaders?request.headers:
          tool===curlBody?request.body:request;
        if(python){
          const kind=tool===extras.curlFeapder?"feapder":"requests";
          result=pythonTemplate(request,kind);
        }else{
          result=JSON.stringify(part,null,2).replace(/\[\n +("(?:\\.|[^"\\])*"),\n +("(?:\\.|[^"\\])*")\n +\]/g,"[$1, $2]");
        }
        message=request.method+" · "+request.query.length+" 参数 · "+request.headers.length+" 请求头 · "+
          (request.body?.type??"无正文")+"。仅本机处理，不发送。";
      }else if(tool!==array&&Object.hasOwn(converters,tool)){
        if(tool===iso&&!/^-?\d{1,13}$/.test(raw.trim()))throw Error();
        result=converters[tool]!(raw);
      }else{
        result=utility(tool,raw);
        if(tool===extras.header||tool===extras.cookie)message=showPairValues?"含原始值，仅供本地使用。":"默认隐藏原始值，顺序和重复项保留。";
        if(tool===extras.sql||tool===extras.sqlOnly||tool===extras.sqlParams)message="仅生成 SQL 和参数，未连接数据库。";
      }
      if(result===undefined)throw new UtilityIssue("请选择支持的工具。");
      const text=typeof result==="string"?result:await result;
      if(version!==revision||raw!==input.value||after!==second.value)return;
      if(text.length>2*1024*1024)throw new UtilityIssue("结果过大，请缩短输入后重试。");
      output.value=text;previous=raw;oldAfter=after;lastTool=curlOp?curl:tool;lastView=tool;enable(true);updateCopy(tool);syncEditorsAndStats();
      info(message||successLabel(tool,text),"ok");
    }catch(e){
      if(version!==revision||raw!==input.value||after!==second.value)return;
      const reason=e instanceof CurlIssue||e instanceof UtilityIssue?e.message:curlOp?"无法解析 cURL，请检查输入。":failure(tool,raw);
      syncEditorsAndStats();
      info(reason+(output.value?" 右侧为上次结果。":""),"error");
    }
  }
  function scheduleAutoConvert(){
    if(!autoConvert)return;
    const hasContent=mode==="diff"?!!(input.value||second.value):!!input.value.trim();
    if(!hasContent){
      output.value="";
      syncEditorsAndStats();
      return;
    }
    const version=revision,tool=currentWord()||modes[mode].primary;
    previewTimer=setTimeout(()=>{
      if(version===revision&&!panel.hidden)void convert(tool);
    },160);
  }
  const onAnyInput=()=>{
    edited();
    scheduleAutoConvert();
  };
  input.addEventListener("input",onAnyInput);
  for(const element of [second,table])element.addEventListener("input",onAnyInput);
  dialect.onchange=()=>{
    edited();
    if(autoConvert&&input.value.trim())void convert(currentWord());
  };
  indentSelect.onchange=()=>{
    indentSize=indentSelect.value==="4"?4:2;
    edited();
    if(autoConvert&&input.value.trim())void convert(currentWord());
  };
  autoToggle.onclick=()=>{
    autoConvert=!autoConvert;
    showActions();
    if(autoConvert&&(mode==="diff"?!!(input.value||second.value):!!input.value.trim())){
      void convert(currentWord());
    }
  };
  main.onclick=()=>void convert(currentWord());
  get("toTools").addEventListener("click",()=>{
    if(!panel.hidden){
      input.focus();
      if(!output.value&&autoConvert&&requestMode()&&input.value.trim())void convert(currentWord());
    }
  });
  new MutationObserver(()=>{
    if(panel.hidden){
      catalog.close(false);closeOptions(false);
      if(showPairValues||lastTool===curl||requestMode()){output.value="";edited()}
    }
  }).observe(panel,{attributeFilter:["hidden"]});
  reveal.onclick=()=>{
    if(!privacyMode()||panel.hidden)return;
    if(!input.value.trim()){info("请先输入请求，再选择是否显示原始值。","idle");input.focus();return}
    const tool=lastView||currentWord();
    showPairValues=!showPairValues;output.value="";enable(false);showActions();
    if(tool)void convert(tool);
  };
  sampleBtn.onclick=()=>{
    if(!activeSub.sample)return;
    closeOptions(false);
    input.value=activeSub.sample;
    if(mode==="diff")second.value=activeSub.sampleAfter??"";
    edited();
    void convert(currentWord());
    input.focus();
  };
  pasteBtn.onclick=async()=>{
    try{
      if(!navigator.clipboard?.readText)throw Error("no-clipboard");
      const text=await navigator.clipboard.readText();
      input.value=text;
      edited();
      if(autoConvert&&text.trim())void convert(currentWord());
      input.focus();
    }catch{
      info("无法读取剪贴板，请直接按 Ctrl + V 粘贴。","idle");
      input.focus();
    }
  };
  clear.onclick=()=>{
    closeOptions(false);
    output.value=input.value=second.value="";
    edited();input.focus();
  };
  swap.onclick=()=>{
    if(!live()||outputOnly()||readonlyActions.has(lastTool))return;
    closeOptions(false);
    const old=input.value,back=reverse[lastTool]||"";
    input.value=output.value;output.value=old;
    chosen=back||chosen;edited();inverse=back;previous=input.value;oldAfter=second.value;lastTool=back;enable(true);
    showActions();
    info("已交换，右侧是原输入。"+(back?"按 Ctrl + Enter 可反向转换。":""),"ok");
    input.focus();
  };
  copy.onclick=async()=>{
    if(!live())return;
    if(showPairValues&&!window.confirm("输出含原始请求内容，可能包括 Cookie 或令牌。确认复制到剪贴板？"))return;
    const version=revision;
    try{
      await navigator.clipboard.writeText(output.value);
      if(version===revision&&live()){
        info(showPairValues?"已复制原始值。请勿分享凭证。":"已复制结果。","ok");
        clearTimeout(copyFlashTimer);
        copy.classList.add("is-copied");
        copyIconHost.replaceChildren(makeSvg(CHECK_ICON_D));
        copyLabel.textContent="已复制";
        copyFlashTimer=setTimeout(()=>{
          if(version===revision&&live())updateCopy(lastView);
        },1500);
      }
    }catch{
      if(version!==revision||!live()||panel.hidden||hasOpenModal())return;
      output.focus();output.select();info("已选中结果，按 Ctrl + C 复制。","idle");
    }
  };
  edited();
  return {select:(mode:ModeId,action="")=>selectMode(mode,action,false)};
}