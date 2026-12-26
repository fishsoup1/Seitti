import type {WorkflowDocV2,FlowSample,ExtractDataNode,LoopNode,ClickNode,SelectorKind} from './dsl'
import {loadInertMarkup} from './ordinary-scroll'
import {matchStaticElements} from './ordinary-snapshot-review'
import {diagnoseDeclaredPagerNative,type OrdinaryNativeEvidence,type OrdinaryNativeReviewContext,type OrdinaryPagerPair} from './ordinary-declared-pager-review'
type Choice={kind:SelectorKind;value:string;example:string}
export type RuleIssue={key:string;title:string;message:string;before:string;choices:Choice[];kind:'field'|'pager'|'click';node:string;field?:string;pair?:OrdinaryPagerPair}
export type OrdinaryRuleDiagnosis={issues:RuleIssue[];checked:number;skipped:number;rows:number;pagination:boolean;native?:OrdinaryNativeEvidence}
function layout(doc:WorkflowDocV2){
 const root=doc.root;if(root.jsonApi?.enabled||root.children.length!==1)throw Error('仅核对当前页的单层普通列表和已有翻页，不分析其他流程。')
 const top=root.children[0];let pager:LoopNode|undefined,click:ClickNode|undefined
 let list=top
 if(top?.type==='loop'&&top.loopType==='FixedItem'){
  if(top.children.length!==2||top.children[1]?.type!=='click')throw Error('此翻页结构需要人工复核。')
  pager=top;click=top.children[1];list=top.children[0]
 }
 if(list?.type!=='loop'||list.loopType!=='VariableItemList'||!list.locator||list.children.length!==1||list.children[0]?.type!=='extract_data'||!list.children[0].useLoopItem)throw Error('需要一个普通行列表和对应的字段步骤。')
 const extract=list.children[0];if(extract.fields.length>32||extract.triggers.length)throw Error('仅核对最多 32 个字段、不含条件执行的单层列表。')
 return {list,extract,pager,click}
}
const same=(a:string,b:string)=>{try{const x=new URL(a),y=new URL(b);x.hash=y.hash='';return /^https?:$/.test(x.protocol)&&!x.username&&!x.password&&x.href===y.href}catch{return false}}
function ordinaryNext(sample:FlowSample,owner:Document){
 const t=owner.createElement('template');t.innerHTML=sample.html
 if(t.content.querySelector('base[href]'))return false
 const all=t.content.querySelectorAll('a[rel~="next"]');const a=all[0],h=a?.getAttribute('href')?.trim()
 if(!a||all.length!==1||!h||h.startsWith('#')||a.hasAttribute('disabled')||a.getAttribute('aria-disabled')==='true'||a.closest('form,nav[hidden],[hidden],[inert]'))return false
 try{const cur=new URL(sample.url),next=new URL(h,cur);cur.hash=next.hash='';return /^https?:$/.test(next.protocol)&&!next.username&&!next.password&&next.origin===cur.origin&&next.href!==cur.href}catch{return false}
}
const text=(el:Element)=>(el.textContent??'').replace(/\s+/g,' ').trim().slice(0,50)
function issueForFields(extract:ExtractDataNode,rows:Element[],d:Document){
 const issues:RuleIssue[]=[];let checked=0,skipped=0
 for(const f of extract.fields){
  if(f.extractType!=='ExtractText'||!f.useRelative||f.multiple||f.useBackup||f.inIframe||f.frameChain?.length){skipped++;continue}
  checked++
  const before=f.relativeSelector||'.',query=(sel:string)=>rows.map(r=>matchStaticElements(d,f.selectorKind,sel,r).filter(e=>r.contains(e)))
  let old:Element[][];try{old=query(before)}catch{old=rows.map(()=>[])}
  const missing=old.filter(h=>!h.length).length,multiple=old.filter(h=>h.length>1).length,empty=old.filter(h=>h.length===1&&!text(h[0]!)).length
  if(!missing&&!multiple&&!empty)continue
  const choices:Choice[]=[],found=new Set<string>(),amb=old.find(h=>h.length>1),suggest=amb??Array.from(rows[0]!.querySelectorAll('h1,h2,h3,time,span,strong,em,a')).slice(0,64)
  const semantic=(e:Element)=> /标题|书名|题名|名称|title|name/i.test(f.name)?/^h[1-3]$/.test(e.localName)||/title|name/i.test(e.className):/价格|price/i.test(f.name)?/price|cost/i.test(e.className):/日期|时间|date|time/i.test(f.name)?e.localName==='time'||/date|time/i.test(e.className):/作者|author/i.test(f.name)?/author/i.test(e.className):false
  for(const e of suggest){if(choices.length===3)break;if(!amb&&!semantic(e))continue
   const tag=e.localName;if(!/^[a-z][a-z0-9]{0,15}$/.test(tag))continue
   const classes=[...e.classList].filter(c=>/^[A-Za-z][A-Za-z0-9_-]{0,32}$/.test(c)).slice(0,3)
   for(const cl of [...classes,'']){const v=f.selectorKind==='css'?tag+(cl?'.'+cl:''):'.//'+tag+(cl?'[contains(concat(" ",normalize-space(@class)," ")," '+cl+' ")]':'')
    if(v===before||found.has(v))continue;found.add(v);const hits=query(v)
    if(!hits.every((h,i)=>h.length===1&&text(h[0]!)&&(!old[i]!.length||old[i]!.includes(h[0]!))))continue
    if(choices.some(c=>query(c.value).every((h,i)=>h[0]===hits[i]![0])))continue
    choices.push({kind:f.selectorKind,value:v,example:hits.slice(0,2).map(h=>text(h[0]!)).join(' / ')});break
   }
  }
  issues.push({key:'f:'+f.id,title:f.name,message:rows.length+' 行中 '+missing+' 行缺失、'+multiple+' 行多命中、'+empty+' 行为空',before,choices,kind:'field',node:extract.id,field:f.id})
 }
 return {issues,checked,skipped}
}
export function diagnoseOrdinaryRules(doc:WorkflowDocV2,sample:FlowSample,owner:Document,nativeContext?:OrdinaryNativeReviewContext):OrdinaryRuleDiagnosis{
 if(!same(sample.url,doc.root.url))throw Error('快照与草稿网址不同，不建议修改。')
 const {list,extract,pager,click}=layout(doc);const d=owner.implementation.createHTMLDocument('');loadInertMarkup(d,sample.html,owner,'structure')
 const rows=matchStaticElements(d,list.locator!.kind,list.locator!.value,null).slice(0,12)
 if(!rows.length)throw Error('当前快照没有命中列表，无法验证字段或翻页，不建议修改。')
 const {issues,checked,skipped}=issueForFields(extract,rows,d)
 let native:OrdinaryNativeEvidence|undefined
 if(nativeContext!==undefined){
  const result=diagnoseDeclaredPagerNative(doc,sample,nativeContext,!!(pager&&click))
  native=result.evidence
  if(result.issue)issues.push(result.issue)
 }else if(pager&&click){const next=ordinaryNext(sample,owner)
  for(const [entry,kind] of [[pager,'pager'],[click,'click']] as const){
   const before=entry.locator?.value??'',choiceKind=entry.locator?.kind??'css'
   let hits:Element[]=[];try{if(before)hits=matchStaticElements(d,choiceKind,before,null)}catch{/* invalid is not a success */}
   if(hits.length===1)continue
   const value=choiceKind==='css'?'a[rel~="next"]':'//a[contains(concat(" ",normalize-space(@rel)," ")," next ")]',candidate=next?matchStaticElements(d,choiceKind,value,null):[]
   const choices=candidate.length===1?[{kind:choiceKind,value,example:text(candidate[0]!)}]:[]
   issues.push({key:kind,title:kind==='pager'?'翻页容器定位':'点击步骤定位',message:'原定位命中 '+hits.length+' 个元素；不会打开链接',before,choices,kind,node:entry.id})
  }
 }
 return {issues,checked,skipped,rows:rows.length,pagination:!!pager,...(native?{native}:{})}
}
export function patchOrdinaryRules(base:WorkflowDocV2,report:ReturnType<typeof diagnoseOrdinaryRules>,selected:Record<string,string>){
 const next=structuredClone(base),{extract,pager,click}=layout(next);let count=0
 for(const [key,v] of Object.entries(selected)){if(!v)continue;const issue=report.issues.find(i=>i.key===key),c=issue?.choices.find(x=>x.value===v);if(!issue||!c)throw Error('建议已过期，请重查。')
  if(issue.kind==='field'){const field=extract.fields.find(f=>f.id===issue.field);if(!field||extract.id!==issue.node||(field.relativeSelector||'.')!==issue.before)throw Error('字段已修改，请重查。');field.relativeSelector=c.value}
  else {const node=issue.kind==='pager'?pager:click;if(!node||node.id!==issue.node||(node.locator?.value??'')!==issue.before)throw Error('翻页步骤已修改，请重查。');node.locator={kind:c.kind,value:c.value}}
  count++
 }
 if(!count)throw Error('未选择修改。');return next
}