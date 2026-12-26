import type {WorkflowDocV2,FlowSample} from './dsl'
import {diagnoseOrdinaryRules} from './ordinary-rule-review'
import type {RuleIssue} from './ordinary-rule-review'
import {sameOrdinaryNativeEvidence,type OrdinaryNativeEvidence,type OrdinaryNativeReviewContext} from './ordinary-declared-pager-review'

export const LOCAL_REVIEW_COMMAND='ordinary_local_review_v1'
export const LOCAL_REVIEW_HOST='127.0.0.1'
export const LOCAL_REVIEW_PATH='/opensilk-rule-review-v1'
export const LOCAL_REVIEW_PORT_MIN=49152
export const LOCAL_REVIEW_PORT_MAX=65535
export const LOCAL_REVIEW_MAX_BYTES=8192
export const LOCAL_REVIEW_VERSION=1

export type LocalReviewHost=(command:string,args?:Record<string,unknown>)=>Promise<unknown>
export type OrdinaryLocalReport={issues:RuleIssue[];checked:number;rows:number;pagination:boolean;native?:OrdinaryNativeEvidence}
export type LocalReviewKind='field'|'pager'|'click'
export type LocalReviewLocatorKind='css'|'xpath'
export type LocalReviewShape='tag'|'class'|'id'|'other'
export type LocalReviewCandidate={id:number;locatorKind:LocalReviewLocatorKind;shape:LocalReviewShape}
export type LocalReviewGroup={id:number;kind:LocalReviewKind;candidates:LocalReviewCandidate[]}
export type LocalReviewRequest={version:1;requestId:string;rows:number;checked:number;groups:LocalReviewGroup[]}
export type LocalReviewRecommendation={groupId:number;candidateId:number}
export type LocalReviewResponse={version:1;requestId:string;recommendations:LocalReviewRecommendation[]}
export type LocalReviewBinding={key:string;groupId:number;candidateId:number;value:string}

type RandomSource={getRandomValues(array:Uint8Array):Uint8Array}
const isObject=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)
const exactKeys=(v:Record<string,unknown>,keys:readonly string[])=>Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k))
const encoder=new TextEncoder()

export function localReviewByteLength(text:string){return encoder.encode(text).length}

function isAsciiDigits(raw:unknown,length:number,firstNonZero:boolean):raw is string{
 if(typeof raw!=='string'||raw.length!==length)return false
 for(let i=0;i<length;i++){
  const code=raw.charCodeAt(i)
  if(code<48||code>57||(firstNonZero&&i===0&&code===48))return false
 }
 return true
}

export function isLocalReviewRequestId(raw:unknown):raw is string{
 if(typeof raw!=='string'||raw.length!==32)return false
 for(let i=0;i<raw.length;i++){
  const code=raw.charCodeAt(i)
  if(!((code>=48&&code<=57)||(code>=97&&code<=102)))return false
 }
 return true
}

export function parseLocalReviewPort(raw:string):number|null{
 if(!isAsciiDigits(raw,5,true))return null
 const port=Number(raw)
 return port>=LOCAL_REVIEW_PORT_MIN&&port<=LOCAL_REVIEW_PORT_MAX?port:null
}

export function createLocalReviewRequestId(source?:RandomSource){
 const c=source??(globalThis.crypto as RandomSource|undefined)
 if(!c||typeof c.getRandomValues!=='function')throw Error('本机安全随机数不可用。')
 const bytes=new Uint8Array(16);c.getRandomValues(bytes)
 let out=''
 for(const b of bytes)out+=b.toString(16).padStart(2,'0')
 return out
}

