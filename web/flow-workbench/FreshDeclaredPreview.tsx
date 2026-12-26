import {useEffect,useRef,useState} from 'react'
import type {OwnedPreview,PageViewControl} from './OrdinaryPageView'
import type {WorkflowDocV2} from './dsl'
import {freshDeclaredRows} from './ordinary-fresh-preview'
type Props={doc:WorkflowDocV2;urls:readonly string[];url:string;current:string[][];receipt:OwnedPreview;blocked:boolean;read:PageViewControl['readPreview'];apply:(rows:string[][],s:OwnedPreview)=>void}
export function FreshDeclaredPreview(props:Props){
 const [busy,wait]=useState(false),[cancelled,cancel]=useState(false),[message,say]=useState(''),last=useRef(props),generation=useRef(0),pending=useRef(false),mounted=useRef(false)
 last.current=props
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;++generation.current}},[])
 async function refresh(){
  if(pending.current||props.blocked)return
  const version=++generation.current,prior=props
  pending.current=true;wait(true);cancel(false);say('正在读取此页，不访问下一页。')
  try{
   const r=await prior.read()
   if(version!==generation.current)return
   const at=last.current
   if(at.blocked||at.doc!==prior.doc||at.current!==prior.current||at.receipt!==prior.receipt||at.url!==prior.url)throw Error('等待期间配置、来源或预览已变化。')
   const rows=freshDeclaredRows(prior.doc,prior.urls,prior.url,r.view)
   r.adopt();at.apply(rows,r.sample);say('已从当前页更新 '+rows.length+' 行，未启动采集。')
  }catch(e){if(version===generation.current)say((e instanceof Error?e.message:'未能读取此页。')+' 保留原预览。')}
  finally{pending.current=false;if(mounted.current)wait(false)}
 }
 return <div role="group" aria-label="当前页数据刷新"><button type="button" className="fw2-quiet" disabled={props.blocked||busy} onClick={()=>void refresh()}>重新读取当前页</button>
 {busy&&!cancelled&&<button type="button" className="fw2-quiet" onClick={()=>{++generation.current;cancel(true);say('已取消更新。已发出的本页读取不会替换预览。')}}>取消刷新</button>}
 {props.blocked&&<small>请先应用未保存的步骤设置，或撤回手动移除的预览行。</small>}
 <output aria-live="polite">{message}</output></div>
}
