import type {WorkflowDocV2} from './dsl-types'
import {isOrdinaryRule} from './ordinary-rule-receipt'
export async function patchOrdinaryRule(host:((c:string,v?:Record<string,unknown>)=>Promise<unknown>)|undefined,id:string,base:WorkflowDocV2,next:WorkflowDocV2):Promise<WorkflowDocV2>{
 if(!host)throw Error('unconfirmed-task-write')
 const r=await host('flow_v2_m1_store',{op:'ordinary_task_rule_patch',payload:{id,base,next,...(isOrdinaryRule(base)?{}:{offlineDraft:true})}}) as {ok?:unknown;id?:unknown;name?:unknown;count?:unknown}|null
 let count=0;const visit=(n:WorkflowDocV2['root']|WorkflowDocV2['root']['children'][number])=>{if(n.type==='extract_data')count+=n.fields.length;else if(n.type==='navigate'||n.type==='loop')n.children.forEach(visit)};visit(next.root);if(next.root.jsonApi?.enabled)count+=next.root.jsonApi.publicFields?.length??0
 if(!r||r.ok!==true||r.id!==id||typeof r.name!=='string'||!r.name.trim()||r.name.length>100||!Number.isInteger(r.count)||Number(r.count)<0||Number(r.count)>128||r.count!==count)throw Error('unconfirmed-task-write')
 return {...next,name:r.name}
}
