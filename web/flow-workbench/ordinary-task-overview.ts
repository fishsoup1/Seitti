import {useEffect,useState} from 'react'
const taskId=/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/,runId=/^[a-f0-9]{32}$/
export type OverviewRecentRun={id:string;state:string;rows:number;updated:number;reason:string}
export type Overview={owner:string;captured:number;runs:number;ok:number;active:number;paused:number;latest:string;last:number|null;recent?:OverviewRecentRun[]}
type Host=(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>
function validInteger(v:unknown):v is number{return Number.isSafeInteger(v)&&Number(v)>=0}
export function acceptOverview(v:unknown,ids:string[]):Record<string,Overview>{
 const a=(v as {owners?:Overview[]})?.owners;if(!Array.isArray(a)||a.length!==ids.length||new Set(ids).size!==ids.length||ids.some(i=>!taskId.test(i)))throw Error('unconfirmed-owner-overview')
 const out:Record<string,Overview>=Object.create(null);for(const row of a){if(!row||!ids.includes(row.owner)||out[row.owner]||![row.captured,row.runs,row.ok,row.active,row.paused].every(validInteger)||row.ok>row.runs||!['','completed','stopped','failed','blocked','running','paused'].includes(row.latest)||!(row.last===null||Number.isFinite(row.last)&&row.last>=0))throw Error('unconfirmed-owner-overview');out[row.owner]=row}
 return out
}
// Poll only while the page is visible. Resume immediately and keep one timer per view.
export function pollWhileVisible(tick:()=>Promise<void>,ms:number,immediate=true){
 let timer:number|undefined
 function pause(){
  if(timer!==undefined)window.clearInterval(timer)
  timer=undefined
 }
 function resume(){
  if(document.visibilityState==='hidden'){pause();return}
  if(timer!==undefined)return
  timer=window.setInterval(()=>void tick(),ms)
  if(immediate)void tick()
 }
 resume()
 immediate=true
 document.addEventListener('visibilitychange',resume)
 return ()=>{
  document.removeEventListener('visibilitychange',resume)
  pause()
 }
}

// These bounded status responses contain only JSON data, including nested receipts.
export function retainStatus<T extends object>(next:T){
 return (prev:T|null)=>prev&&JSON.stringify(prev)===JSON.stringify(next)?prev:next
}

export function useOrdinaryOverview(ids:string[],host?:Host){
 const key=JSON.stringify(ids),[data,update]=useState<{key:string;map:Record<string,Overview>}|null>(null)
 useEffect(()=>{let live=true,waiting=false;if(!host||!ids.length)return
 let previous:string|undefined
 const tick=async()=>{
  if(!live||waiting)return
  waiting=true
  try{
   const raw=await host('ordinary_task_action',{op:'task-overview',spec:{owners:ids}})
   if(!live)return
   const map=acceptOverview(raw,ids)
   const snapshot=JSON.stringify(map)
   if(snapshot!==previous){previous=snapshot;update({key,map})}
  }catch{if(live){previous=undefined;update(null)}}finally{waiting=false}
 }
 const stop=pollWhileVisible(tick,4000);return()=>{live=false;stop()}},[key,host])
 return data?.key===key?data.map:Object.create(null) as Record<string,Overview>
}
export function verifyOwnedRun<T extends {id:string;sourceTaskId?:string;requestedEngine?:string;actual?:string}>(s:T,owner?:string,id?:string,engine?:string):T{
 if(!s||!runId.test(s.id)||(id!==undefined&&s.id!==id)||(owner!==undefined&&s.sourceTaskId!==owner))throw Error('运行回执与所选任务不符，未应用。');
 if(engine!==undefined&&s.requestedEngine!==engine || s.actual&&s.requestedEngine!=='auto'&&s.actual!==s.requestedEngine)throw Error('实际引擎或草稿回执与所选引擎不符，未确认。');return s
}
