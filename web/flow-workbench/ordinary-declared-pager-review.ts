import type {WorkflowDocV2,FlowSample,LoopNode,ClickNode,SelectorKind} from './dsl'
import type {GrantedView} from './ordinary-view-fields'
import {ordinaryAddress,projectOrdinary} from './ordinary-task-projection'
import {ordinaryPagerLocator} from './ordinary-pager-locator'
import {sameApprovedPrefix} from './ordinary-approved-pager'
import {pickedPagerXPath} from './ordinary-picked-pager-xpath'

export const NATIVE_REVIEW_CONTEXT_KIND='ordinary-native-granted' as const
export const DECLARED_PAGER_PAIR_KEY='pager'
export const DECLARED_PAGER_PAIR_TITLE='同步核对翻页容器及点击步骤'

const FIXED_PAGER_CLASS=/^a\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/
const REVISION=/^[a-f0-9]{64}$/

export type OrdinaryNativeReviewContext={kind:typeof NATIVE_REVIEW_CONTEXT_KIND;view:GrantedView|null}

export function ordinaryNativeReviewContext(view:GrantedView|null):OrdinaryNativeReviewContext{
 return {kind:NATIVE_REVIEW_CONTEXT_KIND,view}
}

export type OrdinaryPagerPair={
 pagerId:string
 clickId:string
 pagerKind:SelectorKind
 pagerValue:string
 clickKind:SelectorKind
 clickValue:string
 oldSelector:string
}

export type DeclaredPagerChoice={kind:SelectorKind;value:string;example:string}

export type DeclaredPagerIssue={
 key:string
 title:string
 message:string
 before:string
 choices:DeclaredPagerChoice[]
 kind:'field'|'pager'|'click'
 node:string
 field?:string
 pair?:OrdinaryPagerPair
}

export type OrdinaryNativeEvidence={
 kind:typeof NATIVE_REVIEW_CONTEXT_KIND
 status:'verified'|'candidate'|'blocked'|'no-pager'
 seal:string
 oldSelector:string|null
 declaredSelector:string|null
 reason:string
 message:string
}

type InspectOutcome=
 | {status:'verified';selector:string;pair:OrdinaryPagerPair}
 | {status:'candidate';oldSelector:string;selector:string;pair:OrdinaryPagerPair;choice:DeclaredPagerChoice;before:string;node:string}
 | {status:'blocked';reason:string;before?:string;node?:string}

function hash64(text:string){
 let h=0xcbf29ce484222325n
 for(let i=0;i<text.length;i++){h^=BigInt(text.charCodeAt(i));h=BigInt.asUintN(64,h*0x100000001b3n)}
 return h.toString(16).padStart(16,'0')
}

function viewFacts(view:GrantedView|null|undefined){
 if(!view||typeof view!=='object')return null
 const fields=Array.isArray(view.fields)?view.fields.map(f=>[typeof f?.name==='string'?f.name:null,typeof f?.selector==='string'?f.selector:null]):null
 const next=view.next&&typeof view.next==='object'?{selector:typeof view.next.selector==='string'?view.next.selector:null,target:typeof view.next.target==='string'?view.next.target:null,label:typeof view.next.label==='string'?view.next.label:null}:null
 return {
  inspectionKey:typeof view.inspectionKey==='string'?view.inspectionKey:null,
  path:typeof view.path==='string'?view.path:null,
  list:typeof view.list==='string'?view.list:null,
  fields,
  next,
  pagerPaths:Array.isArray(view.pagerPaths)?view.pagerPaths.map(p=>typeof p==='string'?p:String(p)):null
 }
}

export function nativeReviewContextKey(context:OrdinaryNativeReviewContext|undefined){
 if(context===undefined)return null
 const view=context&&typeof context==='object'?viewFacts(context.view):null
 return JSON.stringify({kind:context&&typeof context==='object'?context.kind??null:null,view})
}

export function nativeEvidenceSeal(doc:WorkflowDocV2,sample:FlowSample,context:OrdinaryNativeReviewContext|undefined){
 const view=context&&typeof context==='object'?viewFacts(context.view):null
 const kind=context&&typeof context==='object'?context.kind??null:null
 return hash64(JSON.stringify({kind,view,doc,sample:{url:sample.url,html:sample.html}}))
}

