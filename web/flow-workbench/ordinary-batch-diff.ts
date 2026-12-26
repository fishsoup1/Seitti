import {compareBatches} from './batch-record-compare'
import {readOrdinaryPage,type OrdinaryDataHost,type OrdinaryPage} from './ordinary-data-reader'
import {verifyOwnedRun} from './ordinary-task-overview'
export type SavedBatch={id:string;name:string;sourceTaskId:string;state:string;actual:string;requestedEngine:string;rows:number;updated:number}
export const savedOwner=(v:unknown):v is string=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(v)
export async function batchCandidates(host:OrdinaryDataHost,owner:string,through:number|null,before:number|null){
 if(!savedOwner(owner))throw Error('此运行没有可确认的已保存任务归属。')
 const r=await host('ordinary_task_action',{op:'task-history',spec:{task:owner,through,before}}) as {jobs:SavedBatch[];through:number;before:number|null}
 if(!r||!Array.isArray(r.jobs)||r.jobs.length>20||!Number.isSafeInteger(r.through)||r.through<0||through!==null&&through!==r.through||!(r.before===null||Number.isSafeInteger(r.before)&&r.before>0&&r.before<=(before??r.through+1)-1)||new Set(r.jobs.map(x=>x.id)).size!==r.jobs.length)throw Error('批次列表回执不一致。')
 for(const x of r.jobs){verifyOwnedRun(x,owner);if(!['draft','running','paused','completed','stopped','failed','blocked'].includes(x.state)||!Number.isSafeInteger(x.rows)||x.rows<0||!Number.isFinite(x.updated))throw Error('批次信息不完整。')}
 return {...r,jobs:r.jobs.filter(x=>x.state!=='draft')}
}
function owned(p:OrdinaryPage,owner:string){
 if(!savedOwner(owner)||p.sourceTaskId!==owner)throw Error('结果不属于所选任务，未进行比较。')
 if(p.state==='draft'||p.columns.some(k=>typeof k!=='string'||!k.trim())||new Set(p.columns).size!==p.columns.length)throw Error('已入库批次的字段或状态无效。')
 return p
}
export async function batchHead(host:OrdinaryDataHost,id:string,owner:string){return owned(await readOrdinaryPage(host,id,0,1,null),owner)}
export async function compareSaved(host:OrdinaryDataHost,owner:string,base:OrdinaryPage,now:OrdinaryPage,keys:string[],fields:string[],alive:()=>boolean){
 owned(base,owner);owned(now,owner);if(base.id===now.id||!keys.length||!fields.length)throw Error('请选择两个不同批次、匹配字段和比较字段。')
 const all=[...new Set([...base.columns,...now.columns])],selected=[...keys,...fields]
 if(keys.length>8||fields.length>32||selected.length!==new Set(selected).size||keys.some(k=>!base.columns.includes(k)||!now.columns.includes(k))||fields.some(k=>!all.includes(k)))throw Error('字段不适用于所选批次。')
 let used=0;const encoder=new TextEncoder()
 const take=async(head:OrdinaryPage)=>{const rows:Record<string,string>[]=[];let off=0
  do{if(!alive())throw Error('批次选择已更改。')
   const p=owned(await readOrdinaryPage(host,head.id,off,100,head.through),owner)
   if(!alive()||p.columns.length!==head.columns.length||p.columns.some((k,i)=>k!==head.columns[i]))throw Error('批次或字段快照已改变，未进行比较。')
   for(const r of p.rows){if(!r||typeof r!=='object'||Object.keys(r).length!==p.columns.length||p.columns.some(k=>!Object.hasOwn(r,k)||typeof r[k]!=='string'))throw Error('已存记录与本次字段定义不符，未进行比较。')
    const out:Record<string,string>=Object.create(null);for(const f of selected)if(Object.hasOwn(r,f)){used+=encoder.encode(r[f]!).length+16;if(used>4*1024*1024)throw Error('两批所选字段超过 4 MiB，请减少比较字段；没有比较部分数据。');out[f]=r[f]!}rows.push(out)}
   off=p.next
  }while(off<head.through)
  if(rows.length!==head.through)throw Error('批次条数不一致，未进行比较。');return rows
 }
 const before=await take(base),after=await take(now)
 if(!alive())throw Error('批次选择已改变。')
 return {before,after,items:compareBatches({before,after,fields:all},keys,fields),fields:selected}
}
