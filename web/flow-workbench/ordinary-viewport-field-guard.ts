import {projectOrdinary} from './ordinary-task-projection'
import type {WorkflowDocV2} from './dsl-types'

function sameValue(a:unknown,b:unknown):boolean{
 if(a===b)return true
 if(a===null||b===null||typeof a!=='object'||typeof b!=='object')return false
 if(Array.isArray(a)||Array.isArray(b))return Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&a.every((v,i)=>sameValue(v,b[i]))
 const av=a as Record<string,unknown>,bv=b as Record<string,unknown>,ak=Object.keys(av),bk=Object.keys(bv)
 return ak.length===bk.length&&ak.every(k=>Object.prototype.hasOwnProperty.call(bv,k)&&sameValue(av[k],bv[k]))
}

function withoutFieldValues(doc:WorkflowDocV2):unknown{
 const copy=structuredClone(doc) as unknown as {root:Record<string,unknown>}
 const visit=(node:Record<string,unknown>):void=>{
  if(node.type==='extract_data'&&Array.isArray(node.fields))node.fields=[]
  if(node.type==='navigate'&&node.id==='step_nav_detail')delete node.loopUrlField
  if(Array.isArray(node.children))for(const child of node.children)visit(child as Record<string,unknown>)
  if(Array.isArray(node.branches))for(const branch of node.branches){
   const children=(branch as Record<string,unknown>).children
   if(Array.isArray(children))for(const child of children)visit(child as Record<string,unknown>)
  }
 }
 visit(copy.root)
 return copy
}

/**
 * Pure guard for explicit field actions only. Blocks solely when:
 * - the persisted baseline, current working draft and candidate share one explicit source/root;
 * - the persisted baseline is formally projectable by projectOrdinary;
 * - the current working draft is itself formally projectable and carries a legal ordinaryViewport;
 * - the candidate keeps the current viewport plan and all non-field task content verbatim;
 * - the candidate fails projectOrdinary only because of that viewport (removing it projects).
 */
export function ordinaryViewportFieldBlockReason(baseline:WorkflowDocV2,working:WorkflowDocV2,candidate:WorkflowDocV2,urls:readonly string[]):string|null{
 if(urls.length!==1)return null
 const source=urls[0]
 if(!source||baseline.root.url!==source||working.root.url!==source||candidate.root.url!==source)return null
 try{projectOrdinary(baseline,urls)}catch{return null}
 const workingViewport=working.ordinaryViewport
 if(!workingViewport)return null
 try{projectOrdinary(working,urls)}catch{return null}
 if(!sameValue(workingViewport,candidate.ordinaryViewport))return null
 if(!sameValue(withoutFieldValues(working),withoutFieldValues(candidate)))return null
 try{projectOrdinary(candidate,urls);return null}catch(err){
  const without=structuredClone(candidate)
  delete without.ordinaryViewport
  try{projectOrdinary(without,urls)}catch{return null}
  const reason=err instanceof Error?err.message:'该字段不能与逐屏读取同时用于普通任务。'
  const saved=Boolean(baseline.ordinaryViewport)&&sameValue(baseline.ordinaryViewport,workingViewport)
  const subject=saved?'当前任务已保存的逐屏读取计划':'当前草稿中尚未保存的逐屏读取计划'
  return `${subject}与本次字段操作不能同时用于普通任务，未应用也未写入草稿：${reason} 请先在「循环列表 → 调整逐屏读取 → 关闭逐屏读取」并保存合法草稿后，再执行本次字段操作。`
 }
}