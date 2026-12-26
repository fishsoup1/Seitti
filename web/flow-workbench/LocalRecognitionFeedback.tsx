import {useEffect,useRef,useState} from 'react'
export const recognitionProblems=['没有选中正确列表','漏识别字段','提取内容不正确','分页判断不正确'] as const
type Invoke=(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>
type Confirmed={issue:string;recordedAtUtc:string}
const BACKEND_UTC=/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/
const ISO_UTC=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/

export function normalizeRecordedAtUtc(value:unknown):string|null{
 if(typeof value!=='string')return null
 const m=BACKEND_UTC.exec(value)||ISO_UTC.exec(value)
 if(!m)return null
 const y=Number(m[1]),mo=Number(m[2]),d=Number(m[3]),h=Number(m[4]),mi=Number(m[5]),s=Number(m[6])
 if(y<1970||mo<1||mo>12||d<1||h>23||mi>59||s>59)return null
 const dt=new Date(Date.UTC(y,mo-1,d,h,mi,s))
 if(dt.getUTCFullYear()!==y||dt.getUTCMonth()!==mo-1||dt.getUTCDate()!==d||dt.getUTCHours()!==h||dt.getUTCMinutes()!==mi||dt.getUTCSeconds()!==s)return null
 return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`
}
export async function saveLocalRecognitionFeedback(send:Invoke,issue:string){
 if(!recognitionProblems.some(x=>x===issue))throw Error('请选择已列出的问题类型。')
 const raw=await send('flow_v2_m1_store',{op:'save_feedback',payload:{url:'',note:issue}}) as {ok?:boolean;recordedAt?:string}|null
 const stamp=raw&&raw.ok===true?normalizeRecordedAtUtc(raw.recordedAt):null
 if(!stamp)throw Error('本地数据库没有确认，请重试。')
 window.dispatchEvent(new Event('opensilk:local-receipt'));return stamp
}
export function buildLocalRecognitionReportArgs(issue:string,recordedAtUtc:string){
 if(!recognitionProblems.some(x=>x===issue))throw Error('诊断报告问题类型无效。')
 const stamp=normalizeRecordedAtUtc(recordedAtUtc)
 if(!stamp)throw Error('诊断报告记录时间无效。')
 return {format:'json',taskName:'Seitti-识别诊断',payload:{columns:['schema','issue','recordedAtUtc'],rows:[['opensilk.local-recognition-report.v1',issue,stamp]]},targetPath:null,includeBom:false,allowEmpty:false}
}
export async function exportLocalRecognitionReport(send:Invoke,issue:string,recordedAtUtc:string):Promise<unknown>{
 return send('flow_v2_m1_export',buildLocalRecognitionReportArgs(issue,recordedAtUtc))
}
export function confirmLocalRecognitionExport(raw:unknown):{cancelled:boolean;savedPath?:string}{
 const fail=()=>{throw Error('原生导出回执无效或矛盾，请重试。')}
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return fail()
 const v=raw as Record<string,unknown>,keys=Object.keys(v)
 if(keys.length===2&&Object.prototype.hasOwnProperty.call(v,'ok')&&Object.prototype.hasOwnProperty.call(v,'cancelled')&&v.ok===false&&v.cancelled===true)return {cancelled:true}
 const p=v.savedPath
 if(v.ok!==true||Object.prototype.hasOwnProperty.call(v,'cancelled')||v.format!=='json'||v.rowsExported!==1||v.fileCount!==1||typeof p!=='string'||!p.trim()||!p.toLowerCase().endsWith('.json')||/[\u0000-\u001f]/.test(p))return fail()
 return {cancelled:false,savedPath:p}
}
export function LocalRecognitionFeedback({save,exportReport,sessionKey}:{save?:(issue:string)=>Promise<string>;exportReport?:(issue:string,recordedAtUtc:string)=>Promise<unknown>;sessionKey?:unknown}){
 const [open,O]=useState(false),[reason,R]=useState<string>(recognitionProblems[0]),[state,S]=useState(''),[busy,B]=useState(false),pending=useRef(false)
 const [confirmed,setConfirmed]=useState<Confirmed|null>(null),[exporting,setExporting]=useState(false),[exportState,setExportState]=useState('')
 const exportPending=useRef(false),seq=useRef(0),alive=useRef(true),root=useRef<HTMLElement|null>(null)
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;seq.current++}},[])
 useEffect(()=>{seq.current++;setConfirmed(null);setExportState('');S('')},[sessionKey])
 useEffect(()=>{
  const d=root.current?.closest('dialog')
  if(!d)return
  const onClose=()=>{seq.current++;setConfirmed(null);setExportState('');setExporting(false);O(false);S('');B(false)}
  d.addEventListener('close',onClose)
  return()=>d.removeEventListener('close',onClose)
 },[])
 async function submit(){if(!save||pending.current||!recognitionProblems.some(x=>x===reason))return
  const issue=reason,mySeq=++seq.current
  pending.current=true;B(true);S('');setConfirmed(null);setExportState('')
  try{const stamp=normalizeRecordedAtUtc(await save(issue));if(!stamp)throw Error('本地数据库回执无效，请重试。')
   if(!alive.current||seq.current!==mySeq)return
   S('已保存至本机（问题类型：'+issue+'；记录时间 UTC：'+stamp+'）');setConfirmed({issue,recordedAtUtc:stamp});O(false)}
  catch(e){if(!alive.current||seq.current!==mySeq)return;setConfirmed(null);S('未保存：'+(e instanceof Error?e.message:'请重试。'))}
  finally{pending.current=false;if(alive.current)B(false)}}
 async function runExport(){if(!exportReport||!confirmed||exportPending.current||!alive.current)return
  const target=confirmed,mySeq=seq.current
  exportPending.current=true;setExporting(true);setExportState('')
  try{const res=confirmLocalRecognitionExport(await exportReport(target.issue,target.recordedAtUtc))
   if(!alive.current||seq.current!==mySeq)return
   setExportState(res.cancelled?'已取消，未写入文件。':'诊断报告已导出：1 条记录（'+(res.savedPath??'')+'）')}
  catch(e){if(alive.current&&seq.current===mySeq)setExportState('导出未确认：'+(e instanceof Error?e.message:'请重试。'))}
  finally{exportPending.current=false;if(alive.current)setExporting(false)}}
 return <section ref={root} aria-label="本地识别反馈" className="fw2-lc-feedback">
 {open?<><label>识别问题类型 <select aria-label="识别问题类型" disabled={busy} value={reason} onChange={e=>R(e.target.value)}>{recognitionProblems.map(x=><option key={x}>{x}</option>)}</select></label>
 <small>只保存问题类型，不记录网页、网址、字段值，也不会发送给第三方。</small>
 <button type="button" disabled={busy||!save} onClick={()=>void submit()}>保存本地反馈</button><button type="button" disabled={busy} onClick={()=>{seq.current++;setConfirmed(null);setExportState('');O(false);S('')}}>放弃反馈</button></>:
 <button type="button" onClick={()=>{seq.current++;setConfirmed(null);setExportState('');O(true);S(save?'':'此浏览器预览没有本地任务库；未保存，也未发送。')}}>识别有误？</button>}
 {state&&<output aria-live="polite">{state}</output>}
 {confirmed&&save&&exportReport&&<>
  <small>报告不含网页URL、字段内容、任务名、源码、日志、凭据、个人标识/路径，也不会发送。</small>
  <button type="button" disabled={exporting} onClick={()=>void runExport()}>导出本地诊断报告</button>
  {exportState&&<small role="status" data-report-export-state="true">{exportState}</small>}
 </>}</section>
}
