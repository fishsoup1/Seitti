import type {FlowTaskSettings} from './task-library'
const keys=new Set(['scheduleEnabled','scheduleMinutes','scheduleSummary','scheduleAnchorUtc','autoExportEnabled','autoExportFormat','autoExportLocalSummary','filenameTemplate','conflictPolicy','exportEmptyFile','notificationRules'])
export type SettingChange={key:string;before:unknown;after:unknown}
export function ordinarySettingsDiff(before:FlowTaskSettings,after:FlowTaskSettings):SettingChange[]{
 const a=before as Record<string,unknown>,b=after as Record<string,unknown>,changes:SettingChange[]=[]
 for(const key of new Set([...Object.keys(a),...Object.keys(b)])){if(JSON.stringify(a[key])===JSON.stringify(b[key]))continue
  if(!keys.has(key))throw Error('unsupported-ordinary-setting');changes.push({key,before:a[key]??null,after:b[key]??null})}
 return changes
}
export async function persistOrdinarySettings(host:((cmd:string,args?:Record<string,unknown>)=>Promise<unknown>)|undefined,id:string,changes:SettingChange[],offlineDraft=false){
 if(!host||!changes.length)throw Error('unconfirmed-settings-write');const r=await host('flow_v2_m1_store',{op:'ordinary_task_settings_patch',payload:{id,changes,...(offlineDraft?{offlineDraft:true}:{})}}) as {ok?:unknown;id?:unknown;count?:unknown}|null
 if(!r||r.ok!==true||r.id!==id||r.count!==changes.length)throw Error('unconfirmed-settings-write')
}
export function mergeOrdinarySettings(settings:FlowTaskSettings,changes:SettingChange[]):FlowTaskSettings{const res={...settings} as Record<string,unknown>;for(const c of changes){if(JSON.stringify(res[c.key]??null)!==JSON.stringify(c.before)&&JSON.stringify(res[c.key]??null)!==JSON.stringify(c.after))continue;if(c.after===null)delete res[c.key];else res[c.key]=c.after}return res as FlowTaskSettings}