const CSS_TAG=/^[a-z][a-z0-9]{0,15}$/
const CSS_CLASS=/^[a-z][a-z0-9]{0,15}\.[A-Za-z][A-Za-z0-9_-]{0,32}$/
const CSS_ID=/^[a-z][a-z0-9]{0,15}#[A-Za-z][A-Za-z0-9_-]{0,32}$/
const XPATH_TAG=/^(?:\.\/\/|\/\/)[a-z][a-z0-9]{0,15}$/
const XPATH_CLASS=/^(?:\.\/\/|\/\/)[a-z][a-z0-9]{0,15}\[contains\(concat\(" ",normalize-space\(@class\)," "\)," [A-Za-z][A-Za-z0-9_-]{0,32} "\)\]$/
const XPATH_ID=/^(?:\.\/\/|\/\/)[a-z][a-z0-9]{0,15}\[@id="[A-Za-z][A-Za-z0-9_-]{0,32}"\]$/

export function localReviewShape(kind:LocalReviewLocatorKind,value:string):LocalReviewShape{
 if(kind==='css'){
  if(CSS_TAG.test(value))return 'tag'
  if(CSS_CLASS.test(value))return 'class'
  if(CSS_ID.test(value))return 'id'
  return 'other'
 }
 if(XPATH_TAG.test(value))return 'tag'
 if(XPATH_CLASS.test(value))return 'class'
 if(XPATH_ID.test(value))return 'id'
 return 'other'
}

function groupsFor(report:OrdinaryLocalReport){
 if(!isObject(report)||!Array.isArray(report.issues)||report.issues.length>34)throw Error('当前检查项超出本机协议范围。')
 if(!Number.isInteger(report.rows)||report.rows<1||report.rows>12)throw Error('当前样本行数不在可发送范围。')
 if(!Number.isInteger(report.checked)||report.checked<0||report.checked>32)throw Error('当前核对字段数不在可发送范围。')
 const groups:{issue:RuleIssue;group:LocalReviewGroup}[]=[]
 for(const issue of report.issues){
  if(!isObject(issue)||!['field','pager','click'].includes(issue.kind)||!Array.isArray(issue.choices))throw Error('当前检查项结构无效。')
  if(!issue.choices.length)continue
  if(issue.choices.length>3)throw Error('当前候选数量超出本机协议范围。')
  const candidates:LocalReviewCandidate[]=issue.choices.map((choice,index)=>{
   if(!isObject(choice)||(choice.kind!=='css'&&choice.kind!=='xpath')||typeof choice.value!=='string'||!choice.value)throw Error('当前候选定位类型无效。')
   return {id:index+1,locatorKind:choice.kind,shape:localReviewShape(choice.kind,choice.value)}
  })
  groups.push({issue,group:{id:groups.length+1,kind:issue.kind,candidates}})
  if(groups.length>34)throw Error('当前检查项超出本机协议范围。')
 }
 return groups
}

export function localReviewRequestJson(request:LocalReviewRequest){
 return JSON.stringify({
  version:LOCAL_REVIEW_VERSION,
  requestId:request.requestId,
  rows:request.rows,
  checked:request.checked,
  groups:request.groups.map(g=>({id:g.id,kind:g.kind,candidates:g.candidates.map(c=>({id:c.id,locatorKind:c.locatorKind,shape:c.shape}))}))
 })
}

export function buildLocalReviewRequest(report:OrdinaryLocalReport,requestId:string):LocalReviewRequest{
 if(!isLocalReviewRequestId(requestId))throw Error('本机请求编号无效。')
 const groups=groupsFor(report).map(x=>x.group)
 if(!groups.length)throw Error('当前没有本地已核对的候选，不会请求本机服务。')
 const request:LocalReviewRequest={version:LOCAL_REVIEW_VERSION,requestId,rows:report.rows,checked:report.checked,groups}
 if(localReviewByteLength(localReviewRequestJson(request))>LOCAL_REVIEW_MAX_BYTES)throw Error('本机请求超过 8 KiB 上限。')
 return request
}

