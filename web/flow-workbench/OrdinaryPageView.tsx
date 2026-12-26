import {forwardRef,useEffect,useImperativeHandle,useRef,useState} from 'react'
import {ordinaryAddress} from './ordinary-task-projection'
import {validApprovedPagerPaths} from './ordinary-approved-pager'
import {readDeclaredDetails} from './ordinary-declared-details'
import {OrdinaryDetailBatchPane} from './OrdinaryDetailBatchPane'
import {OrdinaryFramePreviewPane} from './OrdinaryFramePreviewPane'
import type {DetailTaskOwner} from './ordinary-detail-run'
import {withDeclaredLinkField,type GrantedView} from './ordinary-view-fields'
import {publicFacts,type ElementCursor,type PublicElementFacts} from './ordinary-element-facts'
import './ordinary-page-view.css'
type View=GrantedView
type Host=(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>
export type OwnedPreview={url:string;html:string;ordinaryPageText?:{revision:string;selectors:string[]};ordinaryRowText?:{revision:string;selectors:string[]};ordinaryLinkField?:{revision:string;selector:string}}
export type PageViewControl={refresh:()=>void;focusFirst:()=>void;focusPager:()=>void;inspect:(c:ElementCursor)=>Promise<PublicElementFacts>;readPreview:()=>Promise<{view:GrantedView;sample:OwnedPreview;adopt:()=>void}>}
const row=/^(?:article|section|div|li|tr)\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/,field=/^(?:h[1-6]|p|span|strong|time|td)\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/,rowExact=/^(?:h[1-6]|p|span|strong|time|td)\[class="[A-Za-z_][A-Za-z0-9_-]{0,32}"\]$/,rowPrivate=/credential|password|passwd|username|account|cookie|session|token|secret|api[ _.-]?key|private[ _.-]?key|authorization|authorisation|密钥|密码|凭据|口令|账号|帐号|账户|验证码/i,pageField=/^(?:h[1-6]|p|span|strong|time)(?:[.#][A-Za-z_][A-Za-z0-9_-]{0,32}|\[(?:id|class)="[A-Za-z_][A-Za-z0-9_-]{0,32}"\])$/
const msgs:Record<string,string>={'view-detail-not-granted':'声明的详情链接与本页合法公开关系不一致，未显示详情地址。','inspect-revision-changed':'发布方页面的结构或数据已变化。请刷新本页并重新点选。','inspect-unsupported-structure':'此页面不符合纯静态元素核对范围。','inspect-selection-unavailable':'本页已没有选中的公开元素。','inspect-render-mismatch':'浏览器与本页公开声明不一致，未显示元素。','inspect-browser-unavailable':'本机标准 Chrome 未能完成元素核对。','append-target-mismatch':'此声明式按钮没有对应的唯一列表，不能设为追加规则。','append-markup-not-supported':'页面超出本机声明式纯文字列表范围，未载入脚本或其他动作。','append-row-id-required':'追加列表行缺少公开稳定编号，未使用。','view-ambiguous-table':'列表跨表、含嵌套表格或合并单元格，未作为同一张普通表读取。','next-link-not-granted':'翻页控件与发布方声明不一致。','view-not-granted':'发布方没有声明本页可显示的列表及字段。','view-not-static':'本页含交互、样式或外部资源，不作为静态文字页打开。','view-field-not-single':'字段缺失、含嵌套内容或命中多处，未显示本页。','view-ambiguous-row':'列表存在嵌套命中，未显示本页。','view-size-limit':'超过这次静态查看的数量或长度上限。','publisher-grant-mismatch':'发布方编号或授权路径不匹配。','disallowed-by-publisher':'发布方不允许读取此页。','permission':'站点拒绝读取。','authentication':'页面要求登录。','rate-limit':'站点要求限流。','redirect':'页面要求跳转，未跟随。'}
function output(raw:unknown,path:string):View{
 const v=raw as View,keys=(o:object,k:string[])=>o&&Object.keys(o).length===k.length&&k.every(x=>Object.hasOwn(o,x))
 if(!v||!keys(v,['path','list','fields','rows',...(v.next===undefined?[]:['next']),...(v.inspectionKey===undefined?[]:['inspectionKey']),...(v.pageTextSelectors===undefined?[]:['pageTextSelectors']),...(v.rowTextSelectors===undefined?[]:['rowTextSelectors']),...(v.detail===undefined?[]:['detail']),...(v.pagerPaths===undefined?[]:['pagerPaths'])])||(v.inspectionKey!==undefined&&(typeof v.inspectionKey!=='string'||/^[a-f0-9]{64}$/.exec(v.inspectionKey)?.[0]!==v.inspectionKey))||v.path!==path||typeof v.list!=='string'||!row.test(v.list)||!Array.isArray(v.fields)||!v.fields.length||v.fields.length>6||!Array.isArray(v.rows)||v.rows.length>120||
 v.fields.some(f=>!f||!keys(f,['name','selector'])||typeof f.name!=='string'||f.name.length>40||!f.name.trim()||typeof f.selector!=='string'||!field.test(f.selector)||v.list.startsWith('tr.')!==f.selector.startsWith('td.'))||new Set(v.fields.map(f=>f.selector)).size!==v.fields.length||new Set(v.fields.map(f=>f.name)).size!==v.fields.length||v.rows.some(r=>!Array.isArray(r)||r.length!==v.fields.length||r.some(c=>typeof c!=='string'||Array.from(c).length>350)))throw Error('invalid-view-reply')
 if(v.rowTextSelectors!==undefined){
  const expected=v.fields.map(f=>{const [tag,token]=f.selector.split('.');return tag+'[class="'+token+'"]'})
  if(!v.inspectionKey||!v.rows.length||!Array.isArray(v.rowTextSelectors)||v.rowTextSelectors.length<1||v.rowTextSelectors.length>6||v.rowTextSelectors.length>expected.length||new Set(v.rowTextSelectors).size!==v.rowTextSelectors.length||v.rowTextSelectors.some(s=>typeof s!=='string'||rowExact.exec(s)?.[0]!==s||rowPrivate.test(s)||!expected.includes(s)))throw Error('invalid-view-reply')
 }
 if(v.pageTextSelectors!==undefined&&(!Array.isArray(v.pageTextSelectors)||v.pageTextSelectors.length<1||v.pageTextSelectors.length>64||new Set(v.pageTextSelectors).size!==v.pageTextSelectors.length||v.pageTextSelectors.some(s=>typeof s!=='string'||(s!=='title'&&(pageField.exec(s)?.[0]!==s||/credential|password|passwd|cookie|sessionid|session|secret|token|private.?key|api.?key|username|account|密钥|密码|凭据|口令|账号|帐号|账户|验证码/i.test(s))))))throw Error('invalid-view-reply')
 if(v.next&&(!keys(v.next,['selector','target','label'])||typeof v.next.selector!=='string'||!/^(?:a|button)\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/.test(v.next.selector)||typeof v.next.target!=='string'||v.next.target===path||v.next.target.length>160||!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.html$/.test(v.next.target)||typeof v.next.label!=='string'||!v.next.label.trim()||Array.from(v.next.label).length>48))throw Error('invalid-view-reply')
 if(v.pagerPaths!==undefined&&(!v.next||!validApprovedPagerPaths(v.pagerPaths,path,v.next.target,v.pagerPaths.length,v.next.selector)))throw Error('invalid-view-reply')
 if(v.detail!==undefined){const d=readDeclaredDetails(v.detail,path,v.rows.length);if(!d)throw Error('invalid-view-reply');return {...v,detail:d}}
 return v
}
// Reconstruct only declared static tags/classes and text nodes; no original markup, URLs or event attributes.
function linkProof(v:View){
 const expanded=withDeclaredLinkField(v),links=expanded.fields.filter(f=>f.extract==='href'),key=v.inspectionKey,sel=links[0]?.selector
 if(!key||expanded===v||links.length!==1||expanded.fields.length!==v.fields.length+1||expanded.rows.length!==v.rows.length||!v.detail||v.detail.selector!==sel||!/^a\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/.test(sel??''))return undefined
 return {revision:key,selector:sel!}
}
function localSample(v:View,url:string):OwnedPreview{
 const main=document.createElement('main'),isTable=v.list.startsWith('tr.'),wrap=document.createElement(isTable?'tbody':v.list.startsWith('li.')?'ul':'section');if(isTable){const t=document.createElement('table');t.append(wrap);main.append(t)}else main.append(wrap)
 const el=(sel:string)=>{const [tag,cls]=sel.split('.');const e=document.createElement(tag!);e.className=cls!;return e}
 for(const vals of v.rows){const r=el(v.list);wrap.append(r);v.fields.forEach((f,i)=>{const c=el(f.selector);c.textContent=vals[i]!;r.append(c)})}
 const proof=linkProof(v),rowProof=v.inspectionKey&&v.rowTextSelectors?.length?{ordinaryRowText:{revision:v.inspectionKey,selectors:v.rowTextSelectors.slice()}}:{}
 return {url,html:main.outerHTML,...(v.inspectionKey&&v.pageTextSelectors?.length?{ordinaryPageText:{revision:v.inspectionKey,selectors:v.pageTextSelectors.slice()}}:{}),...rowProof,...(proof?{ordinaryLinkField:proof}:{})}
}
function PublicTable({v,pick,selected,onSelect}:{v:View;pick:boolean;selected:number|null;onSelect:(i:number)=>void}){
 return <table className="fw2-granted-table" aria-label="发布方声明的表格"><thead><tr><th scope="col">行</th>{v.fields.map(f=><th key={f.selector} scope="col">{f.name}</th>)}</tr></thead><tbody>{v.rows.map((cells,i)=><tr key={i} data-active={selected===i||undefined}><th scope="row">{pick?<button type="button" aria-label={'选中第 '+(i+1)+' 条'} aria-pressed={selected===i} onClick={()=>onSelect(i)}>{i+1}</button>:i+1}</th>{cells.map((c,j)=><td key={v.fields[j]!.selector}>{c||'（空）'}</td>)}</tr>)}</tbody></table>
}
export const OrdinaryPageView=forwardRef<PageViewControl,{url:string;host:Host;pick:boolean;onPick:(v:View,indices:number[])=>void;onPager:(v:View,cap:number,approvedPaths?:string[])=>void;onSample:(s:OwnedPreview|null,declared?:View)=>void;onCursor?:(c:ElementCursor|null)=>void;onExportDetail?:(rows:Record<string,string>[],cols:string[])=>void;detailOwner?:DetailTaskOwner;onOpenDetailResult?:(id:string)=>void}>(function OrdinaryPageView({url,host,pick,onSample,onPick,onPager,onCursor,onExportDetail,detailOwner,onOpenDetailResult},ref){
 const [site,siteSet]=useState(''),[consent,allow]=useState(false),[busy,wait]=useState(false),[view,show]=useState<View|null>(null),[err,say]=useState(''),[selected,select]=useState<number|null>(null),seq=useRef(0),locking=useRef(false),[chosen,choose]=useState<number[]>([]),[nextFocus,focusNext]=useState(false),[cap,draftCap]=useState('2'),[detailOpen,showDetail]=useState(false),[frameCandidate,offerFrame]=useState(false)
 useEffect(()=>()=>{seq.current++},[]);useEffect(()=>{if(!pick){select(null);focusNext(false)}},[pick])
 const append=!!view?.next?.selector.startsWith('button.'),batchLimit=append?5:30
 const observedCursor=useRef<ElementCursor|null>(null)
 useEffect(()=>{const key=view?.inspectionKey,c:ElementCursor|null=!pick||!key||!view?null:nextFocus&&view.next?{role:'next',index:0,selector:view.next.selector,revision:key}:selected!==null?{role:'row',index:selected,selector:view.list,revision:key}:null;observedCursor.current=c;onCursor?.(c);return()=>{observedCursor.current=null}},[view,pick,selected,nextFocus,onCursor])
 const previewReading=useRef(false),elementPending=useRef(false)
 const body=useRef<HTMLDivElement>(null)
 const u=ordinaryAddress(url),valid=!!u&&/^[A-Za-z0-9_-]{3,64}$/.test(site)&&consent
 function clear(){seq.current++;locking.current=false;wait(false);show(null);showDetail(false);offerFrame(false);select(null);focusNext(false);onSample(null);say('')}
 async function read(){
  if(!u||!valid||locking.current)return;const n=++seq.current;locking.current=true;wait(true);select(null);focusNext(false);show(null);showDetail(false);offerFrame(false);onSample(null);say('')
  try{const data=await host('ordinary_task_action',{op:'page-view',confirmed:true,spec:{origin:u.origin,path:u.pathname,siteId:site,inspectable:true}});if(n!==seq.current)return;const next=output(data,u.pathname);show(next);choose(next.fields.map((_,i)=>i));onSample(localSample(next,url),next)}
  catch(e){if(n===seq.current){const code=String(e instanceof Error?e.message:e);say(msgs[code]||'未取得本页的已授权静态文字。');offerFrame(code==='view-not-static'||code==='view-not-granted')}}
  finally{if(n===seq.current){locking.current=false;wait(false)}}
 }
 async function freshPreview(){
  if(!u||!valid||!view||locking.current||previewReading.current)throw Error('请先确认本页授权，或等待前一次读取结束。')
  const version=seq.current,ensure=()=>{if(seq.current!==version)throw Error('页面或读取授权已变化。')}
  previewReading.current=true
  try{
   const raw=await host('ordinary_task_action',{op:'page-view',confirmed:true,spec:{origin:u.origin,path:u.pathname,siteId:site,inspectable:true}})
   ensure();const verified=output(raw,u.pathname),sample=localSample(verified,url)
   return {view:verified,sample,adopt:()=>{ensure();++seq.current;show(verified);showDetail(false);select(null);focusNext(false);choose(verified.fields.map((_,i)=>i));onSample(sample,verified);say('')}}
  }catch(e){ensure();const k=String(e instanceof Error?e.message:e);throw Error(msgs[k]||(k==='request-timeout'?'本页读取超时。':'未取得当前页的授权数据。'))}
  finally{previewReading.current=false}
 }
 async function inspect(c:ElementCursor){
  if(!u||!valid||!view||!view.inspectionKey||!pick||locking.current||c!==observedCursor.current)throw Error('页面或选中元素已变化，请重新点选。')
  if(elementPending.current)throw Error('上一次元素核对还在结束，请稍后再试。');elementPending.current=true
  const t=seq.current,ensure=()=>{if(seq.current!==t||c!==observedCursor.current)throw Error('页面、授权或选中元素已变化，未显示旧结果。')}
  try{const raw=await host('ordinary_task_action',{op:'page-view',confirmed:true,spec:{origin:u.origin,path:u.pathname,siteId:site,inspect:{role:c.role,index:c.index,revision:c.revision}}});ensure();return publicFacts(raw,c,view)}
  catch(e){ensure();const k=String(e instanceof Error?e.message:e);throw Error(msgs[k]||'未取得当前页面元素，不使用样本代替。')}
  finally{elementPending.current=false}
 }
 useImperativeHandle(ref,()=>({inspect,readPreview:freshPreview,refresh:()=>{if(view)void read()},focusPager:()=>{body.current?.querySelector<HTMLButtonElement>('[data-declared-page-control]')?.focus()},focusFirst:()=>{body.current?.querySelector<HTMLButtonElement>('button')?.focus()}}),[view,busy,site,consent,url,pick])
 return <section className="fw2-owned-page" aria-label="授权本机页面视口">
 <header><strong>本机静态页</strong><small>仅显示发布方声明的列表文字，不载入原网页脚本或资源。</small></header>
 <div className="fw2-owned-permission"><label>发布方编号<input aria-label="页面发布方编号" value={site} maxLength={64} disabled={busy} onChange={e=>{clear();siteSet(e.target.value)}}/></label><label><input type="checkbox" checked={consent} disabled={busy} onChange={e=>{clear();allow(e.target.checked)}}/>我有权查看这个本机页面</label>{!view&&<button type="button" disabled={!valid||busy} onClick={()=>void read()}>{busy?'正在读取':'确认读取本页'}</button>}</div>
 {err&&<p role="alert">{err} 没有继续读取，也未启动采集。</p>}{frameCandidate&&valid&&!busy&&!view&&<OrdinaryFramePreviewPane key={url+':'+site+':'+(detailOwner?.id??'')} url={url} site={site} host={host} owner={detailOwner} onData={onOpenDetailResult}/>}
 {view&&<><p aria-live="polite">{view.rows.length} 条 · {view.fields.map(f=>f.name).join('、')}{selected!==null?' · 选中第 '+(selected+1)+' 条':''}</p><div ref={body} role="region" aria-label="声明的页面正文" tabIndex={0} className="fw2-owned-content">{view.rows.length===0?'本页没有命中声明的列表行。':view.list.startsWith('tr.')?<PublicTable v={view} pick={pick} selected={selected} onSelect={i=>{select(i);focusNext(false)}}/>:view.rows.map((row,i)=><article key={i} data-active={selected===i||undefined}>{pick?<button type="button" aria-pressed={selected===i} aria-label={'选中第 '+(i+1)+' 条'} onClick={()=>{select(i);focusNext(false)}}>{row.map((s,j)=><span key={j}>{s||'（空）'}</span>)}</button>:row.map((s,j)=><span key={j}>{s||'（空）'}</span>)}</article>)}{view.next&&(pick?<button type="button" data-declared-page-control aria-label={append?'选中页面上的加载更多控件':'选中页面上的下一页控件'} aria-pressed={nextFocus} onClick={()=>{select(null);focusNext(true)}}>{view.next.label}</button>:<span>{view.next.label}</span>)}</div>{pick&&nextFocus&&view.next&&<div className="fw2-owned-field-pick" role="group" aria-label={append?'选中加载更多控件':'选中翻页控件'}><small>{view.next.selector} → {view.next.target}</small><label>{append?'最多批数（含首批）':'最多采集页数'}<input type="number" min="2" max={batchLimit} aria-label={append?'声明追加批数上限':'声明翻页页数上限'} value={cap} onChange={e=>draftCap(e.target.value)}/></label><button type="button" disabled={!/^(?:[2-9]|[12][0-9]|30)$/.test(cap)||Number(cap)>batchLimit} onClick={()=>{try{onPager(view,Number(cap));say('')}catch(e){say(e instanceof Error?e.message:'未应用翻页规则。')}}}>{append?'设为追加规则':'设为翻页规则'}</button>{view.pagerPaths&&<fieldset className="fw2-approved-pager-review"><legend>锁定已声明路径</legend><small>只审阅下列实际路径；设为固定路径后不会自动扩大范围。</small><ol aria-label="本次审阅的固定路径">{view.pagerPaths.slice(0,/^(?:[2-9]|[12][0-9]|30)$/.test(cap)?Number(cap):0).map(p=><li key={p}><code>{p}</code></li>)}</ol><button type="button" disabled={!/^(?:[2-9]|[12][0-9]|30)$/.test(cap)||Number(cap)>view.pagerPaths.length} onClick={()=>{try{onPager(view,Number(cap),view.pagerPaths!.slice(0,Number(cap)));say('')}catch(e){say(e instanceof Error?e.message:'未采用固定路径。')}}}>设为审阅的固定路径翻页</button></fieldset>}</div>}{pick&&selected!==null&&<><small>列表定位：{view.list} · {view.fields.map(f=>f.selector).join('、')}</small><div className="fw2-owned-field-pick" role="group" aria-label="本条可添加字段">{view.fields.map((f,i)=><label key={i}><input type="checkbox" checked={chosen.includes(i)} onChange={e=>choose(ids=>e.target.checked?[...ids,i].sort((a,b)=>a-b):ids.filter(n=>n!==i))}/>{f.name}</label>)}<button type="button" disabled={!chosen.length} onClick={()=>{try{onPick(view,chosen);say('')}catch(e){say(e instanceof Error?e.message:'未更改原草稿。')}}}>加入当前字段</button>{withDeclaredLinkField(view).fields.length>view.fields.length&&<button type="button" onClick={()=>{try{const expanded=withDeclaredLinkField(view);onPick(expanded,[view.fields.length]);say('')}catch(e){say(e instanceof Error?e.message:'未添加本机声明链接字段。')}}}>加入已声明的链接路径字段</button>}</div></>}{view.detail&&(!detailOpen?<button type="button" className="fw2-quiet" onClick={()=>showDetail(true)}>读取所选详情</button>:<OrdinaryDetailBatchPane view={view} url={url} site={site} host={host} onExport={onExportDetail} owner={detailOwner} onData={onOpenDetailResult} onClose={()=>showDetail(false)}/>)}</>}</section>
})
