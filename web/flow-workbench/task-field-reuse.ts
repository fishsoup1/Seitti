import type {WorkflowDocV2,ExtractField,ExtractDataNode} from './dsl'
import {exportPresentFields,importFields} from './portable-fields'
export type ReusePublicFields={raw:string;row:string;rel:string[]}
// Validate each selector using the same public-format contract used by native field-file export; no arbitrary workflow is transferred.
function ordinaryCss(s:string){return exportPresentFields([{id:'check',name:'定位',extractType:'ExtractText',selectorKind:'css',useRelative:false,relativeSelector:'',absSelector:s,cleaners:[]}]).items[0]!.selector}
export function proposePublicReuse(d:WorkflowDocV2){
 if(d.root.children.length!==1||d.root.jsonApi?.enabled)throw Error('只支持单个普通提取步骤或单层列表。')
 const first=d.root.children[0];let fields:ExtractField[],row=''
 if(first?.type==='extract_data')fields=first.fields
 else if(first?.type==='loop'&&first.loopType==='VariableItemList'&&first.locator?.kind==='css'&&first.children.length===1&&first.children[0]?.type==='extract_data'&&first.children[0].useLoopItem){
  row=ordinaryCss(first.locator.value);fields=first.children[0].fields
 }else throw Error('此任务没有可直接复用的普通 CSS 字段。')
 const proposed:ExtractField[]=[],rel:string[]=[]
 for(const f of fields){try{exportPresentFields([f],true);const r=row&&f.useRelative?f.relativeSelector.trim()||':scope':'';if(r&&r!==':scope')ordinaryCss(r);proposed.push(f);rel.push(r)}catch{/* don't carry a nonportable field */}}
 const x=exportPresentFields(proposed,true);if(x.items.length!==rel.length)throw Error('普通字段定位和可复用字段数不符。');return {plan:{raw:x.text,row,rel},names:x.items.map(i=>i.name),skipped:fields.length-proposed.length}
}
export function attachPublicTemplate(base:WorkflowDocV2,raw:string){const items=importFields(raw);return attachPublicReuse(base,{raw,row:'',rel:items.map(()=> '')})}
export function attachPublicReuse(base:WorkflowDocV2,plan:ReusePublicFields){
 const items=importFields(plan.raw);if(typeof plan.row!=='string'||!Array.isArray(plan.rel)||items.length!==plan.rel.length||base.root.children.length)throw Error('字段来源或目标草稿不适用于复用。')
 const row=plan.row?ordinaryCss(plan.row):''
 const fields:ExtractField[]=items.map((x,i)=>{const rel=plan.rel[i];if(typeof rel!=='string'||(!row&&rel))throw Error('字段作用范围不匹配。');if(rel&&rel!==':scope')ordinaryCss(rel)
  return {id:'reuse_f'+(i+1),name:x.name,extractType:x.kind,selectorKind:'css',relativeSelector:rel,absSelector:x.selector,useRelative:!!rel,cleaners:(x.cleaners??[]).map(type=>({type}))}
 })
 const next=structuredClone(base),step:ExtractDataNode={type:'extract_data',id:'reuse_extract',name:'提取普通字段',fields,triggers:[],useLoopItem:!!row}
 next.root.children=row?[{type:'loop',id:'reuse_list',name:'循环普通列表',loopType:'VariableItemList',maxIterations:100,locator:{kind:'css',value:row},children:[step]}]:[step]
 return next
}
