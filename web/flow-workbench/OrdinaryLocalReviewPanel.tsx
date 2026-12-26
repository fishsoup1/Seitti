import {useEffect,useRef,useState} from 'react'
import type {FlowSample,WorkflowDocV2} from './dsl'
import {
 bindLocalReviewRecommendations,
 buildLocalReviewRequest,
 createLocalReviewRequestId,
 LOCAL_REVIEW_COMMAND,
 LOCAL_REVIEW_MAX_BYTES,
 LOCAL_REVIEW_PATH,
 localReviewByteLength,
 localReviewRequestJson,
 parseLocalReviewPort,
 parseLocalReviewResponse,
 type LocalReviewBinding,
 type LocalReviewHost,
 type LocalReviewRequest,
 type OrdinaryLocalReport
} from './ordinary-local-review'

type Preview={doc:WorkflowDocV2;sample:FlowSample;report:OrdinaryLocalReport;host:LocalReviewHost;port:number;request:LocalReviewRequest;payload:string}
type Current={doc:WorkflowDocV2;sample:FlowSample;report:OrdinaryLocalReport;invoke:LocalReviewHost;pending:boolean;portInput:string;port:number|null}
type Props={
 doc:WorkflowDocV2
 sample:FlowSample
 report:OrdinaryLocalReport
 invoke:LocalReviewHost
 pending:boolean
 onBindings:(bindings:Record<string,LocalReviewBinding>|null)=>void
 onAssist:()=>void
}

