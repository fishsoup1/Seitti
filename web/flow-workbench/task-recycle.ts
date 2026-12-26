import {blankWorkflowDoc} from './dsl'
import {hydrateTaskLibraryFromBootstrap,type TaskTrashEntry} from './task-library'
import type {Host} from './task-label-edits'
export async function sendRecycle(host:Host,mode:'archive'|'restore',items:unknown[]){
 const r=await host('flow_v2_m1_store',{op:'task_recycle_batch',payload:{mode,items}}) as {ok?:boolean;count?:number;batchId?:string;deletedAtMs?:number}|null
 if(!r?.ok||r.count!==items.length||!r.batchId?.startsWith('dbtrash_')||!r.deletedAtMs)throw Error('本机未返回完整回执，请刷新任务中心与回收站。')
 return {batchId:r.batchId,deletedAtMs:r.deletedAtMs}
}
export async function readNativeTrash(host:Host):Promise<TaskTrashEntry[]>{
 const raw=await host('flow_v2_m1_store',{op:'task_recycle_list',payload:{}}) as {ok?:boolean;tasks?:{id:string;archive_batch:string;archive_time:number;archive_index:number}[]}
 if(!raw?.ok||!Array.isArray(raw.tasks))throw Error('本机回收站读取失败。')
 if(!raw.tasks.length)return []
 const lib=hydrateTaskLibraryFromBootstrap(raw,()=>blankWorkflowDoc('草稿','http://127.0.0.1/'))
 return raw.tasks.map(row=>{const task=lib?.tasks.find(t=>t.id===row.id)
 if(!task||!row.archive_batch?.startsWith('dbtrash_')||!row.archive_time)throw Error('回收站记录不完整。')
 return {task,originalIndex:row.archive_index,batchId:row.archive_batch,deletedAtMs:row.archive_time,deletedAt:new Date(row.archive_time).toISOString()}
 }).sort((a,b)=>b.deletedAtMs-a.deletedAtMs)
}
