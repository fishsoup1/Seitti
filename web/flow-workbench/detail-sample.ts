import type { ActionNode, ExtractDataNode, FlowSample, WorkflowDocV2, ExtractField } from './dsl'
import { evaluateOfflineSample } from './offline-eval'
export function isDetailLink(field:ExtractField):boolean {
  return field.extractType==='ExtractHref'||(field.extractType==='ExtractCustomizeField'&&field.attributeName?.toLowerCase()==='href')
}
export function detailRecipe(doc: WorkflowDocV2): {link:string; rule:ExtractDataNode}|null {
  const walk=(nodes:ActionNode[]):{link:string;rule:ExtractDataNode}|null=>{
    for(const n of nodes){
      if(n.type==='navigate'&&n.useLoopUrl&&n.loopUrlField){
        const rule=n.children.find((v):v is ExtractDataNode=>v.type==='extract_data'&&v.mergeWithParentRow===true)
        if(rule)return {link:n.loopUrlField,rule}
      }
      const children=n.type==='navigate'||n.type==='loop'?n.children:n.type==='condition'?n.branches.flatMap(b=>b.children):[]
      if(children.length){const found=walk(children);if(found)return found}
    }return null
  }
  return walk(doc.root.children)
}
export function eligibleDetail(value:string,base:string):string|null{
  try{if(!value?.trim()||value.trim().startsWith('#'))return null;const home=new URL(base),u=new URL(value,home);u.hash='';home.hash=''
    return /^https?:$/.test(u.protocol)&&u.origin===home.origin&&!u.username&&!u.password&&u.href!==home.href?u.href:null
  }catch{return null}
}
export function extractDetailSample(doc:WorkflowDocV2,rule:ExtractDataNode,sample:FlowSample){
  // Do not evaluate the rest of the workflow or any triggers for this one-record preview.
  const probe={...doc,root:{...doc.root,url:sample.url,useLoopUrl:false,openInNewTab:false,children:[{...rule,useLoopItem:false,mergeWithParentRow:false,triggers:[]}]}}
  if(!sample.html||sample.html.length>1024*1024)throw Error('详情样本为空或超过 1 MiB。')
  const result=evaluateOfflineSample(probe,[sample])
  return {values:result.rows[0]??{},columns:result.columns}
}