export function OrdinaryLocalReviewPanel({doc,sample,report,invoke,pending,onBindings,onAssist}:Props){
 const[portInput,setPortInput]=useState(''),[preview,setPreview]=useState<Preview|null>(null),[note,say]=useState(''),[busy,wait]=useState(false),[cancelled,setCancelled]=useState(false),[consumed,setConsumed]=useState(false)
 const epoch=useRef(0),alive=useRef(true),inFlight=useRef(false),callbacks=useRef({onBindings,onAssist}),previous=useRef<{doc:WorkflowDocV2;sample:FlowSample}|null>(null)
 const port=parseLocalReviewPort(portInput)
 const current=useRef<Current>({doc,sample,report,invoke,pending,portInput,port})
 current.current={doc,sample,report,invoke,pending,portInput,port}
 const previewRef=useRef<Preview|null>(null)
 previewRef.current=preview
 callbacks.current={onBindings,onAssist}

 useEffect(()=>{alive.current=true;return()=>{alive.current=false;epoch.current++}},[])
 useEffect(()=>{
  epoch.current++
  previewRef.current=null
  setPreview(null);setConsumed(false);setCancelled(false);say('')
  callbacks.current.onBindings(null)
  if(previous.current?.doc!==doc||previous.current?.sample!==sample){previous.current={doc,sample};setPortInput('')}
 },[doc,sample,report,invoke])

 let groupCount=0,candidateCount=0
 for(const issue of report.issues)if(issue.choices.length){groupCount++;candidateCount+=issue.choices.length}
 const missingPager=report.pagination&&report.issues.some(i=>i.kind==='pager'&&i.choices.length===0)

 function changePort(value:string){
  epoch.current++
  previewRef.current=null
  current.current={...current.current,portInput:value,port:parseLocalReviewPort(value)}
  setPortInput(value);setPreview(null);setConsumed(false);setCancelled(false);say('');callbacks.current.onBindings(null)
 }

 function previewPayload(){
  const cur=current.current
  if(cur.pending||inFlight.current)return
  if(cur.port===null){previewRef.current=null;setPreview(null);say('端口仅接受 49152–65535 的数字，不接受地址或路径字符。');callbacks.current.onBindings(null);return}
  try{
   const requestId=createLocalReviewRequestId()
   const request=buildLocalReviewRequest(cur.report,requestId)
   const payload=localReviewRequestJson(request)
   if(localReviewByteLength(payload)>LOCAL_REVIEW_MAX_BYTES)throw Error('本机请求超过 8 KiB 上限。')
   if(current.current!==cur||cur.pending){previewRef.current=null;setPreview(null);callbacks.current.onBindings(null);return}
   const next:Preview={doc:cur.doc,sample:cur.sample,report:cur.report,host:cur.invoke,port:cur.port,request,payload}
   previewRef.current=next
   setPreview(next);setConsumed(false);setCancelled(false)
   say('已生成匿名结构请求，尚未发送。请核对以下确切 JSON 后再确认请求本机建议。')
   callbacks.current.onBindings(null)
  }catch(e){previewRef.current=null;setPreview(null);say((e as Error).message);callbacks.current.onBindings(null)}
 }

 function isCurrent(snapshot:Preview,id:number){
  const cur=current.current
  return alive.current&&epoch.current===id&&previewRef.current===snapshot&&!cur.pending
   &&cur.doc===snapshot.doc&&cur.sample===snapshot.sample&&cur.report===snapshot.report
   &&cur.invoke===snapshot.host&&cur.port===snapshot.port
 }

 async function confirmRequest(){
  const snapshot=previewRef.current,cur=current.current
  if(cur.pending||inFlight.current||consumed||!snapshot)return
  if(cur.port===null||cur.port!==snapshot.port||cur.doc!==snapshot.doc||cur.sample!==snapshot.sample||cur.report!==snapshot.report||cur.invoke!==snapshot.host){
   previewRef.current=null
   setPreview(null);setConsumed(false)
   say('当前草稿、样本、检查项或本机服务已变化，请重新预览。')
   callbacks.current.onBindings(null)
   return
  }
  const id=++epoch.current
  inFlight.current=true;setConsumed(true);wait(true);setCancelled(false);say('正在等待本机服务响应（最多 5 秒），不会自动重试。');callbacks.current.onBindings(null)
  try{
   const raw=await snapshot.host(LOCAL_REVIEW_COMMAND,{port:snapshot.port,request:snapshot.payload,confirmed:true})
   if(!isCurrent(snapshot,id))return
   let response
   try{response=parseLocalReviewResponse(raw,snapshot.request)}catch{throw Error('invalid')}
   const bindings=bindLocalReviewRecommendations(snapshot.report,snapshot.request,response)
   if(!isCurrent(snapshot,id))return
   callbacks.current.onBindings(bindings)
   callbacks.current.onAssist()
   say(response.recommendations.length?'已收到本机服务对 '+response.recommendations.length+' 组候选的标注；只在原候选旁标出，未自动选择，请逐项确认后应用。':'本机服务没有返回推荐；本地候选保持不变，未自动选择。')
  }catch{
   if(!isCurrent(snapshot,id))return
   say('本机服务请求失败或响应无效，未使用任何返回内容。')
   callbacks.current.onBindings(null)
  }finally{
   inFlight.current=false
   if(alive.current)wait(false)
  }
 }

 function cancelWait(){
  if(!inFlight.current)return
  epoch.current++
  setCancelled(true)
  say('已取消本次等待，稍后到达的结果会被丢弃。')
  callbacks.current.onBindings(null)
 }

 const disabled=busy||pending
 return <section className="fw2-scroll-review" aria-label="本机服务建议（可选）">
  <strong>本机服务建议（可选）</strong>
  <p>仅在当前已明确授权的普通样本上手动启用。只向固定本机 127.0.0.1 的高端口发送匿名结构事实；不访问外部网络，不包含字段名、字段编号、selector 文本、网址、网页或样本值、账号或密钥。这不是真实 AI 模型服务，仅为本机合成假服务；真正模型服务尚未验证。</p>
  <p>当前本地核对含 {groupCount} 个已有候选的检查组、{candidateCount} 个本地已核对候选（{report.rows} 行样本、{report.checked} 个字段）。没有候选的检查项不会发送，也不会补造候选。{missingPager?'翻页检查没有安全可证的候选，本次不会发送翻页组，也不会伪造。':''}</p>
  {!groupCount&&<p>当前没有本地已核对的候选，不会请求本机服务。</p>}
  <label>本机端口（仅 127.0.0.1，49152–65535）<input aria-label="本机服务端口" inputMode="numeric" autoComplete="off" value={portInput} disabled={disabled} onChange={e=>changePort(e.target.value)}/></label>
  {portInput&&port===null&&<small>端口仅接受 49152–65535 的数字，不接受地址或路径字符。</small>}
  <button type="button" disabled={disabled||groupCount===0||port===null} onClick={previewPayload}>预览发送的结构事实</button>
  {preview&&<><p>将向固定本机 127.0.0.1:{preview.port} 的 {LOCAL_REVIEW_PATH} 发送以下完整 JSON（{localReviewByteLength(preview.payload)} 字节）：</p>
   <pre aria-label="将发送的匿名结构请求">{preview.payload}</pre>
   <button type="button" disabled={disabled||consumed||port===null||port!==preview.port} onClick={()=>void confirmRequest()}>确认请求本机建议</button>
   {consumed&&!busy&&<small>本次预览已使用，不会自动重试；如需再次请求请重新预览。</small>}
   {busy&&<button type="button" disabled={cancelled} onClick={cancelWait}>{cancelled?'已取消等待，结果将丢弃':'取消本次等待并丢弃结果'}</button>}</>}
  {note&&<output aria-live="polite">{note}</output>}
 </section>
}