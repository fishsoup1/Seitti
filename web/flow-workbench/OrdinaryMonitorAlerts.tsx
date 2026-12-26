import {useEffect,useId,useRef,useState} from 'react'
import {ALERT_RUN_MISMATCH_TEXT,ALERT_RUN_SNAPSHOT_TEXT,ordinaryAlertRunAutoExportText,ordinaryAlertRunReasonText,ordinaryAlertRunStateText,ordinaryAlertRunSubmittedText,readOrdinaryAlertRunExplanation,type OrdinaryAlertRunExplanation} from './ordinary-alert-run-explanation'

type Host=(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>
const labels={run_failed:'任务执行失败',run_blocked:'发布方要求停止',run_empty:'完成但零条结果'} as const
type Kind=keyof typeof labels
type Row={id:number;kind:Kind;units:number;at:string;read:boolean;job:string}
type Page={head:number;unread:number;more:boolean;rows:Row[]}
type Batch={head:number;unread:number;epoch:number;host:Host;before:number|null}
type KindFilter='all'|Kind
const kindFilters:[KindFilter,string][]=[['all','全部类型'],['run_failed','失败'],['run_blocked','阻止'],['run_empty','零结果']]
const object=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v)
const number=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0
function utc(v:unknown):v is string{
 if(typeof v!=='string'||v.length!==19||!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(v))return false
 const d=new Date(v.replace(' ','T')+'Z');return Number.isFinite(d.getTime())&&d.toISOString().slice(0,19).replace('T',' ')===v
}
export function readOrdinaryAlerts(v:unknown,before:number|null=null):Page|null{
 if(!object(v)||!number(v.head)||!number(v.unread)||v.unread>v.head||typeof v.more!=='boolean'||!Array.isArray(v.rows)||v.rows.length>30||v.more&&v.rows.length!==30)return null
 const rows:Row[]=[],jobs=new Set<string>();let prior=before??Infinity
 for(const row of v.rows){
  if(!object(row)||!number(row.id)||row.id===0||row.id>v.head||row.id>=prior||typeof row.kind!=='string'||!Object.prototype.hasOwnProperty.call(labels,row.kind)||!number(row.units)||row.kind==='run_empty'&&row.units!==0||!utc(row.at)||typeof row.read!=='boolean'||typeof row.job!=='string'||/^[0-9a-f]{32}$/.exec(row.job)?.[0]!==row.job||jobs.has(row.job))return null
  prior=row.id;jobs.add(row.job);rows.push({id:row.id,kind:row.kind as Kind,units:row.units,at:row.at,read:row.read,job:row.job})
 }
 if(!v.head&&(rows.length||v.more||v.unread)||before===null&&v.head>0&&rows[0]?.id!==v.head||rows.filter(r=>!r.read).length>v.unread)return null
 return{head:v.head,unread:v.unread,more:v.more,rows}
}
export function readOrdinaryMarkReceipt(v:unknown,limit:number):number|null{
 if(!Number.isSafeInteger(limit)||limit<0||!object(v)||!Object.prototype.hasOwnProperty.call(v,'ok')||!Object.prototype.hasOwnProperty.call(v,'changed'))return null
 if(Object.keys(v).some(k=>k!=='ok'&&k!=='changed')||v.ok!==true||!number(v.changed)||v.changed>limit)return null
 return v.changed
}
type ExplainTarget={key:string;id:number;job:string;kind:Kind;units:number;at:string}
type RunInfo={target:ExplainTarget;phase:'loading'}|{target:ExplainTarget;phase:'ready';data:OrdinaryAlertRunExplanation}|{target:ExplainTarget;phase:'unavailable'}
const explainTarget=(row:Row):ExplainTarget=>({key:`${row.id}:${row.job}:${row.kind}:${row.units}:${row.at}`,id:row.id,job:row.job,kind:row.kind,units:row.units,at:row.at})
const sameTarget=(target:ExplainTarget,row:Row)=>target.key===`${row.id}:${row.job}:${row.kind}:${row.units}:${row.at}`

