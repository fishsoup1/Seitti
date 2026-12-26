import type { ExtractField, FlowSample, SelectorKind } from './dsl'
import type { WorkflowSummary } from './visual-picker-doc'
import { parseInertDoc } from './offline-eval-locators'

type Scope=Pick<WorkflowSummary,'loopSelector'|'loopKind'|'collectInLoop'>
type QueryStage='loop'|'primary'|'candidate'

export type MatchChoice={attr:string;selector:string;example:string}
export type ReviewCoverage={selection:'all'|'uniform'|'none';totalRows:number;checkedRows:number;unverifiedRows:number;complete:boolean;sampledIndexes:number[]}
export type ReviewError={stage:'sample'|QueryStage;kind:'syntax'|'dom'|'scope';name:string;code:number|null;message:string;rowIndex?:number}
export type FieldReview={
 note:string
 rows:number
 multiple:number
 empty:number
 examples:string[]
 choices:MatchChoice[]
 coverage:ReviewCoverage
 error:ReviewError|null
 budgetExceeded:'primary-hits'|null
 primaryHits:number
}

const MAX_HTML_CHARS=1_048_576
const MAX_ROWS=250
const MAX_PRIMARY_HITS=16_000
const MAX_SELECTOR_LENGTH=300
const MAX_AMBIGUOUS_ELEMENTS=4
const MAX_CLASSES_PER_ELEMENT=8
const MAX_CHOICES=4
const CLASS_NAME_RE=/^[A-Za-z][A-Za-z_-]{0,38}$/
const CSS_PRODUCTION_CHARS_RE=/^[a-zA-Z0-9_#. >-]+$/

function emptyCoverage():ReviewCoverage{
 return {selection:'none',totalRows:0,checkedRows:0,unverifiedRows:0,complete:false,sampledIndexes:[]}
}

function coverageSnapshot(selection:ReviewCoverage['selection'],totalRows:number,checkedRows:number,sampledIndexes:number[]):ReviewCoverage{
 return {
  selection,
  totalRows,
  checkedRows,
  unverifiedRows:Math.max(0,totalRows-checkedRows),
  complete:selection!=='none'&&totalRows>0&&checkedRows===totalRows,
  sampledIndexes:sampledIndexes.slice(),
 }
}

function blank(note:string,error:ReviewError|null=null):FieldReview{
 return {note,rows:0,multiple:0,empty:0,examples:[],choices:[],coverage:emptyCoverage(),error,budgetExceeded:null,primaryHits:0}
}

function asReviewError(cause:unknown,stage:QueryStage,rowIndex?:number):ReviewError{
 const name=typeof (cause as {name?:unknown})?.name==='string'?(cause as {name:string}).name:'Error'
 const rawMessage=typeof (cause as {message?:unknown})?.message==='string'?(cause as {message:string}).message:String(cause)
 const rawCode=(cause as {code?:unknown})?.code
 return {
  stage,
  kind:name==='SyntaxError'?'syntax':'dom',
  name,
  code:typeof rawCode==='number'?rawCode:null,
  message:rawMessage.slice(0,240),
  ...(rowIndex===undefined?{}:{rowIndex}),
 }
}

function loopErrorNote(error:ReviewError):string{
 const heading=error.kind==='syntax'?'列表行选择器语法错误':'列表行选择器 DOM 查询失败'
 return `${heading}（${error.name}）：${error.message}；未检查任何行，不能视为无列表行或真实 0 命中。`
}

function outOfScopeError(rowIndex:number):ReviewError{
 return {
  stage:'primary',
  kind:'scope',
  name:'OutOfScopeMatch',
  code:null,
  message:'主定位命中了当前记录行外的元素，请改成相对当前行的定位。',
  rowIndex,
 }
}

type RawQueryResult={ok:true;elements:Element[]}|{ok:false;error:ReviewError}

// Unlike queryElements(), keep selector/DOM failures observable so a syntax or
// DOM error can never be mistaken for a real zero-hit result.
function runQuery(doc:Document,kind:SelectorKind,rawSelector:string,scope:Element|null,stage:QueryStage,rowIndex?:number):RawQueryResult{
 const selector=rawSelector.trim()
 if(!selector)return {ok:true,elements:[]}
 if(selector===':scope'||selector==='.')return {ok:true,elements:scope?[scope]:[]}
 try{
  if(kind==='css'){
   const root:ParentNode=scope??doc
   return {ok:true,elements:Array.from(root.querySelectorAll(selector))}
  }
  const ctxNode:Node=scope??doc
  const expr=scope&&selector.startsWith('/')&&!selector.startsWith('./')&&!selector.startsWith('.//')?'.'+selector:selector
  const snapshot=doc.evaluate(expr,ctxNode,null,7,null)
  const elements:Element[]=[]
  for(let i=0;i<snapshot.snapshotLength;i++){
   const item=snapshot.snapshotItem(i)
   if(item&&item.nodeType===1)elements.push(item as Element)
  }
  return {ok:true,elements}
 }catch(cause){
  return {ok:false,error:asReviewError(cause,stage,rowIndex)}
 }
}

function uniformIndexes(totalRows:number,limit:number):number[]{
 if(totalRows<=0||limit<=0)return []
 if(limit===1)return [0]
 if(totalRows<=limit)return Array.from({length:totalRows},(_,i)=>i)
 const out:number[]=[]
 for(let i=0;i<limit;i++)out.push(Math.floor((i*(totalRows-1))/(limit-1)))
 return out
}

// Same visible-like text policy as before: never read form values, raw HTML or
// URL/query attributes for labels.
function labelOf(el:Element):string{
 const isControl=el.matches('input,textarea,select,option')
 return isControl?el.localName:(el.textContent||'').replace(/\s+/g,' ').trim().slice(0,45)||el.localName
}

function collectExamples(ambiguous:Element[]|undefined):string[]{
 return ambiguous?ambiguous.slice(0,MAX_AMBIGUOUS_ELEMENTS).map(labelOf):[]
}

function validateCandidateFullQuery(
 doc:Document,
 field:ExtractField,
 nextSelector:string,
 parents:Array<Element|null>,
 hits:Element[][],
 firstAmbiguousIndex:number,
 targetEl:Element,
):boolean{
 for(let i=0;i<hits.length;i++){
  const parent=field.useRelative?parents[i]??null:null
  const result=runQuery(doc,field.selectorKind,nextSelector,parent,'candidate')
  if(!result.ok||result.elements.length!==1)return false
  const only=result.elements[0]!
  if(!hits[i]!.includes(only))return false
  if(i===firstAmbiguousIndex&&only!==targetEl)return false
 }
 return true
}

function collectChoices(
 doc:Document,
 field:ExtractField,
 selector:string,
 parents:Array<Element|null>,
 hits:Element[][],
 firstAmbiguousIndex:number,
):MatchChoice[]{
 const ambiguous=hits[firstAmbiguousIndex]
 if(!ambiguous)return []
 if(field.selectorKind==='css'&&(!CSS_PRODUCTION_CHARS_RE.test(selector)||/[ >]$/.test(selector)))return []
 const choices:MatchChoice[]=[]
 const seen=new Set<string>()
 const primary=field.useRelative&&selector.startsWith('/')?'.'+selector:selector
 for(const el of ambiguous.slice(0,MAX_AMBIGUOUS_ELEMENTS)){
  for(const cls of [...el.classList].slice(0,MAX_CLASSES_PER_ELEMENT)){
   if(!CLASS_NAME_RE.test(cls)||seen.has(cls))continue
   const next=field.selectorKind==='css'
    ?selector+'.'+cls
    :'('+primary+')[contains(concat(" ",normalize-space(@class)," ")," '+cls+' ")]'
   if(!validateCandidateFullQuery(doc,field,next,parents,hits,firstAmbiguousIndex,el))continue
   seen.add(cls)
   choices.push({attr:cls,selector:next,example:labelOf(el)})
   break
  }
  if(choices.length>=MAX_CHOICES)break
 }
 return choices
}

export function reviewField(sample:FlowSample|null,field:ExtractField,scope:Scope):FieldReview{
 if(!sample?.html||sample.html.length>MAX_HTML_CHARS)return blank('没有可用的本地 HTML 小样。')
 if(field.inIframe||field.frameChain?.length)return blank('所在字段位于子框架，本次不判断其定位。')
 if(field.useRelative&&(!scope.collectInLoop||!scope.loopSelector))return blank('当前没有可核对的列表行范围。')
 const selector=field.useRelative?field.relativeSelector.trim()||':scope':field.absSelector.trim()
 if(!selector)return blank('尚未填写主定位。')

 let doc:Document
 try{
  doc=parseInertDoc(sample.html)
 }catch(cause){
  const error=asReviewError(cause,'loop')
  return blank(`本地 HTML 小样解析失败（${error.name}）：${error.message}；未检查任何行。`,{...error,stage:'sample'})
 }

 let allParents:Element[]=[]
 if(field.useRelative){
  const rowsResult=runQuery(doc,scope.loopKind,scope.loopSelector,null,'loop')
  if(!rowsResult.ok)return blank(loopErrorNote(rowsResult.error),rowsResult.error)
  allParents=rowsResult.elements
  if(!allParents.length)return blank('已有样本中未找到列表行。')
 }

 const totalRows=field.useRelative?allParents.length:1
 const selection:ReviewCoverage['selection']=field.useRelative&&totalRows>MAX_ROWS?'uniform':'all'
 const selectedIndexes=field.useRelative
  ?(totalRows>MAX_ROWS?uniformIndexes(totalRows,MAX_ROWS):allParents.map((_,i)=>i))
  :[0]

 const hits:Element[][]=[]
 const parents:Array<Element|null>=[]
 const checkedIndexes:number[]=[]
 let primaryHits=0
 let budgetExceeded:'primary-hits'|null=null
 let primaryError:ReviewError|null=null
 let scopeError:ReviewError|null=null

 for(const rowIndex of selectedIndexes){
  const parent=field.useRelative?allParents[rowIndex]! :null
  const result=runQuery(doc,field.selectorKind,selector,parent,'primary',rowIndex)
  if(!result.ok){
   primaryError=result.error
   break
  }
  if(field.useRelative&&result.elements.some(el=>!parent!.contains(el))){
   scopeError=outOfScopeError(rowIndex)
   break
  }
  if(primaryHits+result.elements.length>MAX_PRIMARY_HITS){
   budgetExceeded='primary-hits'
   break
  }
  hits.push(result.elements)
  parents.push(parent)
  primaryHits+=result.elements.length
  checkedIndexes.push(rowIndex)
 }

 const checkedRows=checkedIndexes.length
 let multiple=0
 let empty=0
 let firstAmbiguousIndex=-1
 for(let i=0;i<hits.length;i++){
  const count=hits[i]!.length
  if(count===0)empty++
  else if(count>1){
   multiple++
   if(firstAmbiguousIndex<0)firstAmbiguousIndex=i
  }
 }
 const ambiguous=firstAmbiguousIndex>=0?hits[firstAmbiguousIndex]:undefined
 const examples=collectExamples(ambiguous)
 const coverage=coverageSnapshot(selection,totalRows,checkedRows,checkedIndexes)

 if(primaryError||scopeError){
  const failure=primaryError??scopeError!
  const note=primaryError
   ?`${primaryError.kind==='syntax'?'主定位选择器语法错误':'主定位 DOM 查询失败'}（${primaryError.name}）：${primaryError.message}；已实际检查 ${checkedRows}/${totalRows} 条列表行，${coverage.unverifiedRows} 条未核验；此结果不同于真实 0 命中，未生成唯一化候选。`
   :`主定位命中了当前记录行外的元素，请改成相对当前行的定位。已实际检查 ${checkedRows}/${totalRows} 条列表行，${coverage.unverifiedRows} 条未核验；此错误不同于真实 0 命中或正常结果，未生成唯一化候选。`
  return {note,rows:checkedRows,multiple,empty,examples,choices:[],coverage,error:failure,budgetExceeded:null,primaryHits}
 }

 if(budgetExceeded){
  return {
   note:`已实际检查 ${checkedRows}/${totalRows} 条列表行，下一行主定位命中将使累计命中超过 ${MAX_PRIMARY_HITS} 条上限，其余 ${coverage.unverifiedRows} 条未核验；未提供唯一化候选。`,
   rows:checkedRows,
   multiple,
   empty,
   examples,
   choices:[],
   coverage,
   error:null,
   budgetExceeded,
   primaryHits,
  }
 }

 let note=''
 if(!coverage.complete){
  note=`已实际检查 ${checkedRows}/${totalRows} 条列表行（均匀确定性取样），${coverage.unverifiedRows} 条未核验；未覆盖全部记录，未发现不代表不存在，未提供唯一化候选。`
 }

 const canSuggest=coverage.complete&&checkedRows>0&&ambiguous!==undefined&&!field.multiple&&field.extractType!=='ExtractMultiLineMerge'&&selector.length<=MAX_SELECTOR_LENGTH
 const choices=canSuggest?collectChoices(doc,field,selector,parents,hits,firstAmbiguousIndex):[]

 return {note,rows:checkedRows,multiple,empty,examples,choices,coverage,error:null,budgetExceeded:null,primaryHits}
}