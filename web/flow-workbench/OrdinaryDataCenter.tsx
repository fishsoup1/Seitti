import{useCallback,useEffect,useMemo,useRef,useState}from'react'
import{OrdinaryQualityAuditPanel}from'./OrdinaryQualityAuditPanel'
import{readOrdinaryPage,exportOrdinarySnapshot,type OrdinaryPage,type OrdinaryRun,type OrdinaryDataHost}from'./ordinary-data-reader'
import {OrdinaryBatchDiff} from './OrdinaryBatchDiff'
import {detailStateLabel} from './ordinary-detail-run'
import {ordinaryDetailLineage} from './ordinary-detail-lineage'
import {Button} from '../primitives'
import {
 AUDIT_RETURN_LABEL,
 OrdinaryAuditReturnContext,
 canRestoreSavedReturn,
 normalizeAuditReturnCandidate,
 type AuditReturnCandidate,
 type AuditReturnRequest,
 type SavedAuditReturn,
} from './ordinary-quality-return'
import {
 OrdinaryRowLocateContext,
 ORDINARY_LOCATE_MAX_THROUGH,
 ORDINARY_LOCATE_PAGE_SIZE,
 adjacentPageHistory,
 isLocatableEvidenceRow,
 locatePageOffset,
 sameSnapshotBinding,
 targetRowIndex,
 verifyLocatedPage,
 type OrdinaryRowLocateContextValue,
 type OrdinaryRowLocateRequest,
} from './ordinary-quality-row-location'
const labels:Record<string,string>={completed:'已完成',running:'运行中',paused:'已暂停',stopped:'已停止',failed:'执行失败',blocked:'已阻止',draft:'草稿'}
type RunLabel=Pick<OrdinaryRun,'id'|'name'|'state'|'rows'>
type PendingRowFocus={page:OrdinaryPage;row:number;index:number;locateTicket:number;returnToken:symbol|null}
type LocatedRow={page:OrdinaryPage;row:number}
type LocateFeedback={kind:'ok'|'error';text:string;page:OrdinaryPage;host:OrdinaryDataHost}
const runLabel=(j:RunLabel)=>`${j.name} · ${labels[j.state]||j.state} · ${j.rows} 行 · ${j.id.slice(0,8)}`

function lineageLabel(page:OrdinaryPage){
 const lineage=ordinaryDetailLineage(page)
 if(lineage.kind==='recovery')return <small title={'完整原批次 ID：'+lineage.from}>补采来源：原批次 {lineage.from.slice(0,8)}（原批次保留，不合并）</small>
 if(lineage.kind==='legacy-replay')return <small>原审阅运行 {lineage.from.slice(0,8)}</small>
 if(lineage.kind==='unverified')return <small>来源标记未核实/无法确认补采来源</small>
 return null
}

