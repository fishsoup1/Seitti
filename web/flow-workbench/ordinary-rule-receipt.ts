import {useLayoutEffect,useRef,useState} from 'react'
import {ordinaryAddress} from './ordinary-task-projection'
import {publicJsonIntent} from './ordinary-json-rule'
import type {WorkflowDocV2} from './dsl-types'
export type OrdinaryRuleWriter=(doc:WorkflowDocV2,stillHere:()=>boolean,base:WorkflowDocV2)=>Promise<WorkflowDocV2>
export const isOrdinaryRule=(doc:WorkflowDocV2)=>!!ordinaryAddress(doc.root.url)||publicJsonIntent(doc)
export const ruleNotConfirmed='任务库未确认保存。草稿已保留，未启动采集；可重试保存。'
// No optimistic success: action buttons stay inert until the matching SQLite command returns.
export function useRuleReceipt(writer:OrdinaryRuleWriter|undefined,scope:string,visible:boolean,source:WorkflowDocV2){
 const [pending,setPending]=useState(false),locked=useRef(false),epoch=useRef(0),base=useRef(source)
 useLayoutEffect(()=>{base.current=structuredClone(source);locked.current=false;setPending(false);return()=>{epoch.current++;locked.current=false}},[scope,visible])
 function after(doc:WorkflowDocV2,done:(confirmed:WorkflowDocV2)=>void,failed:(message:string)=>void){
  if(locked.current||!visible)return
  if(!writer){failed(ruleNotConfirmed);return}
  const e=epoch.current;locked.current=true;setPending(true)
  void (async()=>{let actual:WorkflowDocV2|undefined,msg=ruleNotConfirmed;try{actual=await writer(doc,()=>e===epoch.current,base.current)}catch(err){if(String(err).includes('unsupported-')||String(err).includes('source-unavailable'))msg='此草稿超出普通声明式离线保存范围。未写入、未启动，修改仍保留。';else if(String(err).includes('ordinary-rule-conflict'))msg='任务规则已有新版本。本次修改仍在编辑器，未覆盖，也未启动采集。'}
   if(e!==epoch.current)return
   locked.current=false;setPending(false);if(actual){base.current=structuredClone(actual);done(actual)}else failed(msg)
  })()
 }
 return {pending,after}
}
