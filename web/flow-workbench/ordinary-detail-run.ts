import {ordinaryAddress} from './ordinary-task-projection'
import {buildDetailPlan,detailBatchResult,type DetailPlan} from './ordinary-declared-details'
import type {GrantedView} from './ordinary-view-fields'
import {verifyOwnedRun} from './ordinary-task-overview'
const sensitive=/credential|password|passwd|username|session|token|secret|account|cookie|authori[sz]ation|api[-_. ]?key|private[-_. ]?key|密码|账号|帐号|账户|密钥|凭据|口令|验证码/i
const path=(x:unknown):x is string=>typeof x==='string'&&x.length<=160&&/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.html$/.exec(x)?.[0]===x&&!sensitive.test(x)
const ownerId=(x:unknown):x is string=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.exec(x)?.[0]===x
export type DetailTaskOwner={id:string;name:string}
export type DetailProgress={rowIndex:number;target:string;state:'completed'|'pending'|'current'|'incomplete'|'not-read'}
export type DetailRun={id:string;sourceTaskId:string;requestedEngine:string;actual:string;fetchUnit:'detail';next:number;pageTotal:number;rows:number;state:'draft'|'running'|'paused'|'stopped'|'completed'|'blocked'|'failed';request:string;reason:string;detailItems:DetailProgress[]}
export const detailStateLabel:Record<DetailProgress['state'],string>={completed:'已入库',pending:'等待读取',current:'正在处理',incomplete:'未完成／未入库','not-read':'没有继续读取'}
export const detailRunLabel:Record<DetailRun['state'],string>={draft:'待启动',running:'运行中',paused:'已暂停',stopped:'已停止',completed:'已完成',blocked:'按授权边界停止',failed:'失败'}
export function makeDetailRunSpec(view:GrantedView,url:string,site:string,plan:DetailPlan,owner:DetailTaskOwner){
 const u=ordinaryAddress(url)
 if(!u||!ownerId(owner.id)||!view.inspectionKey||!/^[a-f0-9]{64}$/.test(view.inspectionKey)||!owner.name||owner.name.length>80||/^[A-Za-z0-9\u3400-\u9fff _.\-]+$/.exec(owner.name)?.[0]!==owner.name||owner.name!==owner.name.trim()||sensitive.test(owner.name))throw Error('请先保存当前本机普通任务，使用普通任务名称，并获得有效的本页审阅版本。')
 const exact=buildDetailPlan(view,url,site,plan.items.map(x=>x.rowIndex),plan.fields)
 if(JSON.stringify(exact)!==JSON.stringify(plan)||!path(view.path)||exact.items.some(x=>!path(x.target)))throw Error('所选详情与已审阅的本页不符。')
 const columns=detailBatchResult(view,exact,exact.items.map(x=>({rowIndex:x.rowIndex,target:x.target,state:'pending'}))).columns
 return {name:owner.name,sourceTaskId:owner.id,origin:u.origin,siteId:site,paths:exact.items.map(x=>x.target),engine:'static-detail',format:'declared-detail',list:view.list,fields:columns.map(name=>({name})),timeoutMs:3000,authorized:true,detailBatch:{sourcePath:view.path,revision:view.inspectionKey,parentFields:view.fields.map(f=>({...f})),items:exact.items.map(x=>({rowIndex:x.rowIndex,target:x.target})),detailFields:exact.fields.map(f=>({...f}))}}
}
export function readDetailItems(raw:unknown,count:number,done:number):DetailProgress[]{
 if(!Number.isInteger(count)||count<1||count>8||!Number.isInteger(done)||done<0||done>count||!Array.isArray(raw)||raw.length!==count)throw Error('详情进度回执不完整。')
 let prev=-1;const seen=new Set<string>();const result:DetailProgress[]=[]
 for(let i=0;i<raw.length;i++){const x=raw[i];if(!x||typeof x!=='object'||Array.isArray(x)||Object.keys(x).length!==3||!Object.hasOwn(x,'rowIndex')||!Object.hasOwn(x,'target')||!Object.hasOwn(x,'state')||!Number.isSafeInteger(x.rowIndex)||x.rowIndex<=prev||x.rowIndex>=120||!path(x.target)||seen.has(x.target)||!Object.hasOwn(detailStateLabel,x.state)||(x.state==='completed')!==(i<done)||i!==done&&['current','incomplete'].includes(x.state))throw Error('详情进度与具体所选父行不一致。')
  prev=x.rowIndex;seen.add(x.target);result.push({rowIndex:x.rowIndex,target:x.target,state:x.state})
 }
 return result
}
export function confirmDetailRun(raw:unknown,owner:string,plan:DetailPlan,id?:string):DetailRun{
 const j=verifyOwnedRun(raw as DetailRun,owner,id,'static-detail')
 if(j.fetchUnit!=='detail'||!Object.hasOwn(detailRunLabel,j.state)||typeof j.reason!=='string'||typeof j.request!=='string'||j.actual!==''&&j.actual!=='static-detail'||j.pageTotal!==plan.items.length||j.rows!==j.next||j.state==='completed'&&j.next!==j.pageTotal)throw Error('详情任务运行回执不一致。')
 const items=readDetailItems(j.detailItems,j.pageTotal,j.next)
 if(items.some((it,i)=>it.rowIndex!==plan.items[i]!.rowIndex||it.target!==plan.items[i]!.target))throw Error('详情回执不属于此次所选父行。')
 return {...j,detailItems:items}
}