export function parseLocalReviewResponse(raw:unknown,request:LocalReviewRequest):LocalReviewResponse{
 if(!isObject(raw)||!exactKeys(raw,['version','requestId','recommendations']))throw Error('本机服务响应结构无效。')
 if(!isLocalReviewRequestId(request.requestId)||!isLocalReviewRequestId(raw.requestId)||raw.requestId!==request.requestId||raw.version!==LOCAL_REVIEW_VERSION)throw Error('本机服务响应与当前请求不一致。')
 if(!Array.isArray(raw.recommendations)||raw.recommendations.length>request.groups.length)throw Error('本机服务响应结构无效。')
 const recommendations:LocalReviewRecommendation[]=[],seen=new Set<number>()
 for(const item of raw.recommendations){
  if(!isObject(item)||!exactKeys(item,['groupId','candidateId']))throw Error('本机服务响应结构无效。')
  const{groupId,candidateId}=item
  if(typeof groupId!=='number'||!Number.isInteger(groupId)||typeof candidateId!=='number'||!Number.isInteger(candidateId))throw Error('本机服务响应结构无效。')
  const group=request.groups.find(g=>g.id===groupId)
  if(!group||seen.has(groupId)||!group.candidates.some(c=>c.id===candidateId))throw Error('本机服务响应引用了无效候选。')
  seen.add(groupId);recommendations.push({groupId,candidateId})
 }
 return{version:LOCAL_REVIEW_VERSION,requestId:request.requestId,recommendations}
}

export function bindLocalReviewRecommendations(report:OrdinaryLocalReport,request:LocalReviewRequest,response:LocalReviewResponse):Record<string,LocalReviewBinding>{
 if(!isLocalReviewRequestId(request.requestId)||!isLocalReviewRequestId(response.requestId)||response.version!==LOCAL_REVIEW_VERSION||response.requestId!==request.requestId)throw Error('本机服务响应与当前请求不一致。')
 const groups=groupsFor(report)
 if(groups.length!==request.groups.length)throw Error('本机候选已变化。')
 for(const{group}of groups){
  const sent=request.groups.find(g=>g.id===group.id)
  if(!sent||sent.kind!==group.kind||sent.candidates.length!==group.candidates.length)throw Error('本机候选已变化。')
  for(let i=0;i<group.candidates.length;i++){
   const a=group.candidates[i],b=sent.candidates[i]
   if(!a||!b||a.id!==b.id||a.locatorKind!==b.locatorKind||a.shape!==b.shape)throw Error('本机候选已变化。')
  }
 }
 const out:Record<string,LocalReviewBinding>={}
 for(const rec of response.recommendations){
  const found=groups.find(g=>g.group.id===rec.groupId)
  if(!found)throw Error('本机服务响应引用了无效候选。')
  const choice=found.issue.choices[rec.candidateId-1]
  if(!choice)throw Error('本机服务响应引用了无效候选。')
  out[found.issue.key]={key:found.issue.key,groupId:rec.groupId,candidateId:rec.candidateId,value:choice.value}
 }
 return out
}

export function verifyLocalReviewPicks(doc:WorkflowDocV2,sample:FlowSample,report:OrdinaryLocalReport,selected:Record<string,string>,owner:Document,nativeContext?:OrdinaryNativeReviewContext){
 const fresh=diagnoseOrdinaryRules(doc,sample,owner,nativeContext)
 if(fresh.rows!==report.rows||fresh.checked!==report.checked||fresh.issues.length!==report.issues.length)throw Error('样本或规则已变化，请重新检查后再应用。')
 if(!sameOrdinaryNativeEvidence(report.native,fresh.native))throw Error('当前真实授权视口或样本已变化，请重新检查后再应用。')
 for(const[key,value]of Object.entries(selected)){
  if(!value)continue
  const before=report.issues.find(i=>i.key===key),after=fresh.issues.find(i=>i.key===key)
  if(!before||!after||before.kind!==after.kind||before.before!==after.before||before.node!==after.node||before.field!==after.field||JSON.stringify(before.pair??null)!==JSON.stringify(after.pair??null))throw Error('建议已过期，请重查。')
  const oldChoice=before.choices.find(c=>c.value===value),newChoice=after.choices.find(c=>c.value===value)
  if(!oldChoice||!newChoice||oldChoice.kind!==newChoice.kind)throw Error('建议已过期，请重查。')
 }
 return fresh
}