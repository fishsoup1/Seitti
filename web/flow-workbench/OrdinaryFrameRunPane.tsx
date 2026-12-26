import {useEffect,useRef,useState} from 'react'
import {ordinaryAddress} from './ordinary-task-projection'
import {retainStatus,pollWhileVisible,verifyOwnedRun} from './ordinary-task-overview'
import type {DetailTaskOwner} from './ordinary-detail-run'
import type {FrameReceipt,FrameView,StaticFrame} from './ordinary-frame-preview'
type Host=(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>
const stateLabels={draft:'待启动',running:'运行中',paused:'已暂停',stopped:'已停止',completed:'已完成',blocked:'按授权边界停止',failed:'失败'} as const
type FrameRun={id:string;sourceTaskId:string;requestedEngine:string;actual:string;usesDeclaredFrame:boolean;state:keyof typeof stateLabels;next:number;pageTotal:number;rows:number;request:string;reason:string}
export function buildFrameRunSpec(url:string,site:string,owner:DetailTaskOwner,receipt:FrameReceipt,frame:StaticFrame,view:FrameView,indices:number[]){
 const u=ordinaryAddress(url)
 if(!u||u.pathname!==receipt.path||frame.target!==view.path||!receipt.frames.some(f=>f.name===frame.name&&f.selector===frame.selector&&f.target===frame.target)||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(owner.id)||!indices.length||new Set(indices).size!==indices.length||indices.some((i,k)=>!Number.isInteger(i)||i<0||i>=view.fields.length||k>0&&i<=indices[k-1]!))throw Error('请重新审阅固定子文档和所选字段。')
 return {name:owner.name,sourceTaskId:owner.id,origin:u.origin,siteId:site,paths:[frame.target],engine:'static-frame',format:'declared-frame',list:view.list,fields:indices.map(i=>({...view.fields[i]!})),timeoutMs:2500,authorized:true,framePlan:{parentPath:receipt.path,revision:receipt.revision,frame:{...frame},list:view.list,availableFields:view.fields.map(f=>({...f}))}}
}
function accept(raw:unknown,owner:string,id?:string):FrameRun{
 const j=verifyOwnedRun(raw as FrameRun,owner,id,'static-frame')
 if(j.usesDeclaredFrame!==true||!Object.hasOwn(stateLabels,j.state)||typeof j.request!=='string'||typeof j.reason!=='string'||j.actual!==''&&j.actual!=='static-frame'||j.pageTotal!==1||j.next!==0&&j.next!==1||!Number.isSafeInteger(j.rows)||j.rows<0||j.rows>120||j.next===0&&j.rows!==0||j.state==='completed'&&j.next!==1)throw Error('静态子文档运行回执未通过核对。')
 return j
}
export function OrdinaryFrameRunPane({url,site,owner,receipt,frame,view,indices,host,onData,onBack}:{url:string;site:string;owner:DetailTaskOwner;receipt:FrameReceipt;frame:StaticFrame;view:FrameView;indices:number[];host:Host;onData?:(id:string)=>void;onBack:()=>void}){
 const [job,setJob]=useState<FrameRun|null>(null),[creating,setCreating]=useState(false),[pending,setPending]=useState(false),[control,setControl]=useState(false),[err,say]=useState('')
 const live=useRef(true),idRef=useRef(''),busy=useRef(false),running=useRef(false),controlling=useRef(false)
 const invoke=(op:string,args:Record<string,unknown>={})=>host('ordinary_task_action',{op,...args})
 const confirm=(raw:unknown,id?:string)=>accept(raw,owner.id,id)
 useEffect(()=>{live.current=true;return()=>{live.current=false}},[])
 useEffect(()=>{if(!job||!pending&&job.state!=='running')return;let active=true,inflight=false;const id=job.id
  const stopPolling=pollWhileVisible(async()=>{if(inflight)return;inflight=true;try{const r=confirm(await invoke('status',{id}),id);if(active&&live.current&&idRef.current===id)setJob(retainStatus(r))}catch(e){if(active&&live.current)say(String(e instanceof Error?e.message:e))}finally{inflight=false}},700,false)
  return()=>{active=false;stopPolling()}
 },[job?.id,job?.state,pending])
 async function create(){if(busy.current||job)return;busy.current=true;setCreating(true);say('')
  try{const spec=buildFrameRunSpec(url,site,owner,receipt,frame,view,indices),r=confirm(await invoke('create',{confirmed:true,spec}));if(r.state!=='draft'||r.next||r.rows)throw Error('未收到未启动的空草稿。');if(live.current){idRef.current=r.id;setJob(r)}}catch(e){if(live.current)say(String(e instanceof Error?e.message:e))}finally{busy.current=false;if(live.current)setCreating(false)}
 }
 async function start(){if(!job||running.current||!['draft','paused'].includes(job.state))return;const id=job.id;running.current=true;setPending(true);say('')
  try{const r=confirm(await invoke(job.state==='draft'?'start':'resume',{id,confirmed:true}),id);if(live.current&&idRef.current===id)setJob(r)}catch(e){try{const r=confirm(await invoke('status',{id}),id);if(live.current&&idRef.current===id){setJob(r);if(r.state==='draft'||r.state==='paused')say(String(e instanceof Error?e.message:e))}}catch{if(live.current)say(String(e instanceof Error?e.message:e))}}finally{running.current=false;if(live.current)setPending(false)}
 }
 async function halt(op:'stop'|'pause'){if(!job||controlling.current)return;const id=job.id;controlling.current=true;setControl(true);say('')
  try{const r=confirm(await invoke(op,{id}),id);if(live.current&&idRef.current===id)setJob(r)}catch(e){if(live.current)say(String(e instanceof Error?e.message:e))}finally{controlling.current=false;if(live.current)setControl(false)}
 }
 return <section className="fw2-owned-detail-review" aria-label="正式静态子文档运行"><strong>保存所选子文档字段 · {owner.name}</strong><p><code>{receipt.path} → {frame.target}</code></p><p>{indices.map(i=>view.fields[i]!.name).join('、')}</p><small>只读取此固定静态子文档的公开字段。正式开始时重新确认父级声明及子文档字段；不加载真实框架或其他页面。退出面板不会自动停止已开始的任务。</small>
 {!job?<><button type="button" disabled={creating} onClick={()=>void create()}>建立本机子文档运行草稿</button><button type="button" disabled={creating} onClick={onBack}>取消本次运行审阅</button></>:<>
 <p aria-live="polite">{stateLabels[job.state]} · 已入库 {job.rows} 条 · 普通静态子文档 HTTP</p>{job.reason&&job.reason!=='done'&&<p role="status">{job.reason}</p>}
 {job.state==='draft'&&<button type="button" disabled={pending} onClick={()=>void start()}>确认开始子文档采集</button>}
 {job.state==='paused'&&<button type="button" disabled={pending} onClick={()=>void start()}>恢复子文档采集</button>}
 {job.state==='running'&&<button type="button" disabled={control||!!job.request} onClick={()=>void halt('pause')}>暂停子文档采集</button>}
 {['running','paused'].includes(job.state)&&<button type="button" disabled={control||job.request==='stop'} onClick={()=>void halt('stop')}>停止本次子文档采集</button>}
 {job.state!=='draft'&&onData&&<button type="button" onClick={()=>onData(job.id)}>在数据中心打开本次子文档结果</button>}
 <button type="button" onClick={onBack}>关闭运行面板</button></>}{err&&<p role="alert">{err}</p>}</section>
}