function pagerNodes(doc:WorkflowDocV2):{pager:LoopNode;click:ClickNode}|null{
 const root=doc.root
 if(root.jsonApi?.enabled||root.children.length!==1)return null
 const top=root.children[0]
 if(!top||top.type!=='loop'||top.loopType!=='FixedItem'||top.children.length!==2||top.children[1]?.type!=='click')return null
 const list=top.children[0]
 if(!list||list.type!=='loop'||list.loopType!=='VariableItemList')return null
 return {pager:top,click:top.children[1]}
}

export function inspectOrdinaryDeclaredPager(doc:WorkflowDocV2,sample:FlowSample,context:OrdinaryNativeReviewContext):InspectOutcome{
 const nodes=pagerNodes(doc)
 const pager=nodes?.pager,click=nodes?.click
 const before=()=>pager&&click?`${pager.locator?.kind??''}:${pager.locator?.value??''} / ${click.locator?.kind??''}:${click.locator?.value??''}`:''
 const blocked=(reason:string):InspectOutcome=>({status:'blocked',reason,...(before()?{before:before()}:{}),...(pager&&click?{node:pager.id+'->'+click.id}:{})})
 if(!pager||!click)return blocked('当前不是普通固定翻页结构')
 if(!context||typeof context!=='object'||context.kind!==NATIVE_REVIEW_CONTEXT_KIND||!Object.hasOwn(context,'view'))return blocked('普通 native 上下文无效')
 const view=context.view
 if(!view||typeof view!=='object')return blocked('当前没有可用的真实授权视口')
 if(typeof doc.root?.url!=='string'||doc.root.url!==sample.url)return blocked('当前来源与草稿网址不一致')
 let projection:ReturnType<typeof projectOrdinary>
 try{projection=projectOrdinary(doc,[sample.url])}catch(e){return blocked('普通投影不合法：'+((e as Error)?.message??'未知原因'))}
 const pagination=projection.pagination
 if(!pagination)return blocked('草稿没有可核对的已声明固定翻页')
 const addr=ordinaryAddress(sample.url)
 if(!addr)return blocked('来源不是已授权的本机固定静态页')
 if(pagination.declaredTarget===undefined)return blocked('草稿没有发布方声明的翻页目标')
 if(pagination.approvedPaths===undefined)return blocked('草稿未锁定普通翻页固定路径')
 const locked=pager.ordinaryApprovedPagerPaths
 if(typeof pager.ordinaryDeclaredTarget!=='string'||pager.ordinaryDeclaredTarget!==pagination.declaredTarget)return blocked('草稿原声明目标缺失或已变化')
 if(!Array.isArray(locked)||locked.length!==pagination.approvedPaths.length||locked.some((p,i)=>p!==pagination.approvedPaths![i]))return blocked('草稿未锁定普通翻页固定路径或锁定路径已变化')
 if(typeof view.inspectionKey!=='string'||view.inspectionKey.length!==64||!REVISION.test(view.inspectionKey))return blocked('当前授权视口缺少严格 64 位小写十六进制的核对编号')
 if(view.path!==addr.pathname)return blocked('当前授权视口来源与草稿网址不一致')
 if(view.list!==projection.list)return blocked('当前授权视口公开列表与草稿投影不一致')
 if(!Array.isArray(view.fields)||projection.fields.some(f=>f.scope==='page'||!view.fields!.some(col=>col&&typeof col.selector==='string'&&col.selector===f.selector)))return blocked('当前公开字段未包含草稿已有列表字段')
 const edge=view.next
 if(!edge||typeof edge!=='object')return blocked('当前授权视口没有已声明的下一页锚点')
 if(typeof edge.selector!=='string'||FIXED_PAGER_CLASS.exec(edge.selector)?.[0]!==edge.selector)return blocked('当前声明的下一页控件不是固定 a.class（不接受按钮或其他定位）')
 if(typeof edge.target!=='string'||edge.target!==pagination.declaredTarget)return blocked('当前声明的下一页目标与草稿原目标不一致')
 if(!sameApprovedPrefix(locked,view.pagerPaths,addr.pathname,edge.target,pagination.maxPages,edge.selector))return blocked('已锁定固定路径前缀与当前声明不一致或未锁定')
 const oldPager=ordinaryPagerLocator(pager.locator?.kind,pager.locator?.value,true)
 const oldClick=ordinaryPagerLocator(click.locator?.kind,click.locator?.value,true)
 if(!oldPager||!oldClick||oldPager!==oldClick||FIXED_PAGER_CLASS.exec(oldPager)?.[0]!==oldPager)return blocked('原翻页容器与点击步骤定位不是同一个固定 a.class')
 const pagerLoc=pager.locator,clickLoc=click.locator
 if(!pagerLoc||!clickLoc)return blocked('原翻页容器或点击步骤缺少定位')
 const oldXPath=pickedPagerXPath(oldPager)
 const form=(loc:{kind:SelectorKind;value:string}|undefined)=>!loc||!oldXPath?null:loc.kind==='css'&&loc.value===oldPager?'css':loc.kind==='xpath'&&loc.value===oldXPath?'xpath':null
 const pagerForm=form(pagerLoc),clickForm=form(clickLoc)
 if(!pagerForm||!clickForm)return blocked('原翻页定位不是已支持的 CSS 或固定 XPath 表达')
 const pair:OrdinaryPagerPair={pagerId:pager.id,clickId:click.id,pagerKind:pagerLoc.kind,pagerValue:pagerLoc.value,clickKind:clickLoc.kind,clickValue:clickLoc.value,oldSelector:oldPager}
 if(oldPager===edge.selector)return {status:'verified',selector:oldPager,pair}
 const label=typeof edge.label==='string'?edge.label.slice(0,48):''
 let choice:DeclaredPagerChoice
 if(pagerForm==='xpath'){
  const xp=pickedPagerXPath(edge.selector)
  if(!xp)return blocked('无法表达固定 XPath 等价定位')
  choice={kind:'xpath',value:xp,example:label}
 }else choice={kind:'css',value:edge.selector,example:label}
 return {status:'candidate',oldSelector:oldPager,selector:edge.selector,pair,choice,before:`${pagerLoc.kind}:${pagerLoc.value} / ${clickLoc.kind}:${clickLoc.value}`,node:pager.id+'->'+click.id}
}

