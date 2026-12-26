import {useEffect,useMemo,useRef,useState} from 'react'
import {cutOptions,type DetachedCut} from './ordinary-detached-cut'
export function OrdinaryCutDestination({cut,commit,cancel}:{cut:DetachedCut;commit:(id:string,where:'inside'|'after')=>void;cancel:()=>void}){
 const dialog=useRef<HTMLDialogElement>(null),options=useMemo(()=>cutOptions(cut),[cut]),[id,choose]=useState(''),target=options.find(v=>v.id===id)
 useEffect(()=>{const el=dialog.current;if(!el)return;el.showModal();return()=>el.close()},[])
 return <dialog ref={dialog} aria-label="选择剪切步骤的粘贴位置" className="fw2-cut-destination" onCancel={e=>{e.preventDefault();cancel()}}><h3>移动步骤</h3>
 <p>步骤已从当前编辑树移出。选择目标后粘贴，或取消以恢复原位。尚未保存。</p>
 {options.length>0?<label>目标步骤 <select aria-label="剪切目标步骤" value={id} onChange={e=>choose(e.target.value)}><option value="">选择位置</option>{options.map(o=><option key={o.id} value={o.id}>{'　'.repeat(o.depth)}{o.label}</option>)}</select></label>:<p>没有其他可粘贴位置。</p>}
 <div className="fw2-tree-buttons"><button type="button" disabled={!target?.inside} onClick={()=>target&&commit(target.id,'inside')}>粘贴到内部</button><button type="button" disabled={!target?.after} onClick={()=>target&&commit(target.id,'after')}>粘贴到后面</button><button type="button" onClick={cancel}>取消剪切</button></div></dialog>
}
