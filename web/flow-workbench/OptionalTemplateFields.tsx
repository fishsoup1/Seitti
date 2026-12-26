import {useEffect,useRef,useState} from 'react'
import {importFields} from './portable-fields'
export function OptionalTemplateFields({picked,blocked}:{picked:(v:string|null)=>void;blocked:(b:boolean)=>void}){
 const [note,say]=useState(''),[name,named]=useState(''),n=useRef(0)
 useEffect(()=>()=>{n.current++},[])
 function clear(){n.current++;picked(null);blocked(false);say('');named('')}
 async function choose(f:File|undefined){clear();if(!f)return;const seq=n.current;blocked(true);named(f.name)
  try{if(f.size>131072)throw Error('字段模板不能超过 128 KiB。');const raw=await f.text(),fields=importFields(raw);if(seq!==n.current)return
   picked(raw);blocked(false);say('按整页字段创建新草稿：'+fields.map(i=>i.name).join('、')+'。网址仍使用本表单的输入，不会启动任务。')
  }catch(e){if(seq===n.current)say((e as Error).message+'；请选择其他文件或移除模板。')}
 }
 return <details className="fw2-nt-field"><summary>附加本地字段模板（可选）</summary><label>公开字段模板<input type="file" accept=".json" onChange={e=>{const f=e.currentTarget.files?.[0];e.currentTarget.value='';void choose(f)}}/></label>
 {name&&<><span>{name}</span> <button type="button" className="fw2-quiet" onClick={clear}>移除字段模板</button></>}<output aria-live="polite">{note}</output></details>
}
