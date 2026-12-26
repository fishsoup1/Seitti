import {ordinaryAddress} from './ordinary-task-projection'
import {readDetailItems,type DetailProgress} from './ordinary-detail-run'
import {verifyOwnedRun} from './ordinary-task-overview'

type Field={name:string;selector:string}
export type RecoveryItem={rowIndex:number;target:string}
export type DetailRecoveryReview={
 previousRunId:string
 previousState:'stopped'|'failed'
 reason:'requested-stop'|'request-timeout'|'ordinary-transport-failed'
 owner:string
 reviewRevision:string
 name:string
 origin:string
 siteId:string
 engine:'static-detail'
 sourcePath:string
 sourceRevision:string
 parentFields:Field[]
 detailFields:Field[]
 items:RecoveryItem[]
 committedCount:number
 totalItems:number
}
export type RecoveryContext={
 id:string
 owner:string
 runOwner?:string|undefined
 state:string
 reason:string
 fetchUnit?:string|undefined
 requestedEngine?:string|undefined
 actual?:string|undefined
 next:number
 pageTotal:number
 request?:string|undefined
}
export type DetailRecoveryDraft={
 id:string;name:string;state:string;next:number;pageTotal:number;rows:number;reason:string;actual:string;request:string;requestedEngine:string
 sourceTaskId?:string;fetchUnit:'detail';operation:'detail-recovery';detailRecoveryFrom:string;replayedFrom:string;detailItems:DetailProgress[]
}

const sensitive=/credential|password|passwd|username|session|token|secret|account|cookie|authori[sz]ation|api[-_. ]?key|private[-_. ]?key|密码|账号|帐号|账户|密钥|凭据|口令|验证码/i
const reserved=new Set(['prototype','constructor','__proto__','tostring','valueof','hasownproperty','isprototypeof','propertyisenumerable','tolocalestring','__definegetter__','__definesetter__','__lookupgetter__','__lookupsetter__'])
const exact=(r:RegExp,x:unknown):x is string=>typeof x==='string'&&r.test(x)
const path=(s:unknown):s is string=>typeof s==='string'&&s.length<=160&&exact(/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.html$/,s)&&!sensitive.test(s)
const runId=(s:unknown):s is string=>exact(/^[a-f0-9]{32}$/,s)
const hash=(s:unknown):s is string=>exact(/^[a-f0-9]{64}$/,s)
const ownerId=(s:unknown):s is string=>exact(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/,s)
const siteId=(s:unknown):s is string=>exact(/^[A-Za-z0-9_-]{3,64}$/,s)
const originId=(s:unknown):s is string=>exact(/^http:\/\/127\.0\.0\.1:[0-9]{5}$/,s)
const object=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x)
const only=(x:unknown,ks:string[]):x is Record<string,unknown>=>object(x)&&Object.keys(x).length===ks.length&&ks.every(k=>Object.hasOwn(x,k))
const fieldName=(x:unknown,n:number):x is string=>typeof x==='string'&&x.length>=1&&x.length<=n&&x.trim()===x&&exact(/^[A-Za-z0-9\u3400-\u9fff _.\-]+$/,x)&&!sensitive.test(x)&&!reserved.has(x.toLowerCase())
const REVIEW_KEYS=['previousRunId','previousState','reason','owner','reviewRevision','name','origin','siteId','engine','sourcePath','sourceRevision','parentFields','detailFields','items','committedCount','totalItems']
const INVALID_REVIEW='历史补采审阅回执未通过校验，未执行。'
const INVALID_DRAFT='补采草稿回执与本次所选或原批次不符，未进入新草稿。'

export function isAllowedRecoveryTerminal(state:unknown,reason:unknown):boolean{
 return (state==='stopped'&&reason==='requested-stop')||(state==='failed'&&(reason==='request-timeout'||reason==='ordinary-transport-failed'))
}

export function canReviewDetailRecovery(job:unknown,owner:unknown):boolean{
 if(!object(job)||!ownerId(owner))return false
 if(!runId(job.id)||job.sourceTaskId!==owner)return false
 if(job.requestedEngine!=='static-detail'||(job.actual!==undefined&&job.actual!==''&&job.actual!=='static-detail'))return false
 if(job.fetchUnit!=='detail'||!isAllowedRecoveryTerminal(job.state,job.reason))return false
 if(job.request!==undefined&&job.request!=='')return false
 return Number.isSafeInteger(job.pageTotal)&&Number(job.pageTotal)>=1&&Number(job.pageTotal)<=8&&Number.isSafeInteger(job.next)&&Number(job.next)>=0&&Number(job.next)<Number(job.pageTotal)
}

