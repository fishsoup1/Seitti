import {useCallback,useEffect,useRef,useState} from 'react'
import {canReviewDetailRecovery,confirmDetailRecoveryDraft,readDetailRecoveryReview,sortedSelectedIndices,type DetailRecoveryDraft,type DetailRecoveryReview,type RecoveryContext} from './ordinary-detail-recovery'
type Host=(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>
type Props={id:string;owner:string;runOwner?:string|undefined;state:string;reason:string;fetchUnit?:string|undefined;requestedEngine?:string|undefined;actual?:string|undefined;next:number;pageTotal:number;request?:string|undefined;updated?:number|undefined;host?:Host|undefined;onCreated:(draft:DetailRecoveryDraft)=>void}
type ReviewState={sig:string;value:DetailRecoveryReview}
type Token={n:number}
function errText(e:unknown){const s=e instanceof Error?e.message:String(e);return s||'unknown-error'}

export function OrdinaryDetailRecoveryPane({id,owner,runOwner,state,reason,fetchUnit,requestedEngine,actual,next,pageTotal,request,updated,host,onCreated}:Props){
 const context:RecoveryContext={id,owner,runOwner,state,reason,fetchUnit,requestedEngine,actual,next,pageTotal,request}
 const signature=JSON.stringify([id,owner,runOwner,state,reason,fetchUnit,requestedEngine,actual,next,pageTotal,request,updated,!!host])
 const eligible=!!host&&!!runOwner&&runOwner===owner&&canReviewDetailRecovery({id,sourceTaskId:runOwner,fetchUnit,requestedEngine,actual,state,reason,next,pageTotal,request},owner)
 const [reviewState,setReviewState]=useState<ReviewState|null>(null),[selected,setSelected]=useState<number[]>([]),[approved,setApproved]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[note,setNote]=useState('')
 const alive=useRef(true),seq=useRef(0),active=useRef<Token|null>(null),onCreatedRef=useRef(onCreated)
 onCreatedRef.current=onCreated
 const current=useCallback((t:Token)=>alive.current&&active.current===t,[]
 )
 const reset=useCallback(()=>{seq.current++;active.current=null;setReviewState(null);setSelected([]);setApproved(false);setBusy(false);setError('');setNote('')},[])
 useEffect(()=>{reset()},[signature,host,reset])
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;seq.current++;active.current=null}},[])

 async function inspect(){
  if(!eligible||!host||active.current)return
  reset()
  const token:Token={n:++seq.current};active.current=token;setBusy(true)
  try{
   const raw=await host('ordinary_task_action',{op:'detail-recovery-review',id,spec:{owner}})
   if(!current(token))return
   const value=readDetailRecoveryReview(raw,context)
   if(current(token))setReviewState({sig:signature,value})
  }catch(e){if(current(token))setError('审阅未执行（未改动原批次）：'+errText(e))}
  finally{if(active.current===token){active.current=null;if(alive.current)setBusy(false)}}
 }

 function toggle(rowIndex:number,checked:boolean){
  if(!reviewState||reviewState.sig!==signature||active.current)return
  const nextSelected=checked?[...selected,rowIndex].sort((a,b)=>a-b):selected.filter(v=>v!==rowIndex)
  setSelected(nextSelected);setApproved(false);setError('');setNote('')
 }

 async function create(){
  const review=reviewState&&reviewState.sig===signature?reviewState.value:null
  if(!review||!eligible||!host||active.current||!approved)return
  let sorted:number[]
  try{sorted=sortedSelectedIndices(selected,review)}catch(e){setApproved(false);setError(errText(e));return}
  const token:Token={n:++seq.current};active.current=token;setBusy(true);setError('');setNote('')
  try{
   const raw=await host('ordinary_task_action',{op:'detail-recovery-create',id,spec:{owner,revision:review.reviewRevision,rowIndices:sorted},confirmed:true})
   if(!current(token))return
   const draft=confirmDetailRecoveryDraft(raw,review,sorted)
   if(!current(token))return
   setReviewState(null);setSelected([]);setApproved(false)
   setNote('已建立独立补采草稿，原批次未改动，未自动开始采集。')
   onCreatedRef.current(draft)
  }catch(e){if(current(token)){setApproved(false);setError('未能确认草稿是否已建立；请先查看本任务运行记录。原批次未变，也未请求启动采集。（'+errText(e)+'）')}}
  finally{if(active.current===token){active.current=null;if(alive.current)setBusy(false)}}
 }

 if(!eligible)return null
 const review=reviewState&&reviewState.sig===signature?reviewState.value:null
 const chosen=review?review.items.filter(x=>selected.includes(x.rowIndex)):[]
 return <section aria-label="未入库详情补采" className="fw2-owned-detail-review">
  {!review?<div className="fw2-inline"><button type="button" disabled={busy} aria-busy={busy||undefined} onClick={()=>void inspect()}>审阅未入库项</button>{busy&&<button type="button" onClick={reset}>取消补采审阅</button>}</div>:<>
   <strong>补采审阅：原批次 <code>{review.previousRunId}</code></strong>
   <p>已入库 {review.committedCount} 项 · 可选未入库 {review.items.length} 项（原批次共 {review.totalItems} 项）</p>
   <p>“未入库”不等于执行失败：仅表示该项未写入原批次已落库结果，本面板不判断失败原因，也不会自动重试。原批次及其结果始终保留，不合并、不覆写。</p>
   <p>来源：<code>{review.origin+review.sourcePath}</code> · 发布方 {review.siteId} · 引擎 static-detail</p>
   <p>父行字段：{review.parentFields.map(f=>f.name+' · '+f.selector).join('；')}</p>
   <p>详情字段：{review.detailFields.map(f=>f.name+' · '+f.selector).join('；')}</p>
   <fieldset disabled={busy}><legend>逐项选择要补采的未入库项（无默认勾选）</legend>
    <ol aria-label="可选择的未入库项">{review.items.map(item=><li key={item.rowIndex}><label><input type="checkbox" aria-label={'选择第 '+(item.rowIndex+1)+' 条的未入库详情'} checked={selected.includes(item.rowIndex)} onChange={e=>toggle(item.rowIndex,e.target.checked)}/>第 {item.rowIndex+1} 条 · <code>{review.origin+item.target}</code> · 未入库</label></li>)}</ol>
   </fieldset>
   <p aria-live="polite">实际所选 {chosen.length} 项：{chosen.length?chosen.map(x=>'第 '+(x.rowIndex+1)+' 条（'+x.target+'）').join('；'):'尚未选择'}</p>
   <p>需重新授权，不沿用旧同意：选择变化会清除本次授权。创建后仅生成独立的 0 行草稿，仍需点击既有「确认开始采集」才会运行。</p>
   <label><input type="checkbox" aria-label="确认重新授权补采所选详情" checked={approved} disabled={busy||selected.length===0} onChange={e=>setApproved(e.target.checked)}/>我已重新审阅实际所选路径并确认有权读取（需重新授权）</label>
   <div className="fw2-inline">
    <button type="button" className="fw2-primary" disabled={busy||selected.length===0||!approved} onClick={()=>void create()}>确认建立补采草稿</button>
    {error&&<button type="button" disabled={busy} onClick={()=>void inspect()}>重新审阅未入库项</button>}
    <button type="button" onClick={reset}>取消补采审阅</button>
   </div>
  </>}
  {busy&&review&&<small>正在建立独立补采草稿…</small>}
  {note&&<small role="status">{note}</small>}
  {error&&<p role="alert">{error}</p>}
 </section>
}
