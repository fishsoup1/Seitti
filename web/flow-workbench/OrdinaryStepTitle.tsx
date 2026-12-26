import {useEffect,useState} from 'react'
export function OrdinaryStepTitle({name,apply}:{name:string;apply:(value:string)=>void}){
 const [edit,E]=useState(name),[error,M]=useState('')
 useEffect(()=>{E(name);M('')},[name])
 return <form className="fw2-step-title-editor" aria-label="步骤名称设置" onSubmit={e=>{e.preventDefault();try{apply(edit);M('')}catch(err){M((err as Error).message)}}}>
 <label>步骤名称 <input aria-label="当前步骤名称" maxLength={60} value={edit} onChange={e=>{E(e.target.value);M('')}}/></label>
 <button type="submit" className="fw2-quiet" disabled={edit===name}>应用名称</button>
 {edit!==name&&<button type="button" className="fw2-quiet" onClick={()=>{E(name);M('')}}>撤回改名</button>}
 {error&&<output aria-live="polite">{error}</output>}</form>
}
