import {useLayoutEffect,useMemo,useRef,useState} from 'react'
import {detailOutput,publicDetailError} from './ordinary-detail'
import {OrdinaryDetailRunPane} from './OrdinaryDetailRunPane'
import type {DetailTaskOwner} from './ordinary-detail-run'
import {runSelectedDetails,type BatchOutcome,type BatchRecord} from './ordinary-detail-batch'
import {buildDetailPlan,detailBatchResult,detailSelectors,type DetailChoice,type DetailPlan} from './ordinary-declared-details'
import type {GrantedView} from './ordinary-view-fields'
type Host=(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>
const labels={done:'已读取全部所选详情',stopped:'已停止后续读取',failed:'遇到失败，未继续访问后续详情',stale:'当前来源已变化'}
export function OrdinaryDetailBatchPane({view,url,site,host,onExport,onClose,owner,onData}:{view:GrantedView;url:string;site:string;host:Host;onExport?:(rows:Record<string,string>[],columns:string[])=>void;onClose:()=>void;owner?:DetailTaskOwner;onData?:(id:string)=>void}){
 const [selected,select]=useState<number[]>([]),[choices,choose]=useState<DetailChoice[]>([]),[stage,review]=useState<DetailPlan|null>(null),[consent,allow]=useState(false),[records,setRecords]=useState<BatchRecord[]>([]),[outcome,settle]=useState<BatchOutcome['kind']|null>(null),[busy,wait]=useState(false),[stopping,setStopping]=useState(false),[error,say]=useState(''),[formal,setFormal]=useState(false)
 const seq=useRef(0),locked=useRef(false),stop=useRef(false)
 function clear(){review(null);allow(false);settle(null);setRecords([]);setFormal(false);say('')}
 useLayoutEffect(()=>{seq.current++;stop.current=true;locked.current=false;wait(false);setStopping(false);select([]);choose([]);clear();return()=>{seq.current++;stop.current=true;locked.current=false}},[view,url,site])
 const permitted=useMemo(()=>detailSelectors(view,selected),[view,selected])
 const result=useMemo(()=>{if(!stage||!records.length)return null;try{return detailBatchResult(view,stage,records)}catch{return null}},[view,stage,records])
 if(!view.detail)return null
 if(formal&&owner&&stage)return <OrdinaryDetailRunPane view={view} url={url} site={site} plan={stage} owner={owner} host={host} onData={onData} onBack={()=>{clear();onClose()}}/>
 function toggle(i:number,checked:boolean){
  if(locked.current)return;clear();choose([])
  select(v=>checked?(v.length<8?[...v,i]:v):v.filter(x=>x!==i))
 }
 function field(s:string,on:boolean){if(locked.current)return;clear();choose(v=>on?[...v,{selector:s,name:s==='title'?'页面标题':s.replace('#','.')}]:v.filter(x=>x.selector!==s))}
 function prepare(){
  if(locked.current)return
  clear();try{review(buildDetailPlan(view,url,site,selected,choices))}catch(e){say(e instanceof Error?e.message:'所选详情未通过审阅。')}
 }
 async function start(){
  if(locked.current||!stage||!consent)return
  const plan=stage,generation=++seq.current,current=()=>seq.current===generation
  locked.current=true;stop.current=false;setStopping(false);wait(true);settle(null);setRecords([]);say('')
  try{
   const result=await runSelectedDetails(plan.items,async item=>{
    let raw:unknown
    try{raw=await host('ordinary_task_action',{op:'detail-preview',spec:item.spec,confirmed:true})}
    catch(e){throw Error(publicDetailError(e))}
    return detailOutput(raw,item.spec.fields).values
   },current,()=>stop.current,rows=>{if(current())setRecords(rows)})
   if(current()&&result.kind!=='stale'){setRecords(result.records);settle(result.kind)}
  }catch(e){if(current())say(e instanceof Error?e.message:'未能开始本批详情。')}
  finally{if(current()){locked.current=false;wait(false);setStopping(false);allow(false)}}
 }
 function requestStop(){if(!locked.current)return;stop.current=true;setStopping(true)}
 return <section className="fw2-owned-detail-batch" aria-label="有限所选详情">
 <header><strong>所选详情 · {view.detail.name}</strong><span>最多 8 条</span><button type="button" disabled={busy} onClick={onClose}>关闭详情</button></header>
 <p>这里只读取你明确选中的固定公开详情。当前列表保持不变，不会自动追踪链接或启动任务。</p>
 <div className="fw2-owned-detail-picks" role="group" aria-label="选择详情来源行">{view.detail.targets.map((target,i)=>{
  const active=selected.includes(i),duplicate=selected.some(k=>view.detail!.targets[k]===target&&k!==i)
  return <label key={i}><input type="checkbox" aria-label={'选择第 '+(i+1)+' 条详情'} checked={active} disabled={busy||!active&&(selected.length>=8||duplicate)} onChange={e=>toggle(i,e.target.checked)}/><span>第 {i+1} 条 · {view.rows[i]?.[0]||'（空）'}</span><code>{target}</code></label>
 })}</div>
 <small>已选 {selected.length}/8 条；相同详情地址不可重复读取。</small>
 {selected.length>0&&<div role="group" aria-label="共同公开详情字段" className="fw2-owned-detail-fields">
 <strong>选择共同授权字段</strong>{!permitted.length?<p>所选详情没有共同许可的文字字段，请缩小选择范围。</p>:permitted.map(s=>{
  const picked=choices.find(f=>f.selector===s)
  return <div key={s}><label><input type="checkbox" aria-label={'选择详情字段 '+s} checked={!!picked} disabled={busy} onChange={e=>field(s,e.target.checked)}/>{s==='title'?'页面标题':s}</label>
  {picked&&<input aria-label={'字段名称 '+s} value={picked.name} disabled={busy} maxLength={48} onChange={e=>{clear();choose(v=>v.map(f=>f.selector===s?{...f,name:e.target.value}:f))}}/>}</div>
 })}</div>}
 <button type="button" disabled={busy||!selected.length||!choices.length} onClick={prepare}>审阅所选详情</button>
 {stage&&outcome===null&&!busy&&<div className="fw2-owned-detail-review" aria-label="待批准所选详情">
 <strong>确认本次 {stage.items.length} 条的固定地址与字段</strong>
 <ul>{stage.items.map(item=><li key={item.rowIndex}>第 {item.rowIndex+1} 条 · {item.spec.origin+item.target}</li>)}</ul>
 <p>{stage.fields.map(f=>f.name+' · '+f.selector).join('；')}</p>
 <label><input type="checkbox" aria-label="确认有权读取这些所选详情" checked={consent} onChange={e=>allow(e.target.checked)}/>我确认有权读取这些明确选中的本机公开详情。</label>
 <button type="button" disabled={!consent} onClick={()=>void start()}>开始读取所选详情</button>{owner&&view.inspectionKey&&<button type="button" disabled={!consent} onClick={()=>setFormal(true)}>正式采集并保存本次详情</button>}
 <button type="button" onClick={clear}>取消审阅</button></div>}
 {busy&&<button type="button" disabled={stopping} onClick={requestStop}>{stopping?'当前一条收尾，不再继续':'停止后续详情读取'}</button>}
 {error&&<p role="alert">{error}</p>}
 {result&&<div className="fw2-owned-detail-results" aria-label="所选详情结果"><p aria-live="polite">已读取 {result.completed} / {stage!.items.length} 条。{outcome?labels[outcome]:'读取中'}</p>
 <div className="fw2-owned-detail-table"><table className="fw2-granted-table"><thead><tr>{result.columns.map(k=><th key={k}>{k}</th>)}</tr></thead><tbody>{result.rows.map((row,i)=><tr key={records[i]!.rowIndex}>{result.columns.map(k=><td key={k}>{row[k]??''}</td>)}</tr>)}</tbody></table></div>
 <button type="button" disabled={busy||!outcome||outcome==='stale'||!result.completed||!onExport} onClick={()=>{if(onExport&&!busy&&outcome&&result.completed)onExport(result.rows.map(r=>({...r})),result.columns.slice())}}>导出本批详情结果</button>
 <small>已读取的数据保留。失败或未读取的父行仅标注真实状态，详情字段为空；此处不写入任务结果库。</small></div>}
 </section>
}
