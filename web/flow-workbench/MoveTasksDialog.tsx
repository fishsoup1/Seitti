import {useEffect,useRef,useState} from 'react'
import type {FlowTaskLibrary} from './task-library'
import {planLabels,type LabelEdit} from './task-label-edits'
export function MoveTasksDialog({library,ids,busy,error,onClose,onChangeTarget,onSubmit}:{library:FlowTaskLibrary;ids:string[];busy:boolean;error:string;onChangeTarget:()=>void;onClose:()=>void;onSubmit:(p:LabelEdit)=>void}){
 const el=useRef<HTMLDialogElement>(null),[target,T]=useState('')
 useEffect(()=>{const d=el.current;d?.showModal();return()=>d?.close()},[])
 let plan:LabelEdit|undefined,problem=''
 if(target){try{plan=planLabels(library,'move',ids,target)}catch(e){problem=e instanceof Error?e.message:String(e)}}
 const count=plan?.items.filter(x=>x.group!==target).length??0
 return <dialog ref={el} className="fw2-source-dialog" aria-label="批量移组" onCancel={e=>{e.preventDefault();if(!busy)onClose()}}>
 <header><strong>移动所选任务</strong></header><p>已选 {ids.length} 个。只更新分组，不复制任务或启动采集。</p>
 <label>目标分组 <select value={target} disabled={busy} onChange={e=>{T(e.target.value);onChangeTarget()}}><option value="">请选择</option>{library.groups.map(g=><option key={g}>{g}</option>)}</select></label>
 {plan&&<p>将移动 {count} 个，已在目标组 {ids.length-count} 个。</p>}{(problem||error)&&<p role="alert">{problem||error}</p>}
 <footer><button type="button" disabled={busy} onClick={onClose}>取消</button><button type="button" className="fw2-primary" disabled={busy||!plan||!count} onClick={()=>plan&&onSubmit(plan)}>{busy?'正在移动':'确认移组'}</button></footer></dialog>
}
