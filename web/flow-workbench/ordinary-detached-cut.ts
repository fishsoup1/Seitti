import type {ActionNode,WorkflowDocV2} from './dsl'
import {prepareTreeClip,removeTreeNode,applyTreePaste,type TreeClip} from './ordinary-tree'
// The user edits the detached tree in a modal transaction. The full pre-cut draft remains
// available only for cancel/optimistic commit and never gets serialized into clipboard storage.
export type DetachedCut={base:WorkflowDocV2;draft:WorkflowDocV2;clip:TreeClip;seal:string;baseSeal:string}
export function beginDetachedCut(d:WorkflowDocV2,scope:string,id:string):DetachedCut{
 const clip=prepareTreeClip(d,scope,id,'cut'),draft=removeTreeNode(d,id,clip.snapshot).doc
 return {base:d,draft,clip,seal:JSON.stringify(draft.root),baseSeal:JSON.stringify(d)}
}
export function cutOptions(t:DetachedCut){
 const valid=(id:string,where:'inside'|'after')=>{try{applyTreePaste(t.base,t.clip.scope,t.clip,id,where);return true}catch{return false}}
 const targets:{id:string;label:string;depth:number;inside:boolean;after:boolean}[]=[]
 function walk(n:ActionNode,depth:number){
  const inside=valid(n.id,'inside'),after=valid(n.id,'after')
  if(inside||after)targets.push({id:n.id,label:n.name||'未命名步骤',depth,inside,after})
  if(n.type==='navigate'||n.type==='loop')for(const c of n.children)walk(c,depth+1)
 }
 walk(t.draft.root,0);return targets
}
export function finishDetachedCut(present:WorkflowDocV2,scope:string,t:DetachedCut,target:string,where:'inside'|'after'){
 if(present!==t.base||JSON.stringify(present)!==t.baseSeal||scope!==t.clip.scope||JSON.stringify(t.draft.root)!==t.seal)throw Error('剪切期间任务或草稿已变化，未覆盖。')
 return applyTreePaste(present,scope,t.clip,target,where)
}
