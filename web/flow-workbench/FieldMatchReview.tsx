import { useEffect,useState } from 'react'
import type { ExtractField,FlowSample } from './dsl'
import type { WorkflowSummary } from './visual-picker-doc'
import { reviewField } from './field-match-review'
import type { FieldReview,MatchChoice } from './field-match-review'

type ReviewInputs={
 sample:FlowSample|null
 html:string
 fieldId:string
 selectorKind:ExtractField['selectorKind']
 relativeSelector:string
 absSelector:string
 useRelative:boolean
 multiple:boolean
 joinWith:string|undefined
 extractType:ExtractField['extractType']
 inIframe:boolean
 frameChainKey:string
 loopSelector:string
 loopKind:WorkflowSummary['loopKind']
 collectInLoop:boolean
}

function inputsOf(sample:FlowSample|null,field:ExtractField,scope:WorkflowSummary):ReviewInputs{
 return {
  sample,
  html:sample?.html??'',
  fieldId:field.id,
  selectorKind:field.selectorKind,
  relativeSelector:field.relativeSelector,
  absSelector:field.absSelector,
  useRelative:field.useRelative,
  multiple:Boolean(field.multiple),
  joinWith:field.joinWith,
  extractType:field.extractType,
  inIframe:Boolean(field.inIframe),
  frameChainKey:field.frameChain?.length?JSON.stringify(field.frameChain):'',
  loopSelector:scope.loopSelector,
  loopKind:scope.loopKind,
  collectInLoop:Boolean(scope.collectInLoop),
 }
}

function sameInputs(a:ReviewInputs,b:ReviewInputs):boolean{
 return a.sample===b.sample&&
  a.html===b.html&&
  a.fieldId===b.fieldId&&
  a.selectorKind===b.selectorKind&&
  a.relativeSelector===b.relativeSelector&&
  a.absSelector===b.absSelector&&
  a.useRelative===b.useRelative&&
  a.multiple===b.multiple&&
  a.joinWith===b.joinWith&&
  a.extractType===b.extractType&&
  a.inIframe===b.inIframe&&
  a.frameChainKey===b.frameChainKey&&
  a.loopSelector===b.loopSelector&&
  a.loopKind===b.loopKind&&
  a.collectInLoop===b.collectInLoop
}

export function FieldMatchReview({sample,field,scope,apply}:{sample:FlowSample|null;field:ExtractField;scope:WorkflowSummary;apply:(v:Partial<ExtractField>)=>void}){
 const [state,setState]=useState<{key:ReviewInputs;review:FieldReview}|null>(null)
 const inputs=inputsOf(sample,field,scope)
 const frameChainKey=inputs.frameChainKey
 useEffect(()=>{setState(null)},[sample,sample?.html,field.id,field.selectorKind,field.relativeSelector,field.absSelector,field.useRelative,field.multiple,field.joinWith,field.extractType,field.inIframe,frameChainKey,scope.loopSelector,scope.loopKind,scope.collectInLoop])

 const current=state&&sameInputs(state.key,inputs)?state:null
 const out=current?.review??null
 const mergeConfigured=Boolean(field.multiple)||field.extractType==='ExtractMultiLineMerge'
 const complete=Boolean(out&&out.error===null&&out.coverage.complete)

 const inspect=()=>{
  const key=inputsOf(sample,field,scope)
  setState({key,review:reviewField(sample,field,scope)})
 }
 const applyChoice=(choice:MatchChoice)=>{
  if(!current||!sameInputs(current.key,inputsOf(sample,field,scope))){setState(null);return}
  apply(current.key.useRelative?{relativeSelector:choice.selector}:{absSelector:choice.selector})
  setState(null)
 }
 const applyMerge=()=>{
  if(!current||!sameInputs(current.key,inputsOf(sample,field,scope))){setState(null);return}
  apply({multiple:true,joinWith:current.key.joinWith??', '})
  setState(null)
 }

 let observations=''
 if(out&&out.rows>0){
  if(complete){
   observations=out.multiple?`有 ${out.multiple} 处主定位命中多个元素。`:out.empty?'没有多匹配。':'主定位均只命中一个元素。'
   if(out.empty)observations+=` ${out.empty} 处未命中。`
  }else{
   observations=out.multiple?`已核验行中有 ${out.multiple} 处主定位命中多个元素。`:out.empty?'已核验行中没有多匹配。':'已核验行中主定位均只命中一个元素。'
   if(out.empty)observations+=` ${out.empty} 处未命中。`
  }
 }

 return <section className="fw2-field-check" aria-label="主定位复核">
  <button type="button" onClick={inspect}>复核样本匹配</button>
  {out&&<div aria-live="polite">
   {out.note?<p>{out.note}</p>:<p>已核验 {out.coverage.checkedRows}/{out.coverage.totalRows} 条样本记录；{observations}</p>}
   {!!out.note&&!!observations&&<p>{observations}</p>}
   {out.multiple>0&&out.examples.length>0&&<p>
    {out.choices.length>0?'同一处的候选：':'首个多匹配处：'}{out.examples.join(' / ')}。
    {out.choices.length>0?(mergeConfigured?'当前已设置合并。':'如只需要一项，请缩小定位。'):complete?(mergeConfigured?'当前已设置合并。':'如只需要一项，请缩小定位。'):''}
   </p>}
   {out.choices.length>0&&<div>{out.choices.map(c=><button type="button" key={c.attr} title={c.selector} onClick={()=>applyChoice(c)}>只取「{c.example}」 · .{c.attr}</button>)}</div>}
   {out.multiple>0&&!mergeConfigured&&!out.error&&<button type="button" onClick={applyMerge}>合并当前匹配</button>}
  </div>}
 </section>
}