function readFields(v:unknown,detail:boolean):Field[]{
 if(!Array.isArray(v)||v.length<1||v.length>6)throw Error(INVALID_REVIEW)
 const out:Field[]=[]
 const selectorRule=detail?/^(?:title|(?:h[1-6]|p|span|strong|time)[.#][A-Za-z_][A-Za-z0-9_-]{0,32})$/:/^(?:h[1-6]|p|span|strong|time|td)\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/
 for(const f of v){
  if(!only(f,['name','selector'])||!fieldName(f.name,48)||!exact(selectorRule,f.selector)||sensitive.test(f.selector)||out.some(q=>q.name===f.name||q.selector===f.selector))throw Error(INVALID_REVIEW)
  out.push({name:f.name,selector:f.selector})
 }
 return out
}

export function readDetailRecoveryReview(raw:unknown,ctx:RecoveryContext):DetailRecoveryReview{
 const contextOk=ownerId(ctx.owner)&&(ctx.runOwner===undefined||ctx.runOwner===ctx.owner)&&canReviewDetailRecovery({id:ctx.id,sourceTaskId:ctx.owner,fetchUnit:ctx.fetchUnit,requestedEngine:ctx.requestedEngine,actual:ctx.actual,state:ctx.state,reason:ctx.reason,next:ctx.next,pageTotal:ctx.pageTotal,request:ctx.request},ctx.owner)
 if(!contextOk||!only(raw,REVIEW_KEYS))throw Error(INVALID_REVIEW)
 if(raw.previousRunId!==ctx.id||!runId(raw.previousRunId)||raw.owner!==ctx.owner||!ownerId(raw.owner))throw Error(INVALID_REVIEW)
 if(raw.previousState!==ctx.state||(raw.previousState!=='stopped'&&raw.previousState!=='failed')||raw.reason!==ctx.reason||!isAllowedRecoveryTerminal(raw.previousState,raw.reason))throw Error(INVALID_REVIEW)
 if(!hash(raw.reviewRevision)||!hash(raw.sourceRevision)||!fieldName(raw.name,80)||raw.engine!=='static-detail'||!siteId(raw.siteId)||!originId(raw.origin)||!path(raw.sourcePath))throw Error(INVALID_REVIEW)
 const sourceAddress=ordinaryAddress(raw.origin+raw.sourcePath)
 if(sourceAddress?.origin!==raw.origin)throw Error(INVALID_REVIEW)
 if(!Number.isSafeInteger(raw.totalItems)||Number(raw.totalItems)<1||Number(raw.totalItems)>8||!Number.isSafeInteger(raw.committedCount)||Number(raw.committedCount)<0||Number(raw.committedCount)>=Number(raw.totalItems))throw Error(INVALID_REVIEW)
 if(raw.committedCount!==ctx.next||raw.totalItems!==ctx.pageTotal||!Array.isArray(raw.items)||raw.items.length!==raw.totalItems-raw.committedCount)throw Error(INVALID_REVIEW)
 let items:DetailProgress[]
 try{items=readDetailItems(raw.items.map(x=>{if(!only(x,['rowIndex','target']))throw Error(INVALID_REVIEW);return {...x,state:'pending'}}),raw.items.length,0)}catch{throw Error(INVALID_REVIEW)}
 if(items.some(x=>x.target===raw.sourcePath||ordinaryAddress(raw.origin+x.target)?.origin!==raw.origin))throw Error(INVALID_REVIEW)
 return {previousRunId:raw.previousRunId,previousState:raw.previousState,reason:raw.reason as DetailRecoveryReview['reason'],owner:raw.owner,reviewRevision:raw.reviewRevision,name:raw.name,origin:raw.origin,siteId:raw.siteId,engine:'static-detail',sourcePath:raw.sourcePath,sourceRevision:raw.sourceRevision,parentFields:readFields(raw.parentFields,false),detailFields:readFields(raw.detailFields,true),items:items.map(({rowIndex,target})=>({rowIndex,target})),committedCount:raw.committedCount as number,totalItems:raw.totalItems as number}
}

export function sortedSelectedIndices(rowIndices:readonly number[],review:DetailRecoveryReview):number[]{
 if(!Array.isArray(rowIndices)||rowIndices.length<1||rowIndices.length>review.items.length)throw Error('请至少选择一项本次审阅的未入库详情。')
 const sorted=[...rowIndices].sort((a,b)=>a-b)
 const eligible=new Set(review.items.map(x=>x.rowIndex))
 for(let i=0;i<sorted.length;i++){const v=sorted[i]!;if(!Number.isSafeInteger(v)||v<0||v>119||!eligible.has(v)||(i>0&&v===sorted[i-1]))throw Error('所选行不属于本次审阅的未入库项。')}
 return sorted
}

export function confirmDetailRecoveryDraft(raw:unknown,review:DetailRecoveryReview,rowIndices:readonly number[]):DetailRecoveryDraft{
 const sorted=sortedSelectedIndices(rowIndices,review)
 const byRow=new Map(review.items.map(x=>[x.rowIndex,x] as const))
 const expected=sorted.map(ri=>byRow.get(ri)!)
 if(!object(raw))throw Error(INVALID_DRAFT)
 let j:DetailRecoveryDraft
 try{
  const checked=verifyOwnedRun(raw as unknown as DetailRecoveryDraft,review.owner,undefined,'static-detail')
  j=checked
 }catch{throw Error(INVALID_DRAFT)}
 if(j.id===review.previousRunId||j.sourceTaskId!==review.owner||j.requestedEngine!=='static-detail'||j.actual!=='')throw Error(INVALID_DRAFT)
 if(j.state!=='draft'||j.fetchUnit!=='detail'||j.next!==0||j.rows!==0||j.request!==''||j.reason!=='')throw Error(INVALID_DRAFT)
 if(typeof j.name!=='string'||j.pageTotal!==expected.length)throw Error(INVALID_DRAFT)
 if(j.operation!=='detail-recovery'||j.detailRecoveryFrom!==review.previousRunId||j.replayedFrom!==review.previousRunId)throw Error(INVALID_DRAFT)
 let items:DetailProgress[]
 try{items=readDetailItems(j.detailItems,j.pageTotal,0)}catch{throw Error(INVALID_DRAFT)}
 if(items.some((x,i)=>x.state!=='pending'||x.rowIndex!==expected[i]!.rowIndex||x.target!==expected[i]!.target))throw Error(INVALID_DRAFT)
 return {...j,fetchUnit:'detail',operation:'detail-recovery',detailItems:items}
}
