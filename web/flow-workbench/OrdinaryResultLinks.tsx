import {useEffect,useRef,useState} from 'react'
import {verifyOwnedRun} from './ordinary-task-overview'
type Host=(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>
type Item={id:string;sourceTaskId:string;requestedEngine:string;actual:string;state:string;rows:number;updated:number;reason:string}
const labels:Record<string,string>={running:'运行中',paused:'已暂停',completed:'已完成',stopped:'已停止',failed:'运行失败',blocked:'已停止读取',draft:'待启动'}
export function OrdinaryResultLinks({owner,name,host,open,close}:{owner:string;name:string;host:Host;open:(id:string)=>void;close:()=>void}){
 const [page,setPage]=useState<Item[]>([]),[next,setNext]=useState<number|null>(null),[busy,setBusy]=useState(true),[error,setError]=useState('')
 const stamp=useRef(0),head=useRef<number|null>(null),lock=useRef(false),go=useRef(open);go.current=open
 async function fetchPage(first:boolean){
  if(!first&&lock.current)return;lock.current=true;setBusy(true);setError('');const s=stamp.current
  try{const data=await host('ordinary_task_action',{op:'task-history',spec:{task:owner,through:first?null:head.current,before:first?null:next}}) as {jobs:Item[];through:number;before:number|null}
   if(s!==stamp.current)return;if(!Array.isArray(data.jobs)||data.jobs.length>20||!Number.isSafeInteger(data.through)||data.through<0||!first&&data.through!==head.current||!(data.before===null||Number.isSafeInteger(data.before)&&data.before>0&&(first||data.before<Number(next)))||new Set(data.jobs.map(x=>x.id)).size!==data.jobs.length)throw Error('记录回执不一致，未打开。')
   const checked=data.jobs.map(x=>{verifyOwnedRun(x,owner);if(!Object.hasOwn(labels,x.state)||!Number.isSafeInteger(x.rows)||x.rows<0||!Number.isFinite(x.updated))throw Error('运行记录无效，未打开。');return x}).filter(x=>x.state!=='draft')
   if(first&&data.before===null&&checked.length===1){go.current(checked[0]!.id);return}
   setPage(prev=>first?checked:[...prev,...checked]);head.current=data.through;setNext(data.before)
  }catch(e){if(s===stamp.current)setError(e instanceof Error?e.message:String(e))}finally{if(s===stamp.current){lock.current=false;setBusy(false)}}
 }
 useEffect(()=>{++stamp.current;void fetchPage(true);return()=>{++stamp.current}},[owner,host])
 return <div className="fw2-modal-backdrop" role="dialog" aria-label="选择本任务的结果批次" aria-modal="true"><section className="fw2-modal-card"><div className="fw2-pane-head"><strong>{name} · 采集结果</strong><button onClick={close} aria-label="关闭结果批次">×</button></div><div className="fw2-pane-body">
 {busy&&<p role="status">正在读取批次…</p>}{!!error&&<p role="alert">{error}</p>}{!error&&!busy&&!page.length&&next===null&&<p>本任务没有已启动的采集批次。</p>}
 {page.map(x=><p key={x.id}><button type="button" className="fw2-mon-oplink" onClick={()=>open(x.id)}>{new Date(x.updated*1000).toLocaleString()} · {labels[x.state]} · {x.rows} 条 · {x.id.slice(0,8)}</button></p>)}{next!==null&&<button disabled={busy} onClick={()=>void fetchPage(false)}>更早批次</button>}{error&&<button disabled={busy} onClick={()=>void fetchPage(head.current===null)}>重试读取</button>}</div></section></div>
}
