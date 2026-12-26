const tagPattern=/^(?!script$|style$|iframe$|frame$|object$|embed$|link$|meta$|base$|noscript$|template$|svg$|math$)[a-z][a-z0-9-]{0,31}$/;
const MAX_DEPTH=24,MAX_SIBLINGS=1000,MAX_FIELDS=16,MAX_MATCHED=1000,MAX_TEXT=384;
const SAFE_ATTRS=new Set(["id","class","href","src","alt","title","itemprop","role","rel","type","value","data-testid","data-test","data-qa","data-field","data-value","data-src","data-original","itemtype"]);
const EXTRACT_TYPES=new Set(["text","href","src","html","innerhtml","outerhtml","value","attribute"]);
const cleanBare=s=>typeof s==="string"&&!/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(s);
function validPath(path,required=false){
  return Array.isArray(path)&&path.length<=MAX_DEPTH&&(!required||path.length>0)&&path.every(i=>Number.isInteger(i)&&i>=1&&i<=MAX_SIBLINGS);
}
function relative(path){
  return path.map(i=>":nth-child("+i+")").join(" > ");
}
function validName(name){
  return typeof name==="string"&&name.trim().length>0&&name.length<=40&&cleanBare(name);
}
function validAttrs(attrs){
  return attrs&&typeof attrs==="object"&&!Array.isArray(attrs)&&Object.keys(attrs).every(k=>SAFE_ATTRS.has(k)&&typeof attrs[k]==="string"&&attrs[k].length<=120&&cleanBare(attrs[k]));
}
function validSegment(seg){
  return Boolean(seg&&typeof seg==="object"&&typeof seg.tag==="string"&&tagPattern.test(seg.tag)&&
    Number.isInteger(seg.index)&&seg.index>=1&&seg.index<=MAX_SIBLINGS&&
    (seg.classes===undefined||(Array.isArray(seg.classes)&&seg.classes.length<=8&&seg.classes.every(c=>typeof c==="string"&&/^[a-zA-Z][a-zA-Z0-9_-]{1,38}$/.test(c))))&&
    (seg.id===undefined||(typeof seg.id==="string"&&/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(seg.id)))&&
    (seg.attrs===undefined||validAttrs(seg.attrs)));
}
function validSelector(sel){
  return Boolean(sel&&typeof sel==="object"&&(sel.kind==="css"||sel.kind==="xpath")&&
    typeof sel.value==="string"&&sel.value.trim().length>0&&sel.value.length<=512&&cleanBare(sel.value));
}
function sanitizeFingerprint(raw){
  if(!raw||typeof raw!=="object")return undefined;
  const str=v=>typeof v==="string"?v:"";
  const strs=v=>Array.isArray(v)?v.filter(x=>typeof x==="string"&&x.length<=40).slice(0,8):[];
  const attrs={};
  if(raw.stableAttrs&&typeof raw.stableAttrs==="object"){
    for(const [k,v] of Object.entries(raw.stableAttrs)){
      if(/^(?:itemprop|role|data-testid|data-test-id|data-qa|data-field|rel|type)$/.test(k)&&typeof v==="string"&&v.length<=40)attrs[k]=v;
    }
  }
  if(typeof raw.tag!=="string"||!tagPattern.test(raw.tag))return undefined;
  const pattern=/^(?:currency|numeric|date|url_like|short_label|title_phrase|long_body|empty)$/.test(str(raw.textPattern))?raw.textPattern:"short_label";
  return {
    tag:raw.tag,
    ...(cleanBare(str(raw.parentTag))&&tagPattern.test(raw.parentTag)?{parentTag:raw.parentTag}:{}),
    ...(cleanBare(str(raw.grandParentTag))&&tagPattern.test(raw.grandParentTag)?{grandParentTag:raw.grandParentTag}:{}),
    stableClasses:strs(raw.stableClasses).filter(c=>/^[a-zA-Z][a-zA-Z0-9_-]{1,38}$/.test(c)).slice(0,4),
    ...(Array.isArray(raw.parentStableClasses)?{parentStableClasses:strs(raw.parentStableClasses).filter(c=>/^[a-zA-Z][a-zA-Z0-9_-]{1,38}$/.test(c)).slice(0,4)}:{}),
    stableAttrs:attrs,
    ...(raw.siblingTags?{siblingTags:strs(raw.siblingTags).filter(t=>tagPattern.test(t)).slice(0,8)}:{}),
    ...(Number.isInteger(raw.childIndex)?{childIndex:Math.max(0,Math.min(999,raw.childIndex))}:{}),
    ...(Number.isInteger(raw.depth)?{depth:Math.max(0,Math.min(32,raw.depth))}:{}),
    textPattern:pattern,
    ...(raw.hasHref!==undefined?{hasHref:raw.hasHref===true}:{}),
    ...(raw.hasSrc!==undefined?{hasSrc:raw.hasSrc===true}:{})
  };
}
function sanitizeFieldMeta(raw,path,idx){
  if(!raw||typeof raw!=="object")return null;
  const extract=EXTRACT_TYPES.has(raw.extract)?raw.extract:"text";
  const attribute=typeof raw.attribute==="string"&&/^[a-zA-Z_:][a-zA-Z0-9_.:-]{0,40}$/.test(raw.attribute)&&!/^on/i.test(raw.attribute)?raw.attribute:undefined;
  let segments;
  if(raw.segments!==undefined){
    if(!Array.isArray(raw.segments)||raw.segments.length!==path.length||!raw.segments.every(validSegment))return null;
    segments=raw.segments;
  }
  let selector;
  if(raw.selector!==undefined){if(!validSelector(raw.selector))return null;selector=raw.selector}
  let backup;
  if(raw.backup!==undefined){if(!validSelector(raw.backup))return null;backup=raw.backup}
  const multiple=raw.multiple===true;
  const joinWith=multiple&&typeof raw.joinWith==="string"&&raw.joinWith.length>0&&raw.joinWith.length<=8&&cleanBare(raw.joinWith)?raw.joinWith:", ";
  return {
    ...(validName(raw.name)?{name:raw.name.trim().slice(0,40)}:{}),
    extract,attribute,segments,selector,backup,
    ...(multiple?{multiple:true,joinWith}:{}),
    ...(raw.fingerprint?{fingerprint:sanitizeFingerprint(raw.fingerprint)}:{})
  };
}
function sanitizeListMeta(raw,containerLen){
  if(!raw||typeof raw!=="object"||!validSelector(raw.selector)||raw.selector.kind!=="css")return null;
  if(!Array.isArray(raw.container)||raw.container.length!==containerLen||!raw.container.every(validSegment))return null;
  const row=raw.row;
  if(!row||typeof row!=="object"||typeof row.tag!=="string"||!tagPattern.test(row.tag))return null;
  if(row.classes!==undefined&&!(Array.isArray(row.classes)&&row.classes.length<=8&&row.classes.every(c=>typeof c==="string"&&/^[a-zA-Z][a-zA-Z0-9_-]{1,38}$/.test(c))))return null;
  if(row.attrs!==undefined&&!validAttrs(row.attrs))return null;
  return {selector:raw.selector,container:raw.container,row:{tag:row.tag,...(row.classes?{classes:row.classes}:{}),...(row.attrs?{attrs:row.attrs}:{})}};
}
function validFrameChain(raw){
  return Array.isArray(raw)&&raw.length>=1&&raw.length<=4&&raw.every(hop=>typeof hop==="string"&&hop.trim().length>0&&hop.length<=160&&cleanBare(hop))?raw.slice():[];
}
function safeFieldName(raw,used,idx){
  let name=typeof raw==="string"?raw.trim().replace(/\s+/g," ").slice(0,40):"";
  if(!name||/^(?:root|constructor|prototype|__proto__)$/i.test(name))name="字段"+(idx+1);
  let out=name,seq=2;
  while(used.has(out.toLowerCase()))out=name+(seq++);
  used.add(out.toLowerCase());
  return out;
}
function xpathLiteral(value){
  const s=String(value??"");
  if(!s.includes("'"))return `'${s}'`;
  if(!s.includes('"'))return `"${s}"`;
  return "concat("+s.split("'").map(part=>`'${part}'`).join(`,"'",`)+")";
}
// Picker list locators are already validated compound CSS selectors such as
// `div.quote`, `div[data-testid="quote"]`, or `#main > ul.list > li.item`.
// Converting that exact grammar to XPath keeps the loop locator in the
// Octoparse-default XPath mode without changing which rows were matched.
function cssSelectorToXPath(selector){
  const css=String(selector??"").trim();
  if(!css||css.includes(","))return "";
  const parts=css.split(/\s*>\s*/);
  if(!parts.length)return "";
  const steps=[];
  for(const part of parts){
    let rest=part.trim();
    if(!rest||/\s/.test(rest))return "";
    let tag="*";
    const tagMatch=rest.match(/^([a-zA-Z][a-zA-Z0-9_-]*)/);
    if(tagMatch){tag=tagMatch[1];rest=rest.slice(tagMatch[0].length);}
    const preds=[];
    while(rest){
      if(rest[0]==="."){
        const m=rest.match(/^\.([a-zA-Z_-][a-zA-Z0-9_-]*)/);
        if(!m)return "";
        preds.push(`contains(concat(' ',normalize-space(@class),' '),${xpathLiteral(` ${m[1]} `)})`);
        rest=rest.slice(m[0].length);
      }else if(rest[0]==="#"){
        const m=rest.match(/^#([a-zA-Z][a-zA-Z0-9_-]*)/);
        if(!m)return "";
        preds.push(`@id=${xpathLiteral(m[1])}`);
        rest=rest.slice(m[0].length);
      }else if(rest[0]==="["){
        const m=rest.match(/^\[([a-zA-Z_:][\w:.-]*)=(["'])((?:\\.|(?!\2).)*)\2\]/);
        if(!m)return "";
        const attrValue=m[3].replace(/\\(["'\\])/g,"$1");
        preds.push(`@${m[1]}=${xpathLiteral(attrValue)}`);
        rest=rest.slice(m[0].length);
      }else{
        return "";
      }
    }
    steps.push(preds.length?`${tag}[${preds.join(" and ")}]`:tag);
  }
  return `//${steps.join("/")}`;
}
export function visibleDraft(value,doc=document){
  const s=value?.selection,address=new URL(value?.url??"");
  if(!["http:","https:"].includes(address.protocol)||address.username||address.password||address.search||address.hash||
      !s||(s.single!==undefined&&typeof s.single!=="boolean")||(s.inFrame!==undefined&&typeof s.inFrame!=="boolean")||typeof s.tag!=="string"||!tagPattern.test(s.tag)||!validPath(s.container)||
      (s.groupClass!==undefined&&(typeof s.groupClass!=="string"||s.groupClass&&!/^[a-z][a-z0-9_-]{1,44}$/i.test(s.groupClass)))||
      (s.tablePath!==undefined&&(!Array.isArray(s.tablePath)||s.tablePath.length!==s.container.length||
        !s.tablePath.every(t=>typeof t==="string"&&(!t||/^(table|thead|tbody|tfoot|tr)$/.test(t)))))||
      !Array.isArray(s.fields)||!s.fields.length||s.fields.length>MAX_FIELDS||
      !s.fields.every(x=>validPath(x))||!Array.isArray(s.rows)||s.rows.length<1||s.rows.length>(s.single?1:12)||
      (s.matched!==undefined&&(!Number.isInteger(s.matched)||s.matched<s.rows.length||s.matched>MAX_MATCHED||s.single&&s.matched!==1))||
      (s.rowIndices!==undefined&&(!Array.isArray(s.rowIndices)||s.rowIndices.length>MAX_MATCHED||
        !s.rowIndices.every(i=>Number.isInteger(i)&&i>=1&&i<=MAX_SIBLINGS)||new Set(s.rowIndices).size!==s.rowIndices.length||
        (s.rowIndices.length>0&&(s.single||s.groupClass||s.rowIndices.length!==s.matched))))){
    throw Error("网页点选数据无效。");
  }
  // Octoparse link fields can legitimately extract text and href from the
  // same node path; reject only truly identical field definitions.
  const samePathFields=(i,j)=>s.fields[i].length===s.fields[j].length&&s.fields[i].every((n,k)=>s.fields[j][k]===n);
  const indices=new Set();
  for(const row of s.rows){
    if(!row||!validPath([row.index])||indices.has(row.index)||!Array.isArray(row.values)||
       row.values.length!==s.fields.length||!row.values.every(x=>typeof x==="string"&&x.length<=MAX_TEXT)||
       (s.rowIndices?.length&&!s.rowIndices.includes(row.index))){
      throw Error("点选样本超出限制。");
    }
    indices.add(row.index);
  }
  if(!s.rows.some(row=>row.values.some(Boolean)))throw Error("这些字段没有可读取的文字。");
  let fieldMeta=null;
  if(s.fieldMeta!==undefined){
    if(!Array.isArray(s.fieldMeta)||s.fieldMeta.length!==s.fields.length)throw Error("网页点选数据无效。");
    fieldMeta=s.fieldMeta.map((m,i)=>sanitizeFieldMeta(m,s.fields[i],i));
    if(fieldMeta.some(x=>!x))throw Error("网页点选字段配置无效。");
  }
  const fieldSignature=i=>fieldMeta?`${fieldMeta[i].extract}|${fieldMeta[i].attribute||""}`:"text|";
  for(let i=0;i<s.fields.length;i++)for(let j=i+1;j<s.fields.length;j++){
    if(samePathFields(i,j)&&fieldSignature(i)===fieldSignature(j))throw Error("字段不能重复或互相包含。");
  }
  const fileNames=Array.isArray(s.fieldNames)&&s.fieldNames.length===s.fields.length?s.fieldNames.map(v=>validName(v)?v.trim().slice(0,40):""):[];
  const listMeta=sanitizeListMeta(s.listMeta,s.container.length);
  const frameChain=validFrameChain(s.frameChain);
  const synthetic=doc.implementation.createHTMLDocument("");
  const placeholder=s.tag==="div"?"span":"div";
  function applyMeta(el,meta){
    if(!meta)return;
    if(meta.classes?.length)el.className=meta.classes.join(" ");
    if(meta.id)el.id=meta.id;
    if(meta.attrs)for(const [k,v] of Object.entries(meta.attrs))if(SAFE_ATTRS.has(k))el.setAttribute(k,v);
  }
  function node(root,index,tag,meta,fillerTag){
    const filler=({table:"tbody",thead:"tr",tbody:"tr",tfoot:"tr",tr:"td"})[root.localName]??fillerTag??placeholder;
    while(root.children.length<index)root.append(synthetic.createElement(filler));
    tag??=filler;
    const previous=root.children[index-1];
    if(previous.localName===tag){applyMeta(previous,meta);return previous;}
    const fresh=synthetic.createElement(tag);applyMeta(fresh,meta);previous.replaceWith(fresh);return fresh;
  }
  const list=s.container.reduce((parent,i,n)=>{
    const seg=listMeta?.container?.[n];
    return node(parent,i,seg?.tag||s.tablePath?.[n]||undefined,seg,undefined);
  },synthetic.body);
  const rowElements=[],leafRows=[],multiLeaves=[];
  for(const row of s.rows){
    const rm=listMeta?.row;
    const rowTag=rm?.tag??s.tag;
    const element=node(list,row.index,rowTag,rm,undefined);
    if(!rm?.classes?.length&&s.groupClass)element.className=s.groupClass;
    const leaves=[],groups=[],multiCache=new Map();
    s.fields.forEach((path,i)=>{
      const fm=fieldMeta?.[i],segs=fm?.segments;
      const hasNestedField=s.fields.some((other,j)=>j!==i&&other.length>path.length&&path.every((n,k)=>other[k]===n));
      const extract=fm?.extract??"text",attr=fm?.attribute,val=row.values[i]??"";
      const assign=(el,text)=>{
        if(extract==="href")el.setAttribute("href",text);
        else if(extract==="src")el.setAttribute("src",text);
        else if(extract==="attribute"&&attr&&SAFE_ATTRS.has(attr))el.setAttribute(attr,text);
        else el.textContent=extract==="text"&&hasNestedField&&text&&!/\s$/.test(text)?text+" ":text;
      };
      if(fm?.multiple&&path.length){
        let parent=element;
        for(let level=0;level<path.length-1;level++){
          const seg=segs?.[level];
          parent=node(parent,path[level],seg?.tag??undefined,seg,undefined);
        }
        const leafIndex=path[path.length-1],leafSeg=segs?.[path.length-1];
        const key=path.join(".");
        const sep=fm.joinWith??", ";
        const parts=val===""?[]:String(val).split(sep);
        let rowsLeaves=multiCache.get(key);
        if(!rowsLeaves){
          rowsLeaves=parts.map((_,k)=>{
            const leaf=node(parent,leafIndex+k,leafSeg?.tag??undefined,leafSeg,undefined);
            if(extract==="href")leaf.setAttribute("href",val);
            else if(extract==="src")leaf.setAttribute("src",val);
            else if(extract==="attribute"&&attr&&SAFE_ATTRS.has(attr))leaf.setAttribute(attr,val);
            else leaf.textContent=val;
            return leaf;
          });
          multiCache.set(key,rowsLeaves);
        }
        rowsLeaves.forEach((leaf,k)=>assign(leaf,parts[k]??""));
        groups.push(rowsLeaves);leaves.push(rowsLeaves[0]??null);
      }else{
        let leaf=element;
        for(const [level,n] of path.entries()){
          const seg=segs?.[level];
          leaf=node(leaf,n,seg?.tag??undefined,seg,undefined);
        }
        assign(leaf,val);
        groups.push([leaf]);leaves.push(leaf);
      }
    });
    rowElements.push(element);leafRows.push(leaves);multiLeaves.push(groups);
  }
  const sample=synthetic.body.innerHTML;
  if(sample.length>192_000)throw Error("样本过大，请减少字段。");
  const usedNames=new Set();
  function fieldMatchesSample(i,selector,kind){
    if(kind!=="css")return true;
    const multi=fieldMeta?.[i]?.multiple===true;
    for(let r=0;r<rowElements.length;r++){
      if(multi){
        const leaves=multiLeaves[r]?.[i]||[];
        let hits;try{hits=[...rowElements[r].querySelectorAll(selector)]}catch{return false}
        if(hits.length!==leaves.length||hits.some((h,k)=>h!==leaves[k]))return false;
        continue;
      }
      const leaf=leafRows[r]?.[i];if(!leaf)return false;
      let hits;try{hits=[...rowElements[r].querySelectorAll(selector)]}catch{return false}
      if(hits.length!==1||hits[0]!==leaf)return false;
    }
    return true;
  }
  const fields=s.fields.map((path,i)=>{
    const fm=fieldMeta?.[i];
    let kind=fm?.selector?.kind==="xpath"?"xpath":"css";
    let selector=fm?.selector?.value?.trim()||(path.length?":scope > "+relative(path):":scope");
    if(fm?.selector&&!fieldMatchesSample(i,selector,kind)){kind="css";selector=path.length?":scope > "+relative(path):":scope";}
    const extract=fm?.extract??"text";
    const attribute=fm?.attribute??(extract==="href"?"href":extract==="src"?"src":undefined);
    const name=safeFieldName(fileNames[i]||fm?.name,usedNames,i);
    const backup=fm?.backup&&fm.backup.kind===kind&&fm.backup.value.trim()&&fm.backup.value.trim()!==selector?fm.backup.value.trim():"";
    return {
      name,selector,selectorType:kind,extract,
      ...(attribute&&extract!=="text"?{attribute}:{}),
      ...(fm?.multiple?{multiple:true,joinWith:fm.joinWith??", "}:{}),
      ...(backup?{backupSelector:backup,backupSelectorType:kind}:{}),
      ...(fm?.fingerprint?{fingerprint:fm.fingerprint}:{}),
      ...(frameChain.length?{frameChain:[...frameChain],inIframe:true}:{})
    };
  });
  const positional=s.rowIndices?.length?s.rowIndices:[],nth=i=>":nth-child("+i+")";
  const restriction=s.single?nth(s.rows[0].index):"";
  // Browser CSS :is accepts nth-child operands, but Scrapy's CSS-to-XPath
  // parser does not. Its existing XPath mode handles the exact positional set.
  const legacyXPath="/html/body"+s.container.map(i=>"/*["+i+"]").join("")+"/*["+positional.map(i=>"position()="+i).join(" or ")+"][self::"+s.tag+"]";
  const legacyCss="body > "+[relative(s.container),s.tag+(s.groupClass?"."+s.groupClass:"")+restriction].filter(Boolean).join(" > ");
  let itemSelector,selectorType;
  let listSelectorOk=false;
  if(!s.single&&listMeta?.selector?.value){
    try{
      const hits=[...synthetic.querySelectorAll(listMeta.selector.value)];
      const set=new Set(hits);
      listSelectorOk=hits.length===rowElements.length&&rowElements.every(el=>set.has(el));
    }catch{listSelectorOk=false}
  }
  if(listSelectorOk){
    const listXPath=cssSelectorToXPath(listMeta.selector.value);
    if(listXPath){itemSelector=listXPath;selectorType="xpath";}
    else{itemSelector=listMeta.selector.value;selectorType="css";}
  }
  else if(positional.length){itemSelector=legacyXPath;selectorType="xpath";}
  else {itemSelector=legacyCss;selectorType="css";}
  const extractNode={type:"extract",id:"rows",itemSelector,selectorType,fields};
  if(frameChain.length){extractNode.frameChain=[...frameChain];extractNode.inIframe=true;}
  return {ir:{version:"1.0",name:"网页点选 · "+address.hostname,localOnly:true,startUrl:"https://draft.example.invalid/",nodes:[
    {type:"navigate",id:"start",url:"https://draft.example.invalid/"},
    extractNode,
  ]},sourceUrl:address.href,sample,inFrame:s.inFrame===true,frameChain,rows:s.rows.map(row=>row.values),matched:s.matched??s.rows.length,positional:!!positional.length,fields};
}

export function mountVisiblePicker({doc=document,win=window,invoke,status,apply,visible,stamp=()=>0,authorMode=()=>false,onState=()=>{},onPreview=()=>{}}) {
  const get=id=>doc.getElementById(id),start=get("pickStart"),single=get("pickSingle"),read=get("pickRead"),cancel=get("pickCancel"),
    preview=get("pickPreview"),summary=get("pickSummary"),rows=get("pickPreviewRows"),submit=get("pickApply"),dismiss=get("pickDismiss"),
    selectAll=get("pickAll"),undo=get("pickUndo"),focusHint=get("focusPickHint");
  let active=false,pending=false,rev=0,ready=null,mode="",pollTimer=0;
  function schedulePulse(){
    win.clearTimeout(pollTimer);pollTimer=0;
    if(!active||!visible())return;
    pollTimer=win.setTimeout(async()=>{
      pollTimer=0;
      if(!active||!visible())return;
      if(pending){schedulePulse();return}
      const token=rev;
      try{
        const result=await invoke("pick_web_lab",{action:"pulse"});
        if(token!==rev||!active||!visible()||pending)return;
        switch(result?.command){
          case "selectall":confirmBatch();break;
          case "children":pickChildren();break;
          case "undo":undoPick();break;
          case "preview":read.click();break;
          case "single":arm("single");break;
          case "batch":arm("arm");break;
          case "stop":reset();break;
        }
      }catch(e){
        if(token===rev&&/重新开启|页面或标签已切换/.test(e?.message??String(e))){active=false;update()}
      }finally{schedulePulse()}
    },320);
  }
  const tell=s=>{status.textContent=s;if(focusHint){focusHint.textContent=s;focusHint.hidden=!active||!s}};
  const update=()=>{
    start.disabled=single.disabled=pending;read.disabled=!active||pending;cancel.disabled=!active&&!pending&&!ready;submit.disabled=pending||!ready;
    if(selectAll)selectAll.disabled=!active||mode!=="arm"||pending;
    if(undo)undo.disabled=!active||pending;
    if(focusHint)focusHint.hidden=!active||!focusHint.textContent;
    onState(active);
  };
  function drop(){
    ready=null;preview.hidden=true;rows.replaceChildren();summary.textContent="";
    onPreview(null);
  }
  function reset(){
    if(!active&&!pending&&!ready)return;
    rev++;active=pending=false;mode="";win.clearTimeout(pollTimer);pollTimer=0;drop();update();
    void invoke("pick_web_lab",{action:"cancel"}).catch(()=>{});
  }
  async function run(action,fn){
    pending=true;const token=++rev;update();
    try{
      const result=await invoke("pick_web_lab",{action});
      if(token!==rev||!visible())return;
      await fn(result,()=>token===rev&&visible());
    }catch(e){if(token===rev&&visible()){const message=e?.message??String(e); if(/重新开启|页面或标签已切换/.test(message))active=false;tell(message)}}
    finally{if(token===rev){pending=false;update()}}
  }
  function arm(next){
    if(!visible()||pending)return;
    drop();active=false;mode=next;update();
    const action=authorMode()?(next==="single"?"authorsingle":"authorarm"):next;
    void run(action,async()=>{
      active=true;
      tell("已打开网页点选操作台。");
      schedulePulse();
    });
  }
  function confirmBatch(){
    if(!visible()||!active||mode!=="arm"||pending)return;
    void run("selectall",async result=>tell("已确认 "+result.matched+" 项。可点更多文字字段，再预览。"));
  }
  function pickChildren(){
    if(!visible()||!active||pending)return;
    void run("children",async result=>tell("已选中 "+result.fields+" 个可见字段。"));
  }
  function undoPick(){
    if(!visible()||!active||pending)return;
    void run("undo",async()=>tell("已撤销一步。可继续点选。"));
  }
  if(selectAll)selectAll.onclick=confirmBatch;
  if(undo)undo.onclick=undoPick;
  start.onclick=()=>arm("arm");
  single.onclick=()=>arm("single");
  cancel.onclick=()=>{reset();tell("已取消点选。")};
  dismiss.onclick=()=>{reset();tell("未填入工作流。")};
  read.onclick=()=>{
    if(!visible()||!active||pending)return;
    void run("read",async(result)=>{
      active=false;win.clearTimeout(pollTimer);pollTimer=0;
      const draft=visibleDraft(result,doc),base=stamp();
      ready={draft,base};
      summary.textContent=(draft.inFrame?"iframe 内 · ":"")+
        draft.matched+" 项 · "+draft.fields.length+" 个字段"+(draft.rows.length<draft.matched?" · 预览前 "+draft.rows.length+" 项":"")+
        (draft.positional?" · 按位置匹配":"")+" · 可改字段名";
      const table=doc.createElement("table");
      const body=table.createTBody(),head=table.createTHead().insertRow();
      if(authorMode()){const th=doc.createElement("th");th.textContent="序号";head.append(th);}
      draft.fields.forEach((field,i)=>{
        const cell=doc.createElement("th"),input=doc.createElement("input");
        input.type="text";input.value=field.name;input.maxLength=40;input.autocomplete="off";input.spellcheck=false;
        input.setAttribute("aria-label","字段 "+(i+1)+" 名称");cell.append(input);head.append(cell);
      });
      for(const [i,cells] of draft.rows.entries()){
        const row=body.insertRow();
        if(authorMode())row.insertCell().textContent=String(i+1);
        cells.forEach(text=>{const td=row.insertCell();td.textContent=text;td.title=text;});
      }
      rows.replaceChildren(table);preview.hidden=false;tell("核对样本，确认后才填入工作流。");onPreview(draft);
    });
  };
  submit.onclick=async()=>{
    if(!ready||pending||!visible())return;
    const {draft,base}=ready,token=rev;
    const current=()=>token===rev&&ready?.draft===draft&&visible()&&stamp()===base;
    if(!current()){reset();tell("工作台已变化，请重新点选。");return}
    const names=[...rows.querySelectorAll("input")].map(input=>input.value.trim());
    if(names.some(n=>!n)||new Set(names).size!==names.length){tell("请填写不重复的字段名。");return}
    const fields=draft.fields.map((field,i)=>({...field,name:names[i]}));
    const definition={...draft,fields,ir:{...draft.ir,nodes:[draft.ir.nodes[0],{...draft.ir.nodes[1],fields}]}};
    pending=true;update();
    try{
      if(await apply(definition,current)===false)return;
      if(token===rev){drop();tell("已填入工作流，尚未采集。");}
    }catch(e){if(token===rev){drop();tell(e?.message??String(e));}}
    finally{if(token===rev){pending=false;update();}}
  };
  update();return {reset,engaged:()=>active||pending||!!ready,arm,preview:()=>read.click(),confirmBatch,undoPick};
}