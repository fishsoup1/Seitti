import {ordinaryAddress} from './ordinary-task-projection'
import {readDetailItems,type DetailProgress} from './ordinary-detail-run'
import {verifyOwnedRun} from './ordinary-task-overview'
const sensitive=/credential|password|passwd|username|session|token|secret|account|cookie|authori[sz]ation|api[-_. ]?key|private[-_. ]?key|密码|账号|帐号|账户|密钥|凭据|口令|验证码/i
const exact=(r:RegExp,x:unknown):x is string=>typeof x==='string'&&r.exec(x)?.[0]===x
const path=(s:unknown):s is string=>exact(/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.html$/,s)&&s.length<=160&&!sensitive.test(s)
const id=(s:unknown):s is string=>exact(/^[a-f0-9]{32}$/,s)
const hash=(s:unknown):s is string=>exact(/^[a-f0-9]{64}$/,s)
const ownerId=(s:unknown):s is string=>exact(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/,s)
const object=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x)
const only=(x:unknown,ks:string[]):x is Record<string,unknown>=>object(x)&&Object.keys(x).length===ks.length&&ks.every(k=>Object.hasOwn(x,k))
type Field={name:string;selector:string}
export type DetailReplayReview={previousRunId:string;previousState:'completed'|'stopped';owner:string;reviewRevision:string;name:string;origin:string;siteId:string;engine:'static-detail';sourcePath:string;sourceRevision:string;parentFields:Field[];detailFields:Field[];items:{rowIndex:number;target:string}[]}
const name=(x:unknown,n:number):x is string=>exact(/^[A-Za-z0-9\u3400-\u9fff _.\-]+$/,x)&&x.length>=1&&x.length<=n&&x.trim()===x&&!sensitive.test(x)&&!['prototype','constructor','__proto__'].includes(x.toLowerCase())
function fields(v:unknown,detail:boolean):Field[]{
 if(!Array.isArray(v)||v.length<1||v.length>6)throw Error('历史字段回执无效。')
 const out:Field[]=[]
 for(const f of v){if(!only(f,['name','selector'])||!name(f.name,48)||!exact(detail?/^(?:title|(?:h[1-6]|p|span|strong|time)[.#][A-Za-z_][A-Za-z0-9_-]{0,32})$/:/^(?:h[1-6]|p|span|strong|time|td)\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/,f.selector)||sensitive.test(f.selector)||out.some(q=>q.name===f.name||q.selector===f.selector))throw Error('历史字段回执无效。');out.push({name:f.name,selector:f.selector})}
 return out
}
export function readDetailReplay(raw:unknown,expected:string,owner:string,state:string):DetailReplayReview{
 const k=['previousRunId','previousState','owner','reviewRevision','name','origin','siteId','engine','sourcePath','sourceRevision','parentFields','detailFields','items']
 if(!id(expected)||!ownerId(owner)||!only(raw,k)||raw.previousRunId!==expected||raw.owner!==owner||(state!=='completed'&&state!=='stopped')||raw.previousState!==state||!hash(raw.reviewRevision)||!hash(raw.sourceRevision)||!name(raw.name,80)||raw.engine!=='static-detail'||!exact(/^[A-Za-z0-9_-]{3,64}$/,raw.siteId)||typeof raw.origin!=='string'||!path(raw.sourcePath)||ordinaryAddress(raw.origin+raw.sourcePath)?.origin!==raw.origin||!Array.isArray(raw.items)||raw.items.length<1||raw.items.length>8)throw Error('历史详情审阅与当前任务或原运行不符。')
 const items=readDetailItems(raw.items.map(x=>{if(!only(x,['rowIndex','target']))throw Error('历史所选行无效。');return {...x,state:'pending'}}),raw.items.length,0)
 if(items.some(x=>x.target===raw.sourcePath))throw Error('历史源与详情目标不符。')
 return {previousRunId:expected,previousState:state,owner,reviewRevision:raw.reviewRevision,name:raw.name,origin:raw.origin,siteId:raw.siteId,engine:'static-detail',sourcePath:raw.sourcePath,sourceRevision:raw.sourceRevision,parentFields:fields(raw.parentFields,false),detailFields:fields(raw.detailFields,true),items:items.map(({rowIndex,target})=>({rowIndex,target}))}
}
type Receipt={id:string;sourceTaskId:string;requestedEngine:string;actual:string;state:string;next:number;rows:number;pageTotal:number;fetchUnit:string;replayedFrom:string;detailItems:DetailProgress[]}
export function confirmReplayDraft(raw:unknown,r:DetailReplayReview):Receipt{
 const j=verifyOwnedRun(raw as Receipt,r.owner,undefined,'static-detail')
 if(j.id===r.previousRunId||j.replayedFrom!==r.previousRunId||j.fetchUnit!=='detail'||j.state!=='draft'||j.actual!==''||j.next!==0||j.rows!==0||j.pageTotal!==r.items.length)throw Error('未确认新的独立详情运行草稿。')
 const items=readDetailItems(j.detailItems,j.pageTotal,0)
 if(items.some((x,i)=>x.state!=='pending'||x.target!==r.items[i]!.target||x.rowIndex!==r.items[i]!.rowIndex))throw Error('新草稿与本次审阅的原计划不一致。')
 return {...j,detailItems:items}
}