export function OrdinaryMonitorAlerts({invokeHost,refresh=0,onOpenResult}:{invokeHost?:Host;refresh?:number;onOpenResult?:(id:string)=>void}){
 const [cursor,setCursor]=useState<(number|null)[]>([null]),[page,setPage]=useState<Page|null>(null),[problem,say]=useState(''),[opened,expand]=useState(false),[changing,setChanging]=useState(false),[batchBusy,setBatchBusy]=useState(false),[retrying,setRetrying]=useState(false),[markingRow,setMarkingRow]=useState<number|null>(null),[confirming,setConfirming]=useState<Batch|null>(null),[unreadOnly,setUnreadOnly]=useState(false),[autoRefresh,setAutoRefresh]=useState(true),[kindFilter,setKindFilter]=useState<KindFilter>('all'),[oldestFirst,setOldestFirst]=useState(false),[runInfo,setRunInfo]=useState<RunInfo|null>(null)
 const confirmNoteId=useId(),headingId=useId(),runDetailId=useId()
 const autoRefreshRef=useRef(true);autoRefreshRef.current=autoRefresh
 const epoch=useRef(0),ticket=useRef(0),alive=useRef(false),inFlight=useRef(false),active=useRef(false),retryBusy=useRef(false),host=useRef(invokeHost),skipRefresh=useRef(false)
 const explainSeq=useRef(0),explainInFlight=useRef<string|null>(null),explainTargetRef=useRef<ExplainTarget|null>(null),reasonButtons=useRef(new Map<string,HTMLButtonElement>())
 host.current=invokeHost
 const before=cursor[cursor.length-1]??null
 const pageRef=useRef<Page|null>(page);pageRef.current=page
 const openedRef=useRef(opened);openedRef.current=opened
 const beforeRef=useRef(before);beforeRef.current=before
 function clearRun(){
  explainSeq.current++;explainInFlight.current=null;explainTargetRef.current=null;setRunInfo(null)
 }
 function closeRun(focus:boolean){
  const key=explainTargetRef.current?.key
  clearRun()
  if(focus&&key)window.setTimeout(()=>{const el=reasonButtons.current.get(key);if(el&&el.isConnected)el.focus()},0)
 }
 async function explain(row:Row){
  if(!invokeHost)return
  const target=explainTarget(row)
  if(explainInFlight.current===target.key)return
  const token=++explainSeq.current
  const generation=epoch.current,hostAtStart=invokeHost,beforeAtStart=before
  explainInFlight.current=target.key;explainTargetRef.current=target;setRunInfo({target,phase:'loading'})
  const current=()=>alive.current&&token===explainSeq.current&&host.current===hostAtStart&&epoch.current===generation&&beforeRef.current===beforeAtStart&&explainTargetRef.current?.key===target.key&&openedRef.current&&!!pageRef.current?.rows.some(r=>sameTarget(target,r))
  try{
   const raw=await hostAtStart('ordinary_task_action',{op:'status',id:target.job})
   if(!current())return
   const data=readOrdinaryAlertRunExplanation(raw,{job:target.job,kind:target.kind,units:target.units})
   setRunInfo(data?{target,phase:'ready',data}:{target,phase:'unavailable'})
  }catch{
   if(current())setRunInfo({target,phase:'unavailable'})
  }finally{
   if(token===explainSeq.current)explainInFlight.current=null
  }
 }
 async function pull(force=false){
  if(!invokeHost||!force&&inFlight.current)return
  if(force)ticket.current++
  inFlight.current=true;const n=++ticket.current
  try{const raw=await invokeHost('ordinary_task_action',{op:'alert-list',spec:{before}});const data=readOrdinaryAlerts(raw,before);if(!data)throw Error('invalid-alert-receipt');if(alive.current&&ticket.current===n){const activeTarget=explainTargetRef.current;if(activeTarget&&!data.rows.some(r=>sameTarget(activeTarget,r))){explainSeq.current++;explainInFlight.current=null;explainTargetRef.current=null;setRunInfo(null)}setPage(data);say('');if(data.unread===0){setConfirming(null);setUnreadOnly(false)}}}
  catch{if(alive.current&&ticket.current===n){explainSeq.current++;explainInFlight.current=null;explainTargetRef.current=null;setRunInfo(null);setPage(null);setConfirming(null);say('本地预警记录暂不可用')}}
  finally{if(ticket.current===n)inFlight.current=false}
 }
 useEffect(()=>{
  alive.current=true;epoch.current++;ticket.current++;inFlight.current=false;retryBusy.current=false;skipRefresh.current=true;explainSeq.current++;explainInFlight.current=null;explainTargetRef.current=null;setRunInfo(null);setChanging(false);setBatchBusy(false);setRetrying(false);setMarkingRow(null);setAutoRefresh(true);setConfirming(null);setPage(null);say('');let timer:number|undefined
  const read=()=>{if(autoRefreshRef.current&&!active.current&&document.visibilityState!=='hidden')void pull()}
  if(invokeHost){void pull();timer=window.setInterval(read,30000)}
  else say('本地预警记录暂不可用')
  const visible=()=>{if(document.visibilityState!=='hidden')read()}
  document.addEventListener('visibilitychange',visible)
  return()=>{alive.current=false;epoch.current++;ticket.current++;inFlight.current=false;retryBusy.current=false;active.current=false;explainSeq.current++;explainInFlight.current=null;explainTargetRef.current=null;if(timer!==undefined)window.clearInterval(timer);document.removeEventListener('visibilitychange',visible)}
 },[invokeHost,before])
 useEffect(()=>{if(skipRefresh.current){skipRefresh.current=false;return}void pull(true)},[refresh,invokeHost,before])
 useEffect(()=>{setUnreadOnly(false);setKindFilter('all');setOldestFirst(false)},[invokeHost])
 async function retry(){
  if(!invokeHost||changing||retryBusy.current)return
  const generation=epoch.current,hostAtStart=invokeHost,beforeAtStart=before
  retryBusy.current=true;setRetrying(true)
  try{await pull(true)}
  finally{if(epoch.current===generation&&host.current===hostAtStart&&before===beforeAtStart){retryBusy.current=false;if(alive.current)setRetrying(false)}}
 }
 async function mark(row:Row){
  if(!invokeHost||active.current||row.read)return
  const generation=epoch.current,hostAtStart=invokeHost,beforeAtStart=before
  setConfirming(null);active.current=true;setChanging(true);setMarkingRow(row.id);ticket.current++;inFlight.current=false
  try{
   const result=await invokeHost('ordinary_task_action',{op:'alert-mark',spec:{mode:'one',id:row.id}})
   if(readOrdinaryMarkReceipt(result,1)===null)throw Error('invalid-mark-receipt')
   if(alive.current&&epoch.current===generation&&host.current===hostAtStart&&before===beforeAtStart){await pull(true)}
  }catch{if(alive.current&&epoch.current===generation&&host.current===hostAtStart&&before===beforeAtStart)say('未确认标记已读，请刷新核对。')}
  finally{if(epoch.current===generation&&host.current===hostAtStart){active.current=false;if(alive.current){setChanging(false);setMarkingRow(null)}}}
 }
 function startBatch(){
  if(!invokeHost||!page||!opened||active.current||changing||page.head<=0||page.unread<=0)return
  setConfirming({head:page.head,unread:page.unread,epoch:epoch.current,host:invokeHost,before})
 }
 async function confirmBatch(){
  const batch=confirming
  if(!batch||!invokeHost||active.current||changing)return
  if(!alive.current||epoch.current!==batch.epoch||host.current!==batch.host||invokeHost!==batch.host||before!==batch.before||!opened||batch.head<=0||batch.unread<=0)return
  const generation=batch.epoch,hostAtStart=batch.host,beforeAtStart=batch.before
  setConfirming(null);active.current=true;setChanging(true);setBatchBusy(true);ticket.current++;inFlight.current=false
  try{
   const result=await invokeHost('ordinary_task_action',{op:'alert-mark',spec:{mode:'through',id:batch.head}})
   if(readOrdinaryMarkReceipt(result,batch.unread)===null)throw Error('invalid-mark-receipt')
   if(alive.current&&epoch.current===generation&&host.current===hostAtStart&&before===beforeAtStart){await pull(true)}
  }catch{if(alive.current&&epoch.current===generation&&host.current===hostAtStart&&before===beforeAtStart)say('未确认批量已读，请刷新核对。')}
  finally{if(epoch.current===generation&&host.current===hostAtStart){active.current=false;if(alive.current){setChanging(false);setBatchBusy(false)}}}
 }
 const toggle=()=>{if(opened){setConfirming(null);clearRun()}say('');expand(!opened)}
 const view=(fn:()=>void)=>{setConfirming(null);say('');clearRun();fn()}
 const turnPage=(fn:(p:(number|null)[])=>(number|null)[])=>{setConfirming(null);say('');clearRun();setCursor(fn)}
 const pageUnread=page?page.rows.filter(r=>!r.read).length:0
 const kindCounts:Record<Kind,number>={run_failed:0,run_blocked:0,run_empty:0}
 if(page)for(const r of page.rows)kindCounts[r.kind]++
 const visibleRows=(()=>{if(!page)return [];const base=unreadOnly?page.rows.filter(r=>!r.read):page.rows;const filtered=kindFilter==='all'?base:base.filter(r=>r.kind===kindFilter);return oldestFirst?[...filtered].reverse():filtered})()
 const activeRun=runInfo&&opened&&page&&visibleRows.some(r=>sameTarget(runInfo.target,r))?runInfo:null
 useEffect(()=>{if(runInfo&&!activeRun){explainSeq.current++;explainInFlight.current=null;explainTargetRef.current=null;setRunInfo(null)}},[runInfo,activeRun])
 return <section className="otm-local-alerts" aria-label="本地普通采集预警" aria-labelledby={headingId} aria-busy={changing||retrying} onKeyDown={e=>{if(e.key!=='Escape')return;if(confirming&&!changing){setConfirming(null);e.stopPropagation();return}if(activeRun){closeRun(true);e.stopPropagation()}}}>
  <div className="otm-section-head"><h4 id={headingId} className="otm-subtitle">本地预警记录</h4>{page&&<span aria-live="polite" className="otm-subnote">{page.unread} 条未读</span>}{page&&invokeHost&&<button type="button" aria-label="刷新本地预警记录" title="刷新本地预警记录" className="otm-alert-action" disabled={changing||retrying} onClick={()=>void retry()}>{retrying?'正在刷新…':'刷新'}</button>}{page&&page.head>0&&<button type="button" title={opened?'收起预警记录':'查看预警记录'} className="otm-alert-action" aria-expanded={opened} onClick={toggle}>{opened?'收起记录':'查看记录'}</button>}</div>
  {problem?<div className="otm-section-head"><p role="status" className="otm-subnote">{problem}</p>{invokeHost&&<button type="button" className="otm-alert-action" disabled={changing||retrying} onClick={()=>void retry()}>{retrying?'正在重试…':'重试'}</button>}</div>:!page?<p className="otm-subnote">正在读取预警记录</p>:!page.head?<p className="otm-subnote">暂无已生成的普通采集预警</p>:!opened?<p className="otm-subnote">仅展示任务中已启用且实际触发的本机事件。</p>:null}
  {opened&&page&&<>
    <div className="otm-section-head" role="group" aria-label="筛选与排序本地预警记录">
     <span className="otm-subnote">当前显示：{unreadOnly?'仅未读':'全部记录'}{kindFilter!=='all'?` · ${labels[kindFilter]}`:''}{oldestFirst?' · 最早在前':''}（本页 {pageUnread} 条未读 / 共 {page.unread} 条未读） · 本页：失败 {kindCounts.run_failed} / 阻止 {kindCounts.run_blocked} / 零结果 {kindCounts.run_empty} · 显示 {visibleRows.length} / {page.rows.length} 条</span>
     <button type="button" className="otm-alert-action" aria-pressed={unreadOnly} disabled={changing||retrying} onClick={()=>view(()=>setUnreadOnly(v=>!v))}>{unreadOnly?'查看全部':'仅看未读'}</button>
     <button type="button" title={autoRefresh?'暂停定时读取本地预警记录':'恢复定时读取本地预警记录'} className="otm-alert-action" aria-pressed={!autoRefresh} disabled={changing||retrying} onClick={()=>setAutoRefresh(v=>!v)}>{autoRefresh?'暂停自动刷新':'恢复自动刷新'}</button>
     <button type="button" title="切换当前页的显示顺序" className="otm-alert-action" aria-pressed={oldestFirst} disabled={changing||retrying} onClick={()=>view(()=>setOldestFirst(v=>!v))}>{oldestFirst?'最新在前':'最早在前'}</button>
     {(unreadOnly||kindFilter!=='all'||oldestFirst)&&<button type="button" title="清除筛选、恢复默认排序并取消待确认操作" className="otm-alert-action" disabled={changing||retrying} onClick={()=>view(()=>{setUnreadOnly(false);setKindFilter('all');setOldestFirst(false)})}>清除筛选</button>}
    </div>
    <div className="otm-section-head" role="group" aria-label="按预警类型筛选">
     {kindFilters.map(([value,text])=><button key={value} type="button" title={`按“${text}”筛选本页记录`} className="otm-alert-action" aria-pressed={kindFilter===value} disabled={changing||retrying} onClick={()=>view(()=>setKindFilter(value))}>{text}</button>)}
    </div>
   {page.unread>0&&<div className="otm-section-head">
    {confirming?<>
     <span id={confirmNoteId} aria-live="polite" className="otm-subnote">将本次选择时的全部 {confirming.unread} 条未读记录标为已读（含其他页），之后新到的记录仍保持未读。</span>
     <button type="button" title="确认将已冻结范围内的全部未读记录标为已读" className="otm-alert-action" aria-describedby={confirmNoteId} autoFocus disabled={changing} onClick={()=>void confirmBatch()}>确认标为已读</button>
     <button type="button" title="取消本次批量标记已读" className="otm-alert-action" disabled={changing} onClick={()=>setConfirming(null)}>取消</button>
    </>:<>
     <button type="button" title="将本次选择时的全部未读记录标为已读" className="otm-alert-action" disabled={changing} onClick={startBatch}>全部标为已读</button>
     {batchBusy&&<span className="otm-subnote">正在标记全部未读…</span>}
    </>}
   </div>}
   {visibleRows.length?<ul className="otm-alert-list" aria-label="本地预警记录列表">{visibleRows.map(r=>{const target=explainTarget(r),detail=activeRun&&sameTarget(activeRun.target,r)?activeRun:null;return <li key={r.id}>
    <div className="otm-alert-row" title={`任务编号 ${r.job}`}><span className="otm-reason-name">{labels[r.kind]}{r.read?<small> · 已读</small>:<small> · 未读</small>}</span><time title={new Date(r.at.replace(' ','T')+'Z').toLocaleString()} dateTime={r.at.replace(' ','T')+'Z'}>{r.at} UTC</time><span>{r.units} 行已入库</span>{onOpenResult&&<button className="otm-alert-action" title="查看该预警对应的任务结果" type="button" onClick={()=>onOpenResult(r.job)}>查看本次结果</button>}{!r.read&&<button className="otm-alert-action" type="button" disabled={changing||!!confirming} onClick={()=>void mark(r)}>{changing&&markingRow===r.id?'正在标记…':'标为已读'}</button>}</div>
    {invokeHost&&<div className="otm-section-head">
     <button type="button" className="otm-alert-action" ref={el=>{if(el)reasonButtons.current.set(target.key,el);else reasonButtons.current.delete(target.key)}} title="只读查看这条预警对应的当前本机运行记录" aria-expanded={!!detail} aria-controls={detail?runDetailId:undefined} disabled={changing||retrying||detail?.phase==='loading'} onClick={()=>void explain(r)}>查看原因</button>
     {detail&&<span className="otm-subnote">只读查询当前本机记录，不会重试或发起采集。</span>}
    </div>}
    {detail&&<div id={runDetailId} role="region" aria-label="当前本机运行记录" className="otm-subnote">
     <p>预警历史事件：{labels[target.kind]} · 当时已入库 {target.units} 行 · {target.at} UTC</p>
     {detail.phase==='loading'?<p>正在读取当前本机运行记录…</p>:detail.phase==='unavailable'?<p>{ALERT_RUN_MISMATCH_TEXT}</p>:<>
      <p>当前本机运行记录（与预警一致）</p>
      <p>当前本机状态：{ordinaryAlertRunStateText(detail.data)} · 原因类别：{ordinaryAlertRunReasonText(detail.data)}</p>
      <p>{ordinaryAlertRunSubmittedText(detail.data)}</p>
      <p>已入库 {detail.data.rows} 行</p>
      {detail.data.state==='completed'&&<p>仅确认本次采集已完成且入库 0 行；不能判断是页面无内容、字段未命中还是被过滤。</p>}
      <p>{ordinaryAlertRunAutoExportText(detail.data)}</p>
      <p>采集入库不代表结果文件已写入，也不代表外部交付成功。</p>
     </>}
     <p>{ALERT_RUN_SNAPSHOT_TEXT}</p>
     <button type="button" className="otm-alert-action" title="关闭原因详情并返回查看原因按钮" onClick={()=>closeRun(true)}>关闭</button>
    </div>}
   </li>})}</ul>:<p aria-live="polite" className="otm-subnote">{unreadOnly&&pageUnread===0?(page.more?'本页没有未读记录，可查看较旧记录':'本页没有未读记录'):kindFilter!=='all'?`本页没有“${labels[kindFilter]}”记录${page.more?'，可查看较旧记录':''}`:unreadOnly?'当前筛选下没有记录':'暂无记录'}</p>}
   {(cursor.length>1||page.more)&&<div className="otm-section-head"><span aria-live="polite" className="otm-subnote">第 {cursor.length} 页</span><button type="button" title="返回较新的一页记录" className="otm-alert-action" disabled={changing||retrying||cursor.length<=1} onClick={()=>turnPage(p=>p.slice(0,-1))}>较新记录</button><button type="button" title="查看较旧的一页记录" className="otm-alert-action" disabled={changing||retrying||!page.more||!page.rows.length} onClick={()=>turnPage(p=>[...p,page.rows[page.rows.length-1]!.id])}>较旧记录</button></div>}
  </>}
 </section>
}