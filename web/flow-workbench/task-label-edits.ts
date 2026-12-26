import type {FlowTaskLibrary,FlowTaskRecord} from './task-library'
export type LabelEdit={mode:'move'|'rename';target:string;items:{id:string;name:string;group:string}[]}
export type Host=(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>
export function planLabels(l:FlowTaskLibrary,mode:LabelEdit['mode'],ids:string[],raw:string):LabelEdit{
 const target=raw.trim();if(!ids.length||ids.length>256||new Set(ids).size!==ids.length)throw Error('一次请选择 1–256 个不同任务。')
 if(mode==='move'?!l.groups.includes(target):ids.length!==1||!target||[...target].length>80)throw Error('请选择已有分组，或填写 1–80 字的任务名称。')
 const picked=new Set<string>(),items=ids.map(id=>{
  const t=l.tasks.find(x=>x.id===id);if(!t)throw Error('任务不存在，请重新选择。')
  const group=mode==='move'?target:t.group,name=mode==='move'?t.name.trim():target
  if((mode==='move'&&group!==t.group)||(mode==='rename'&&target!==t.name)){
   if(picked.has(name)||l.tasks.some(x=>x.id!==id&&x.group===group&&x.name.trim()===name))throw Error('目标组或所选任务中有同名「'+name+'」，没有覆盖或移动任何任务。')
   picked.add(name)
  }
  return {id:t.id,name:t.name,group:t.group}
 });return {mode,target,items}
}
function apply(l:FlowTaskLibrary,plan:LabelEdit,ids:Set<string>,at:string):FlowTaskLibrary{
 return {...l,tasks:l.tasks.map((t):FlowTaskRecord=>!ids.has(t.id)?t:plan.mode==='move'?{...t,group:plan.target,updatedAt:at}:{...t,name:plan.target,doc:{...t.doc,name:plan.target},updatedAt:at})}
}
export async function commitLabels(get:()=>FlowTaskLibrary,plan:LabelEdit,host?:Host){
 const check=planLabels(get(),plan.mode,plan.items.map(x=>x.id),plan.target)
 if(JSON.stringify(check)!==JSON.stringify(plan))throw Error('任务已变化，请重新选择。')
 const expected=plan.items.filter(t=>plan.mode==='move'?t.group!==plan.target:t.name!==plan.target).map(t=>t.id)
 if(!expected.length)return {library:get(),count:0}
 let at=new Date().toISOString()
 if(host){
  const r=await host('flow_v2_m1_store',{op:'edit_task_labels',payload:plan}) as {ok?:boolean;changed?:unknown;updatedAt?:string}|null
  const changed=r?.changed
  if(!r?.ok||!Array.isArray(changed)||changed.length!==expected.length||!expected.every(x=>changed.includes(x)))throw Error('未收到完整的本地保存回执，请刷新任务库。')
  at=r.updatedAt||at
 }
 return {library:apply(get(),plan,new Set(expected),at),count:expected.length}
}
