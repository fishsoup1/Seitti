import {useEffect,useRef,useState} from 'react'
import {confirmReplayDraft,readDetailReplay,type DetailReplayReview} from './ordinary-detail-replay'
type Host=(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>
export function OrdinaryDetailReplayPane({id,owner,state,host,onCreated}:{id:string;owner:string;state:string;host:Host;onCreated:(v:unknown)=>void}){
 const [review,setReview]=useState<DetailReplayReview|null>(null),[approved,agree]=useState(false),[busy,wait]=useState(false),[msg,say]=useState('');const alive=useRef(true),sequence=useRef(0),locked=useRef(false)
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;sequence.current++}},[])
 function cancel(){sequence.current++;setReview(null);agree(false);say('')}
 async function inspect(){if(locked.current)return;cancel();const n=++sequence.current;locked.current=true;wait(true)
  try{const r=readDetailReplay(await host('ordinary_task_action',{op:'detail-replay-review',id,spec:{owner}}),id,owner,state);if(alive.current&&n===sequence.current)setReview(r)}catch{if(alive.current&&n===sequence.current)say('本次历史详情不再可审阅。请从当前授权页面重新点选，不会自动读取。')}finally{locked.current=false;if(alive.current)wait(false)}}
 async function create(){if(locked.current||!review||!approved)return;const n=sequence.current;locked.current=true;wait(true);say('')
  try{const raw=await host('ordinary_task_action',{op:'detail-replay-create',id,spec:{owner,revision:review.reviewRevision},confirmed:true});const r=confirmReplayDraft(raw,review);if(alive.current&&n===sequence.current)onCreated(r)}catch{if(alive.current&&n===sequence.current)say('未确认新的详情草稿；历史结果没有改变。请重新审阅。')}finally{locked.current=false;if(alive.current)wait(false)}}
 if(state!=='completed'&&state!=='stopped')return null
 return <section aria-label="历史所选详情重新审阅" className="fw2-owned-detail-review">
 {!review?<button type="button" disabled={busy} onClick={()=>void inspect()}>审阅历史详情计划</button>:<>
  <strong>重新审阅原运行 {review.previousRunId.slice(0,8)}</strong><p>本次仅复制原计划，不复制结果。新运行开始时将重新核对源页版本和发布方许可；原运行及已入库数据不会改变。</p>
  <small>来源 {review.origin+review.sourcePath} · 发布方 {review.siteId} · 普通静态详情 HTTP</small>
  <ol aria-label="历史计划固定详情路径">{review.items.map(x=><li key={x.rowIndex}>第 {x.rowIndex+1} 条 · <code>{review.origin+x.target}</code></li>)}</ol>
  <p>父行字段：{review.parentFields.map(f=>f.name+' · '+f.selector).join('；')}</p><p>详情字段：{review.detailFields.map(f=>f.name+' · '+f.selector).join('；')}</p>
  <label><input aria-label="确认重新批准固定详情路径" type="checkbox" checked={approved} disabled={busy} onChange={e=>agree(e.target.checked)}/>我已重新审阅并确认有权读取这些固定本机详情。</label>
  <button type="button" disabled={busy||!approved} onClick={()=>void create()}>建立新的详情运行草稿</button><button type="button" disabled={busy} onClick={cancel}>取消历史审阅</button>
 </>}{msg&&<p role="alert">{msg}</p>}</section>
}
