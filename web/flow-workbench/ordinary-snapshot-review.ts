import type {WorkflowDocV2, FlowSample, SelectorKind} from './dsl'
import {queryElements} from './offline-eval-locators'
import {loadInertMarkup} from './ordinary-scroll'
import {applyCleaners} from './dsl-cleaners'
import {sampleLocalTime} from './ordinary-sample-clock'

// Work directly on bounded, reconstructed read-only text DOM. Never execute the workflow, follow a link,
// open a page, interpret a fingerprint/backup, or change stored rules based on an imported HTML file.
export function matchStaticElements(d:Document,kind:SelectorKind,s:string,p:Element|null){
 if(!s||s.length>320||!['css','xpath'].includes(kind)||/[|;$\\\\]/.test(s)||s.includes('::')||s.includes('..')||s.includes(':has('))throw Error('仅支持简单静态定位；原预览未变。')
 return queryElements(d,kind,s,p)
}
export function reviewOrdinarySnapshot(flow:WorkflowDocV2,sample:FlowSample,owner:Document,now=new Date()){
 const failure=(s:string):never=>{throw Error(s+'；原预览未变。')}
 if(!sample.html||sample.html.length>180000)failure('没有可用快照，或文件超出 180,000 字符')
 if(flow.root.children.length!==1||flow.root.jsonApi?.enabled)failure('仅支持当前页单一的普通文本列表')
 const loop=flow.root.children[0]
 if(!loop||loop.type!=='loop'||loop.loopType!=='VariableItemList'||!loop.locator||loop.children.length!==1)throw Error('需要一个标准列表和一个字段步骤；原预览未变。')
 const x=loop.children[0]
 if(!x||x.type!=='extract_data'||!x.useLoopItem||x.triggers.length||!x.fields.length||x.fields.length>32||flow.settings.dedupFields?.length)throw Error('仅支持无条件、无运行去重的 1–32 个普通列表字段；原预览未变。')
 const d=owner.implementation.createHTMLDocument('');loadInertMarkup(d,sample.html,owner)
 const match=(kind:SelectorKind,s:string,p:Element|null)=>matchStaticElements(d,kind,s,p)
 // Per-call cache of verified singleton raw text only; never shared across snapshots, versions or review runs.
 const rawCache=new Map<Element|null,Map<string,Map<string,string>>>()
 const nodes=match(loop.locator.kind,loop.locator.value,null)
 if(!nodes.length)failure('当前列表定位没有命中快照')
 const cap=loop.maxIterations??100;if(!Number.isInteger(cap)||cap<1)failure('列表上限无效')
 const total=Math.min(nodes.length,cap)
 const read=x.fields.map(f=>{
  if(f.multiple||f.inIframe||f.frameChain?.length||f.useBackup||f.allowDefault||f.allowSkip||f.cleaners.some(c=>!['Trim','HtmlDecode'].includes(c.type)))failure('字段「'+f.name+'」需要本地文本核对以外的规则')
  if(f.extractType==='GenerateFixedValue')return ()=>applyCleaners(f.fixedValue??'',f.cleaners)
  if(f.extractType==='GenerateCurrentDateTime')return ()=>applyCleaners(sampleLocalTime(now),f.cleaners)
  if(f.extractType==='ExtractPageURL')return ()=>applyCleaners(sample.url,f.cleaners)
  if(f.extractType!=='ExtractText')failure('字段「'+f.name+'」不是普通文本、固定值、采集时间或页面网址')
  return (row:Element,n:number)=>{
   const kind=f.selectorKind,s=f.useRelative?f.relativeSelector||'.':f.absSelector,scope=f.useRelative?row:null
   const cacheable=(kind==='css'||kind==='xpath')&&typeof s==='string'
   if(cacheable){const hit=rawCache.get(scope)?.get(kind);if(hit&&hit.has(s))return applyCleaners(hit.get(s)!,f.cleaners)}
   const found=match(kind,s,scope)
   if(found.length!==1||(f.useRelative&&!row.contains(found[0]!)))failure('第 '+(n+1)+' 行「'+f.name+'」'+(found.length>1?'命中多个元素':'未唯一命中当前范围'))
   const raw=found[0]!.textContent??''
   if(cacheable){let byKind=rawCache.get(scope);if(!byKind){byKind=new Map();rawCache.set(scope,byKind)}let bySel=byKind.get(kind);if(!bySel){bySel=new Map();byKind.set(kind,bySel)}bySel.set(s,raw)}
   return applyCleaners(raw,f.cleaners)
  }
 })
 const rows=nodes.slice(0,Math.min(total,12)).map((n,i)=>read.map(fn=>fn(n,i)))
 return {rows,total,columns:x.fields.map(f=>f.name)}
}
