import {useEffect,useMemo,useState} from 'react'
import type {WorkflowDocV2} from './dsl'
import {duplicateOrdinaryNode,outlineChoices,undoOrdinaryCopy,removeOutlineCopy,restoreOutlineCopy,type CopyReceipt,type RemoveReceipt} from './outline-copy'

type Entry={before:WorkflowDocV2;dirty:boolean}&({op:'copy';receipt:CopyReceipt}|{op:'remove';receipt:RemoveReceipt})
type Props={task:string;doc:WorkflowDocV2;dirty:boolean;apply:(doc:WorkflowDocV2,dirty:boolean)=>void}

export function OutlineCopyTools({task,doc,dirty,apply}:Props){
 const choices=useMemo(()=>outlineChoices(doc),[doc])
 const [pick,P]=useState(''),[history,H]=useState<Entry[]>([]),[msg,M]=useState(''),[confirm,C]=useState('')
 useEffect(()=>{H([]);P('');M('');C('')},[task])
 const selected=choices.find(c=>c.id===pick)??choices[0],last=history.at(-1)
 const remember=(change:Entry)=>H(h=>[...h.slice(-7),change])
 const copy=()=>{if(!selected)return;try{
   const r=duplicateOrdinaryNode(doc,selected.id)
   remember({op:'copy',receipt:r.receipt,before:doc,dirty});apply(r.doc,true);C('');M('已加入同级副本；尚未保存，不会启动采集。')
 }catch(e){M(String(e))}}
 const remove=()=>{if(!selected||confirm!==selected.id)return;try{
   const r=removeOutlineCopy(doc,selected.id)
   remember({op:'remove',receipt:r.receipt,before:doc,dirty});apply(r.doc,true);C('');M('已从草稿移除副本，原步骤保留。')
 }catch(e){M(String(e))}}
 const undo=()=>{if(!last)return;try{
   const n=last.op==='copy'?undoOrdinaryCopy(doc,last.receipt):restoreOutlineCopy(doc,last.receipt)
   H(h=>h.slice(0,-1));apply(n,JSON.stringify(n)===JSON.stringify(last.before)?last.dirty:true);C('');M(last.op==='copy'?'已撤销该副本。':'已在原位恢复该副本。')
 }catch(e){M(String(e))}}
 if(!choices.length&&!history.length)return null
 return <details className="fw2-outline-copy"><summary>复制与撤销</summary><div>
   <label>普通步骤 <select aria-label="要复制的普通步骤" value={selected?.id??''} onChange={e=>{P(e.target.value);C('')}}>{choices.map(x=><option key={x.id} value={x.id}>{x.label}</option>)}</select></label>
   <button type="button" disabled={!selected} onClick={copy}>复制到同级</button>
   {selected?.copyRoot&&confirm!==selected.id&&<button type="button" onClick={()=>C(selected.id)}>移除所选副本</button>}
   {selected?.copyRoot&&confirm===selected.id&&<><button type="button" onClick={remove}>确认移除副本</button><button type="button" onClick={()=>C('')}>保留副本</button></>}
   <button type="button" disabled={!last} onClick={undo}>{last?.op==='remove'?'撤销移除副本':'撤销上次复制'}</button></div>
   {msg&&<small role="status">{msg}</small>}</details>
}