export function diagnoseDeclaredPagerNative(doc:WorkflowDocV2,sample:FlowSample,context:OrdinaryNativeReviewContext,hasPager:boolean):{evidence:OrdinaryNativeEvidence;issue?:DeclaredPagerIssue}{
 const seal=nativeEvidenceSeal(doc,sample,context)
 if(!hasPager)return {evidence:{kind:NATIVE_REVIEW_CONTEXT_KIND,status:'no-pager',seal,oldSelector:null,declaredSelector:null,reason:'',message:'当前草稿没有已启用的固定翻页，不会新增翻页建议；字段检查沿用原确定性诊断，未验证当前页以后。'}}
 const outcome=inspectOrdinaryDeclaredPager(doc,sample,context)
 if(outcome.status==='verified')return {
  evidence:{kind:NATIVE_REVIEW_CONTEXT_KIND,status:'verified',seal,oldSelector:outcome.selector,declaredSelector:outcome.selector,reason:'',message:`真实核对通过：当前授权视口声明的翻页容器与点击步骤均为 ${outcome.selector}，与草稿原定位一致。这是真实声明的定位，不是 DOM 猜测；未验证当前页以后。`}
 }
 if(outcome.status==='candidate')return {
  evidence:{kind:NATIVE_REVIEW_CONTEXT_KIND,status:'candidate',seal,oldSelector:outcome.oldSelector,declaredSelector:outcome.selector,reason:'',message:`真实声明定位：当前授权视口声明的固定翻页为 ${outcome.selector}，草稿原定位为 ${outcome.oldSelector}；需手动选择下方唯一成对同步项，未修改且未验证当前页以后。`},
  issue:{
   key:DECLARED_PAGER_PAIR_KEY,
   title:DECLARED_PAGER_PAIR_TITLE,
   message:`当前授权视口声明的固定翻页位置为 ${outcome.selector}，草稿原定位为 ${outcome.oldSelector}；选择后会把翻页容器和点击步骤一并同步修改，不改变目标、页数、字段、条件、已锁定路径或节点编号。真实声明的定位仅限当前页，未验证当前页以后。`,
   before:outcome.before,
   choices:[outcome.choice],
   kind:'pager',
   node:outcome.node,
   pair:outcome.pair
  }
 }
 return {
  evidence:{kind:NATIVE_REVIEW_CONTEXT_KIND,status:'blocked',seal,oldSelector:null,declaredSelector:null,reason:outcome.reason,message:`未修改：${outcome.reason}。真实声明的定位未确认；未验证当前页以后。`},
  issue:{key:DECLARED_PAGER_PAIR_KEY,title:'翻页容器及点击步骤核对',message:`未修改：${outcome.reason}。不提供候选；未验证当前页以后。`,before:outcome.before??'',choices:[],kind:'pager',node:outcome.node??''}
 }
}

