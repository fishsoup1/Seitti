import {useEffect,useRef} from 'react'
// One existing toolbar slot: while actively picking, leave the existing page hint in control.
export const showOrdinaryHintInSlot=(eligible:boolean,connected:boolean,picking:boolean)=>eligible&&!(connected&&picking)
/** Editor-owned actions for an already-reviewed ordinary document. No page IPC or injected content. */
export function OrdinarySaveHint({name,close,prepare}:{name:string;close:()=>void;prepare:()=>void}){
 const ref=useRef<HTMLDialogElement>(null);useEffect(()=>{const el=ref.current;if(!el)return;el.showModal();return()=>el.close()},[])
 return <dialog ref={ref} aria-label="普通任务操作提示" className="fw2-list-choice" onCancel={e=>{e.preventDefault();close()}}>
 <header><small>当前规则</small><h2>「{name}」可以准备采集了</h2><p>继续会保存这份规则，并打开启动窗口。只有在该窗口确认开始后，才读取网页。</p></header>
 <footer><button type="button" autoFocus onClick={close}>返回编辑</button><button type="button" data-primary="true" onClick={prepare}>保存并准备采集</button></footer>
 </dialog>
}
