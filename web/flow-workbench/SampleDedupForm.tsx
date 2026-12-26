import {useState} from 'react'
export function SampleDedupForm({fields,saved,apply,close,formal=false}:{formal?:boolean;fields:ReadonlyArray<{id:string;name:string}>;saved:readonly string[];apply:(v:string[])=>void;close:()=>void}){
 const [ids,setIds]=useState(()=>saved.filter(v=>fields.some(f=>f.id===v))),[err,E]=useState('')
 return <fieldset className="fw2-sample-dedup" aria-label={formal?'正式任务去重配置':'当前小样去重配置'}><legend>{formal?'正式任务匹配字段':'小样匹配字段'}</legend><p>{formal?'保存工作流后，新建的本机正式任务将使用这些字段。只折叠同键且完全相同的行；空键和同键冲突保留。不改小样或历史。':'最多选 8 个字段。只有整行相同才折叠，空键和同键冲突全部保留。只影响小样显示与导出，不改采集历史。'}</p>
 {fields.map(f=><label key={f.id}><input type="checkbox" checked={ids.includes(f.id)} onChange={e=>{if(e.target.checked&&ids.length>=(formal?12:8)){E('最多选择 '+(formal?12:8)+' 个字段。');return}E('');setIds(a=>a.includes(f.id)?a.filter(k=>k!==f.id):[...a,f.id])}}/>{f.name}</label>)}
 <div><button type="button" onClick={()=>{apply(ids);close()}}>{formal?'应用正式去重':'应用小样去重'}</button><button type="button" onClick={()=>{apply([]);close()}}>{formal?'关闭正式去重':'关闭小样去重'}</button><button type="button" onClick={close}>取消</button></div><output aria-live="polite">{err}</output></fieldset>
}