export function sameOrdinaryNativeEvidence(a:OrdinaryNativeEvidence|undefined,b:OrdinaryNativeEvidence|undefined){
 if(!a||!b)return a===b
 return a.kind===b.kind&&a.status===b.status&&a.seal===b.seal&&a.oldSelector===b.oldSelector&&a.declaredSelector===b.declaredSelector&&a.reason===b.reason&&a.message===b.message
}

export function patchOrdinaryDeclaredPagerPair(
 doc:WorkflowDocV2,
 sample:FlowSample,
 report:{issues:readonly DeclaredPagerIssue[];native?:OrdinaryNativeEvidence},
 key:string,
 value:string,
 context:OrdinaryNativeReviewContext|undefined
):WorkflowDocV2{
 if(!context||typeof context!=='object'||context.kind!==NATIVE_REVIEW_CONTEXT_KIND)throw Error('缺少当前真实授权视口证据，未修改翻页。')
 if(key!==DECLARED_PAGER_PAIR_KEY||typeof value!=='string'||!value)throw Error('只能成对同步翻页容器和点击步骤，未修改。')
 const evidence=report.native
 if(!evidence||evidence.kind!==NATIVE_REVIEW_CONTEXT_KIND||evidence.status!=='candidate')throw Error('报告不是当前真实授权视口的翻页同步候选或已过期，请重查。')
 if(evidence.seal!==nativeEvidenceSeal(doc,sample,context))throw Error('当前草稿、样本或真实授权视口已变化，请重新检查。')
 if(!sameOrdinaryNativeEvidence(evidence,diagnoseDeclaredPagerNative(doc,sample,context,true).evidence))throw Error('报告身份与当前真实授权视口不一致，请重新检查。')
 const outcome=inspectOrdinaryDeclaredPager(doc,sample,context)
 if(outcome.status!=='candidate'||outcome.choice.value!==value||outcome.selector!==evidence.declaredSelector||outcome.oldSelector!==evidence.oldSelector)throw Error('翻页建议已过期或被篡改，请重查。')
 const pagerIssues=report.issues.filter(i=>i&&(i.kind==='pager'||i.kind==='click'))
 if(pagerIssues.length!==1)throw Error('报告包含单边或重复的翻页检查项，拒绝应用。')
 const issue=pagerIssues[0]!
 if(issue.key!==key||issue.kind!=='pager'||issue.title!==DECLARED_PAGER_PAIR_TITLE||issue.field!==undefined||issue.node!==outcome.node||issue.before!==outcome.before||!issue.pair||JSON.stringify(issue.pair)!==JSON.stringify(outcome.pair))throw Error('报告中的翻页项身份或原值与当前草稿不一致，拒绝应用。')
 if(!Array.isArray(issue.choices)||issue.choices.length!==1)throw Error('翻页同步候选不是唯一成对项，拒绝应用。')
 const choice=issue.choices[0]!
 if(!choice||choice.kind!==outcome.choice.kind||choice.value!==outcome.choice.value||choice.example!==outcome.choice.example)throw Error('翻页同步候选已被篡改，请重查。')
 const nodes=pagerNodes(doc)
 if(!nodes||nodes.pager.id!==outcome.pair.pagerId||nodes.click.id!==outcome.pair.clickId||nodes.pager.locator?.kind!==outcome.pair.pagerKind||nodes.pager.locator?.value!==outcome.pair.pagerValue||nodes.click.locator?.kind!==outcome.pair.clickKind||nodes.click.locator?.value!==outcome.pair.clickValue)throw Error('原翻页节点编号或定位已变化，请重查。')
 const next=structuredClone(doc)
 const nextNodes=pagerNodes(next)
 if(!nextNodes||nextNodes.pager.id!==outcome.pair.pagerId||nextNodes.click.id!==outcome.pair.clickId)throw Error('翻页节点结构已变化。')
 nextNodes.pager.locator={kind:choice.kind,value:choice.value}
 nextNodes.click.locator={kind:choice.kind,value:choice.value}
 projectOrdinary(next,[sample.url])
 return next
}