export function OrdinaryDataCenter({initial,host,onWarehouse}:{initial:string;host?:OrdinaryDataHost;onWarehouse:()=>void}){
 const [id,setId]=useState(initial),[jobs,setJobs]=useState<OrdinaryRun[]>([]),[page,setPage]=useState<OrdinaryPage|null>(null),[prev,setPrev]=useState<number[]>([]),[load,setLoad]=useState(false),[saving,setSaving]=useState(false),[msg,setMsg]=useState(''),[format,setFormat]=useState<'json'|'csv'>('json')
 const [pendingFocus,setPendingFocus]=useState<PendingRowFocus|null>(null),[located,setLocated]=useState<LocatedRow|null>(null),[locateFeedback,setLocateFeedback]=useState<LocateFeedback|null>(null)
 const [savedReturn,setSavedReturn]=useState<SavedAuditReturn|null>(null),[returnRequest,setReturnRequest]=useState<AuditReturnRequest|null>(null)
 const verified=useRef(new Map<string,RunLabel>())
 const ticket=useRef(0),alive=useRef(true),chosen=useRef(initial);chosen.current=id
 const locating=useRef(0)
 const returnEpoch=useRef(0),savedReturnRef=useRef<SavedAuditReturn|null>(null),pendingCandidateRef=useRef<{token:symbol;epoch:number;candidate:AuditReturnCandidate}|null>(null)
 const pageRef=useRef(page);pageRef.current=page
 const hostRef=useRef(host);hostRef.current=host
 const savingRef=useRef(saving);savingRef.current=saving
 const tableWrapRef=useRef<HTMLDivElement>(null)

 const clearLocateState=useCallback(()=>{setLocated(null);setPendingFocus(null);setLocateFeedback(null)},[])
 const invalidateReturn=useCallback(()=>{returnEpoch.current++;pendingCandidateRef.current=null;savedReturnRef.current=null;setSavedReturn(null);setReturnRequest(null)},[])

 async function getPage(j:string,at:number,through:number|null,history:number[]){
  const n=++ticket.current
  setLoad(true);setMsg('');clearLocateState();invalidateReturn()
  try{
   if(!host)throw Error('未连接本机宿主。')
   const p=await readOrdinaryPage(host,j,at,25,through,page?.id===j?page:undefined)
   if(alive.current&&n===ticket.current&&chosen.current===j){verified.current.set(j,{id:j,name:p.name,state:p.state,rows:p.total});setPage(p);setPrev(history)}
  }catch(e){if(alive.current&&n===ticket.current)setMsg(String(e instanceof Error?e.message:e))}
  finally{if(alive.current&&n===ticket.current)setLoad(false)}
 }

 useEffect(()=>{alive.current=true;verified.current.clear();let active=true;if(host){void host('ordinary_task_action',{op:'list'}).then(v=>{if(active)setJobs((v as {jobs:OrdinaryRun[]}).jobs)}).catch(()=>{if(active)setMsg('未能读取本机任务列表。')})}return()=>{active=false;alive.current=false;ticket.current++}},[host])
 useEffect(()=>{locating.current=0;setPage(null);setPrev([]);setMsg('');clearLocateState();invalidateReturn();if(id)void getPage(id,0,null,[]);else setLoad(false)},[id,host])
 useEffect(()=>()=>{returnEpoch.current++;pendingCandidateRef.current=null;savedReturnRef.current=null},[])

 const locateEvidenceRow=useCallback(async(request:OrdinaryRowLocateRequest,candidateInput?:AuditReturnCandidate):Promise<void>=>{
  invalidateReturn()
  const epoch=returnEpoch.current
  const currentHost=hostRef.current,parentPage=pageRef.current
  if(!alive.current||!currentHost||!parentPage||savingRef.current)return
  if(request.through<1||request.through>ORDINARY_LOCATE_MAX_THROUGH||!isLocatableEvidenceRow(request.row,request.through,request.through))return
  if(chosen.current!==request.id||!sameSnapshotBinding(parentPage,request))return
  if(locating.current!==0)return
  const offset=locatePageOffset(request.row)
  if(offset===null)return
  const normalizedCandidate=normalizeAuditReturnCandidate(candidateInput??null,{id:request.id,owner:request.owner,through:request.through,columns:request.columns},request.row)
  const returnToken=normalizedCandidate?Symbol('oq-return'):null
  if(normalizedCandidate&&returnToken)pendingCandidateRef.current={token:returnToken,epoch,candidate:normalizedCandidate}
  const n=++ticket.current
  locating.current=n
  setMsg('');clearLocateState()
  if(parentPage.offset===offset){
   const index=targetRowIndex(parentPage,request.row,offset)
   if(index!==null){locating.current=0;setPendingFocus({page:parentPage,row:request.row,index,locateTicket:n,returnToken});return}
  }
  setLoad(true)
  const stillCurrent=()=>alive.current&&n===ticket.current&&chosen.current===request.id&&hostRef.current===currentHost&&pageRef.current===parentPage&&sameSnapshotBinding(pageRef.current,request)
  const fail=(reason:string)=>{if(!stillCurrent())return;if(pendingCandidateRef.current?.token===returnToken)pendingCandidateRef.current=null;setLocated(null);setLocateFeedback({kind:'error',text:`定位第 ${request.row} 行失败：${reason}，已保留当前页。`,page:parentPage,host:currentHost})}
  try{
   const p=await readOrdinaryPage(currentHost,request.id,offset,ORDINARY_LOCATE_PAGE_SIZE,request.through,{sourceTaskId:request.owner,columns:[...request.columns]})
   if(!stillCurrent())return
   const checked=verifyLocatedPage(p,request,offset,request.row)
   if(!checked.ok){fail(checked.reason);return}
   verified.current.set(request.id,{id:request.id,name:p.name,state:p.state,rows:p.total})
   setPage(p);setPrev(adjacentPageHistory(offset));setPendingFocus({page:p,row:request.row,index:checked.index,locateTicket:n,returnToken})
  }catch(cause){
   if(!stillCurrent())return
   fail(String(cause instanceof Error?cause.message:cause).trim()||'读取失败')
  }finally{
   if(locating.current===n)locating.current=0
   if(alive.current&&n===ticket.current)setLoad(false)
  }
 },[clearLocateState,invalidateReturn])

 useEffect(()=>{
  if(!pendingFocus)return
  if(!host||page!==pendingFocus.page||hostRef.current!==host)return
  const index=targetRowIndex(page,pendingFocus.row,page.offset)
  const tbody=tableWrapRef.current?.querySelector('tbody')
  const rowEl=index!==null?tbody?.rows.item(index)??null:null
  if(index!==pendingFocus.index||!rowEl||rowEl.getAttribute('data-row-number')!==String(pendingFocus.row)||!rowEl.isConnected){
   invalidateReturn()
   setPendingFocus(null);setLocated(null)
   setLocateFeedback({kind:'error',text:`定位第 ${pendingFocus.row} 行失败：未能在当前表格确认目标行，已保留当前页。`,page,host})
   return
  }
  setPendingFocus(null);setLocated({page,row:pendingFocus.row})
  setLocateFeedback({kind:'ok',text:`已定位第 ${pendingFocus.row} 行`,page,host})
  const pendingCandidate=pendingCandidateRef.current
  pendingCandidateRef.current=null
  if(pendingCandidate&&pendingCandidate.token===pendingFocus.returnToken&&pendingCandidate.epoch===returnEpoch.current&&pendingFocus.locateTicket===ticket.current&&page.id===id&&sameSnapshotBinding(page,pendingCandidate.candidate.binding)){
   const normalized=pendingCandidate.candidate
   const record:SavedAuditReturn=Object.freeze({token:pendingCandidate.token,host,binding:normalized.binding,report:normalized.report,config:normalized.config})
   if(canRestoreSavedReturn(record,host,page,id)){savedReturnRef.current=record;setSavedReturn(record)}
  }
  rowEl.focus()
  if(typeof rowEl.scrollIntoView==='function')rowEl.scrollIntoView({block:'nearest'})
 },[pendingFocus,page,host,id,invalidateReturn])

 const locateContext=useMemo<OrdinaryRowLocateContextValue|null>(()=>{
  if(!host||!page||page.id!==id||!page.sourceTaskId)return null
  const owner=page.sourceTaskId
  const binding=Object.freeze({id:page.id,owner,through:page.through,columns:Object.freeze([...page.columns])})
  return{host,binding,locate:(request,candidate)=>{void locateEvidenceRow(request,candidate)}}
 },[host,page,id,locateEvidenceRow])

 const visibleSavedReturn=savedReturn&&!load&&!saving&&canRestoreSavedReturn(savedReturn,host,page,id)?savedReturn:null
 function openSavedReturn(){
  const record=savedReturnRef.current
  if(!record||!canRestoreSavedReturn(record,hostRef.current,pageRef.current,chosen.current)){invalidateReturn();return}
  savedReturnRef.current=null;pendingCandidateRef.current=null;returnEpoch.current++
  setSavedReturn(null)
  setReturnRequest({token:record.token,record})
 }
 const consumeReturnRequest=useCallback((token:symbol)=>{setReturnRequest(current=>current&&current.token===token?null:current)},[])
 const returnContextValue=useMemo(()=>({request:returnRequest,consumeRequest:consumeReturnRequest,invalidate:invalidateReturn}),[returnRequest,consumeReturnRequest,invalidateReturn])

 const visibleLocateFeedback=locateFeedback&&locateFeedback.page===page&&locateFeedback.host===host&&locateFeedback.page.id===id?locateFeedback:null

 function choose(v:string){if(saving)return;chosen.current=v;ticket.current++;locating.current=0;clearLocateState();invalidateReturn();setId(v)}
 async function save(){if(!page||!host||saving)return;const j=page.id;invalidateReturn();setSaving(true);setMsg('');try{const receipt=await exportOrdinarySnapshot(host,page,format,()=>alive.current&&chosen.current===j);if(alive.current)setMsg(receipt?'已写出 '+page.through+' 条：'+receipt.savedPath:'已取消，没有写出文件。')}catch(e){if(alive.current)setMsg(String(e instanceof Error?e.message:e))}finally{if(alive.current)setSaving(false)}}

 return <OrdinaryRowLocateContext.Provider value={locateContext}><OrdinaryAuditReturnContext.Provider value={returnContextValue}><section className="fw2-subview fw2-mon fw2-dc" aria-label="SQLite数据中心"><header className="fw2-md-head fw2-dc-head"><div className="fw2-md-head-text"><h2 className="fw2-md-title">数据中心</h2><p className="fw2-md-sub">本机只读任务 · 仅显示已提交的结果，不启动或恢复采集。</p></div><div className="fw2-md-head-ctl"><button type="button" className="fw2-mon-btn" disabled={saving} onClick={onWarehouse}>切回常规数据仓库</button></div></header>
 <div className="fw2-form-row"><label>选择本机运行 <select value={id} onChange={e=>choose(e.target.value)} disabled={saving}><option value="">请选择</option>{(id&&!jobs.some(x=>x.id===id))&&<option value={id}>{verified.current.has(id)?runLabel(verified.current.get(id)!):'当前运行 · '+id.slice(0,8)}</option>}{jobs.map(j=><option key={j.id} value={j.id}>{runLabel(verified.current.get(j.id)??j)}</option>)}</select></label></div>
 {page&&<section aria-label="本机完整结果"><h3>{page.name}</h3><p>{labels[page.state]||page.state} · 完成 {page.pagesDone}/{page.pageTotal} {page.fetchUnit==='detail'?'条详情':page.fetchUnit==='batch'?'批':'页'} · 本次查看固定为 {page.through} 条{page.total>page.through?'，另有新入库结果，刷新可见':''}</p>{page.detailItems&&<details><summary>所选父行及详情执行状态</summary>{lineageLabel(page)}<ol aria-label="已保存的详情执行进度">{page.detailItems.map(x=><li key={x.rowIndex}>第 {x.rowIndex+1} 条 · <code>{x.target}</code> · {detailStateLabel[x.state]}</li>)}</ol>{page.state!=='completed'&&page.reason&&<small>未完成的详情不作为结果行导出。原因：{page.reason}</small>}</details>}<div className="fw2-dc-table-wrap" ref={tableWrapRef}><table className="fw2-dc-table"><thead><tr>{page.columns.map(k=><th key={k}>{k}</th>)}</tr></thead><tbody>{page.rows.map((r,i)=><tr key={page.offset+i} tabIndex={-1} data-row-number={page.offset+i+1} data-selected={located&&located.page===page&&located.row===page.offset+i+1?'true':undefined}>{page.columns.map(k=><td key={k}>{r[k]}</td>)}</tr>)}</tbody></table></div>{!page.through&&<p>暂无已落库记录。</p>}
 {visibleLocateFeedback&&<p role={visibleLocateFeedback.kind==='error'?'alert':'status'}>{visibleLocateFeedback.text}</p>}
 {visibleSavedReturn&&<div className="fw2-inline"><Button variant="secondary" size="sm" onClick={openSavedReturn}>{AUDIT_RETURN_LABEL}</Button></div>}
 <div className="fw2-inline"><button type="button" disabled={load||saving||!prev.length} onClick={()=>void getPage(id,prev.at(-1)!,page.through,prev.slice(0,-1))}>上一页结果</button><span>{page.through?(page.offset+1)+'–'+page.next:'0'} / {page.through}</span><button type="button" disabled={load||saving||page.next>=page.through} onClick={()=>void getPage(id,page.next,page.through,[...prev,page.offset])}>下一页结果</button><button type="button" disabled={load||saving} onClick={()=>void getPage(id,0,null,[])}>刷新已入库范围</button></div><div className="fw2-inline"><label>文件格式 <select value={format} onChange={e=>setFormat(e.target.value as 'csv'|'json')} disabled={saving}><option value="json">JSON</option><option value="csv">CSV</option></select></label><button type="button" className="fw2-primary" disabled={load||saving||!page.through} onClick={()=>void save()}>{saving?'正在准备文件':'导出这 '+page.through+' 条'}</button><OrdinaryQualityAuditPanel now={page} selectedId={id} host={host} busy={load||saving}/></div></section>}
 {page&&page.id===id&&host&&<OrdinaryBatchDiff key={JSON.stringify([page.id,page.sourceTaskId,page.through,page.columns])} now={page} host={host}/>}
 {load&&!page&&<p>正在读取本机结果…</p>}{msg&&<p role="status">{msg}</p>}
 </section></OrdinaryAuditReturnContext.Provider></OrdinaryRowLocateContext.Provider>
}
