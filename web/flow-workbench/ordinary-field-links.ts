import type {ExtractField,WorkflowDocV2} from './dsl-types'
import {ordinaryAddress,projectOrdinary} from './ordinary-task-projection'

function outline(d:WorkflowDocV2){
 const top=d.root.children[0],list=top?.type==='loop'&&top.loopType==='FixedItem'?top.children[0]:top
 const x=list?.type==='loop'?list.children[0]:undefined
 return x?.type==='extract_data'?x:null
}

// Resolve only the closed ordinary document. No browsing or rule evaluation.
export function ordinaryFieldLinks(d:WorkflowDocV2,urls:readonly string[]){
 if(!ordinaryAddress(d.root.url))return null
 const x=outline(d);if(!x||!Array.isArray(x.fields)||!Array.isArray(x.triggers))return null
 const top=d.root.children[0],exit=top?.type==='loop'?top.ordinaryPageExit:undefined
 if(!d.settings.dedupFields?.length&&!x.triggers.length&&!d.localPreviewDedup&&!exit)return null
 try{
  projectOrdinary(d,urls)
  if(x.triggers.some(r=>!r.enabled)){const probe=structuredClone(d);for(const r of outline(probe)!.triggers)r.enabled=true;projectOrdinary(probe,urls)}
  const names=new Map(x.fields.map(f=>[f.name,f.id])),ids=new Set(names.values());if(ids.has('')||ids.size!==x.fields.length)return null
  const used=new Map<string,Set<string>>()
  function mark(id:string|undefined,why:string){if(!id||!ids.has(id))throw Error();const value=used.get(id)??new Set<string>();value.add(why);used.set(id,value)}
  for(const k of d.settings.dedupFields)mark(names.get(k),'正式去重')
  for(const id of d.localPreviewDedup?.fieldIds??[])mark(id,'预览去重')
  if(exit)mark(exit.fieldId,'翻页停止条件')
  for(const r of x.triggers)for(const g of r.groups)for(const c of g.conditions)mark(names.get(c.field),'行条件')
  return used.size?used:null
 }catch{return null}
}

export function renameLinkedFields(d:WorkflowDocV2,urls:readonly string[],fields:readonly ExtractField[]){
 if(!ordinaryFieldLinks(d,urls))throw Error('规则已变化；没有改动字段。')
 const copy=structuredClone(d),x=outline(copy)!
 if(fields.length!==x.fields.length||fields.some((f,i)=>f.id!==x.fields[i]?.id))throw Error('字段已变化；没有改动规则。')
 const next=new Map(x.fields.map((f,i)=>[f.name,fields[i]!.name])),names=[...next.values()]
 if(names.some(n=>!n.trim()||n!==n.trim())||new Set(names).size!==names.length)throw Error('字段名不能为空或重名，保留原名。')
 for(const f of x.fields)f.name=next.get(f.name)!
 copy.settings.dedupFields=copy.settings.dedupFields.map(k=>next.get(k)!)
 for(const r of x.triggers)for(const g of r.groups)for(const c of g.conditions)c.field=next.get(c.field)!
 if(!ordinaryFieldLinks(copy,urls))throw Error('新字段名或规则不适用于普通任务，保留原名。')
 return copy
}
