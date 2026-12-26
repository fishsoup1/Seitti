import type {CleanerOp,ExtractField,FlowSample} from './dsl'
import {applyCleaners} from './dsl-cleaners'
import {parseInertDoc,queryElements,resolveFieldFiveTier} from './offline-eval-locators'
import type {WorkflowSummary} from './visual-picker-doc'
export type RuleAction='up'|'down'|'remove'
export function editCleaner(ops:readonly CleanerOp[],i:number,action:RuleAction):CleanerOp[]{
 const copy=[...ops];if(!Number.isInteger(i)||i<0||i>=copy.length)return copy
 if(action==='remove'){copy.splice(i,1);return copy}
 const dst=i+(action==='up'?-1:1);if(dst>=0&&dst<copy.length){const[a]=copy.splice(i,1);copy.splice(dst,0,a!)}return copy
}
export function cleanerExamples(sample:FlowSample|null,field:ExtractField,scope:WorkflowSummary){
 const out:{row:number;raw:string;cleaned:string;skip:boolean}[]=[]
 if(!sample?.html||sample.html.length>1_048_576||field.extractType!=='ExtractText'||field.inIframe||field.frameChain?.length)return out
 if(field.useRelative&&(!scope.collectInLoop||!scope.loopSelector))return out
 const doc=parseInertDoc(sample.html),items=scope.collectInLoop&&scope.loopSelector?queryElements(doc,scope.loopKind,scope.loopSelector,null).slice(0,3):[null]
 for(const [i,item] of items.entries()){
  const hit=resolveFieldFiveTier(doc,sample.url,scope.extractId,field,item).value
  const raw=hit??(field.allowDefault?field.defaultValue??'':'')
  const skip=!!field.allowSkip&&(hit===null||!raw)
  // Do not evaluate long values in the preview; execution/export rules are unchanged.
  if(raw.length>2048)continue
  out.push({row:i+1,raw:raw.slice(0,100),cleaned:skip?'':applyCleaners(raw,field.cleaners).slice(0,100),skip})
 }
 return out
}
