import{useState}from'react'
import type{WorkflowDocV2,LoopNode}from'./dsl-types'
import{projectOrdinary}from'./ordinary-task-projection'
export type PageExit=NonNullable<LoopNode['ordinaryPageExit']>
type Field={id:string;name:string}
export function readOrdinaryPager(doc:WorkflowDocV2):{fields:Field[];saved:PageExit|null}|null{
 try{const top=doc.root.children[0];if(!top||top.type!=='loop'||top.loopType!=='FixedItem')return null
  // For editing a stale field reference, validate the remaining workflow without acting on the old condition.
  const simple=structuredClone(doc);const pager=simple.root.children[0];if(!pager||pager.type!=='loop')return null;delete pager.ordinaryPageExit
  if(!projectOrdinary(simple).pagination)return null;const l=top.children[0];const extract=l?.type==='loop'?l.children[0]:null
  return extract?.type==='extract_data'?{fields:extract.fields.map(({id,name})=>({id,name})),saved:top.ordinaryPageExit??null}:null
 }catch{return null}
}
export function writeOrdinaryPager(doc:WorkflowDocV2,value:PageExit|null):WorkflowDocV2{
 const copy=structuredClone(doc),p=copy.root.children[0];if(!p||p.type!=='loop'||p.loopType!=='FixedItem')throw Error('未找到可编辑的普通翻页步骤。')
 if(value)p.ordinaryPageExit={...value};else delete p.ordinaryPageExit
 projectOrdinary(copy);return copy
}
export function OrdinaryPagingExit({fields,saved,onApply}:{fields:readonly Field[];saved:PageExit|null;onApply:(v:PageExit|null)=>void}){
 const [editing,setEditing]=useState(false),[id,setId]=useState(''),[op,setOp]=useState<PageExit['op']>('eq'),[text,setText]=useState(''),[error,E]=useState('')
 const f=fields.find(x=>x.id===saved?.fieldId);function change(v:PageExit|null){try{onApply(v);setEditing(false);E('')}catch(e){E(e instanceof Error?e.message:'未能应用条件。')}}
 return <section className="fw2-smart-card" aria-label="普通分页停止条件"><strong>满足条件结束翻页</strong>{!editing?<><small>{saved?(f?.name||'字段已移除')+' · '+({eq:'等于',contains:'包含',empty:'为空'})[saved.op]+' '+saved.value:'未设置。默认到末页或达到页数上限时停止。'}</small><button type="button" onClick={()=>{setId(saved?.fieldId||fields[0]?.id||'');setOp(saved?.op||'eq');setText(saved?.value||'');E('');setEditing(true)}}>{saved?'修改停止条件':'设置停止条件'}</button></>:<><label>检查字段 <select value={id} onChange={e=>setId(e.target.value)}>{fields.map(x=><option key={x.id} value={x.id}>{x.name}</option>)}</select></label><label>比较方式 <select value={op} onChange={e=>setOp(e.target.value as PageExit['op'])}><option value="eq">文字等于</option><option value="contains">文字包含</option><option value="empty">文字为空</option></select></label>{op!=='empty'&&<label>比较文本 <input value={text} maxLength={120} onChange={e=>setText(e.target.value)}/></label>}<small>任何一行命中时，保留这一整页，不再访问下一页。</small><div className="fw2-inline"><button type="button" onClick={()=>setEditing(false)}>取消条件编辑</button>{saved&&<button type="button" onClick={()=>change(null)}>移除停止条件</button>}<button type="button" disabled={!fields.some(f=>f.id===id)||(op!=='empty'&&!text)} onClick={()=>change({fieldId:id,op,value:op==='empty'?'':text})}>应用停止条件</button></div></>}{error&&<small role="alert">{error}</small>}</section>
}
export function ExistingOrdinaryPagingExit({doc,apply}:{doc:WorkflowDocV2;apply:(v:WorkflowDocV2)=>void}){const p=readOrdinaryPager(doc);return p?<OrdinaryPagingExit fields={p.fields} saved={p.saved} onApply={v=>apply(writeOrdinaryPager(doc,v))}/>:null}
