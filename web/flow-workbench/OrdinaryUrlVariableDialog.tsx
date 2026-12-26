import {useLayoutEffect,useRef,useState} from 'react'
import './source-dialogs.css'
import type {OrdinaryUrlVariable} from './ordinary-url-variable'
import {resolveOrdinaryVariable} from './ordinary-url-variable'
type Props={origin:string;urls:readonly string[];active?:OrdinaryUrlVariable;close:()=>void;apply:(v:OrdinaryUrlVariable)=>void}
export function OrdinaryUrlVariableDialog({origin,urls,active,close,apply}:Props){
 const first=new URL(urls[0]!).pathname,dir=first.slice(0,first.lastIndexOf('/')+1),names=urls.map(u=>u.slice(origin.length)).filter(p=>p.startsWith(dir)&&/^[-A-Za-z0-9_]{1,48}\.html$/.test(p.slice(dir.length))).map(p=>p.slice(dir.length,-5))
 const [pattern,P]=useState(active?.pattern||dir+'{source}.html'),[val,V]=useState(active?.values.join('\n')??names.join('\n')),[err,E]=useState(''),ref=useRef<HTMLDialogElement>(null)
 useLayoutEffect(()=>{const d=ref.current;d?.showModal();return()=>{d?.close()}},[])
 const rule={pattern,values:val.split(/\r?\n/)};let paths:string[]=[],problem='';try{paths=resolveOrdinaryVariable(rule,origin,urls)}catch(e){problem=e instanceof Error?e.message:'变量无效'}
 return <dialog ref={ref} className="fw2-source-dialog" aria-modal="true" aria-label="命名网址变量" onCancel={e=>{e.preventDefault();close()}}><form onSubmit={e=>{e.preventDefault();if(!problem){try{apply(rule);close()}catch(x){E(x instanceof Error?x.message:'未应用变量')}}}}>
 <h3>命名网址变量</h3><label className="fw2-vpick-field-label">路径模板<input value={pattern} maxLength={128} onChange={e=>{P(e.target.value);E('')}}/></label>
 <label className="fw2-vpick-field-label">变量值（每行一个，按顺序）<textarea value={val} rows={4} maxLength={1470} onChange={e=>{V(e.target.value);E('')}}/></label>
 {(err||problem)?<p role="alert">{err||problem}</p>:<ol aria-label="已核对的运行路径">{paths.map(u=><li key={u}>{u.slice(origin.length)}</li>)}</ol>}
 <button type="button" onClick={close}>取消</button><button type="submit" disabled={!!problem}>应用网址变量</button></form></dialog>
}
