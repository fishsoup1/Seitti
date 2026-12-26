import {useEffect,useRef,useState} from 'react'
import {makeDetailRunSpec,confirmDetailRun,detailRunLabel,detailStateLabel,type DetailRun,type DetailTaskOwner} from './ordinary-detail-run'
import {publicDetailError} from './ordinary-detail'
import type {GrantedView} from './ordinary-view-fields'
import type {DetailPlan} from './ordinary-declared-details'
type Host=(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>
const reasons:Record<string,string>={'detail-source-changed':'已审阅来源、字段或父行关系变化，停止后续读取。','detail-link-not-granted':'发布方已撤销当前详情的许可。','view-detail-not-granted':'当前列表的详情声明已不成立。','requested-stop':'已停止本次详情运行。','requested-pause':'已暂停本次详情运行。','detail-result-unconfirmed':'本条实际详情字段回执未通过，未入库。'}
export function OrdinaryDetailRunPane({view,url,site,plan,owner,host,onData,onBack}:{view:GrantedView;url:string;site:string;plan:DetailPlan;owner:DetailTaskOwner;host:Host;onData?:(id:string)=>void;onBack:()=>void}){
 const [job,setJob]=useState<DetailRun|null>(null),[creating,createBusy]=useState(false),[pending,setPending]=useState(false),[control,setControl]=useState(false),[error,say]=useState('');const current=useRef(''),alive=useRef(true),locked=useRef(false),running=useRef(false),opBusy=useRef(false)
 const accept=(value:unknown,id?:string)=>confirmDetailRun(value,owner.id,plan,id)
 const invoke=(op:string,args:Record<string,unknown>={})=>host('ordinary_task_action',{op,...args})
 useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[])
 useEffect(()=>{if(!job||!pending&&job.state!=='running')return;let active=true,inflight=false;const id=job.id;const timer=window.setInterval(async()=>{if(inflight)return;inflight=true;try{const r=accept(await invoke('status',{id}),id);if(active&&alive.current&&current.current===id)setJob(r)}catch(e){if(active&&alive.current)say(String(e instanceof Error?e.message:e))}finally{inflight=false}},700);return()=>{active=false;window.clearInterval(timer)}},[job?.id,job?.state,pending])
 async function create(){if(locked.current||job)return;locked.current=true;createBusy(true);say('')
  try{const spec=makeDetailRunSpec(view,url,site,plan,owner);const r=accept(await invoke('create',{confirmed:true,spec}));if(r.state!=='draft'||r.next!==0||r.rows!==0)throw Error('未收到空的本机详情运行草稿。');if(alive.current){current.current=r.id;setJob(r)}}catch(e){if(alive.current)say(String(e instanceof Error?e.message:e))}finally{locked.current=false;if(alive.current)createBusy(false)}}
 async function begin(){if(!job||running.current||!['draft','paused'].includes(job.state))return;const id=job.id,op=job.state==='draft'?'start':'resume';running.current=true;setPending(true);say('')
  try{const r=accept(await invoke(op,{id,confirmed:true}),id);if(alive.current&&current.current===id)setJob(r)}catch(e){if(alive.current)say(String(e instanceof Error?e.message:e))}finally{running.current=false;if(alive.current)setPending(false)}}
 async function stop(op:'stop'|'pause'){if(!job||opBusy.current)return;opBusy.current=true;setControl(true);say('');const id=job.id
  try{const r=accept(await invoke(op,{id}),id);if(alive.current&&current.current===id)setJob(r)}catch(e){try{const r=accept(await invoke('status',{id}),id);if(alive.current&&current.current===id){setJob(r);say(['completed','stopped','failed','blocked'].includes(r.state)?'本次运行已经结束，没有再发出控制请求。':String(e instanceof Error?e.message:e))}}catch{if(alive.current)say(String(e instanceof Error?e.message:e))}}finally{opBusy.current=false;if(alive.current)setControl(false)}}
 return <section className="fw2-owned-detail-review" aria-label="正式所选详情运行"><strong>正式保存本机所选详情</strong><p>按本次选定父行及固定地址逐条执行。实际启动和每条后继均复核来源版本及许可，不会发现其他详情。仅真正完成的详情入库；关闭本面板不自动停止已启动的运行。</p>
 {!job?<><button type="button" disabled={creating} onClick={()=>void create()}>建立本机详情运行草稿</button><button type="button" disabled={creating} onClick={onBack}>返回详情审阅</button></>:<>
  <p aria-live="polite">{detailRunLabel[job.state]} · 已入库 {job.rows}/{job.pageTotal} 条详情 · 普通静态详情 HTTP</p>
  {job.reason&&job.reason!=='done'&&<small>{reasons[job.reason]??publicDetailError(job.reason)}</small>}
  <ol aria-label="本机详情执行进度">{job.detailItems.map(item=><li key={item.rowIndex}>第 {item.rowIndex+1} 条 · <code>{item.target}</code> · {detailStateLabel[item.state]}</li>)}</ol>
  {job.state==='draft'&&<button type="button" disabled={pending} onClick={()=>void begin()}>确认开始详情采集</button>}
  {job.state==='paused'&&<button type="button" disabled={pending} onClick={()=>void begin()}>从详情检查点恢复</button>}
  {job.state==='running'&&<button type="button" disabled={control||!!job.request} onClick={()=>void stop('pause')}>暂停详情采集</button>}
  {['running','paused'].includes(job.state)&&<button type="button" disabled={control||job.request==='stop'} onClick={()=>void stop('stop')}>停止本次详情采集</button>}
  {onData&&job.state!=='draft'&&<button type="button" onClick={()=>onData(job.id)}>在数据中心打开本次详情结果</button>}
  <button type="button" disabled={creating} onClick={onBack}>关闭运行面板</button>
 </>}{error&&<p role="alert">{error}</p>}</section>
}
