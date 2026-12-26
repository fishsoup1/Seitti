(() => {
  "use strict";
  // Independent documents use native Frame2; same-origin descendants are handled here.
  if(window!==window.top){
    if(!/^https?:$/.test(window.location.protocol))return false;
    try { if(window.parent.document) return true; } catch {}
  }
  const key="__ccVisiblePick";
  try { window[key]?.clear(); } catch {}
  const pager=pickMode==="pager";
  const author=pickMode==="author-batch"||pickMode==="author-single"||pager;
  let single=pickMode==="single"||pickMode==="author-single"||pager;
  const MAX_DEPTH=24,MAX_SIBLINGS=1000,MAX_FIELDS=16,MAX_ROWS=12,MAX_MATCHED=1000,MAX_TEXT=384;
  // EasySpider global.js visual constants.
  const selectedColor="rgba(151,255,255, 0.6)",defaultbgColor="rgba(221,221,255,0.8)",boxShadowColor="blue 0px 0px 5px";
  const commands=new Set(["selectall","children","undo","preview","single","batch","stop","prelogin","autorecognize","saveandrun"]);
  const localCommands=new Set(["fieldtype","parent","resetpick","siblings","picktext","picklink","pickboth","pickinnerhtml","pickouterhtml","clicklink","hoverlink","loopclick","crumbreset"]);
  let extractMode="text";
  let requested=null;
  let choiceMode=null;
  let pendingPagerRead=false;
  let pendingLoopClick=false;
  let pendingMouseAction=null;
  let commitOnRead=false;
  let completed=null;
  // Loop items from the first committed field: later fields are appended to that
  // ExtractData node, so their relative XPath is computed against these items.
  let committedLoopItems=[];
  const resetActionState=()=>{choiceMode=null;pendingLoopClick=false;pendingMouseAction=null;pendingPagerRead=false;commitOnRead=false};
  let previousSelection=null;
  let activeDoc=document;
  let hoverEl=null;
  let nativeStatus=null;
  const watched=new Map();
  const originals=new WeakMap();
  const localCommand=command=>{
    if(command==="fieldtype"){
      resetActionState();
      extractMode=extractMode==="text"?"href":extractMode==="href"?"src":"text";
      if(es.outputParameters.length&&!es.app._data.selectedDescendents){
        generateParameters();
      }
      refresh();return true;
    }
    if(command==="parent"){resetActionState();enlargeSelection();refresh();return true}
    if(command==="resetpick"||command==="crumbreset"){clearEl();refresh();return true}
    if(command==="siblings"){selectSiblings();return true}
    if(command==="picktext"){return chooseExtractionChoice("text")}
    if(command==="picklink"){return chooseExtractionChoice("link")}
    if(command==="pickboth"){return chooseExtractionChoice("both")}
    if(command==="pickinnerhtml"){return chooseExtractionChoice("innerhtml")}
    if(command==="pickouterhtml"){return chooseExtractionChoice("outerhtml")}
    if(command==="clicklink"){return chooseMouseAction("click")}
    if(command==="hoverlink"){return chooseMouseAction("hover")}
    if(command==="loopclick"){return chooseLoopClick()}
    if(command==="setpager"||command==="setpagerload"){pendingPagerRead=true;requested="setpager";return true}
    return false;
  };
  const toolbox=window===window.top&&typeof mountPickerToolbox==="function"
    ?mountPickerToolbox(typeof pickerToolboxCss==="string"?pickerToolboxCss:"",command=>{
      if(localCommand(command))return;
      if(commands.has(command)){
        if(command==="preview")commitOnRead=true;
        requested=command;
      }
    },author,pager):null;

  const blocked="[data-cc-picker-toolbox],script,style,noscript,template,iframe,object,embed,[hidden],[aria-hidden='true'],[contenteditable]";
  const repeatControl=/^(?:active|selected|current|last|first|even|odd|enabled|disabled|hover|focus|open|closed|show|hide|hidden|visible|loading|skeleton|on|off|checked|expanded|collapsed)$/i;
  const utilityClass=/^(?:flex|inline-flex|grid|inline-grid|block|inline-block|relative|absolute|fixed|sticky|truncate|container|sr-only|antialiased|italic|underline|uppercase|lowercase|capitalize|(?:flex|grid)-col-\d+|col-(?:xs|sm|md|lg|xl|xxl)-\d+)$/i;
  const atomClass=/^(?:css|sc|jsx|svelte|jss|tw|astro)[-_]/i;
  const atomTail=/^(?:[0-9a-f]{6,}|(?:.*__|.*_)[a-zA-Z0-9_-]{5,})$/i;
  const dimensionClass=/^(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y|w|h|min-w|max-w|min-h|max-h|size|top|right|bottom|left|inset|z|order|col-span|row-span|row|col)-(?:\d+|auto|full|screen|px|min|max|fit)$/i;
  const styleClass=/^(?:text|bg|border|ring|shadow|rounded|font|leading|tracking|opacity|items|justify|content|self|place|overflow|cursor|select|transition|duration|ease)-(?:xs|sm|base|lg|xl|\d+xl|none|tight|normal|wide|light|medium|semibold|bold|extrabold|left|center|right|start|end|between|around|evenly|stretch|auto|hidden|scroll|pointer|all|colors|\d{2,3}|white|black|transparent|current|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})$/i;
  const STRONG_ATTRS=["data-testid","data-test","data-qa","data-field","itemprop","role"];
  const SAFE_FP_ATTRS=["itemprop","role","data-testid","data-test-id","data-qa","data-field","rel","type"];
  let localStatus={};

  const stableToken=c=>/^[a-zA-Z][a-zA-Z0-9_-]{1,38}$/.test(c)&&
    !repeatControl.test(c)&&!utilityClass.test(c)&&!atomClass.test(c)&&
    !atomTail.test(c)&&!dimensionClass.test(c)&&!styleClass.test(c);
  const classes=e=>Array.from(e.classList??[]).filter(stableToken).slice(0,8);
  const escAttr=v=>String(v).replace(/\\/g,"\\\\").replace(/"/g,'\\"');
  const ordinal=e=>Array.prototype.indexOf.call(e.parentElement.children,e)+1;
  const follow=(e,p)=>p.reduce((n,i)=>n?.children[i-1],e);
  const tableAncestor=/^(table|thead|tbody|tfoot|tr)$/;
  const technicalTag=/^(?:html|body|head|script|style|noscript|template|meta|link|base|title|iframe|frame|object|embed|param|source|track|br|hr|wbr)$/;
  const pickableTag=e=>e&&e.localName&&!technicalTag.test(e.localName);
  // Legacy EasySpider batch mode uses layout-row similarity to recover rows when
  // no Octoparse SimilarCollection is active (for example after a manual edit).
  const childTags=e=>Array.from(e?.children??[]).filter(c=>!technicalTag.test(c.localName)).map(c=>c.localName);
  function rowsSimilar(a,b){
    if(!a||!b||a===b)return true;
    if(a.localName!==b.localName)return false;
    const ca=classes(a),cb=classes(b);
    if(ca.length&&cb.length&&ca.some(c=>cb.includes(c)))return true;
    const sa=childTags(a),sb=childTags(b);
    if(!sa.length&&!sb.length)return true;
    if(!sa.length||!sb.length)return false;
    const count=new Map();for(const t of sb)count.set(t,(count.get(t)||0)+1);
    let shared=0;for(const t of sa){const n=count.get(t)||0;if(n>0){shared++;count.set(t,n-1)}}
    return shared*2>=Math.max(sa.length,sb.length);
  }
  function rowSiblings(row){
    const parent=row?.parentElement;
    if(!parent)return row?[row]:[];
    const out=[row];
    for(const s of parent.children){
      if(s===row||s.localName!==row.localName||!visible(s)||!rowsSimilar(s,row))continue;
      out.push(s);
    }
    return out.sort((a,b)=>a.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_FOLLOWING?-1:1);
  }
  // Octoparse 10.2.1 SmartCore similar-element engine (ported from
  // browser-runtime task-editor content.js): widen the indexed XPath one level
  // at a time, keep the largest repeated group, then validate the group by
  // comparing child-path trees and removing noisy outliers. This replaces the
  // hand-rolled row/class heuristic that over-matched unrelated wrappers.
  const OCTO_SIMILAR_RATIO=.65,OCTO_GROUP_RATIO=.7,OCTO_TABULAR_PARENTS=["/table","/ul","/ol"];
  function indexedXPath(el){
    if(!el||el.nodeType!==1)return "";
    if(el.nodeName.toLowerCase()==="body")return "//body";
    if(!el.parentElement)return "//"+el.localName;
    let i=1;
    for(let s=el.previousElementSibling;s;s=s.previousElementSibling)if(s.localName===el.localName)i++;
    return indexedXPath(el.parentElement)+"/"+el.localName+"["+i+"]";
  }
  function xpathAll(xpath,doc){
    const out=[];
    if(!xpath||!doc)return out;
    try{
      const res=doc.evaluate(xpath,doc,null,5,null);
      let n;
      while((n=res.iterateNext()))if(n.nodeType===1)out.push(n);
    }catch{}
    return out;
  }
  function octoReindexXPath(parts,level,increment){
    let cont=true,current,updated,seen=0,replace;
    const out=[];
    const numeric=/^\d+$/;
    for(let i=parts.length-1;i>=0;i--){
      const m=numeric.exec(parts[i]);
      if(m&&m.length>0){
        let n=parseInt(m[0],10);
        if(seen===level){
          current=n;
          increment?n++:n--;
          replace=String(n);
          if(i-1>=0&&OCTO_TABULAR_PARENTS.includes(parts[i-1]))cont=false;
        }
        seen++;
      }
      if(i%2===1){
        out.push("]");
        if(replace&&replace.length>0){out.push(replace);replace=null}
        else out.push(parts[i]);
        out.push("[");
      }else out.push(parts[i]);
    }
    out.reverse();
    updated=out.join("");
    return {cont,current,xpath:updated};
  }
  function octoRebuildXPath(base,other){
    if(base.length!==other.length)return null;
    let common="",row="";
    for(let i=0;i<base.length;i++){
      if(base[i]===other[i]){
        if(i%2===1)common+="[";
        common+=base[i];
        if(i%2===1)common+="]";
      }else row=common;
    }
    return {common,row};
  }
  function octoSameDomTree(a,b){
    if(a.nodeType!==b.nodeType)return false;
    if(a.nodeType!==1)return true;
    if(a.localName!==b.localName)return false;
    if(a.localName.toLowerCase()==="p")return true;
    const ac=Array.from(a.children),bc=Array.from(b.children);
    if(ac.length!==bc.length)return false;
    for(let i=0;i<ac.length;i++)if(!octoSameDomTree(ac[i],bc[i]))return false;
    return true;
  }
  function octoTableTitleRow(doc,rowPath){
    const slash=rowPath.lastIndexOf("/");
    if(slash<0)return {hasTitle:false,rowPath};
    const tail=rowPath.slice(slash+1).toLowerCase();
    if(tail==="tr"){
      const rows=xpathAll(rowPath,doc);
      if(rows.length>=3){
        const first=octoSameDomTree(rows[0],rows[1]);
        const rest=first?false:octoSameDomTree(rows[1],rows[2]);
        if(!first&&rest)return {hasTitle:true,rowPath:rowPath+"[position()>1]"};
      }
    }
    return {hasTitle:false,rowPath};
  }
  function octoChildrenPaths(root){
    const out=[];
    function walk(el){
      if(!el||el.nodeType!==1||el.localName.toLowerCase()==="body")return;
      let child=el.firstElementChild;
      if(!child)return;
      const counts={};
      for(;child;child=child.nextElementSibling){
        const tag=child.localName;
        if(!tag)continue;
        let n=1;
        if(tag in counts)n=counts[tag]+1;
        counts[tag]=n;
        const p="/"+tag+"["+n+"]";
        out.push(p);
        walk(child,p);
      }
    }
    walk(root);
    return out;
  }
  function octoSubtree(entry,children){
    const arr=children??octoChildrenPaths(entry.element);
    return {element:entry,childrenXPathArray:arr,childrenXPathSet:new Set(arr)};
  }
  function octoSimilarity(a,b){
    const setB=b.childrenXPathSet;
    let shared=0;
    for(const p of a.childrenXPathArray)if(setB?setB.has(p):b.childrenXPathArray.includes(p))shared++;
    const total=(a.childrenXPathArray.length+1)+(b.childrenXPathArray.length+1);
    return (shared+1)*2*1/total;
  }
  function octoSimilarMatrix(subtrees){
    const d=Array.from({length:subtrees.length},()=>Array(subtrees.length).fill(0));
    for(let i=0;i<subtrees.length;i++)for(let j=i+1;j<subtrees.length;j++){
      d[i][j]=d[j][i]=octoSimilarity(subtrees[i],subtrees[j]);
    }
    return d;
  }
  function octoIsSimilarValid(subtrees,threshold,precomputedMatrix){
    if(!subtrees||!subtrees.length)return false;
    const matrix=precomputedMatrix??octoSimilarMatrix(subtrees);
    let good=0,total=0;
    for(let i=0;i<subtrees.length;i++)for(let j=i+1;j<subtrees.length;j++){
      total++;
      if(matrix[i][j]>OCTO_SIMILAR_RATIO)good++;
    }
    return total>0&&good/total>=threshold;
  }
  function octoFilterFamily(collection,subtrees,targetPath,precomputedMatrix){
    const matrix=precomputedMatrix??octoSimilarMatrix(subtrees);
    const low=[];
    for(let i=0;i<matrix.length;i++){
      let similar=0;
      for(let j=0;j<matrix.length;j++)if(j!==i&&matrix[i][j]>OCTO_SIMILAR_RATIO)similar++;
      if(matrix.length>1&&similar/(matrix.length-1)<.5)low.push(i);
    }
    for(let i=low.length-1;i>=0;i--){
      const path=subtrees[low[i]].element.absoluteXPath;
      if(path===targetPath)return null;
      collection.elements[low[i]].isNoise=true;
    }
    const sampleCount=subtrees.length;
    if(collection.elements.length>sampleCount){
      let template=null;
      for(let i=0;i<subtrees.length;i++)if(!low.includes(i)){template=subtrees[i];break}
      for(let i=sampleCount;template&&i<collection.elements.length;i++){
        const entry=collection.elements[i];
        const node=octoSubtree(entry);
        if(octoSimilarity(node,template)<OCTO_SIMILAR_RATIO){
          if(entry.absoluteXPath===targetPath)return null;
          entry.isNoise=true;
          low.push(i);
        }
      }
    }
    let common=[];
    for(let i=1;i<collection.elements.length;i++){
      if(collection.elements[i].isNoise)continue;
      const prev=String(collection.elements[i-1].element.className??"");
      const cur=String(collection.elements[i].element.className??"");
      if(i===1)common=prev.split(" ");
      if(!cur){common.length=0}
      else{
        const parts=cur.split(" ");
        for(let k=common.length-1;k>=0;k--)if(!parts.includes(common[k]))common.splice(k,common.length-k);
      }
      if(common.length===0)break;
    }
    const commonClass=common.join(" ");
    for(let i=collection.elements.length-1;i>=0;i--){
      if(collection.elements[i].isNoise){
        const cls=String(collection.elements[i].element.className??"");
        if(cls&&cls.includes(commonClass))common.length=0;
        collection.elements.splice(i,1);
      }
    }
    if(common.length>0)collection.originalCount=collection.elements.length;
    else collection.removedIndexs=low;
    return collection;
  }
  function octoReviewSimilarElements(collection,targetPath){
    if(!collection||!collection.elements?.length)return null;
    const elements=collection.elements;
    collection.originalCount=elements.length;
    const sample=elements.slice(0,20);
    const subtrees=sample.map(entry=>octoSubtree(entry));
    let valid=false;
    const matrix=octoSimilarMatrix(subtrees);
    if(subtrees.length>10){
      valid=octoIsSimilarValid(subtrees,OCTO_GROUP_RATIO,matrix);
      if(valid){
        const maxChildren=Math.max(...subtrees.map(s=>s.childrenXPathArray.length));
        if(maxChildren>5){
          const filtered=octoFilterFamily(collection,subtrees,targetPath,matrix);
          if(filtered)collection=filtered;
          else valid=false;
        }
      }
    }else valid=octoIsSimilarValid(subtrees,.6,matrix);
    return valid?collection:null;
  }
  function octoGetSimilarElements(base,selected,pattern,collection,reposition,useIndexed){
    let pos=1;
    if(selected.length>0){
      const levels=pattern.split("/").filter(Boolean).length-1;
      let anchor=selected[0];
      for(let i=0;i<levels&&anchor;i++)anchor=anchor.parentElement;
      if(anchor){
        for(let s=anchor.previousElementSibling;s;s=s.previousElementSibling)if(s.localName===anchor.localName)pos++;
      }
      for(let i=0;i<selected.length;i++){
        const el=selected[i];
        const absolute=useIndexed?indexedXPath(el):base+pattern.replace("{0}",pos);
        let relative=absolute.substr(collection.rowXPath.length);
        if(reposition!==null&&reposition!==undefined){
          const rest=absolute.substr(reposition);
          const m=/^\[(\d+)\]/i.exec(rest);
          const p=m?Number(m[1]):0;
          relative=p?"["+(p-1)+"]"+rest.slice(m[0].length):"";
        }
        collection.elements.push({element:el,absoluteXPath:absolute,relativeXPath:relative});
        pos++;
      }
    }
    return collection;
  }
  function findSimilarElements(target,walkAll=true){
    if(!target||target.nodeType!==1)return null;
    const doc=target.ownerDocument;
    const targetPath=indexedXPath(target);
    const parts=targetPath.split(/\[|\]/);
    const levels=parts.length/2;
    let best=[],collection=null;
    for(let level=0;level<levels;level++){
      let currentIndex=0,path="";
      let idx=octoReindexXPath(parts,level,true);
      if(!idx.cont||targetPath===idx.xpath)break;
      currentIndex=idx.current;path=idx.xpath;
      let hits=xpathAll(path,doc);
      if((!hits||!hits.length)&&currentIndex>1){
        idx=octoReindexXPath(parts,level,false);
        if(!idx.cont||targetPath===idx.xpath)break;
        path=idx.xpath;hits=xpathAll(path,doc);
      }
      if(hits&&hits.length===1){
        const newParts=path.split(/\[|\]/);
        const rebuilt=octoRebuildXPath(parts,newParts);
        if(!rebuilt)continue;
        path=rebuilt.common;
        let rowPath=rebuilt.row;
        const title=octoTableTitleRow(doc,rowPath);
        path=title.rowPath+path.substr(rowPath.length);
        hits=xpathAll(path,doc);
        let hadInvalid=false;
        for(let i=hits.length-1;i>=0;i--)if(!visible(hits[i])){hits.splice(i,1);hadInvalid=true}
        if(hits.length>1&&hits.length>best.length){
          best=hits;
          collection={elements:[],xPath:"",rowXPath:""};
          const first=hits[0];
          const prefix=rowPath.slice(0,rowPath.lastIndexOf("/"));
          const firstPath=indexedXPath(first);
          const relative=firstPath.slice(prefix.length);
          const closeBracket=relative.indexOf("]");
          const pattern=relative.slice(0,relative.indexOf("[")+1)+"{0}"+relative.slice(closeBracket);
          if(title.hasTitle){
            collection.xPath=title.rowPath+path.substr(title.rowPath.length);
            collection.rowXPath=title.rowPath;
            const posMatch=/\[position\(\)(?:>|<)(\d+)\]$/i.exec(title.rowPath);
            collection=octoGetSimilarElements(prefix,hits,pattern,collection,posMatch?.index??null,hadInvalid);
          }else{
            collection.xPath=path;
            collection.rowXPath=rowPath;
            collection=octoGetSimilarElements(prefix,hits,pattern,collection,null,hadInvalid);
          }
          if(!walkAll)break;
        }
      }
    }
    return collection?octoReviewSimilarElements(collection,targetPath):null;
  }
  function rowsForSimilar(similar,doc){
    const rowsEls=xpathAll(similar.rowXPath,doc).filter(visible);
    const rows=[];
    for(const entry of similar.elements){
      const target=entry.element;
      const row=rowsEls.find(r=>r===target||r.contains(target))||target;
      rows.push(row);
    }
    return rows;
  }
  function sameElementType(a,b){
    if(!a||!b||a.localName!==b.localName)return false;
    const ca=classes(a),cb=classes(b);
    if(ca.length||cb.length)return ca.some(c=>cb.includes(c));
    return !!(a.parentElement&&b.parentElement&&a.parentElement.localName===b.parentElement.localName);
  }
  function sameLevelSiblings(node){
    const parent=node?.parentElement;
    if(!parent)return [];
    return Array.from(parent.children).filter(s=>s===node||(s.localName===node.localName&&visible(s)&&!s.closest(blocked)&&sameElementType(node,s)));
  }
  function globalSameType(clicked){
    const tag=clicked.localName;
    const all=classes(clicked);
    if(all.length){
      const exact=[...D.getElementsByTagName(tag)].filter(e=>visible(e)&&all.every(c=>e.classList.contains(c)));
      if(exact.length>=2)return {nodes:exact.slice(0,MAX_MATCHED),tag,className:all[0],classNames:all.slice(0,4)};
      const ranked=all.map(c=>({c,hits:[...D.getElementsByTagName(tag)].filter(e=>visible(e)&&e.classList.contains(c))}))
        .filter(x=>x.hits.length>=2).sort((a,b)=>a.hits.length-b.hits.length);
      if(ranked.length)return {nodes:ranked[0].hits.slice(0,MAX_MATCHED),tag,className:ranked[0].c,classNames:[ranked[0].c]};
    }
    const local=clicked.parentElement?Array.from(clicked.parentElement.children).filter(e=>e.localName===tag&&visible(e)):[clicked];
    return {nodes:(local.length?local:[clicked]).slice(0,MAX_MATCHED),tag,className:"",classNames:[]};
  }

  function path(e,root){
    const indexes=[];
    for(;e!==root;e=e.parentElement){
      if(!e||!e.parentElement||indexes.length>=MAX_DEPTH)throw Error();
      const i=ordinal(e);if(i<1||i>MAX_SIBLINGS)throw Error();indexes.unshift(i);
    }
    return indexes;
  }
  function visible(e){
    if(!(e instanceof (e?.ownerDocument?.defaultView?.HTMLElement??HTMLElement))||e.closest(blocked)||!e.getClientRects().length)return false;
    if(e===e.ownerDocument.documentElement||e===e.ownerDocument.body)return false;
    for(let node=e;node;node=node.parentElement){
      const css=e.ownerDocument.defaultView.getComputedStyle(node);
      if(css.visibility==="hidden"||css.visibility==="collapse"||css.opacity==="0")return false;
    }
    return true;
  }
  function value(e){
    if(!visible(e))return "";
    if(/^(?:input|textarea)$/.test(e.localName)){const raw=(e.value??"").trim();if(raw)return raw.slice(0,MAX_TEXT)}
    const doc=e.ownerDocument,walker=doc.createTreeWalker(e,4),out=[],visCache=new Map();
    const isVis=el=>{if(!el)return false;let hit=visCache.get(el);if(hit===undefined){hit=visible(el);visCache.set(el,hit)}return hit};
    visCache.set(e,true);
    let size=0,visited=0,node;
    while((node=walker.nextNode())&&visited++<512&&size<MAX_TEXT){
      if(!isVis(node.parentElement))continue;
      const text=node.nodeValue.trim();
      if(text){out.push(text.slice(0,MAX_TEXT-size));size+=text.length+1}
    }
    return out.join(" ").trim().slice(0,MAX_TEXT);
  }
  function firstSrc(e){
    for(const attr of ["src","data-src","data-original","data-lazy-src"]){
      const v=(e.getAttribute?.(attr)??"").trim();if(v)return v;
    }
    const set=(e.getAttribute?.("srcset")??"").trim();
    if(set){const first=set.split(",")[0]?.trim().split(/\s+/)[0];if(first)return first}
    return "";
  }
  const imageSource=e=>firstSrc(e);
  function resolveUrl(raw,e){
    const s=String(raw??"").trim();
    if(!s||/^\s*(?:javascript|data|vbscript):/i.test(s))return "";
    try{
      const u=new URL(s,e?.ownerDocument?.baseURI||window.location.href);
      return /^https?:$/i.test(u.protocol)?u.href.slice(0,MAX_TEXT):"";
    }catch{return ""}
  }
  function cleanNodeClone(el){
    const clone=el.cloneNode(true);
    const sources=[el,...el.querySelectorAll("*")],targets=[clone,...clone.querySelectorAll("*")];
    for(let i=0;i<sources.length&&i<targets.length;i++){
      const rec=originals.get(sources[i]);if(!rec)continue;
      const target=targets[i];
      target.style.backgroundColor=rec.bg||"";
      target.style.boxShadow=rec.boxShadow||"";
      if(!target.style.length)target.removeAttribute("style");
    }
    return clone;
  }
  function fieldValue(e,spec){
    if(!e||!visible(e))return "";
    const extract=spec?.extract??"text";
    if(extract==="href")return resolveUrl(e.getAttribute("href")||e.getAttribute("data-href")||"",e);
    if(extract==="src")return resolveUrl(firstSrc(e),e);
    if(extract==="html"||extract==="outerhtml")return cleanNodeClone(e).outerHTML.trim().slice(0,MAX_TEXT);
    if(extract==="innerhtml")return cleanNodeClone(e).innerHTML.trim().slice(0,MAX_TEXT);
    if(extract==="value")return ((e.value??e.getAttribute("value")??"")+"").trim().slice(0,MAX_TEXT);
    if(extract==="attribute")return spec?.attribute?(e.getAttribute(spec.attribute)??"").trim().slice(0,MAX_TEXT):"";
    return value(e);
  }
  function resolveTarget(target){
    if(pager){
      const hit=target.closest?.('a[href],button,[role="button"],input[type="submit"],input[type="button"]');
      if(hit&&visible(hit))return hit;
    }
    if(extractMode==="href"){
      const inner=target.querySelector?.("a[href],area[href],[data-href]");
      const hit=target.closest?.("a[href],area[href],[data-href]")||inner;
      return hit&&visible(hit)?hit:null;
    }
    if(extractMode==="src"){
      const hit=target.closest?.("img,[data-src],[data-original]")||target.querySelector?.("img,[data-src],[data-original]");
      if(hit&&visible(hit))return hit;
      return target.hasAttribute?.("src")||target.hasAttribute?.("data-src")?target:null;
    }
    return target;
  }
  function stableAttrs(e){
    const out=[];
    for(const name of STRONG_ATTRS){
      const v=(e.getAttribute?.(name)??"").trim();
      if(v&&v.length<=48&&!/\d{4,}|https?:\/\/|@|[¥$€£]/i.test(v))out.push([name,v]);
    }
    return out;
  }
  function safeId(e){
    const id=(e.id??"").trim();
    return /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(id)&&!/\d{4,}/.test(id)?id:"";
  }
  function segmentsFor(el,stop){
    const segs=[];
    for(let cur=el;cur&&cur!==stop;cur=cur.parentElement){
      if(!cur.parentElement)break;
      const seg={tag:cur.localName,index:ordinal(cur)};
      const cls=classes(cur).slice(0,4);if(cls.length)seg.classes=cls;
      const id=safeId(cur);if(id)seg.id=id;
      const attrs=stableAttrs(cur);if(attrs.length)seg.attrs=Object.fromEntries(attrs);
      segs.unshift(seg);
    }
    return segs;
  }

  // =========================================================================
  // EasySpider port: global.js (findRelated / addEl / readyList / outputs)
  // Adapted from EasySpider-Local-Fork-v0.6.5 source/Extension/manifest_v3/
  // src/content-scripts/global.js and toolkit.vue. All selection, similar
  // element discovery, descendant expansion and parameter generation below
  // follows EasySpider's implementation; only chrome.runtime/storage and Vue
  // plumbing are replaced by synchronous state on es.app._data.
  // =========================================================================
  const es={
    nodeList:[],
    readyList:[],
    outputParameters:[],
    outputParameterNodes:[],
    NowNode:null,
    step:0,
    style:"",
    oe:null,
    app:{_data:{selectedDescendents:false,selectStatus:false,option:0,page:0,valTable:[],nowPath:"",nowAllPaths:[]}},
    selectedColor,
    defaultbgColor,
    boxShadowColor,
    markElements:[],
    iframe:window!==window.top,
    justSend:false
  };
  let D=document;

  function remember(el){
    if(el&&el.nodeType===1&&!originals.has(el))originals.set(el,{bg:el.style.backgroundColor,boxShadow:el.style.boxShadow});
    return originals.get(el);
  }
  function savedBg(el){return originals.get(el)?.bg??el?.style?.backgroundColor??""}
  function savedShadow(el){return originals.get(el)?.boxShadow??el?.style?.boxShadow??""}
  function restoreHover(){
    if(!hoverEl)return;
    const rec=originals.get(hoverEl);
    if(rec)hoverEl.style.backgroundColor=rec.bg;
    hoverEl=null;
  }

  function getElementXPaths(element,parentElement=D.body){
    if(!element)return[];
    const paths=[];const pre_xpath="";
    paths.push(readXPath(element,1,parentElement));
    paths.push(pre_xpath+"//"+element.tagName.toLowerCase()+"[contains(., '"+(element.textContent??"").slice(0,10).trim()+"')]");
    if(element.id)paths.push(pre_xpath+'id("'+element.id+'")');
    if(typeof element.className==="string"&&element.className)paths.push(pre_xpath+"//"+element.tagName.toLowerCase()+"[@class='"+element.className+"']");
    if(element.name)paths.push(pre_xpath+"//"+element.tagName.toLowerCase()+"[@name='"+element.name+"']");
    if(element.alt)paths.push(pre_xpath+"//"+element.tagName.toLowerCase()+"[@alt='"+element.alt+"']");
    paths.push(getAbsoluteXPathWithReverseIndex(element));
    return paths;
  }
  function xpathString(value){
    const s=String(value??"");
    if(!s.includes("'"))return "'"+s+"'";
    if(!s.includes('"'))return '"'+s+'"';
    return "concat("+s.split("'").map(part=>"'"+part+"'").join(`,"'",`)+")";
  }
  function pagerXPathFor(element){
    const doc=element.ownerDocument;
    const unique=xpath=>{
      if(!xpath||xpath.length>260)return false;
      try{
        const result=doc.evaluate(xpath,doc,null,7,null);
        return result.snapshotLength===1&&result.snapshotItem(0)===element;
      }catch{return false}
    };
    const tag=element.localName;
    const candidates=[];
    const id=(element.id??"").trim();
    if(id&&/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(id)){
      candidates.push("//*[@id="+xpathString(id)+"]");
    }
    const rel=(element.getAttribute("rel")??"").trim();
    const aria=(element.getAttribute("aria-label")??"").trim();
    const title=(element.getAttribute("title")??"").trim();
    const text=(element.textContent??"").replace(/\s+/g," ").trim();
    const href=(element.getAttribute("href")??"").trim();
    const cls=classes(element);
    if(rel)candidates.push("//"+tag+"[@rel="+xpathString(rel)+"]");
    if(aria)candidates.push("//"+tag+"[@aria-label="+xpathString(aria)+"]");
    for(const c of cls)candidates.push("//"+tag+"[contains(concat(' ',normalize-space(@class),' '),"+xpathString(" "+c+" ")+")]");
    if(title)candidates.push("//"+tag+"[@title="+xpathString(title)+"]");
    if(text&&text.length<=24){
      candidates.push("//"+tag+"[normalize-space(.)="+xpathString(text)+"]");
      candidates.push("//"+tag+"[normalize-space(text())="+xpathString(text)+"]");
    }
    if(href&&!href.startsWith("javascript:"))candidates.push("//"+tag+"[@href="+xpathString(href)+"]");
    if(cls.length>1){
      const pred=cls.map(c=>"contains(concat(' ',normalize-space(@class),' '),"+xpathString(" "+c+" ")+")").join(" and ");
      candidates.push("//"+tag+"["+pred+"]");
    }
    const parent=element.parentElement;
    if(parent&&parent!==element.ownerDocument.body){
      const ptag=parent.localName;
      for(const pc of classes(parent).slice(0,2)){
        const pcond="//"+ptag+"[contains(concat(' ',normalize-space(@class),' '),"+xpathString(" "+pc+" ")+")]";
        if(text)candidates.push(pcond+"/"+tag+"[normalize-space(.)="+xpathString(text)+"]");
        candidates.push(pcond+"/"+tag);
      }
    }
    for(const xp of candidates)if(unique(xp))return xp;
    return indexedXPath(element)||readXPath(element,1);
  }
  function looksLikePager(element){
    if(!element||element.nodeType!==1)return false;
    const clickable=element.closest?.('a[href],button,[role="button"],input[type="submit"],input[type="button"]');
    const target=clickable&&visible(clickable)?clickable:element;
    const own=[target,element.closest?.("li"),target.parentElement,target.parentElement?.parentElement].filter(Boolean);
    const attrText=own.map(el=>[
      el.id||"",typeof el.className==="string"?el.className:"",
      el.getAttribute?.("aria-label")||"",el.getAttribute?.("title")||"",
      el.getAttribute?.("rel")||""
    ].join(" ")).join(" ").toLowerCase();
    if(/(^|[^a-z])(next|nextpage|next-page|pagination-next|pagination|pager|loadmore|load-more|show-more)([^a-z]|$)|下一页|下页|后一页|加载更多|查看更多/.test(attrText))return true;
    const text=(target.textContent??"").replace(/\s+/g," ").trim().toLowerCase();
    const compact=text.replace(/[\s›»>→‹«<←·.…]+/g,"");
    return ["next","nextpage","loadmore","more","下一页","下页","后一页","加载更多","查看更多"].includes(compact);
  }
  function getAbsoluteXPathWithReverseIndex(element){
    const pre_xpath="";const pathParts=[];let cur=element;
    while(cur&&cur.nodeType===1){
      let index=0;
      for(let sibling=cur.nextSibling;sibling;sibling=sibling.nextSibling){
        if(sibling.nodeType===8)continue;
        if(sibling.nodeName===cur.nodeName)++index;
      }
      const tagName=cur.nodeName.toLowerCase();
      const pathIndex=index?"[last()-"+index+"]":"";
      pathParts.unshift(tagName+pathIndex);
      cur=cur.parentNode;
    }
    return pre_xpath+"/"+pathParts.join("/");
  }
  // EasySpider readXPath(element,type,node). type=0 permits id/class shortcuts;
  // type=1 is the absolute XPath stored in nodeList (required by findRelated).
  function readXPath(element,type=1,node=D.body){
    const pre_xpath="";
    try{
      if(type===0){
        if(element.id!==""){
          const root=element.ownerDocument;
          if(root.querySelectorAll('[id="'+String(element.id).replaceAll('"','\\"')+'"]').length===1||element.id)return pre_xpath+'//*[@id="'+element.id+'"]';
        }
        if(typeof element.className==="string"&&element.className!==""){
          const names=element.className.split(" ");
          for(let i=0;i<names.length;i++){
            if(names[i]!==""){
              const elements_of_class=node.getElementsByClassName(names[i]);
              if(elements_of_class.length===1)return pre_xpath+'//*[contains(@class, "'+names[i]+'")]';
            }
          }
        }
      }
      if(element===node){
        if(node===D.body)return pre_xpath+"/html/"+element.tagName.toLowerCase();
        return "";
      }
      let ix=1;
      const siblings=element.parentNode.childNodes;
      for(let i=0,l=siblings.length;i<l;i++){
        const sibling=siblings[i];
        if(sibling===element){
          return readXPath(element.parentNode,type,node)+"/"+element.tagName.toLowerCase()+"["+ix+"]";
        }else if(sibling.nodeType===1&&sibling.tagName===element.tagName){
          if(sibling.id!=="wrapperDiv"&&sibling.id!=="wrapperTdiv"&&sibling.id!=="wrapperToolkit")ix++;
        }
      }
    }catch{return pre_xpath+"/"}
  }
  function combineXpath(nameList,indexList){
    let finalPath="";
    for(let i=0;i<nameList.length;i++){
      finalPath=finalPath+"/"+nameList[i];
      if(indexList[i]!==-1)finalPath=finalPath+"["+indexList[i]+"]";
    }
    return finalPath;
  }
  function clearReady(){
    for(const o of es.readyList){
      o.node.style.boxShadow=o.boxShadow;
    }
    es.readyList.splice(0,es.readyList.length);
  }
  function clearParameters(deal=true){
    if(deal){
      es.app._data.selectedDescendents=false;
      es.app._data.selectStatus=false;
    }
    for(const o of es.outputParameterNodes){
      o.node.style.boxShadow=o.boxShadow;
    }
    es.outputParameterNodes.splice(0);
    es.outputParameters.splice(0);
    es.app._data.valTable=[];
  }
  function clearEl(){
    for(const node of es.nodeList){
      node.node.style.backgroundColor=node.bgColor;
      node.node.style.boxShadow=node.boxShadow;
    }
    for(const node of es.markElements){
      if(node.element)node.element.style.boxShadow="none";
    }
    es.markElements=[];
    es.step=0;
    clearReady();
    clearParameters();
    es.nodeList.splice(0,es.nodeList.length);
    es.app._data.option=0;
    es.app._data.page=0;
    es.app._data.positionalGroup=null;
    es.app._data.globalGroup=null;
    resetActionState();previousSelection=null;completed=null;
    restoreHover();
  }
  function snapshotSelection(){
    return {
      nodeList:es.nodeList.map(o=>({...o})),
      readyList:es.readyList.map(o=>({...o})),
      outputParameters:es.outputParameters.map(p=>({...p,exampleValues:(p.exampleValues||[]).map(v=>({...v}))})),
      outputParameterNodes:es.outputParameterNodes.map(o=>({node:o.node,unique_index:o.unique_index,boxShadow:o.boxShadow})),
      valTable:(es.app._data.valTable||[]).map(col=>Array.isArray(col)?col.slice():col),
      selectedDescendents:es.app._data.selectedDescendents===true,
      step:es.step,option:es.app._data.option,page:es.app._data.page,
      nowPath:es.app._data.nowPath||"",
      nowAllPaths:Array.isArray(es.app._data.nowAllPaths)?es.app._data.nowAllPaths.slice():[],
      positionalGroup:es.app._data.positionalGroup?{rows:es.app._data.positionalGroup.rows.slice(),targets:(es.app._data.positionalGroup.targets||[]).slice()}:null,
      globalGroup:es.app._data.globalGroup?{...es.app._data.globalGroup,nodes:(es.app._data.globalGroup.nodes||[]).slice(),classNames:(es.app._data.globalGroup.classNames||[]).slice()}:null
    };
  }
  function restoreSelectionSnapshot(snap){
    if(!snap)return false;
    for(const o of es.nodeList){
      o.node.style.backgroundColor=o.bgColor;
      o.node.style.boxShadow=o.boxShadow;
    }
    clearReady();
    clearParameters(false);
    es.nodeList.splice(0,es.nodeList.length);
    for(const o of snap.nodeList){
      remember(o.node);
      es.nodeList.push({...o});
      o.node.style.backgroundColor=es.selectedColor;
    }
    for(const o of snap.readyList){
      remember(o.node);
      es.readyList.push({...o});
      o.node.style.boxShadow=es.boxShadowColor;
    }
    for(const o of snap.outputParameterNodes){
      if(!o.node)continue;
      remember(o.node);
      es.outputParameterNodes.push({node:o.node,unique_index:o.unique_index,boxShadow:o.boxShadow});
      o.node.style.boxShadow=es.boxShadowColor;
    }
    for(const p of snap.outputParameters)es.outputParameters.push({...p,exampleValues:(p.exampleValues||[]).map(v=>({...v}))});
    es.app._data.valTable=(snap.valTable||[]).map(col=>Array.isArray(col)?col.slice():col);
    es.app._data.selectedDescendents=snap.selectedDescendents;
    es.step=snap.step;es.app._data.option=snap.option;es.app._data.page=snap.page;
    es.app._data.nowPath=snap.nowPath;es.app._data.nowAllPaths=(snap.nowAllPaths||[]).slice();
    es.app._data.positionalGroup=snap.positionalGroup?{rows:snap.positionalGroup.rows.slice(),targets:(snap.positionalGroup.targets||[]).slice()}:null;
    es.app._data.globalGroup=snap.globalGroup?{...snap.globalGroup,nodes:(snap.globalGroup.nodes||[]).slice(),classNames:(snap.globalGroup.classNames||[]).slice()}:null;
    resetActionState();completed=null;
    return true;
  }
  function nodesForChoice(){
    return es.nodeList.map(o=>o.node).concat(es.readyList.map(o=>o.node)).filter(Boolean);
  }
  function allChoiceNodesAreLinks(){
    const nodes=nodesForChoice();
    return nodes.length>0&&nodes.every(n=>n.localName==="a");
  }
  function ensureListExpanded(){
    if(es.nodeList.length===1&&es.readyList.length>0&&!es.app._data.selectedDescendents&&!es.outputParameters.length){
      selectAllElements();
      if(!es.outputParameters.length)generateParameters();
      return true;
    }
    return false;
  }
  function chooseExtractionChoice(mode){
    if(single||!es.nodeList.length||es.app._data.selectedDescendents)return false;
    if((mode==="link"||mode==="both")&&!allChoiceNodesAreLinks())return false;
    ensureListExpanded();
    choiceMode=mode;
    pendingLoopClick=false;pendingMouseAction=null;commitOnRead=true;
    refresh();
    requested="preview";
    return true;
  }
  function chooseMouseAction(action){
    if(single||!es.nodeList.length||es.app._data.selectedDescendents)return false;
    const links=allChoiceNodesAreLinks();
    if((action==="click"||action==="loop")&&!links)return false;
    ensureListExpanded();
    pendingLoopClick=action==="loop";
    pendingMouseAction=action==="hover"?"hover":action==="click"?"click":null;
    choiceMode=links?"link":"text";
    commitOnRead=true;
    refresh();
    requested="preview";
    return true;
  }
  function chooseLoopClick(){
    return chooseMouseAction("loop");
  }
  function groupChoiceLinks(){
    return es.nodeList.length>0&&es.nodeList.every(o=>o.node?.localName==="a");
  }
  function breadcrumbFor(node){
    if(!node)return [];
    const tags=[];let cur=node;
    while(cur&&cur.nodeType===1&&cur!==D.body&&cur!==D.documentElement){
      tags.unshift(cur.localName.toUpperCase());
      cur=cur.parentElement;
    }
    return tags.slice(-5);
  }
  function pushToReadyList(xpath){
    let result;
    try{result=D.evaluate(xpath,D,null,5,null)}catch{return}
    let node=result.iterateNext();
    while(node){
      if(es.nodeList.length+es.readyList.length>=MAX_MATCHED)break; // workbench hard bound
      const exist=es.nodeList.some(o=>o.node===node);
      if(!exist){
        remember(node);
        es.readyList.push({node,bgColor:savedBg(node),boxShadow:savedShadow(node)===""||savedShadow(node)===es.boxShadowColor?"none":savedShadow(node)});
      }
      node.style.boxShadow=es.boxShadowColor;
      node=result.iterateNext();
    }
  }
  function readyToList(step,dealparameters=true){
    for(const o of es.readyList){
      const node=o.node;
      remember(node);
      es.nodeList.push({
        node,
        step:es.step,
        bgColor:savedBg(node)||o.bgColor,
        boxShadow:savedShadow(node)===""||savedShadow(node)===es.boxShadowColor?"none":savedShadow(node),
        xpath:readXPath(node,1),
        allXPaths:getElementXPaths(node)
      });
      node.style.backgroundColor=es.selectedColor;
    }
    clearReady();
    if(dealparameters)generateParameters();
  }
  function selectAllElements(){
    previousSelection=snapshotSelection();
    resetActionState();
    es.step++;
    readyToList(es.step,false);
    handleElement();
    if(es.app._data.selectedDescendents)handleDescendents();
  }
  function findRelated(){
    if(!es.nodeList.length)return;
    const first=es.nodeList[0].node;
    const similar=findSimilarElements(first);
    if(similar&&similar.elements.length>=2&&similar.elements.some(e=>e.element===first)){
      const rows=rowsForSimilar(similar,first.ownerDocument);
      es.app._data.positionalGroup={rows,targets:similar.elements.map(e=>e.element)};
      es.app._data.globalGroup=null;
      for(const entry of similar.elements){
        const node=entry.element;
        if(node===first||es.nodeList.some(o=>o.node===node))continue;
        if(es.nodeList.length+es.readyList.length>=MAX_MATCHED)break;
        remember(node);
        es.readyList.push({node,bgColor:savedBg(node),boxShadow:savedShadow(node)===""||savedShadow(node)===es.boxShadowColor?"none":savedShadow(node)});
        node.style.boxShadow=es.boxShadowColor;
      }
      return;
    }
    es.app._data.positionalGroup=null;
    const testPath=es.nodeList[0].xpath.replace("//iframe","").split("/").splice(1);
    const nodeNameList=[],nodeIndexList=[];
    for(let i=0;i<testPath.length;i++){
      nodeNameList.push(testPath[i].split("[")[0]);
      if(testPath[i].indexOf("[")>=0)nodeIndexList.push(parseInt(testPath[i].split("[")[1].replace("]","")));
      else nodeIndexList.push(-1);
    }
    for(let i=nodeIndexList.length-1;i>=0;i--){
      if(nodeIndexList[i]===-1)continue;
      const tempIndexList=[...nodeIndexList];tempIndexList[i]=-1;
      const tempPath=combineXpath(nodeNameList,tempIndexList);
      let result;
      try{result=D.evaluate(tempPath,D,null,5,null)}catch{continue}
      result.iterateNext();
      if(result.iterateNext()!==null){
        es.app._data.nowPath=tempPath;
        let element=null;
        try{element=D.evaluate(tempPath,D,null,5,null).iterateNext()}catch{}
        es.app._data.nowAllPaths=element?getElementXPaths(element):[];
        pushToReadyList(tempPath);
        break;
      }
    }
  }
  function relatedTest(){
    const testList=[];
    let testpath="";
    for(let i=0;i<es.nodeList.length;i++){
      const testnumList=[];
      const tpath=es.nodeList[i].xpath.replace("//iframe","").split("/").splice(1);
      for(let j=0;j<tpath.length;j++){
        if(tpath[j].indexOf("[")>=0)testnumList.push(parseInt(tpath[j].split("[")[1].replace("]","")));
        else testnumList.push(-1);
        tpath[j]=tpath[j].split("[")[0];
      }
      const tp=tpath.join("/");
      if(i>0&&testpath!==tp){
        es.app._data.nowPath="";
        return 100;
      }
      testpath=tp;
      testList.push(testnumList);
    }
    if(!testList.length)return 100;
    const testpathParts=testpath.split("/");
    const indexList=[];
    for(let j=0;j<testList[0].length;j++){
      indexList.push(testList[0][j]);
      for(let i=1;i<testList.length;i++){
        if(testList[i][j]!==testList[i-1][j]){indexList[j]=-1;break}
      }
    }
    const finalPath=combineXpath(testpathParts,indexList);
    let element=null;
    try{element=D.evaluate(finalPath,D,null,5,null).iterateNext()}catch{}
    if(element)es.app._data.nowAllPaths=getElementXPaths(element);
    es.app._data.nowPath=finalPath;
    pushToReadyList(finalPath);
    return 50;
  }
  function handleElement(){
    clearReady();
    if(single){
      es.app._data.option=0;
      return;
    }
    if(es.app._data.globalGroup&&es.app._data.globalGroup.nodes?.length===es.nodeList.length){
      es.app._data.option=50;
      return;
    }
    if(es.nodeList.length>1){
      es.app._data.option=relatedTest();
      if(es.app._data.option===100)generateMultiParameters();
      else generateParameters();
    }else if(es.nodeList.length===1){
      findRelated();
    }else{
      es.app._data.option=0;
    }
  }
  // Octoparse still lets one pick the same-parent sibling group quickly (for
  // example all tags inside one quote row) without falling back to the global
  // page-wide class group. This is a local toolbox command, no host round-trip.
  function selectSiblings(){
    if(single||!es.nodeList.length)return false;
    const anchor=es.nodeList[0].node;
    if(!anchor||!anchor.isConnected)return false;
    const siblings=sameLevelSiblings(anchor);
    if(siblings.length<2)return false;
    previousSelection=snapshotSelection();
    resetActionState();
    for(const o of es.nodeList){
      o.node.style.backgroundColor=o.bgColor;
      o.node.style.boxShadow=o.boxShadow;
    }
    clearReady();
    clearParameters(false);
    es.nodeList.splice(0,es.nodeList.length);
    es.app._data.positionalGroup=null;
    es.app._data.globalGroup=null;
    es.step++;
    for(const node of siblings){
      remember(node);
      es.nodeList.push({
        node,
        step:es.step,
        bgColor:savedBg(node),
        boxShadow:savedShadow(node)===""||savedShadow(node)===es.boxShadowColor?"none":savedShadow(node),
        xpath:readXPath(node,1),
        allXPaths:getElementXPaths(node)
      });
      node.style.backgroundColor=es.selectedColor;
    }
    es.app._data.option=50;
    handleElement();
    refresh();
    return true;
  }
  function activateGlobalGroup(clicked){
    previousSelection=snapshotSelection();
    resetActionState();
    for(const o of es.nodeList){
      o.node.style.backgroundColor=o.bgColor;
      o.node.style.boxShadow=o.boxShadow;
    }
    clearReady();
    clearParameters(false);
    es.nodeList.splice(0,es.nodeList.length);
    es.step++;
    const group=globalSameType(clicked);
    es.app._data.positionalGroup=null;
    es.app._data.globalGroup=group;
    for(const node of group.nodes){
      remember(node);
      es.nodeList.push({
        node,
        step:es.step,
        bgColor:savedBg(node),
        boxShadow:savedShadow(node)===""||savedShadow(node)===es.boxShadowColor?"none":savedShadow(node),
        xpath:readXPath(node,1),
        allXPaths:getElementXPaths(node)
      });
      node.style.backgroundColor=es.selectedColor;
    }
    es.app._data.option=50;
    generateParameters();
  }
  function addEl(node=es.NowNode,handle=true){
    if(!node)return;
    remember(node);
    es.NowNode=node;
    const style=savedBg(node);
    let exist=false;
    for(const o of es.nodeList){if(o.node===es.oe){exist=true;break}}
    if(!exist){
      let inReady=false;
      for(const o of es.readyList){if(o.node===es.oe){inReady=true;break}}
      if(!inReady&&es.nodeList.length===1&&sameElementType(es.nodeList[0].node,es.NowNode)&&!es.app._data.selectedDescendents){
        activateGlobalGroup(es.NowNode);
      }else{
        if(inReady){
          previousSelection=snapshotSelection();
          resetActionState();
        }
        es.step++;
        if(inReady){
          readyToList(es.step,false);
          if(es.app._data.selectedDescendents)handleDescendents();
        }else{
          clearReady();
          es.app._data.globalGroup=null;
          if(es.nodeList.length>=1)es.app._data.positionalGroup=null;
          if(!es.nodeList.length){resetActionState();previousSelection=null}
          es.nodeList.push({
            node:es.NowNode,
            step:es.step,
            bgColor:style,
            boxShadow:savedShadow(node)===""||savedShadow(node)===es.boxShadowColor?"none":savedShadow(node),
            xpath:readXPath(es.NowNode,1),
            allXPaths:getElementXPaths(es.NowNode)
          });
          es.NowNode.style.backgroundColor=es.selectedColor;
        }
      }
      if(handle)handleElement();
      // Octoparse waits for an explicit extract-property choice (文本内容/链接地址)
      // before populating any data preview for a multi-element selection.
    }
  }
  function revokeSelection(){
    if(previousSelection){
      const snap=previousSelection;previousSelection=null;
      restoreSelectionSnapshot(snap);
      return true;
    }
    if(!es.nodeList.length)return false;
    const tstep=es.step;
    es.step--;
    let removed=false;
    while(es.nodeList.length&&es.nodeList[es.nodeList.length-1].step===tstep){
      const node=es.nodeList.splice(es.nodeList.length-1,1)[0];
      node.node.style.backgroundColor=node.bgColor;
      node.node.style.boxShadow=node.boxShadow;
      removed=true;
    }
    if(!es.nodeList.length){es.app._data.globalGroup=null;es.app._data.positionalGroup=null}
    clearParameters();
    handleElement();
    return removed;
  }
  // EasySpider toolkit.vue enlarge(): expand the last selected element to its parent.
  function enlargeSelection(){
    if(!es.nodeList.length)return;
    const entry=es.nodeList[es.nodeList.length-1];
    if(!entry||entry.node.tagName==="BODY"||!entry.node.parentNode)return;
    es.app._data.globalGroup=null;
    entry.node.style.backgroundColor=entry.bgColor;
    entry.node.style.boxShadow=entry.boxShadow;
    const tNode=entry.node.parentNode;
    if(!tNode||tNode.nodeType!==1)return;
    remember(tNode);
    entry.node=tNode;
    entry.bgColor=savedBg(tNode);
    entry.boxShadow=savedShadow(tNode)===""||savedShadow(tNode)===es.boxShadowColor?"none":savedShadow(tNode);
    entry.xpath=readXPath(tNode,1);
    entry.allXPaths=getElementXPaths(tNode);
    handleElement();
    es.oe=tNode;
    es.NowNode=tNode;
    tNode.style.backgroundColor="rgba(0,191,255,0.5)";
    es.app._data.selectedDescendents=false;
  }

  function pushOutputParameter(param){
    if(!param||es.outputParameters.length>=MAX_FIELDS*2)return -1;
    es.outputParameters.push(param);
    return es.outputParameters.length-1;
  }
  function generateValTable(multiline=true){
    const paraValues=[];
    for(let i=0;i<es.outputParameters.length;i++){
      const tValues=[];
      let tindex=0;
      const l=multiline?es.nodeList.length:1;
      for(let j=0;j<l;j++){
        if(tindex<es.outputParameters[i].exampleValues.length&&es.outputParameters[i].exampleValues[tindex].num===j){
          tValues.push(es.outputParameters[i].exampleValues[tindex].value);tindex++;
        }else tValues.push(" ");
      }
      paraValues.push(tValues);
    }
    es.app._data.valTable=paraValues;
  }
  function paramTextFor(nd,type){
    if(type===0){
      const t=nd.textContent;
      if(nd.tagName==="IMG")return {text:imageSource(nd),pname:"地址"};
      if(nd.tagName==="INPUT")return {text:nd.getAttribute("value")??"",pname:"文本"};
      return {text:t,pname:"文本"};
    }
    if(type===1){
      let ndText="";
      const ndContents=nd.childNodes;
      for(let i=0;i<ndContents.length;i++)if(ndContents[i].nodeType===3)ndText+=ndContents[i].textContent.trim();
      ndText=ndText.replace(/\s+/g,"");
      if(nd.tagName==="IMG")return {text:imageSource(nd),pname:"地址"};
      if(nd.tagName==="INPUT")return {text:nd.getAttribute("value")??"",pname:"文本"};
      return {text:ndText,pname:"文本"};
    }
    if(type===2)return {text:nd.innerHTML,pname:"Innerhtml"};
    if(type===3)return {text:nd.outerHTML,pname:"outerHTML"};
    if(type===4){
      const bg=String(nd.style.backgroundImage||"");
      return {text:bg.replace(/url\((['"])?(.*?)\1\)/gi,"$2").split(",")[0],pname:"背景图片地址"};
    }
    if(type===5)return {text:D.defaultView.location.href,pname:"页面网址"};
    if(type===6)return {text:D.title,pname:"页面标题"};
    if(type===10)return {text:nd.value,pname:"选择的选项值"};
    if(type===11)return {text:nd.options?.[nd.selectedIndex]?.text??"",pname:"选择的选项文本"};
    return {text:nd.textContent,pname:"文本"};
  }
  // Default link extraction mirrors Octoparse: text + href in text mode;
  // explicit 链接地址 mode yields href only; image mode keeps a single column.
  function generateParameters(type=0,linktext=(extractMode!=="href"),linkhref=(extractMode!=="src")){
    clearParameters(false);
    let n=1;
    const created=[];
    for(let num=0;num<es.nodeList.length;num++){
      const nd=es.nodeList[num].node;
      const ndPath=es.nodeList[num].xpath;
      const ndAllXPaths=es.nodeList[num].allXPaths;
      const unique_index=Math.random().toString(36).substring(2)+Date.now().toString(36);
      remember(nd);
      es.outputParameterNodes.push({
        node:nd,unique_index,
        boxShadow:savedShadow(nd)===""||savedShadow(nd)===es.boxShadowColor?"none":savedShadow(nd)
      });
      nd.style.boxShadow=es.boxShadowColor;
      const info=paramTextFor(nd,type);
      const ndText=info.text,pname=info.pname;
      const relative=es.nodeList.length>1;
      const baseParam=t=>({
        nodeType:t,contentType:type,relative,
        desc:"",
        extractType:0,
        relativeXPath:relative?"":ndPath,
        allXPaths:relative?"":ndAllXPaths,
        unique_index,iframe:es.iframe,
        _sourceNode:nd
      });
      if(num===0){
        if(nd.tagName==="IMG"){
          created.push(pushOutputParameter({...baseParam(4),name:"参数"+(n++)+"_图片"+pname,exampleValues:[{num,value:ndText}]}));
        }else if(nd.tagName==="A"){
          if(linktext)created.push(pushOutputParameter({...baseParam(1),name:"参数"+(n++)+"_链接"+pname,exampleValues:[{num,value:ndText}]}));
          if(linkhref)created.push(pushOutputParameter({...baseParam(2),name:"参数"+(n++)+"_链接地址",exampleValues:[{num,value:nd.getAttribute("href")??""}]}));
        }else if(nd.tagName==="INPUT"){
          created.push(pushOutputParameter({...baseParam(3),name:"参数"+(n++)+"_"+pname,exampleValues:[{num,value:ndText}]}));
        }else{
          created.push(pushOutputParameter({...baseParam(0),name:"参数"+(n++)+"_"+pname,exampleValues:[{num,value:ndText}]}));
        }
      }else{
        for(const idx of created){
          const p=es.outputParameters[idx];if(!p)continue;
          let val=ndText;
          if(p.nodeType===2)val=nd.getAttribute("href")??"";
          else if(p.nodeType===4)val=nd.tagName==="IMG"?imageSource(nd):ndText;
          else if(p.nodeType===3)val=nd.getAttribute("value")??"";
          p.exampleValues.push({num,value:val});
        }
      }
    }
    generateValTable();
  }
  // EasySpider generateMultiParameters() for heterogeneous selections.
  function generateMultiParameters(){
    clearParameters(false);
    let n=1;
    for(let num=0;num<es.nodeList.length;num++){
      const nd=es.nodeList[num].node;
      const ndPath=es.nodeList[num].xpath;
      const ndAllXPaths=es.nodeList[num].allXPaths;
      const unique_index=Math.random().toString(36).substring(2)+Date.now().toString(36);
      remember(nd);
      es.outputParameterNodes.push({
        node:nd,unique_index,
        boxShadow:savedShadow(nd)===""||savedShadow(nd)===es.boxShadowColor?"none":savedShadow(nd)
      });
      nd.style.boxShadow=es.boxShadowColor;
      const ndText=nd.textContent;
      const base=t=>({
        nodeType:t,contentType:0,relative:false,desc:"",extractType:0,
        relativeXPath:ndPath,allXPaths:ndAllXPaths,unique_index,iframe:es.iframe,_sourceNode:nd
      });
      if(nd.tagName==="IMG"){
        pushOutputParameter({...base(4),name:"参数"+(n++)+"_图片地址",exampleValues:[{num:0,value:imageSource(nd)}]});
      }else if(nd.tagName==="A"){
        pushOutputParameter({...base(1),name:"参数"+(n++)+"_链接文本",exampleValues:[{num:0,value:ndText}]});
        pushOutputParameter({...base(2),name:"参数"+(n++)+"_链接地址",exampleValues:[{num:0,value:nd.getAttribute("href")??""}]});
      }else if(nd.tagName==="INPUT"){
        pushOutputParameter({...base(3),name:"参数"+(n++)+"_文本",exampleValues:[{num:0,value:nd.getAttribute("value")??""}]});
      }else{
        pushOutputParameter({...base(0),name:"参数"+(n++)+"_文本",exampleValues:[{num:0,value:ndText}]});
      }
    }
    generateValTable(false);
  }
  function pushDescParameter(nd,ndPath,ndText,ndAllPaths,unique_index,relative,nRef){
    const relativeXPath=relative?ndPath:readXPath(nd);
    const allXPaths=relative?ndAllPaths:getElementXPaths(nd);
    const base=t=>({
      nodeType:t,contentType:1,relative,desc:"",relativeXPath,allXPaths,
      unique_index,iframe:es.iframe,_sourceNode:nd
    });
    if(nd.tagName==="IMG"){
      return pushOutputParameter({...base(4),name:"参数"+(nRef.n++)+"_图片地址",exampleValues:[{num:nRef.num,value:imageSource(nd)}]});
    }
    if(nd.tagName==="A"){
      const idx=pushOutputParameter({...base(1),name:"参数"+(nRef.n++)+"_链接文本",exampleValues:[{num:nRef.num,value:nd.textContent}]});
      pushOutputParameter({...base(2),name:"参数"+(nRef.n++)+"_链接地址",exampleValues:[{num:nRef.num,value:nd.getAttribute("href")??""}]});
      return idx;
    }
    if(nd.tagName==="INPUT"){
      return pushOutputParameter({...base(3),name:"参数"+(nRef.n++)+"_文本",exampleValues:[{num:nRef.num,value:nd.getAttribute("value")??""}]});
    }
    return pushOutputParameter({...base(0),name:"参数"+(nRef.n++)+"_文本",exampleValues:[{num:nRef.num,value:ndText}]});
  }
  function appendDescParameter(nd,index,ndText,nRef,directFirst=false){
    if(index<0)return;
    if(nd.tagName==="IMG"){
      es.outputParameters[index]?.exampleValues.push({num:nRef.num,value:imageSource(nd)});
    }else if(nd.tagName==="A"){
      es.outputParameters[index]?.exampleValues.push({num:nRef.num,value:nd.textContent});
      const next=directFirst?(index+1):-1;
      if(next>=0&&es.outputParameters[next])es.outputParameters[next].exampleValues.push({num:nRef.num,value:nd.getAttribute("href")??""});
      else{
        const sibling=es.outputParameters.find((p,i)=>i>index&&p.unique_index===es.outputParameters[index]?.unique_index&&p.nodeType===2);
        if(sibling)sibling.exampleValues.push({num:nRef.num,value:nd.getAttribute("href")??""});
      }
    }else if(nd.tagName==="INPUT"){
      es.outputParameters[index]?.exampleValues.push({num:nRef.num,value:nd.getAttribute("value")??""});
    }else{
      es.outputParameters[index]?.exampleValues.push({num:nRef.num,value:ndText});
    }
  }
  // EasySpider handleDescendents(mode): 0 = greedy all, 1 = common with first,
  // 2 = intersection of every selected block. Ported directly (sync).
  function handleDescendents(mode=0){
    clearParameters();
    es.app._data.selectedDescendents=true;
    const nRef={n:1,num:0};
    if(mode===2){
      const xpath_list=[];
      for(let num=0;num<es.nodeList.length;num++){
        const tnode=es.nodeList[num].node;
        const node_xpaths=[];
        const stack=[tnode];
        while(stack.length>0){
          const nd=stack.pop();
          if(nd.parentNode?.tagName==="A"&&nd.tagName==="SPAN")continue;
          node_xpaths.push(readXPath(nd,1,tnode));
          for(let i=nd.children.length-1;i>=0;i--)stack.push(nd.children[i]);
        }
        xpath_list.push(node_xpaths);
      }
      let commonXPaths=new Set(xpath_list[0]||[]);
      for(let i=1;i<xpath_list.length;i++){
        commonXPaths=new Set(xpath_list[i].filter(el=>commonXPaths.has(el)));
      }
      const commonXPathList=Array.from(commonXPaths);
      const hash={};
      for(let num=0;num<es.nodeList.length;num++){
        const tnode=es.nodeList[num].node;
        const stack=[tnode];
        nRef.num=num;
        while(stack.length>0){
          const nd=stack.pop();
          if(nd.parentNode?.tagName==="A"&&nd.tagName==="SPAN")continue;
          const ndPath=readXPath(nd,1,tnode);
          const ndAllPaths=getElementXPaths(nd,tnode);
          const index=commonXPathList.indexOf(ndPath);
          if(index!==-1){
            const unique_index=ndPath;
            let ndText="";
            const ndContents=nd.childNodes;
            for(let i=0;i<ndContents.length;i++)if(ndContents[i].nodeType===3)ndText+=ndContents[i].textContent.trim();
            ndText=ndText.replace(/\s+/g,"");
            if(ndText!==""||nd===tnode){
              remember(nd);
              es.outputParameterNodes.push({node:nd,unique_index,boxShadow:savedShadow(nd)===""||savedShadow(nd)===es.boxShadowColor?"none":savedShadow(nd)});
              nd.style.boxShadow=es.boxShadowColor;
            }
            if(num===0){
              if(ndText!==""||nd.tagName==="IMG"||nd.tagName==="INPUT"||nd.tagName==="A"){
                const start=es.outputParameters.length;
                hash[index]=start;
                pushDescParameter(nd,ndPath,ndText,ndAllPaths,unique_index,es.nodeList.length>1,nRef);
              }
            }else{
              appendDescParameter(nd,hash[index]??-1,ndText,{num},true);
            }
          }
          for(let i=nd.children.length-1;i>=0;i--)stack.push(nd.children[i]);
        }
      }
    }else{
      for(let num=0;num<es.nodeList.length;num++){
        const tnode=es.nodeList[num].node;
        const stack=[tnode];
        nRef.num=num;
        while(stack.length>0){
          const nd=stack.pop();
          if(nd.parentNode?.tagName==="A"&&nd.tagName==="SPAN")continue;
          const ndPath=readXPath(nd,1,tnode);
          const ndAllPaths=getElementXPaths(nd,tnode);
          let index=-1;
          for(let i=0;i<es.outputParameters.length;i++){
            if(es.outputParameters[i].relativeXPath===ndPath){index=i;break}
          }
          let ndText="";
          const ndContents=nd.childNodes;
          for(let i=0;i<ndContents.length;i++)if(ndContents[i].nodeType===3)ndText+=ndContents[i].textContent.trim();
          ndText=ndText.replace(/\s+/g,"");
          const unique_index=ndPath;
          if(ndText!==""||nd===tnode){
            if(mode===0||(mode===1&&(index!==-1||num===0))){
              remember(nd);
              es.outputParameterNodes.push({node:nd,unique_index,boxShadow:savedShadow(nd)===""||savedShadow(nd)===es.boxShadowColor?"none":savedShadow(nd)});
              nd.style.boxShadow=es.boxShadowColor;
            }else if(mode===1&&nd===tnode){
              nd.style.boxShadow=es.boxShadowColor;
            }
          }
          if(index===-1){
            if(!(mode===1&&num>0)){
              if(ndText!==""||nd.tagName==="IMG"||nd.tagName==="INPUT"||nd.tagName==="A"){
                pushDescParameter(nd,ndPath,ndText,ndAllPaths,unique_index,es.nodeList.length>1,nRef);
              }
            }
          }else{
            appendDescParameter(nd,index,ndText,nRef,true);
          }
          for(let i=nd.children.length-1;i>=0;i--)stack.push(nd.children[i]);
        }
      }
    }
    generateValTable();
  }

  // =========================================================================
  // OpenSilk bridge: translate EasySpider state into the pick_web_lab payload.
  // =========================================================================
  function paramSource(p){
    if(p._sourceNode)return p._sourceNode;
    const hit=es.outputParameterNodes.find(o=>o.unique_index===p.unique_index);
    return hit?.node||null;
  }
  function paramSpec(p){
    if(p?._extract==="innerhtml")return {extract:"innerhtml"};
    if(p?._extract==="outerhtml")return {extract:"outerhtml"};
    if(p.nodeType===2)return {extract:"href",attribute:"href"};
    if(p.nodeType===4)return {extract:"src",attribute:"src"};
    if(p.nodeType===3)return {extract:"value"};
    return {extract:"text"};
  }
  function chosenParameters(){
    const groups=[],map=new Map(),picked=[];
    for(const p of es.outputParameters){
      const key=p.unique_index??"";
      if(!map.has(key)){const g=[];map.set(key,g);groups.push(g)}
      map.get(key).push(p);
    }
    for(const g of groups){
      const textP=g.find(p=>p.nodeType===1)||g.find(p=>p.nodeType===0)||g.find(p=>p.nodeType===3);
      const hrefP=g.find(p=>p.nodeType===2);
      const srcP=g.find(p=>p.nodeType===4);
      if(choiceMode==="innerhtml"||choiceMode==="outerhtml"){
        picked.push({...(textP||g[0]),_extract:choiceMode});
        continue;
      }
      if(choiceMode==="text"){
        picked.push(textP||srcP||g[0]);
        continue;
      }
      if(choiceMode==="link"){
        picked.push(hrefP||srcP||g[0]);
        continue;
      }
      if(choiceMode==="both"){
        if(textP&&hrefP){picked.push(textP,hrefP);continue}
        picked.push(textP||hrefP||srcP||g[0]);
        continue;
      }
      if(g.length===1){picked.push(g[0]);continue}
      if(extractMode==="href"){
        picked.push(hrefP||textP||g[0]);
      }else if(extractMode==="src"){
        picked.push(srcP||textP||g[0]);
      }else if(!es.app._data.selectedDescendents){
        if(textP&&hrefP){picked.push(textP,hrefP);continue}
        picked.push(textP||srcP||g[0]);
      }else{
        picked.push(textP||srcP||hrefP||g[0]);
      }
    }
    return picked.slice(0,MAX_FIELDS);
  }
  function normalizeParamValue(p,raw,src){
    const spec=paramSpec(p),rawText=String(raw??"");
    if(spec.extract==="innerhtml"||spec.extract==="outerhtml"){
      if(!src)return "";
      const clone=cleanNodeClone(src);
      return (spec.extract==="innerhtml"?clone.innerHTML:clone.outerHTML).trim().slice(0,MAX_TEXT);
    }
    if(spec.extract==="href"||spec.extract==="src"){
      const u=resolveUrl(rawText,src||D.body);
      return (u||rawText.trim()).slice(0,MAX_TEXT);
    }
    if(spec.extract==="value")return rawText.trim().slice(0,MAX_TEXT);
    return rawText.replace(/\s+/g," ").trim().slice(0,MAX_TEXT);
  }
  function exampleValue(p,num,src){
    const ev=(p.exampleValues||[]).find(x=>x.num===num);
    return ev?ev.value:"";
  }
  function rowsFromNowPath(fieldNodes){
    const pg=es.app._data.positionalGroup;
    if(pg&&Array.isArray(pg.rows)&&pg.rows.length){
      const rowSet=new Set(pg.rows);
      let anchor=fieldNodes[0];
      while(anchor&&!rowSet.has(anchor))anchor=anchor.parentElement;
      if(anchor){
        let fieldPath;
        try{fieldPath=path(fieldNodes[0],anchor)}catch{return null}
        return {rows:pg.rows.slice(),list:anchor.parentElement,fieldPath};
      }
    }
    const now=es.app._data.nowPath||"";
    const steps=now.split("/").filter(Boolean);
    if(!steps.length)return null;
    let unindexed=-1;
    for(let i=0;i<steps.length;i++){
      const name=steps[i].split("[")[0].toLowerCase();
      if(name==="html"||name==="body")continue;
      if(!steps[i].includes("[")){unindexed=i;break}
    }
    if(unindexed<0)return null;
    const suffixDepth=steps.length-1-unindexed;
    let rows=fieldNodes.map(n=>{
      let r=n;
      for(let k=0;k<suffixDepth&&r;k++)r=r.parentElement;
      return r;
    });
    if(rows.some(r=>!r||!r.parentElement))return null;
    const anchorRow=rows[0],list=anchorRow.parentElement;
    if(!rows.every(r=>r.parentElement===list))return null;
    if(new Set(rows).size!==rows.length)return null;
    const expanded=rowSiblings(anchorRow).filter(r=>r.localName===anchorRow.localName);
    if(expanded.length>=rows.length&&rows.every(r=>expanded.includes(r)))rows=expanded;
    let fieldPath;
    try{fieldPath=path(fieldNodes[0],anchorRow)}catch{return null}
    return {rows,list,fieldPath};
  }
  function orderRows(rows,valueArrays,targetArrays){
    const idx=rows.map((_,i)=>i).sort((a,b)=>{
      if(rows[a]===rows[b])return 0;
      return rows[a].compareDocumentPosition(rows[b])&Node.DOCUMENT_POSITION_FOLLOWING?-1:1;
    });
    return {
      rows:idx.map(i=>rows[i]),
      values:valueArrays.map(arr=>idx.map(i=>arr[i])),
      targets:targetArrays.map(arr=>idx.map(i=>arr[i]))
    };
  }
  function buildHeteroModel(params,selected){
    const entries=params.map(p=>({p,src:paramSource(p)||selected[0]})).filter(e=>e.src&&e.src.isConnected);
    if(!entries.length)return null;
    if(entries.length===1){
      const e=entries[0];
      return {only:true,rows:[e.src],list:e.src.parentElement,fields:[{
        path:[],tag:e.src.localName,...paramSpec(e.p),
        values:[normalizeParamValue(e.p,exampleValue(e.p,0,e.src),e.src)],targets:[e.src]
      }]};
    }
    const isAnc=(a,b)=>{for(let n=b;n;n=n.parentElement)if(n===a)return true;return false};
    let lca=entries[0].src.parentElement;
    while(lca&&!entries.every(e=>e.src!==lca&&isAnc(lca,e.src)))lca=lca.parentElement;
    if(!lca||lca===D.documentElement)return null;
    if(lca===D.body){
      // Top-level unrelated nodes share the document body; use a synthetic single
      // row rooted at body only when body itself is representable as a row.
      lca=D.body;
    }
    const list=lca.parentElement;
    if(!list)return null;
    const fields=entries.map(e=>{
      let fp;try{fp=path(e.src,lca)}catch{return null}
      if(!fp.length)return null;
      const spec=paramSpec(e.p);
      return {path:fp,tag:e.src.localName,extract:spec.extract,attribute:spec.attribute,
        values:[normalizeParamValue(e.p,exampleValue(e.p,0,e.src),e.src)],targets:[e.src]};
    }).filter(Boolean);
    if(!fields.length)return null;
    return {only:true,rows:[lca],list,fields};
  }
  function nestedRepeatedContainers(nodes){
    if(nodes.length<3||!nodes.every(n=>n.localName===nodes[0].localName))return null;
    let best=null;
    for(let depth=1;depth<=8;depth++){
      const byParent=new Map();
      for(const n of nodes){
        let a=n;
        for(let k=0;k<depth&&a;k++)a=a.parentElement;
        if(!a||a===D.body||a===D.documentElement||!a.parentElement)continue;
        const parent=a.parentElement;
        if(parent===D.body||parent===D.documentElement)continue;
        if(!byParent.has(parent))byParent.set(parent,new Map());
        const holders=byParent.get(parent);
        if(!holders.has(a))holders.set(a,[]);
        holders.get(a).push(n);
      }
      for(const [parent,holders] of byParent){
        if(holders.size<2)continue;
        const containers=[...holders.keys()];
        const tag=containers[0].localName;
        if(containers.some(c=>c.localName!==tag))continue;
        const commonClasses=classes(containers[0]).filter(c=>containers.every(x=>x.classList.contains(c)));
        if(!commonClasses.length)continue;
        const counts=containers.map(c=>holders.get(c).length);
        if(!counts.some(c=>c>=2))continue;
        const sibs=Array.from(parent.children).filter(s=>s.localName===tag&&visible(s));
        if(sibs.length<containers.length)continue;
        let rows=sibs.filter(s=>commonClasses.every(c=>s.classList.contains(c)));
        if(rows.length<containers.length)rows=sibs;
        const nodesInRows=nodes.filter(n=>rows.some(r=>r.contains(n)));
        if(nodesInRows.length<3||!rows.some(r=>nodesInRows.filter(n=>r.contains(n)).length>=2))continue;
        const candidate={rows,list:parent,rowTag:tag,rowClasses:commonClasses,nodes:nodesInRows};
        if(!best||candidate.nodes.length>best.nodes.length)best=candidate;
      }
      if(best)break;
    }
    return best;
  }
  function buildNestedGroupedModel(params,nodes){
    const selectedNodes=nodes;
    const grouped=nestedRepeatedContainers(selectedNodes);
    if(!grouped)return null;
    const rows=grouped.rows;
    nodes=grouped.nodes;
    if(rows.length<2||rows.length>MAX_MATCHED)return null;
    const fields=[];
    for(const p of params){
      const spec=paramSpec(p);
      const targetsByRow=rows.map(r=>nodes.filter(n=>r.contains(n)));
      const joinWith=", ";
      const values=targetsByRow.map(ts=>ts.map(n=>normalizeParamValue(p,fieldValue(n,spec),n)).filter(Boolean).join(joinWith).slice(0,MAX_TEXT));
      const first=targetsByRow.find(ts=>ts.length)?.[0];
      const firstRow=first?rows.find(r=>r.contains(first)):null;
      if(!first||!firstRow)return null;
      let fp;try{fp=path(first,firstRow)}catch{return null}
      if(!fp.length)return null;
      fields.push({
        path:fp,tag:first.localName,extract:spec.extract,attribute:spec.attribute,
        values,targets:targetsByRow.map(ts=>ts[0]||null),targetsByRow,
        multiple:true,joinWith,src:first,spec
      });
    }
    if(!fields.length||!fields.some(f=>f.values.some(Boolean)))return null;
    const ordered=orderRows(rows,fields.map(f=>f.values),fields.map(f=>f.targets));
    const oldIndex=new Map(rows.map((r,i)=>[r,i]));
    return {
      only:false,global:false,nestedMulti:true,rows:ordered.rows,list:grouped.list,
      rowTag:grouped.rowTag,rowClasses:grouped.rowClasses,
      fields:fields.map((f,i)=>({
        ...f,
        values:ordered.values[i],
        targets:ordered.targets[i],
        targetsByRow:ordered.rows.map(r=>f.targetsByRow[oldIndex.get(r)]||[])
      }))
    };
  }
  function buildMultiFieldMeta(field,rows,targetsByRow,name){
    const first=targetsByRow.find(ts=>ts.length)?.[0];
    let row=first;
    for(let k=0;first&&k<field.path.length;k++)row=row?.parentElement;
    const all=targetsByRow.flat().filter(Boolean);
    const tag=first?.localName||"*";
    const commonClasses=first?classes(first).filter(c=>all.every(t=>t.classList.contains(c))):[];
    const commonAttrs=first?stableAttrs(first).filter(([k,v])=>all.every(t=>t.getAttribute(k)===v)):[];
    const validate=sel=>{
      if(!sel)return false;
      try{
        for(let i=0;i<rows.length;i++){
          const hits=[...rows[i].querySelectorAll(sel)];
          const expected=targetsByRow[i]||[];
          if(hits.length!==expected.length||hits.some((h,k)=>h!==expected[k]))return false;
        }
        return true;
      }catch{return false}
    };
    const base=commonAttrs[0]?`${tag}[${commonAttrs[0][0]}="${escAttr(commonAttrs[0][1])}"]`:commonClasses.length?`${tag}.${commonClasses[0]}`:tag;
    const candidates=[];
    const parentCls=first?.parentElement?classes(first.parentElement).find(c=>rows.every(r=>{try{return Boolean(r.querySelector(`.${c}`))}catch{return false}})):"";
    if(parentCls){
      if(commonClasses.length)candidates.push(`.${parentCls} ${tag}.${commonClasses[0]}`);
      candidates.push(`.${parentCls} ${tag}`);
    }
    candidates.push(base,tag);
    const selector=candidates.find(validate)||"";
    const meta={
      name,extract:field.extract??"text",
      segments:first&&row?segmentsFor(first,row):[],
      selector:{kind:"css",value:selector||base},
      multiple:true,joinWith:field.joinWith||", "
    };
    if(field.extract==="attribute"||field.attribute)meta.attribute=field.attribute??(field.extract==="href"?"href":field.extract==="src"?"src":undefined);
    if(meta.attribute===undefined)delete meta.attribute;
    if(first)meta.fingerprint=fingerprintFor(first,row);
    return meta;
  }
  function nestedModelToSelection(model){
    const doc=D;
    const {rows,list,fields}=model;
    if(!rows.length||!list||!fields.length)return null;
    if(rows.some(r=>!r||!r.isConnected||!r.parentElement))return null;
    let container,tablePath=[];
    try{
      container=path(list,doc.body);
      for(let el=list;el!==doc.body;el=el.parentElement)tablePath.unshift(tableAncestor.test(el.localName)?el.localName:"");
    }catch{return null}
    const sampleRows=rows.slice(0,MAX_ROWS).map((row,i)=>({index:ordinal(row),values:fields.map(f=>f.values[i]??"")}));
    if(!sampleRows.some(row=>row.values.some(Boolean)))return null;
    const used=new Set(),fieldNames=[],fieldMeta=[],baseByKey=new Map();
    fields.forEach((field,idx)=>{
      const targetsByRow=field.targetsByRow||rows.map(()=>[]);
      const targetNodes=targetsByRow.flat().filter(t=>t&&t.isConnected);
      if(!targetNodes.length)return;
      const fieldSpec={path:field.path,extract:field.extract,attribute:field.attribute};
      const key=`${field.tag||""}|${field.path.join(".")}|multi`,base=baseByKey.get(key);
      const name=inferFieldName(fieldSpec,targetNodes,idx,used,base);
      if(!baseByKey.has(key))baseByKey.set(key,field.tag==="a"?name.replace(/_(?:文本|链接)$/,""):name);
      fieldNames.push(name);
      fieldMeta.push(buildMultiFieldMeta(field,rows,targetsByRow,name));
    });
    if(fieldNames.length!==fields.length)return null;
    const listMeta=buildListMeta({list,row:rows[0]},rows,null,container,doc);
    if(!listMeta)return null;
    const frameChain=frameChainFor(doc);
    const selection={inFrame:doc!==document||window!==window.top,single:false,container,tablePath,tag:rows[0].localName,
      groupClass:"",rowIndices:[],matched:rows.length,
      fields:fields.map(f=>f.path),fieldNames,fieldMeta,rows:sampleRows,listMeta};
    if(frameChain.length)selection.frameChain=frameChain;
    return selection;
  }
  function buildGlobalModel(params,selected){
    const group=es.app._data.globalGroup;
    const nodes=(group?.nodes||selected).filter(n=>n&&n.isConnected&&visible(n));
    if(nodes.length<2||!params.length)return null;
    const grouped=buildNestedGroupedModel(params,nodes);
    if(grouped)return grouped;
    const fields=params.map(p=>{
      const src=paramSource(p)||nodes[0];
      const spec=paramSpec(p);
      return {
        src,path:[],spec,
        values:nodes.map(n=>normalizeParamValue(p,fieldValue(n,spec),n)),
        targets:nodes.slice()
      };
    });
    return {
      only:false,global:true,rows:nodes,list:null,tag:group?.tag||nodes[0].localName,
      className:group?.className||"",classNames:group?.classNames||[],
      fields:fields.map(f=>({
        path:[],tag:f.src.localName,extract:f.spec.extract,attribute:f.spec.attribute,
        values:f.values,targets:f.targets
      }))
    };
  }
  function buildSelectionModel(){
    if(!es.nodeList.length)return null;
    const selected=es.nodeList.map(o=>o.node);
    if(selected.some(n=>!n||!n.isConnected))return null;
    const params=chosenParameters();
    if(!params.length)return null;
    if(es.app._data.globalGroup?.nodes?.length){
      const globalModel=buildGlobalModel(params,selected);
      if(globalModel)return globalModel;
    }
    if(selected.length>1&&es.app._data.option===100){
      return buildHeteroModel(params,selected);
    }
    if(es.app._data.selectedDescendents===true){
      const rows=selected.slice();
      const fields=params.map(p=>{
        const src=paramSource(p)||rows[0];
        let fp=[];try{fp=(src===rows[0]||rows[0].contains(src))?path(src,rows[0]):[]}catch{}
        const spec=paramSpec(p);
        const values=rows.map((r,i)=>normalizeParamValue(p,exampleValue(p,i,src),src));
        const targets=rows.map(r=>{
          const hit=follow(r,fp);
          return hit&&hit.localName===src.localName?hit:null;
        });
        return {src,path:fp,spec,values,targets};
      });
      const ordered=orderRows(rows,fields.map(f=>f.values),fields.map(f=>f.targets));
      const list=rows[0].parentElement;
      if(!list)return null;
      return {only:rows.length===1,rows:ordered.rows,list,fields:fields.map((f,i)=>({
        path:f.path,tag:f.src.localName,extract:f.spec.extract,attribute:f.spec.attribute,
        values:ordered.values[i],targets:ordered.targets[i]
      }))};
    }
    if(selected.length===1){
      const node=selected[0];
      const p=params[0];
      const spec=paramSpec(p);
      return {only:true,rows:[node],list:node.parentElement,fields:[{
        path:[],tag:node.localName,extract:spec.extract,attribute:spec.attribute,
        values:[normalizeParamValue(p,exampleValue(p,0,node),node)],targets:[node]
      }]};
    }
    const info=rowsFromNowPath(selected);
    if(!info)return null;
    const {rows,list,fieldPath}=info;
    const fields=params.map(p=>{
      const src=paramSource(p)||selected[0];
      const spec=paramSpec(p);
      const targets=rows.map(r=>{
        const hit=follow(r,fieldPath);
        return hit&&hit.isConnected&&hit.localName===src.localName&&visible(hit)?hit:null;
      });
      return {
        src,path:fieldPath,spec,targets,
        values:targets.map(t=>t?normalizeParamValue(p,fieldValue(t,spec),t):"")
      };
    });
    const ordered=orderRows(rows,fields.map(f=>f.values),fields.map(f=>f.targets));
    return {only:false,rows:ordered.rows,list,fields:fields.map((f,i)=>({
      path:f.path,tag:f.src?.localName||selected[0].localName,extract:f.spec.extract,attribute:f.spec.attribute,
      values:ordered.values[i],targets:ordered.targets[i]
    }))};
  }

  function suggestedNameFromText(text){
    if(!text)return "";
    if(/^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}(?:日)?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/.test(text))return "时间";
    if(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text))return "邮箱";
    if(/^(?:\+?86[- ]?)?1[3-9]\d{9}$/.test(text))return "手机号码";
    if(/^(?:0\d{2,3}[- ]?)?\d{7,8}(?:-\d{1,4})?$/.test(text))return "电话号码";
    if(/^\d{6}$/.test(text))return "邮编";
    if(/^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(text))return "IP地址";
    return "";
  }
  const FIELD_CONCEPTS=[
    ["标签",["tag","tags","label","labels","badge","badges","chip","chips","keyword","keywords","标签","关键词","话题"]],
    ["作者",["author","authors","writer","byline","creator","posted-by","author-name","作者","作者名","撰文"]],
    ["商品标题",["product-title","producttitle","goods-title","item-title","商品标题","宝贝标题"]],
    ["书名",["book-title","booktitle","book-name","书名","图书名称","图书标题"]],
    ["标题",["title","titles","headline","headlines","heading","headings","post-title","article-title","entry-title","news-title","标题","文章标题"]],
    ["副标题",["subtitle","sub-title","subheading","sub-heading","subhead","副标题","子标题"]],
    ["商品名称",["product-name","productname","goods-name","item-name","商品名称","商品名","宝贝名称"]],
    ["用户名",["username","user-name","userid","nickname","nick","handle","screen-name","account","用户名","昵称","账号","博主","up主"]],
    ["名称",["name","names","fullname","full-name","caption","名称","名字","姓名"]],
    ["原价",["original-price","originalprice","list-price","regular-price","market-price","msrp","strike-price","原价","市场价","划线价","吊牌价"]],
    ["单价",["unit-price","unitprice","price-per-unit","单价","每件价格"]],
    ["价格",["price","prices","sale-price","current-price","final-price","offer-price","售价","价格","现价","特价","活动价","价格区间"]],
    ["折扣",["discount","discount-rate","discount-percent","off","saving","savings","rebate","折扣","优惠","立减","省","满减"]],
    ["优惠券",["coupon","coupons","promo-code","coupon-code","discount-code","优惠券","代金券","券"]],
    ["货币",["currency","currencies","currency-code","币种","货币"]],
    ["库存状态",["stock-status","availability","availability-status","inventory-status","instock","out-of-stock","库存状态","有货","无货","现货状态"]],
    ["库存",["stock","inventory","stock-qty","stock-level","inventory-qty","库存","存货","现货"]],
    ["SKU",["sku","item-number","product-sku","style-number","货号","款号","商品编号"]],
    ["编码",["code","product-code","item-code","barcode","ean","upc","编码","代码","条码","条形码"]],
    ["品牌",["brand","brands","brand-name","manufacturer","maker","品牌","厂商","制造商"]],
    ["子分类",["subcategory","sub-category","二级分类","子分类"]],
    ["分类",["category","categories","cat","breadcrumb","breadcrumbs","classification","分类","类别","品类"]],
    ["栏目",["section","column","channel","section-name","栏目","板块","频道"]],
    ["评分",["rating","rate","score","stars","star-rating","average-rating","review-rating","评分","星级","得分","好评率"]],
    ["评论数",["review-count","reviewcount","reviews-count","comment-count","comments-count","num-reviews","reply-count","评论数","评价数","评论数量","回复数"]],
    ["评论",["review","reviews","comment","comments","review-text","comment-text","reply","replies","评论","评价","留言","回复","评论内容"]],
    ["评论者",["reviewer","reviewer-name","comment-author","commenter","买家","评论者","评论人","评价人"]],
    ["销量",["sales","sold","sales-count","sold-count","order-count","orders","月销","销量","已售","成交","成交数"]],
    ["点赞数",["like","likes","like-count","likes-count","upvotes","upvote-count","favorites","fav-count","收藏数","点赞数","点赞","喜欢","赞"]],
    ["票数",["vote","votes","vote-count","票数","投票数","支持数"]],
    ["粉丝数",["followers","follower-count","fans","subscribers","subscriber-count","粉丝数","粉丝","关注者","订阅数"]],
    ["关注数",["following","following-count","关注数","关注"]],
    ["分享数",["shares","share-count","reposts","repost-count","转发数","分享数"]],
    ["浏览量",["views","view-count","views-count","read-count","阅读量","浏览量","播放量","观看数"]],
    ["访问量",["visits","visit-count","hits","pageviews","访问量","访问次数"]],
    ["下载量",["downloads","download-count","downloads-count","下载量","下载次数"]],
    ["数量",["qty","quantity","count","item-count","num","number","数量","件数","数目"]],
    ["颜色",["color","colors","colour","colour-name","color-name","颜色","色号","色彩"]],
    ["尺码",["size","sizes","size-name","尺码","码数","大小"]],
    ["尺寸",["dimension","dimensions","width","height","depth","length","规格尺寸","尺寸","长宽高"]],
    ["材质",["material","materials","fabric","composition","材质","面料","材料","成分"]],
    ["重量",["weight","net-weight","gross-weight","重量","净重","毛重"]],
    ["型号",["model","model-no","model-number","型号","机型"]],
    ["规格",["spec","specs","specification","specifications","attributes","params","parameters","规格","参数","配置"]],
    ["运费",["shipping","shipping-fee","delivery-fee","freight","运费","邮费","配送费"]],
    ["配送",["delivery","shipping-method","shipping-info","delivery-time","配送","物流","配送方式","发货"]],
    ["活动",["promotion","promo","offer","deal","flash-sale","活动","促销","优惠活动"]],
    ["保修",["warranty","guarantee","service","保修","质保","售后"]],
    ["商家",["seller","seller-name","shop-name","store-name","merchant","merchant-name","商家","卖家","店铺名称","商家名称"]],
    ["店铺",["shop","store","vendor","store-info","店铺","商店"]],
    ["公司",["company","company-name","employer","organization","org","corporation","firm","公司","企业","单位","公司名称"]],
    ["职位",["job-title","jobtitle","position","position-name","occupation","job","职位","岗位","招聘职位"]],
    ["薪资",["salary","pay","compensation","wage","income","salary-range","薪资","工资","薪酬","待遇","月薪","年薪"]],
    ["经验",["experience","experience-required","work-experience","经验","工作经验","年限"]],
    ["学历",["education","degree","qualification","学历","学位","文凭"]],
    ["工作类型",["job-type","employment-type","work-type","工作类型","工作性质"]],
    ["福利",["benefits","welfare","perks","福利","福利待遇"]],
    ["招聘人",["recruiter","hiring-manager","contact-person","招聘人","招聘专员","联系人"]],
    ["截止日期",["deadline","apply-deadline","expiry-date","closing-date","截止日期","有效期"]],
    ["发布时间",["publish-date","publishdate","published","published-at","pubdate","post-date","article-date","published-time","发布日期","发布时间","发表于"]],
    ["更新时间",["update-date","updated","updated-at","modified","last-modified","更新时间","修改时间"]],
    ["创建时间",["create-date","created","created-at","创建时间"]],
    ["日期",["date","day","calendar","日期","日子"]],
    ["时间",["time","datetime","timestamp","time-ago","时间","时刻"]],
    ["地址",["address","street","street-address","full-address","addr","地址","详细地址"]],
    ["地点",["location","place","spot","地点","位置","所在地"]],
    ["城市",["city","town","城市","市"]],
    ["省份",["province","省份","省"]],
    ["地区",["region","district","zone","area-region","地区","区域","区县"]],
    ["国家",["country","nation","国家"]],
    ["邮编",["postcode","postal-code","postalcode","zip","zip-code","zipcode","邮编","邮政编码"]],
    ["坐标",["coordinates","coordinate","latitude","longitude","lat","lng","坐标","经纬度"]],
    ["房源类型",["property-type","house-type","listing-type","房源类型","物业类型","房屋类型"]],
    ["户型",["layout","floor-plan","rooms","bedrooms","baths","bathrooms","户型","房型","几室几厅","卧室"]],
    ["面积",["area","floor-area","size-area","square-meters","sqft","面积","建筑面积","使用面积"]],
    ["楼层",["floor","floor-number","floors","楼层","所在楼层","总楼层"]],
    ["朝向",["orientation","facing","direction","朝向","方向","座向"]],
    ["建造年份",["year-built","built-year","construction-year","建成年份","建造年代","建筑年代"]],
    ["小区",["community","complex","neighborhood","estate","小区","楼盘","社区"]],
    ["经纪人",["agent","agent-name","broker","realtor","经纪人","中介","置业顾问"]],
    ["邮箱",["email","e-mail","mail","email-address","邮箱","电子邮箱","邮件"]],
    ["电话",["phone","tel","telephone","mobile","cell","contact-phone","phone-number","mobile-phone","电话","联系电话","手机","手机号","手机号码","电话号码"]],
    ["传真",["fax","传真"]],
    ["联系方式",["contact","contact-info","contact-details","联系方式","联系信息"]],
    ["链接",["link","links","url","uri","href","website","web","permalink","detail-url","detail-link","链接","网址","详情链接","原文链接"]],
    ["头像",["avatar","profile-pic","profile-image","userpic","user-avatar","头像"]],
    ["封面",["cover","cover-image","hero","featured-image","banner","封面","头图"]],
    ["图片描述",["alt","alt-text","image-alt","img-alt","图片描述","替代文本"]],
    ["图片",["image","images","img","photo","photos","picture","pic","thumbnail","thumb","gallery","lazy-image","main-image","主图","图片","图像","照片","缩略图"]],
    ["描述",["description","desc","describe","描述","说明"]],
    ["内容",["content","body","article-body","post-content","entry-content","main-content","正文","内容","全文","文章内容"]],
    ["文本",["text","text-content","text-body","plain-text","文本","文字"]],
    ["摘要",["summary","excerpt","intro","abstract","lead","teaser","摘要","简介","导语","内容简介"]],
    ["引言",["quote","quotes","blockquote","引言","引用","名言"]],
    ["阅读时长",["reading-time","read-time","reading-duration","阅读时长","阅读时间"]],
    ["字数",["word-count","wordcount","words","字数","词数"]],
    ["出版社",["publisher","publishing-house","press","出版社","出版商","出版机构"]],
    ["ISBN",["isbn","issn","书号"]],
    ["DOI",["doi","citation-doi"]],
    ["版次",["edition","printing","print-run","版次","印次"]],
    ["页数",["pages","page-count","pages-count","page-number","页数","页码"]],
    ["时长",["duration","length","runtime","run-time","时长","片长","播放时长"]],
    ["格式",["format","file-type","file-format","extension","格式","文件类型"]],
    ["文件大小",["file-size","filesize","文件大小","文件尺寸"]],
    ["版本",["version","release","release-version","版本","版本号"]],
    ["语言",["language","lang","locale","语言","语种"]],
    ["个人简介",["bio","biography","profile-bio","signature","个人简介","个性签名","签名"]],
    ["认证",["verified","verified-badge","认证","认证状态"]],
    ["平台",["platform","site","network","平台","站点"]],
    ["提及数",["mentions","mention-count","提及数","被提及"]],
    ["来源",["source","origin","copyright","出处","来源","转载"]],
    ["ID",["id","uid","item-id","product-id","user-id","post-id","编号","ID"]],
    ["序号",["serial","serial-number","index","seq","sequence","no","序号","行号","流水号"]],
    ["状态",["status","state","condition","状态"]],
    ["类型",["type","kind","form","类型","种类"]],
    ["等级",["level","grade","rank-tier","等级","级别","层级"]],
    ["难度",["difficulty","difficulty-level","难度"]],
    ["百分比",["percentage","percent","ratio","百分比","占比","比例"]],
    ["进度",["progress","completion","progress-percent","进度","完成度"]],
    ["积分",["points","point","credits","积分","点数"]],
    ["排名",["rank","ranking","rank-position","排名","排行"]],
    ["问题",["question","question-text","问题","提问","题目"]],
    ["回答",["answer","answers","answer-text","回答","答案","解答"]],
    ["备注",["remark","remarks","note","notes","memo","备注","说明文字"]],
    ["配料",["ingredients","ingredient","配料","原料","食材"]],
    ["热量",["calories","calorie","energy","kcal","热量","卡路里","能量"]],
    ["份量",["servings","serving-size","portion","份量","分量","几人份"]],
    ["烹饪时间",["cook-time","cooking-time","prep-time","烹饪时间","制作时间","准备时间"]],
    ["年龄",["age","年龄"]],
    ["性别",["gender","sex","性别"]],
    ["生日",["birthday","birth-date","date-of-birth","生日","出生日期"]],
    ["国籍",["nationality","citizenship","国籍"]],
    ["IP",["ip","ip-address","ip地址"]],
    ["文件名",["filename","file-name","文件名"]],
    ["路径",["path","file-path","路径","文件路径"]],
    ["域名",["domain","hostname","host","domain-name","域名","主机"]],
    ["章节",["chapter","chapter-name","章节","章节目录"]],
    ["集数",["episode","episode-number","ep","集数","第几集"]],
    ["商品",["product","products","goods","product-item","商品","产品","宝贝"]]
  ];
  const FIELD_GENERIC_TOKENS=new Set([
    "div","span","section","article","main","body","html","header","footer","nav","aside","ul","ol","li","dl","dt","dd",
    "table","thead","tbody","tr","td","th","row","col","column","wrap","wrapper","container","inner","outer","box",
    "block","group","list","item","items","cell","card","panel","value","values","data","info","detail","details",
    "meta","entry","post","page","single","active","selected","hidden","visible","clearfix","js","btn","button","icon",
    "links","anchor","a"
  ]);
  const FIELD_LABEL_STOPWORDS=new Set([
    "by","in","on","at","of","to","from","for","with","and","or","the","a","an","this","that","these","those",
    "more","less","read","view","see","click","here","share","login","signin","signup","log","about","via","ago",
    "next","previous","prev","home","menu","search","submit","send","cancel","close","open","toggle","show","hide"
  ]);
  function fieldLabelTokens(raw){
    if(!raw)return [];
    return String(raw)
      .replace(/([a-z0-9])([A-Z])/g,"$1 $2")
      .replace(/([A-Za-z])([\u4e00-\u9fff])/g,"$1 $2")
      .replace(/([\u4e00-\u9fff])([A-Za-z])/g,"$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9\u4e00-\u9fff]+/)
      .filter(Boolean);
  }
  const FIELD_ZH_BY_KEY=new Map();
  const FIELD_PHRASE_ZH=new Map();
  const FIELD_CONCEPT_RANK=new Map();
  FIELD_CONCEPTS.forEach(([zh,aliases],idx)=>{
    if(!FIELD_CONCEPT_RANK.has(zh))FIELD_CONCEPT_RANK.set(zh,idx);
    for(const alias of [zh,...aliases]){
      const lower=String(alias??"").toLowerCase().trim();
      if(!lower)continue;
      if(!FIELD_ZH_BY_KEY.has(lower))FIELD_ZH_BY_KEY.set(lower,zh);
      const words=fieldLabelTokens(alias);
      if(!words.length)continue;
      const phrase=words.join(" "),compact=words.join("");
      if(!FIELD_PHRASE_ZH.has(phrase))FIELD_PHRASE_ZH.set(phrase,zh);
      if(compact&&!FIELD_PHRASE_ZH.has(compact))FIELD_PHRASE_ZH.set(compact,zh);
      if(words.length===1&&!FIELD_ZH_BY_KEY.has(words[0]))FIELD_ZH_BY_KEY.set(words[0],zh);
    }
  });
  function fieldConceptFromRaw(raw,ignoreStopwords){
    const text=String(raw??"").trim();
    if(!text)return "";
    const lower=text.toLowerCase();
    const direct=FIELD_ZH_BY_KEY.get(lower)||FIELD_PHRASE_ZH.get(lower);
    if(direct)return direct;
    let words=fieldLabelTokens(text);
    if(!words.length)return "";
    const phrase=words.join(" "),compact=words.join("");
    let found=FIELD_PHRASE_ZH.get(phrase)||FIELD_PHRASE_ZH.get(compact)||FIELD_ZH_BY_KEY.get(phrase);
    if(found)return found;
    if(ignoreStopwords){
      words=words.filter(w=>!FIELD_LABEL_STOPWORDS.has(w));
      if(!words.length)return "";
      found=FIELD_PHRASE_ZH.get(words.join(" "))||FIELD_PHRASE_ZH.get(words.join(""))||FIELD_ZH_BY_KEY.get(words.join(" "));
      if(found)return found;
    }
    for(let n=Math.min(3,words.length);n>=2;n--){
      for(let i=0;i+n<=words.length;i++){
        const win=words.slice(i,i+n);
        found=FIELD_PHRASE_ZH.get(win.join(" "))||FIELD_PHRASE_ZH.get(win.join(""));
        if(found)return found;
      }
    }
    for(const w of words){
      if(FIELD_GENERIC_TOKENS.has(w))continue;
      const hit=FIELD_ZH_BY_KEY.get(w);
      if(hit)return hit;
    }
    return "";
  }
  function fieldConceptFromRaws(raws,ignoreStopwords){
    let best="",bestRank=9999;
    for(const raw of raws){
      const zh=fieldConceptFromRaw(raw,ignoreStopwords);
      if(!zh)continue;
      const rank=FIELD_CONCEPT_RANK.get(zh)??9999;
      if(rank<bestRank){best=zh;bestRank=rank;}
    }
    return best;
  }
  function fieldDirectConcept(raw){
    const text=String(raw??"").trim();
    if(!text)return "";
    const lower=text.toLowerCase();
    const direct=FIELD_ZH_BY_KEY.get(lower)||FIELD_PHRASE_ZH.get(lower);
    if(direct)return direct;
    const words=fieldLabelTokens(text);
    if(!words.length)return "";
    return FIELD_PHRASE_ZH.get(words.join(" "))||FIELD_PHRASE_ZH.get(words.join(""))||"";
  }
  function cleanFieldLabelText(raw){
    let t=String(raw??"").replace(/[\u00a0\t\r\n]+/g," ").replace(/\s+/g," ").trim();
    if(!t)return "";
    t=t.replace(/^[#*•·\s]+/,"").replace(/[：:|\-–—\s]+$/,"").trim();
    const colon=t.match(/^(.{1,24})[：:]\s*$/);
    if(colon)t=colon[1].trim();
    const beforeParen=t.replace(/[（(][^()（）]{0,8}[)）]\s*$/,"").trim();
    if(beforeParen)t=beforeParen;
    return t;
  }
  function fieldLabelBase(raw,opts){
    const t=cleanFieldLabelText(raw);
    if(!t||t.length>32)return "";
    const direct=fieldDirectConcept(t)||fieldDirectConcept(t.replace(/\s+/g,""));
    if(direct)return direct;
    const compact=t.replace(/\s+/g,"");
    if(/[\u4e00-\u9fff]/.test(compact)&&compact.length<=16){
      const cleaned=compact.replace(/[^\p{L}\p{N}_]/gu,"");
      if(validFieldName(cleaned))return cleaned;
    }
    const words=fieldLabelTokens(t).filter(w=>!FIELD_LABEL_STOPWORDS.has(w));
    if(!words.length)return "";
    const mapped=fieldConceptFromRaws([t,words.join(" ")],true);
    if(mapped)return mapped;
    if(opts?.allowUnknown&&words.length===1&&words[0].length>=2&&words[0].length<=18){
      const w=words[0];return w.charAt(0).toUpperCase()+w.slice(1);
    }
    return "";
  }
  function fieldBaseFromTableHeader(el){
    if(!el)return "";
    let cell=el;
    if(cell.localName!=="td"&&cell.localName!=="th"){
      try{cell=el.closest?el.closest("td,th"):null}catch{cell=null}
    }
    if(!cell||cell.localName!=="td")return "";
    const row=cell.parentElement;
    let tableRoot=row?.parentElement;
    while(tableRoot&&tableRoot.localName!=="table")tableRoot=tableRoot.parentElement;
    if(!row||!tableRoot)return "";
    const first=tableRoot.querySelector(":scope > thead > tr")||tableRoot.querySelector(":scope > tr");
    if(!first||first===row)return "";
    const idx=Array.from(row.children).indexOf(cell);
    const head=first.children?.[idx];
    if(!head||(head.localName!=="th"&&head.localName!=="td"))return "";
    const t=(head.textContent??"").replace(/\s+/g," ").trim();
    if(!t||t.length>24)return "";
    return fieldLabelBase(t,{allowUnknown:true});
  }
  function fieldElementRawTokens(node){
    if(!node||node.nodeType!==1)return [];
    const parts=[];
    const push=v=>{if(v)parts.push(v)};
    if(node.classList&&node.classList.length)for(const c of node.classList)push(c);
    push(node.getAttribute?.("itemprop"));
    push(node.getAttribute?.("name"));
    push(node.getAttribute?.("data-testid"));
    push(node.getAttribute?.("data-field"));
    push(node.getAttribute?.("data-name"));
    push(node.getAttribute?.("id"));
    return parts;
  }
  function fieldBaseFromSemanticAttrs(el){
    let cur=el;
    for(let depth=0;cur&&depth<4&&cur.nodeType===1;depth++,cur=cur.parentElement){
      const raws=fieldElementRawTokens(cur);
      if(!raws.length)continue;
      const mapped=fieldConceptFromRaws(raws,false);
      if(mapped)return mapped;
      for(const raw of raws){
        for(const w of fieldLabelTokens(raw)){
          if(/[\u4e00-\u9fff]/.test(w)&&w.length<=12&&validFieldName(w))return w;
        }
      }
    }
    return "";
  }
  function fieldBaseFromAssociatedLabel(el){
    if(!el)return "";
    const doc=el.ownerDocument||document;
    const ownText=String(value(el)??"").replace(/\s+/g," ").trim();
    const tryText=(raw,allowUnknown)=>{
      const t=String(raw??"").replace(/\s+/g," ").trim();
      if(!t||t.length>24)return "";
      if(ownText&&t===ownText)return "";
      return fieldLabelBase(t,{allowUnknown:Boolean(allowUnknown)});
    };
    const labelledBy=String(el.getAttribute?.("aria-labelledby")??"").trim();
    if(labelledBy){
      for(const id of labelledBy.split(/\s+/).slice(0,2)){
        const ref=doc.getElementById?doc.getElementById(id):null;
        if(ref&&!ref.contains(el)){
          const b=tryText(ref.textContent,false);
          if(b)return b;
        }
      }
    }
    const aria=el.getAttribute?.("aria-label");
    if(aria){
      const b=tryText(aria,false);
      if(b)return b;
    }
    for(const attr of ["data-label","data-field-name","data-field"]){
      const v=el.getAttribute?.(attr);
      if(v){const b=tryText(v,false);if(b)return b;}
    }
    const ph=el.getAttribute?.("placeholder");
    if(ph&&/^(?:INPUT|TEXTAREA)$/.test(el.localName||"")){
      const b=tryText(ph,false);
      if(b)return b;
    }
    const label=el.closest?el.closest("label"):null;
    if(label){
      const txt=(label.textContent||"").replace(/\s+/g," ").trim();
      if(txt&&txt!==ownText&&txt.length<=24){
        const b=fieldLabelBase(txt,{allowUnknown:false});
        if(b)return b;
      }
    }
    const dd=el.closest?el.closest("dd"):null;
    if(dd){
      let prev=dd.previousElementSibling;
      while(prev&&prev.localName!=="dt")prev=prev.previousElementSibling;
      if(prev){
        const t=(prev.textContent||"").replace(/\s+/g," ").trim();
        const b=t&&t.length<=24?fieldLabelBase(t,{allowUnknown:false}):"";
        if(b)return b;
      }
    }
    return "";
  }
  function fieldBaseFromPrecedingText(el){
    const parent=el?.parentElement;
    if(!parent)return "";
    let raw="",hadColon=false,labelLike=false;
    for(const node of parent.childNodes){
      if(node===el)break;
      if(node.nodeType===3){
        const s=(node.nodeValue||"").replace(/\s+/g," ").trim();
        if(s){raw+=(raw?" ":"")+s;if(/[：:]\s*$/.test(s))hadColon=true;}
      }else if(node.nodeType===1){
        const tag=node.localName;
        if(["label","dt","th","strong","b","em","small","span","legend"].includes(tag)){
          const t=(node.textContent||"").replace(/\s+/g," ").trim();
          if(t&&t.length<=16){
            raw+=(raw?" ":"")+t;
            if(["label","dt","th","legend"].includes(tag))labelLike=true;
            if(/[：:]\s*$/.test(t))hadColon=true;
          }
        }
      }
    }
    raw=raw.replace(/\s+/g," ").trim();
    if(!raw||raw.length>40)return "";
    const parts=raw.split(/[。.!?！？\n]/).map(s=>s.trim()).filter(Boolean);
    const tail=parts[parts.length-1]||"";
    if(!tail||tail.length>24)return "";
    return fieldLabelBase(tail,{allowUnknown:hadColon||labelLike});
  }
  function fieldBaseFromValues(targets){
    const vals=[];
    for(const t of (targets||[]).slice(0,20)){
      if(!t)continue;
      let v="";
      try{v=value(t);}catch{v=""}
      v=String(v??"").replace(/\s+/g," ").trim();
      if(v)vals.push(v);
    }
    if(!vals.length)return "";
    const threshold=Math.max(1,Math.ceil(vals.length*0.6));
    const count=re=>vals.filter(v=>re.test(v)).length;
    if(count(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)>=threshold)return "邮箱";
    if(count(/^(?:https?:\/\/|www\.)\S+$/i)>=threshold)return "链接";
    if(count(/^(?:[¥￥$€£]\s*-?\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s*(?:元|块|美元|USD|CNY|RMB|EUR|GBP|¥|￥|\$|€|£))$/i)>=threshold)return "价格";
    if(count(/^-?\d{1,3}(?:\.\d+)?\s*%(?:\s*off)?$|^\d(?:\.\d)?\s*折$/i)>=threshold){
      return count(/off|折|-\d/i)>=threshold?"折扣":"百分比";
    }
    if(count(/^(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}(?:日)?|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4})$/i)>=threshold){
      return count(/\d{1,2}:\d{2}/)>=threshold?"时间":"日期";
    }
    if(count(/^\d{1,2}:\d{2}(?::\d{2})?$|^\d+\s*(?:min|mins|minutes?|hours?|hrs?|sec|seconds?|分钟|小时|秒)$/i)>=threshold)return "时长";
    if(count(/^\d{1,3}(?:[.,]\d{1,3})*\s*(?:B|KB|MB|GB|TB)$/i)>=threshold)return "文件大小";
    if(count(/^(?:\+?86[- ]?)?1[3-9]\d{9}$/)>=threshold)return "手机号码";
    if(count(/^(?:0\d{2,3}[- ]?)?\d{7,8}(?:-\d{1,4})?$/)>=threshold)return "电话号码";
    if(count(/^\d{6}$/)>=threshold)return "邮编";
    if(count(/^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/)>=threshold)return "IP地址";
    if(count(/^\d(?:\.\d+)?\s*(?:\/\s*\d(?:\.\d+)?|out of\s+5|star|stars|分|星)$/i)>=threshold)return "评分";
    if(count(/^(?:in stock|out of stock|available|unavailable|有货|无货|现货|缺货)$/i)>=threshold)return "库存状态";
    if(count(/^\d+(?:\.\d+)?\s*(?:kg|g|lb|lbs|oz|斤|公斤|千克|克|磅)$/i)>=threshold)return "重量";
    if(count(/^\d+(?:\.\d+)?\s*(?:cm|mm|m|km|inch|inches|ft|feet|平方米|平米|m²|㎡)$/i)>=threshold)return "尺寸";
    if(count(/^#[0-9a-f]{3,8}$/i)>=threshold)return "颜色";
    if(count(/^#[\w\u4e00-\u9fff-]+$/)>=threshold)return "标签";
    if(count(/^\s*(?:USD|CNY|RMB|EUR|GBP|JPY|HKD)\s*$/i)>=threshold)return "货币";
    if(count(/^(?:\d{1,3}[- ]?)?\d{2,4}\s*(?:days?|hours?|mins?|minutes?)\s+ago$|^\d+\s*(?:天|小时|分钟|秒)前$|^昨天|^今天|^刚刚$/i)>=threshold)return "时间";
    const singles=vals.map(v=>v.length<100?suggestedNameFromText(v):"").filter(Boolean);
    if(singles.length){
      const freq=new Map();for(const s of singles)freq.set(s,(freq.get(s)||0)+1);
      let best="",n=0;for(const [s,c] of freq){if(c>n){best=s;n=c;}}
      if(best&&n>=threshold)return best;
    }
    const multi=vals.filter(v=>/[,，、;；|]/.test(v));
    if(multi.length>=Math.max(1,Math.ceil(vals.length*0.5))){
      const parts=multi.flatMap(v=>v.split(/[,，、;；|]/)).map(s=>s.trim()).filter(Boolean);
      if(parts.length>=3&&parts.every(p=>p.length<=30&&p.split(/\s+/).length<=4&&!/[。！？!?]/.test(p)))return "标签";
    }
    return "";
  }
  function validFieldName(name){
    return !!name&&/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name)&&name!=="Root";
  }
  // Semantic naming: table header, label/aria, class names, nearby "Tags:" text,
  // h1, then value patterns, with sequential 字段N as the final fallback.
  function inferFieldName(field,targets,index,used,forcedBase){
    const el=targets[0];
    let base=forcedBase||"";
    if(!base){
      base=fieldBaseFromTableHeader(el)
        ||fieldBaseFromSemanticAttrs(el)
        ||fieldBaseFromAssociatedLabel(el)
        ||fieldBaseFromPrecedingText(el);
      if(!base&&el?.localName==="h1")base="标题";
      if(!base)base=fieldBaseFromValues(targets);
      if(!validFieldName(base))base="字段";
    }
    let sub="";
    if(el?.localName==="a"){
      const linkExtract=field.extract==="href"||field.extract==="src";
      if(linkExtract)sub="链接";
      else if(field.extract==="text"&&base==="字段")sub="文本";
    }
    let prefix=base==="字段"?base:"";
    let seq=base==="字段"?1:0;
    let candidate=prefix?`${prefix}${seq}`:base;
    if(forcedBase){
      candidate=forcedBase;
      prefix="字段";seq=1;
      while(used.has(`字段${seq}`.toLowerCase()))seq++;
    }else{
      while(used.has(candidate.toLowerCase())){seq++;candidate=`${base}${seq}`}
    }
    let out=candidate+(sub?`_${sub}`:"");
    while(used.has(out.toLowerCase())){
      if(forcedBase){
        while(used.has(`字段${seq}`.toLowerCase()))seq++;
        candidate=`字段${seq}`;
      }else{
        seq++;candidate=prefix?`${prefix}${seq}`:`${base}${seq}`;
      }
      out=candidate+(sub?`_${sub}`:"");
    }
    used.add(candidate.toLowerCase());
    used.add(out.toLowerCase());
    return out;
  }
  function bestFieldSelector(field,rows,targets){
    const fallback=field.path.length?`:scope > ${field.path.map(i=>`:nth-child(${i})`).join(" > ")}`:":scope";
    if(!field.path.length||!targets.length)return {primary:fallback,backup:null};
    const chains=targets.map((target,idx)=>{
      const chain=[];let cur=target;
      for(let k=0;k<field.path.length;k++){if(!cur)break;chain.unshift(cur);cur=cur.parentElement}
      return {chain,row:rows[idx]};
    }).filter(x=>x.chain.length===field.path.length);
    if(!chains.length)return {primary:fallback,backup:null};
    function validate(selector){
      for(const {chain,row} of chains){
        const target=chain[chain.length-1];
        let hits;try{hits=[...row.querySelectorAll(selector)]}catch{return false}
        if(hits.length!==1||hits[0]!==target)return false;
      }
      return true;
    }
    function chainSelector(rich){
      const parts=[];
      for(let level=0;level<field.path.length;level++){
        const nodes=chains.map(c=>c.chain[level]);
        const tag=nodes[0].localName;
        let seg=tag;
        if(rich){
          const attr=nodes[0]&&stableAttrs(nodes[0]).find(([k,v])=>nodes.every(n=>n.getAttribute(k)===v&&stableAttrs(n).some(([k2,v2])=>k2===k&&v2===v)));
          const cls=classes(nodes[0]).find(c=>nodes.every(n=>n.classList.contains(c)));
          if(attr)seg=`${tag}[${attr[0]}="${escAttr(attr[1])}"]`;
          else if(cls)seg=`${tag}.${cls}`;
        }
        parts.push(seg);
      }
      return ":scope > "+parts.join(" > ");
    }
    const rich=chainSelector(true),plain=chainSelector(false);
    const primary=validate(rich)?rich:validate(plain)?plain:fallback;
    const backup=primary!==fallback&&validate(fallback)?fallback:(primary!==plain&&plain!==rich&&validate(plain)?plain:null);
    return {primary,backup:backup&&backup!==primary?backup:null};
  }
  function textPattern(raw){
    const s=String(raw??"").replace(/\s+/g," ").trim();
    if(!s)return "empty";
    if(/[¥$€£]|(?:RMB|USD|CNY)\s*\d/i.test(s))return "currency";
    if(/^\d{4}[-/年]\d{1,2}(?:[-/月]\d{1,2})?/.test(s))return "date";
    if(/^https?:\/\//i.test(s))return "url_like";
    if(/^[+-]?\d+(?:[.,]\d+)?%?$/.test(s))return "numeric";
    if(s.length<=12)return "short_label";
    if(s.length<=80)return "title_phrase";
    return "long_body";
  }
  function fingerprintFor(el,scope){
    const parent=el.parentElement,grand=parent?.parentElement;
    const attrs={};
    for(const name of SAFE_FP_ATTRS){
      const v=(el.getAttribute?.(name)??"").trim();
      if(v&&v.length<=40&&!/\d{4,}|https?:\/\/|@|[¥$€£]/i.test(v))attrs[name]=v;
    }
    let depth=0,cur=el;
    while(cur&&cur!==scope&&depth<16){depth++;cur=cur.parentElement}
    return {
      tag:el.localName,parentTag:parent?.localName,grandParentTag:grand?.localName,
      stableClasses:classes(el).slice(0,4),
      ...(parent&&classes(parent).length?{parentStableClasses:classes(parent).slice(0,4)}:{}),
      stableAttrs:attrs,
      siblingTags:parent?Array.from(parent.children).slice(0,8).map(s=>s.localName):[],
      childIndex:parent?Array.from(parent.children).indexOf(el):0,
      depth,textPattern:textPattern(el.textContent??""),
      hasHref:Boolean(el.hasAttribute?.("href")||el.hasAttribute?.("data-href")),
      hasSrc:Boolean(el.hasAttribute?.("src")||(el.localName==="img"&&firstSrc(el)))
    };
  }
  function buildFieldMeta(field,targets,rows,name){
    const selector=bestFieldSelector(field,rows,targets);
    const first=targets[0];
    let row=first;
    for(let k=0;first&&k<field.path.length;k++)row=row?.parentElement;
    const meta={
      name,extract:field.extract??"text",
      segments:first&&row?segmentsFor(first,row):[],
      selector:{kind:"css",value:selector.primary}
    };
    if(field.extract==="attribute"||field.attribute)meta.attribute=field.attribute??(field.extract==="href"?"href":field.extract==="src"?"src":undefined);
    if(meta.attribute===undefined)delete meta.attribute;
    if(selector.backup)meta.backup={kind:"css",value:selector.backup};
    if(first)meta.fingerprint=fingerprintFor(first,row);
    return meta;
  }
  function reusableClassFor(group,picked){
    const siblings=Array.from(group.list.children).filter(r=>r.localName===group.row.localName&&visible(r));
    const common=picked[0]?classes(picked[0]).filter(c=>picked.every(r=>r.classList.contains(c))):[];
    const ranked=common.map(c=>({c,hits:siblings.filter(r=>r.classList.contains(c)).length})).sort((a,b)=>a.hits-b.hits);
    for(const {c,hits} of ranked){
      const targets=siblings.filter(r=>r.classList.contains(c));
      if(hits===picked.length&&targets.length===picked.length&&picked.every(r=>targets.includes(r)))return c;
    }
    return "";
  }
  function buildListMeta(group,picked,scope,container,doc){
    if(picked.length<2)return null;
    const tag=group.row.localName;
    const commonClasses=classes(picked[0]).filter(c=>picked.every(r=>r.classList.contains(c)));
    const commonAttrs=stableAttrs(picked[0]).filter(([k,v])=>picked.every(r=>r.getAttribute(k)===v));
    const exactly=selector=>{
      let hits;try{hits=[...doc.querySelectorAll(selector)]}catch{return false}
      if(hits.length!==picked.length)return false;
      const set=new Set(hits);return picked.every(r=>set.has(r));
    };
    const candidates=[];
    for(const [k,v] of commonAttrs)candidates.push(`${tag}[${k}="${escAttr(v)}"]`);
    const freq=c=>doc.querySelectorAll("."+c).length;
    for(const c of commonClasses.slice().sort((a,b)=>freq(a)-freq(b)))candidates.push(`${tag}.${c}`);
    const list=group.list,anchors=[];
    const listId=safeId(list);if(listId&&doc.querySelectorAll("#"+listId).length===1)anchors.push("#"+listId);
    const listCls=classes(list)[0];if(listCls)anchors.push(`${list.localName}.${listCls}`);
    const parent=list.parentElement;
    if(parent&&parent!==doc.body){
      const pid=safeId(parent);if(pid&&doc.querySelectorAll("#"+pid).length===1)anchors.push("#"+pid);
      const pcls=classes(parent)[0];
      if(pcls)anchors.push(`${parent.localName}.${pcls} > ${listCls?`${list.localName}.${listCls}`:list.localName}`);
    }
    const rowParts=[];
    if(commonAttrs[0])rowParts.push(`${tag}[${commonAttrs[0][0]}="${escAttr(commonAttrs[0][1])}"]`);
    for(const c of commonClasses.slice(0,2))rowParts.push(`${tag}.${c}`);
    rowParts.push(tag);
    for(const anchor of anchors)for(const rowSel of rowParts)candidates.push(`${anchor} > ${rowSel}`);
    const selector=candidates.find(exactly);
    if(!selector)return null;
    const rowMeta={tag,classes:commonClasses};
    if(commonAttrs.length)rowMeta.attrs=Object.fromEntries(commonAttrs);
    return {selector:{kind:"css",value:selector},container:segmentsFor(list,doc.body),row:rowMeta};
  }
  function frameChainFor(doc){
    if(doc===document)return [];
    const chain=[];
    try{
      let win=doc.defaultView;
      while(win&&win!==window.top&&chain.length<4){
        const frame=win.frameElement;
        if(!frame||!frame.parentElement)return [];
        const parentDoc=frame.ownerDocument;
        let selector="";
        const id=safeId(frame);if(id&&parentDoc.querySelectorAll("#"+id).length===1)selector="#"+id;
        if(!selector){
          const cls=classes(frame)[0];const tag=frame.localName;
          const base=cls?`${tag}.${cls}`:tag;
          if(parentDoc.querySelectorAll(base).length===1)selector=base;
          else selector=`${tag}:nth-of-type(${Array.from(frame.parentElement.children).filter(x=>x.localName===tag).indexOf(frame)+1})`;
        }
        chain.unshift(selector);
        win=parentDoc.defaultView;
      }
      return chain.length<=4?chain:[];
    }catch{return []}
  }
  function xpathStepsDown(ancestor,target){
    const steps=[];let cur=target;
    while(cur&&cur!==ancestor){
      const parent=cur.parentElement;
      if(!parent)return null;
      const same=Array.from(parent.children).filter(c=>c.localName===cur.localName);
      steps.unshift(`${cur.localName}[${same.indexOf(cur)+1}]`);
      cur=parent;
    }
    return cur===ancestor?steps:null;
  }
  function xpathAnchorFor(A){
    if(!A||A.nodeType!==1)return null;
    if(A.id&&/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(A.id)){
      return `ancestor::${A.localName}[@id='${A.id}'][1]`;
    }
    const tokens=classes(A).slice(0,2).filter(c=>/^[A-Za-z_-][A-Za-z0-9_-]*$/.test(c));
    if(tokens.length){
      const pred=tokens.map(c=>`contains(concat(' ',normalize-space(@class),' '),' ${c} ')`).join(" and ");
      return `ancestor::${A.localName}[${pred}][1]`;
    }
    return null;
  }
  function relativeXPathForLoop(loopItems,targets){
    const targetSet=new Set(targets.filter(Boolean));
    if(!loopItems.length||!targetSet.size)return null;
    const valid=expr=>{
      let hits=0;
      for(const L of loopItems){
        let node=null;
        try{node=D.evaluate(expr,L,null,9,null).singleNodeValue}catch{return false}
        if(!node)continue;
        if(node.nodeType!==1||!targetSet.has(node))return false;
        const inside=targets.filter(t=>t&&L.contains(t));
        if(inside.length&&!inside.includes(node))return false;
        hits++;
      }
      return hits>0;
    };
    const tried=new Set();
    const attempts=Math.min(loopItems.length,40);
    for(let i=0;i<attempts;i++){
      const L=loopItems[i];
      if(!L||!L.isConnected)continue;
      const candidates=[];
      const insideLoop=targets.filter(t=>t&&L.contains(t));
      if(insideLoop.length){
        const down=xpathStepsDown(L,insideLoop[0]);
        if(down&&down.length){
          candidates.push(down.join("/"));
          candidates.push("./"+down.join("/"));
        }
      }
      let A=L.parentElement;
      while(A&&A!==D.documentElement){
        const inside=targets.filter(t=>t&&A.contains(t));
        if(inside.length){
          const steps=xpathStepsDown(A,inside[0]);
          if(steps){
            const anchor=xpathAnchorFor(A);
            if(anchor){
              candidates.push(steps.length?`${anchor}/${steps.join("/")}`:anchor);
            }
            let up=0,cur=L;
            while(cur&&cur!==A){cur=cur.parentElement;up++;}
            if(cur===A&&up>0){
              candidates.push(`${Array(up).fill("..").join("/")}/${steps.join("/")}`);
            }
          }
          break;
        }
        A=A.parentElement;
      }
      for(const expr of candidates){
        if(tried.has(expr))continue;
        tried.add(expr);
        if(valid(expr))return expr;
      }
    }
    return null;
  }
  function loopRelativeForModel(model){
    const items=committedLoopItems.filter(n=>n&&n.isConnected);
    if(!items.length||!model?.fields?.length)return null;
    const out=[];
    for(const field of model.fields){
      const targets=(Array.isArray(field.targets)?field.targets:[]).filter(Boolean);
      const rel=relativeXPathForLoop(items,targets);
      if(!rel){out.push(null);continue}
      const spec={extract:field.extract||"text",attribute:field.attribute};
      const values=[];
      const lim=Math.min(items.length,MAX_ROWS);
      for(let i=0;i<lim;i++){
        let hit=null;
        try{hit=D.evaluate(rel,items[i],null,9,null).singleNodeValue}catch{}
        values.push(hit&&hit.nodeType===1?String(fieldValue(hit,spec)??"").slice(0,MAX_TEXT):"");
      }
      out.push({selectorKind:"xpath",relativeSelector:rel,values});
    }
    return out.some(Boolean)?out:null;
  }
  function modelToSelection(model){
    if(!model)return null;
    if(model.nestedMulti)return nestedModelToSelection(model);
    const doc=D;
    const {only,rows,list,fields}=model;
    if(model.global){
      if(!rows.length||!fields.length)return null;
      if(rows.some(r=>!r||!r.isConnected))return null;
      const sampleRows=rows.slice(0,MAX_ROWS).map((row,i)=>({index:i+1,values:fields.map(f=>f.values[i]??"")}));
      if(!sampleRows.some(row=>row.values.some(Boolean)))return null;
      const used=new Set(),fieldNames=[],fieldMeta=[],baseByKey=new Map();
      fields.forEach((field,idx)=>{
        const targets=field.targets.map(t=>t&&t.isConnected&&t.localName===field.tag?t:null);
        const targetNodes=targets.filter(Boolean),targetRows=rows.filter((r,i)=>targets[i]);
        const fieldSpec={path:[],extract:field.extract,attribute:field.attribute};
        const key=`${field.tag||""}|`,base=baseByKey.get(key);
        const name=inferFieldName(fieldSpec,targetNodes,idx,used,base);
        if(!baseByKey.has(key))baseByKey.set(key,field.tag==="a"?name.replace(/_(?:文本|链接)$/,""):name);
        fieldNames.push(name);
        fieldMeta.push(buildFieldMeta(fieldSpec,targetNodes,targetRows,name));
      });
      const tokens=(Array.isArray(model.classNames)&&model.classNames.length?model.classNames:[model.className]).map(String).filter(stableToken);
      const cls=tokens.join(".");
      const listMeta={selector:{kind:"css",value:`${model.tag}${cls?"."+cls:""}`},container:[],row:{tag:model.tag,...(tokens.length?{classes:tokens}:{})}};
      return {inFrame:doc!==document||window!==window.top,single:false,container:[],tablePath:[],tag:model.tag,
        groupClass:"",rowIndices:[],matched:rows.length,fields:fields.map(()=>[]),fieldNames,fieldMeta,rows:sampleRows,listMeta};
    }
    if(!rows.length||!list||!fields.length)return null;
    if(rows.some(r=>!r||!r.isConnected||!r.parentElement))return null;
    const group={list,row:rows[0],cohort:rows};
    const picked=rows;
    const reusableClass=only?"":reusableClassFor(group,picked);
    const sameTag=Array.from(list.children).filter(r=>r.localName===group.row.localName&&visible(r));
    const positional=!reusableClass&&(sameTag.length!==picked.length||!sameTag.every(r=>picked.includes(r)));
    const scope=only?{candidates:rows,reusableClass:"",positional:false}:{candidates:picked,reusableClass,positional};
    let container,tablePath=[];
    try{
      container=path(list,doc.body);
      for(let el=list;el!==doc.body;el=el.parentElement)tablePath.unshift(tableAncestor.test(el.localName)?el.localName:"");
    }catch{return null}
    const sampleRows=picked.slice(0,MAX_ROWS).map((row,i)=>({index:ordinal(row),values:fields.map(f=>f.values[i]??"")}));
    if(!sampleRows.some(row=>row.values.some(Boolean)))return null;
    const used=new Set(),fieldNames=[],fieldMeta=[],baseByKey=new Map();
    fields.forEach((field,idx)=>{
      const targets=field.targets.map((t,i)=>t&&t.isConnected&&t.localName===field.tag?t:null);
      const pairs=targets.map((t,i)=>[t,picked[i]]).filter(([t],i)=>t&&(t===picked[i]||visible(t)));
      const targetNodes=pairs.map(p=>p[0]),targetRows=pairs.map(p=>p[1]);
      const fieldSpec={path:field.path,extract:field.extract,attribute:field.attribute};
      const key=`${field.tag||""}|${field.path.join(".")}`,base=baseByKey.get(key);
      const name=inferFieldName(fieldSpec,targetNodes,idx,used,base);
      if(!baseByKey.has(key))baseByKey.set(key,field.tag==="a"?name.replace(/_(?:文本|链接)$/,""):name);
      fieldNames.push(name);
      fieldMeta.push(buildFieldMeta(fieldSpec,targetNodes,targetRows,name));
    });
    const listMeta=only?undefined:buildListMeta(group,picked,scope,container,doc);
    const frameChain=frameChainFor(doc);
    const selection={inFrame:doc!==document||window!==window.top,single:!!only,container,tablePath,tag:rows[0].localName,
      groupClass:scope.reusableClass,rowIndices:scope.positional?picked.map(ordinal):[],matched:picked.length,
      fields:fields.map(f=>f.path),fieldNames,fieldMeta,rows:sampleRows};
    if(listMeta)selection.listMeta=listMeta;
    if(frameChain.length)selection.frameChain=frameChain;
    return selection;
  }

  function completeStatus(fields,kind,loop){
    return {
      mode:"batch",fieldType:extractMode,selected:0,matched:0,fields,committed:true,
      complete:true,completeKind:kind||"extract",loop:!!loop,
      hasChildren:false,multiple:false,canPromote:false,canReset:false,canUndo:false,canSiblings:false,
      pendingChoice:false,choiceKind:"",singleChoice:false,singleKind:"",breadcrumb:[],canPickLink:false
    };
  }
  function buildStatus(){
    if(pager){
      const selected=es.nodeList.length;
      return {
        mode:"single",fieldType:extractMode,selected,matched:selected,fields:0,committed:false,
        hasChildren:false,multiple:false,canPromote:false,canReset:selected>0,canUndo:false,canSiblings:false,
        pendingChoice:false,choiceKind:"",singleChoice:false,singleKind:"",breadcrumb:[],canPickLink:false,
        pagerMode:true,pagerCandidate:false
      };
    }
    if(completed)return completeStatus(completed.fields,completed.kind,completed.loop);
    if(commitOnRead&&!single&&es.nodeList.length){
      const kind=pendingLoopClick?"loopclick":pendingMouseAction||"extract";
      const fields=Math.max(0,Math.min(MAX_FIELDS,chosenParameters().length));
      const loop=es.nodeList.length>1||es.readyList.length>0||!!es.app._data.globalGroup||es.app._data.selectedDescendents===true;
      return completeStatus(fields,kind,loop);
    }
    const rawSelected=es.nodeList.length;
    const fields=chosenParameters().length;
    const first=es.nodeList[0]?.node;
    const descendant=es.app._data.selectedDescendents===true;
    const tag=first?.tagName??"";
    const pg=es.app._data.positionalGroup;
    const positionalRows=pg&&!descendant&&!es.app._data.globalGroup&&es.app._data.option===50&&rawSelected>1&&Array.isArray(pg.rows)
      ?Math.min(pg.rows.length,MAX_MATCHED):0;
    const selected=positionalRows>rawSelected?positionalRows:rawSelected;
    const matched=Math.min(selected+es.readyList.length,MAX_MATCHED);
    const hasChildren=!!(rawSelected>0&&first&&first.children.length>0&&!descendant&&!["IMG","INPUT","SELECT","TEXTAREA","BUTTON"].includes(tag));
    const canPromote=!!(rawSelected>0&&es.nodeList[es.nodeList.length-1]?.node?.tagName!=="BODY");
    const canUndo=rawSelected>0;
    const siblings=rawSelected>0&&!single&&!es.app._data.globalGroup&&first?sameLevelSiblings(first):[];
    const siblingsChosen=siblings.length>1&&siblings.length===rawSelected&&siblings.every(n=>es.nodeList.some(o=>o.node===n));
    const canSiblings=siblings.length>1&&!siblingsChosen;
    const committed=!single&&(rawSelected>1||descendant)&&fields>0;
    const allLinks=rawSelected>0&&groupChoiceLinks();
    const choiceKind=!single&&!descendant&&rawSelected>1&&fields>0&&es.app._data.option!==100?(allLinks?"link":"element"):"";
    const pendingChoice=!!choiceKind&&choiceMode===null;
    const singleChoice=!single&&!descendant&&rawSelected===1&&!es.app._data.globalGroup&&es.readyList.length>0&&fields===0&&!pendingChoice;
    const singleKind=singleChoice?(first?.localName==="a"?"link":"element"):"";
    const crumb=(pendingChoice||singleChoice)?breadcrumbFor(first):[];
    return {
      mode:single?"single":"batch",
      fieldType:extractMode,
      selected,matched,fields,committed,
      hasChildren,multiple:false,
      canPromote,canReset:selected>0,canUndo,canSiblings,
      pendingChoice,choiceKind,singleChoice,singleKind,breadcrumb:crumb,canPickLink:allLinks,
      pagerMode:false,pagerCandidate:selected===1&&fields===0&&looksLikePager(first)
    };
  }
  function refresh(){
    localStatus=buildStatus();
    if(toolbox)toolbox.paint(localStatus);
  }
  // Octoparse t8 / EasySpider confirmCollect clear the live selection after an
  // extraction is committed, while keeping the completion prompt visible. The
  // next click therefore starts a fresh field selection instead of merging two
  // unrelated fields into one multi-field list.
  function commitReadSelection(selection,kind,rowItems){
    const fields=Math.max(0,Math.min(MAX_FIELDS,Array.isArray(selection?.fieldNames)?selection.fieldNames.length:0));
    const loop=(Number(selection?.matched)||0)>1;
    const fallback=es.nodeList.map(o=>o.node).filter(n=>n&&n.isConnected);
    const items=(Array.isArray(rowItems)?rowItems:[]).filter(n=>n&&n.isConnected);
    const firstCommit=committedLoopItems.length===0;
    clearEl();
    if(firstCommit&&(items.length||fallback.length))committedLoopItems=items.length?items:fallback;
    completed={kind:kind||"extract",fields,loop};
    // “仅选单项”只约束当前这一次提取；提交后自动回到同类识别，避免后续点选一直卡在单元素提示。
    if(pickMode==="single"||pickMode==="author-single")single=false;
    refresh();
  }

  // Picker event handling. Element selection details come from EasySpider above.
  function choose(raw){
    const target=resolveTarget(raw);
    if(!target||!visible(target))return;
    const doc=target.ownerDocument;
    if(es.nodeList.length&&activeDoc!==doc)return;
    if(!es.nodeList.length)activeDoc=doc;
    D=doc;
    if(single&&es.nodeList.length)clearEl();
    if(completed){completed=null;resetActionState();}
    restoreHover();
    remember(target);
    es.oe=target;es.NowNode=target;
    addEl(target,true);
    if(pager)requested="preview";
    refresh();
  }
  function pick(event){
    const right=event.type==="contextmenu"&&event.button===2;
    const left=author&&event.type==="click"&&event.button===0&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!event.altKey;
    if(!right&&!left)return;
    if(!event.isTrusted)return;
    const raw=event.target;
    const ElementType=raw?.ownerDocument?.defaultView?.Element;
    if(!ElementType||!(raw instanceof ElementType)||raw.closest(blocked))return;
    event.preventDefault();event.stopImmediatePropagation();
    choose(raw);
  }
  function shortcut(event){
    if(!event.isTrusted||event.repeat||event.target===toolbox?.host)return;
    if(event.key==="F2"){
      if(!es.oe||!es.oe.isConnected)return;
      event.preventDefault();event.stopImmediatePropagation();
      choose(es.oe);
    }else if(event.key==="F8"){
      event.preventDefault();event.stopImmediatePropagation();
      clearEl();refresh();
    }
  }
  let hoverRafId=0,pendingHoverTarget=null,scanTimer=0;
  function flushHover(){
    hoverRafId=0;
    const raw=pendingHoverTarget;
    pendingHoverTarget=null;
    if(!raw||raw===hoverEl)return;
    const ElementType=raw?.ownerDocument?.defaultView?.Element;
    if(!ElementType||!(raw instanceof ElementType)||raw.closest(blocked))return;
    const target=raw;
    if(!visible(target))return;
    if(es.nodeList.length&&target.ownerDocument!==activeDoc)return;
    restoreHover();
    es.oe=target;es.NowNode=target;
    if(es.nodeList.some(o=>o.node===target))return;
    remember(target);
    hoverEl=target;
    target.style.backgroundColor=es.defaultbgColor;
  }
  function move(event){
    if(!event.isTrusted)return;
    const raw=event.target;
    if(raw===hoverEl){pendingHoverTarget=null;return}
    pendingHoverTarget=raw;
    if(!hoverRafId)hoverRafId=requestAnimationFrame(flushHover);
  }
  function scheduleScan(){
    if(scanTimer)return;
    scanTimer=setTimeout(()=>{scanTimer=0;scan()},80);
  }
  function detach(doc,{load,watch}){
    doc.removeEventListener("contextmenu",pick,true);
    if(author)doc.removeEventListener("click",pick,true);
    doc.removeEventListener("keydown",shortcut,true);
    doc.removeEventListener("pointermove",move,true);
    doc.removeEventListener("load",load,true);
    watch.disconnect();watched.delete(doc);
  }
  function clear(){
    if(hoverRafId){cancelAnimationFrame(hoverRafId);hoverRafId=0}
    pendingHoverTarget=null;
    if(scanTimer){clearTimeout(scanTimer);scanTimer=0}
    try{clearEl()}catch{}
    committedLoopItems=[];
    activeDoc=document;D=document;
    for(const [doc,entry] of watched)detach(doc,entry);
    toolbox?.close();delete window[key];
  }
  function scan(){
    const reachable=new Set();
    function visit(doc,depth){
      if(!doc?.body||depth>5||reachable.size>=24||reachable.has(doc))return;
      reachable.add(doc);
      for(const frame of doc.querySelectorAll("iframe,frame")){
        try{
          if(frame.closest("[hidden],[aria-hidden='true']")||!frame.getClientRects().length)continue;
          let unobscured=true;
          for(let n=frame;n;n=n.parentElement){
            const css=doc.defaultView.getComputedStyle(n);
            if(css.visibility!=="visible"||css.opacity==="0"||css.display==="none"){unobscured=false;break}
          }
          if(unobscured)visit(frame.contentDocument,depth+1);
        }catch{}
      }
    }
    visit(document,0);
    for(const [doc,entry] of watched)if(!reachable.has(doc))detach(doc,entry);
    const load=e=>{if(/^(iframe|frame)$/.test(e.target?.localName))scan()};
    for(const doc of reachable){
      if(watched.has(doc))continue;
      const watch=new MutationObserver(records=>{
        if(records.some(r=>r.type==="attributes"||[...r.addedNodes,...r.removedNodes].some(n=>n.nodeType===1&&(n.matches("iframe,frame")||n.querySelector("iframe,frame")))))scheduleScan();
      });
      watch.observe(doc,{childList:true,subtree:true,attributes:true,attributeFilter:["hidden","aria-hidden","src","srcdoc"]});
      watched.set(doc,{load,watch});
      doc.addEventListener("contextmenu",pick,true);
      if(author)doc.addEventListener("click",pick,true);
      doc.addEventListener("pointermove",move,true);doc.addEventListener("keydown",shortcut,true);
      doc.addEventListener("load",load,true);
    }
  }

  scan();refresh();
  window[key]={
    captureRect(){
      if(window!==window.top||activeDoc!==document||es.nodeList.length!==1)return null;
      const selected=es.nodeList[0]?.node;
      const forms="iframe,frame,input,textarea,select,[contenteditable]";
      if(!selected?.isConnected||selected.ownerDocument!==document||selected.closest(forms)||selected.querySelector(forms))return null;
      const r=selected.getBoundingClientRect();
      if(r.width<1||r.height<1||r.left<0||r.top<0||r.right>innerWidth||r.bottom>innerHeight)return null;
      // Reject common occlusions instead of exporting a different region of the page.
      const insetX=Math.min(2,r.width/4),insetY=Math.min(2,r.height/4);
      const points=[[r.left+insetX,r.top+insetY],[r.right-insetX,r.top+insetY],
        [r.left+insetX,r.bottom-insetY],[r.right-insetX,r.bottom-insetY],
        [r.left+r.width/2,r.top+r.height/2]];
      if(points.some(([x,y])=>!selected.contains(document.elementFromPoint(x,y))))return null;
      // Only the already chosen element's visible box, without page text or URL.
      return {x:r.left+scrollX,y:r.top+scrollY,width:r.width,height:r.height};
    },
    // Pulse only exposes fixed action enums and counts. Text is read through
    // the existing guarded preview action, then still requires shell approval.
    pulse(){
      D=activeDoc;
      const action=requested;requested=null;
      localStatus=buildStatus();
      return {action,status:localStatus};
    },
    renderStatus(data){
      if(!toolbox)return;
      toolbox.paint(data&&typeof data==="object"&&Object.keys(data).length?data:localStatus);
    },
    setHintVisible(visible){
      toolbox?.setHintVisible(visible!==false);
      return true;
    },
    // Keeps the orange operation prompt in lockstep with the field list edited
    // in the workbench (delete/clear/append) without touching the live selection.
    syncState(fields,loop){
      const n=Math.max(0,Math.min(MAX_FIELDS,Number(fields)||0));
      const live=es.nodeList.length>0||es.readyList.length>0;
      if(!live){
        if(n>0){completed={kind:"extract",fields:n,loop:!!loop};}
        else{completed=null;resetActionState();committedLoopItems=[];}
      }else{
        if(n===0){resetActionState();committedLoopItems=[];}
        else if(completed){completed={kind:"extract",fields:n,loop:!!loop};}
      }
      refresh();
      return true;
    },
    clear,
    undo(){
      scan();D=activeDoc;
      if(!watched.has(activeDoc))return null;
      const removed=revokeSelection();
      refresh();
      return removed?{undone:true}:null;
    },
    selectAll(){
      scan();D=activeDoc;
      if(!watched.has(activeDoc)||!es.nodeList.length)return null;
      if(single)return {matched:es.nodeList.length};
      if(es.readyList.length>0){
        selectAllElements();
        refresh();
      }
      const pg=es.app._data.positionalGroup;
      const n=pg&&!es.app._data.globalGroup&&Array.isArray(pg.rows)&&es.nodeList.length>1?pg.rows.length:es.nodeList.length;
      return {matched:Math.min(n,MAX_MATCHED)};
    },
    children(){
      scan();D=activeDoc;
      if(!watched.has(activeDoc)||!es.nodeList.length)return null;
      handleDescendents(0);
      refresh();
      return {fields:chosenParameters().length};
    },
    siblings(){
      scan();D=activeDoc;
      if(!watched.has(activeDoc)||single||!es.nodeList.length)return null;
      return selectSiblings()?{matched:Math.min(es.nodeList.length,MAX_MATCHED)}:null;
    },
    read(){
      scan();
      if(!watched.has(activeDoc))return null;
      D=activeDoc;
      if(!es.nodeList.length)return null;
      if(es.nodeList.some(o=>!o.node||!o.node.isConnected))return null;
      if(pager||pendingPagerRead){
        const node=es.nodeList[0]?.node;
        if(!node)return null;
        pendingPagerRead=false;
        return {
          pager:{
            xpath:pagerXPathFor(node),
            text:(node.textContent??"").replace(/\s+/g," ").trim().slice(0,60),
            tag:node.localName,
          }
        };
      }
      const choiceKind=!single&&es.app._data.selectedDescendents!==true&&es.nodeList.length>1
        &&chosenParameters().length>0&&es.app._data.option!==100
        ?(groupChoiceLinks()?"link":"element"):"";
      let choiceRequired=false;
      if(choiceKind&&choiceMode===null&&!pendingLoopClick&&!pendingMouseAction){
        if(commitOnRead){commitOnRead=false;refresh();}
        choiceRequired=true;
      }
      if(es.nodeList.length===1&&es.readyList.length>0&&!es.app._data.selectedDescendents&&!es.outputParameters.length){
        return {hint:"confirm",matched:Math.min(es.nodeList.length+es.readyList.length,MAX_MATCHED)};
      }
      if(!es.outputParameters.length&&es.nodeList.length===1&&!es.readyList.length&&!es.app._data.selectedDescendents){
        generateParameters();
        refresh();
      }
      if(!es.outputParameters.length){
        if(commitOnRead){commitOnRead=false;refresh();}
        return {hint:"fields"};
      }
      const model=buildSelectionModel();
      if(!model){
        if(commitOnRead){commitOnRead=false;refresh();}
        return {hint:"fields"};
      }
      let selection=modelToSelection(model);
      if(!selection){
        if(commitOnRead){commitOnRead=false;refresh();}
        return {hint:"fields"};
      }
      if(!selection.matched||selection.matched>MAX_MATCHED){
        if(commitOnRead){commitOnRead=false;refresh();}
        return {hint:"changed"};
      }
      if(pendingLoopClick){
        pendingLoopClick=false;
        const linkField=Array.isArray(selection.fieldNames)?selection.fieldNames[0]:"";
        const result={...selection,loopClick:{linkField}};
        if(commitOnRead)commitReadSelection(selection,"loopclick",model.rows);
        return result;
      }
      if(pendingMouseAction){
        const action=pendingMouseAction;pendingMouseAction=null;
        const targetField=Array.isArray(selection.fieldNames)?selection.fieldNames[0]:"";
        const result={...selection,mouseAction:{action,field:targetField}};
        if(commitOnRead)commitReadSelection(selection,action,model.rows);
        return result;
      }
      const loopRelativeFields=loopRelativeForModel(model);
      if(loopRelativeFields)selection.loopRelativeFields=loopRelativeFields;
      if(choiceRequired)selection.choiceRequired=true;
      if(commitOnRead)commitReadSelection(selection,"extract",model.rows);
      return selection;
    }
  };
  return true;
})()