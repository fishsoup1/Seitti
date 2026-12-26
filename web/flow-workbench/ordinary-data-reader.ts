import {projectM1ExportData} from './m1-export'
import {readDetailItems,type DetailProgress} from './ordinary-detail-run'
import {confirmedReceipt} from './file-export-receipt'
export type OrdinaryDataHost=(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>
export type OrdinaryPage={fetchUnit?:'batch'|'detail';detailItems?:DetailProgress[];reason?:string;replayedFrom?:string;operation?:unknown;detailRecoveryFrom?:unknown;id:string;sourceTaskId?:string;name:string;columns:string[];rows:Record<string,string>[];offset:number;next:number;through:number;total:number;state:string;pagesDone:number;pageTotal:number}
export type OrdinaryRun={id:string;name:string;state:string;rows:number;next:number;pageTotal:number;actual:string}
export async function readOrdinaryPage(host:OrdinaryDataHost,id:string,offset:number,limit:number,through:number|null,expected?:Pick<OrdinaryPage,'sourceTaskId'|'columns'>):Promise<OrdinaryPage>{
 if(!/^[a-f0-9]{32}$/.test(id))throw Error('找不到这次本机任务。')
 const p=await host('ordinary_task_action',{op:'page',id,spec:{offset,limit,through}}) as OrdinaryPage
 if(!p||p.id!==id||p.offset!==offset||!Number.isInteger(p.through)||!Number.isInteger(p.total)||p.total<p.through||p.through>7500||(through!==null&&p.through!==through)||!Array.isArray(p.columns)||p.columns.length<1||p.columns.length>(p.fetchUnit==='detail'?16:12)||!Array.isArray(p.rows)||p.rows.length>limit||p.next!==offset+p.rows.length||p.next>p.through||p.next<offset||(p.next===offset&&offset<p.through))throw Error('已落库范围与读取回执不一致。')
 if(p.fetchUnit!==undefined&&!['batch','detail'].includes(p.fetchUnit))throw Error('本机运行单位回执无效。')
 if(p.fetchUnit==='detail'){if(p.total!==p.pagesDone||typeof p.reason!=='string'||p.replayedFrom!==undefined&&(/^[a-f0-9]{32}$/.exec(p.replayedFrom)?.[0]!==p.replayedFrom||p.replayedFrom===id))throw Error('本次详情完成数与已入库数据不一致。');p.detailItems=readDetailItems(p.detailItems,p.pageTotal,p.pagesDone)}
 if(p.sourceTaskId!=null&&(typeof p.sourceTaskId!=='string'||(p.sourceTaskId!==''&&!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(p.sourceTaskId))))throw Error('本机任务归属回执无效。')
 if(expected&&p.sourceTaskId!==expected.sourceTaskId)throw Error('本机运行的任务归属发生变化，本次读取已停止。')
 if(expected&&(p.columns.length!==expected.columns.length||p.columns.some((k,i)=>k!==expected.columns[i])))throw Error('本机字段定义发生变化，本次读取已停止。')
 if(p.columns.some(k=>typeof k!=='string'||!k.trim())||new Set(p.columns).size!==p.columns.length||p.rows.some(row=>!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).length!==p.columns.length||p.columns.some(k=>!Object.hasOwn(row,k)||typeof row[k]!=='string')))throw Error('已入库字段或数据不完整，本次读取已停止。')
 return p
}
const SNAPSHOT_EXPORT_SCOPE='ordinary_snapshot_file_export'
const SNAPSHOT_LEGACY_REASONS:ReadonlySet<string>=new Set(['below-threshold','unsupported-format','append-pagination','historical-metadata-unavailable'])
const SNAPSHOT_COMMON_KEYS=['scope','version','kind','runId','owner','through','columns','format'] as const
const SNAPSHOT_CANCEL_MESSAGE='已切换任务，本次没有保存文件。'
const SNAPSHOT_CSV_UNSAFE_MESSAGE='此批含可能被表格软件执行的内容，请用 JSON 保留原值。'
const CANONICAL_UUID_V4=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const CONTROL_CHAR=/\p{Cc}/u
const utf8Bytes=(s:string)=>new TextEncoder().encode(s).length

type BoundOrdinaryPage=OrdinaryPage&{sourceTaskId:string}
type FrozenSnapshotBinding={readonly id:string;readonly owner:string;readonly through:number;readonly columns:readonly string[];readonly format:'csv'|'json'}
type SnapshotPreparation={kind:'ready';token:string}|{kind:'legacy';reason:string}

function isSnapshotExportCandidate(p:OrdinaryPage,format:'csv'|'json'):p is BoundOrdinaryPage{
 if(format!=='csv'&&format!=='json')return false
 if(p.fetchUnit!==undefined)return false
 if(typeof p.id!=='string'||!/^[a-f0-9]{32}$/.test(p.id))return false
 if(typeof p.sourceTaskId!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(p.sourceTaskId))return false
 if(!Number.isInteger(p.through)||p.through<1200||p.through>7500||!Number.isInteger(p.total)||p.total<p.through)return false
 if(typeof p.name!=='string'||!p.name.trim()||CONTROL_CHAR.test(p.name)||utf8Bytes(p.name)>256)return false
 if(!Array.isArray(p.columns)||p.columns.length<1||p.columns.length>12||new Set(p.columns).size!==p.columns.length)return false
 return p.columns.every(k=>typeof k==='string'&&!!k.trim()&&!CONTROL_CHAR.test(k)&&utf8Bytes(k)<=256)
}

function parseSnapshotPreparation(raw:unknown,b:FrozenSnapshotBinding):SnapshotPreparation{
 const fail=():never=>{throw Error('本机快照导出回执无效，本次未写出文件。')}
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return fail()
 const v=raw as Record<string,unknown>
 if(typeof v.kind!=='string'||(v.kind!=='ready'&&v.kind!=='legacy'))return fail()
 const expected=[...SNAPSHOT_COMMON_KEYS,v.kind==='ready'?'token':'reason']
 const keys=Object.keys(v)
 if(keys.length!==expected.length||!expected.every(k=>Object.hasOwn(v,k)))return fail()
 if(v.scope!==SNAPSHOT_EXPORT_SCOPE||v.version!==1||v.runId!==b.id||v.owner!==b.owner||v.through!==b.through||v.format!==b.format)return fail()
 if(!Array.isArray(v.columns)||v.columns.length!==b.columns.length||v.columns.some((c,i)=>c!==b.columns[i]))return fail()
 if(v.kind==='ready'&&typeof v.token==='string'&&CANONICAL_UUID_V4.test(v.token))return {kind:'ready',token:v.token}
 if(v.kind==='legacy'&&typeof v.reason==='string'&&SNAPSHOT_LEGACY_REASONS.has(v.reason))return {kind:'legacy',reason:v.reason}
 return fail()
}

function snapshotCommitReceipt(value:unknown,format:'csv'|'json',through:number){
 const fail=():never=>{throw Error('未能确认写出，请先检查目标目录，不要重复导出。')}
 if(!value||typeof value!=='object'||Array.isArray(value))return fail()
 const v=value as Record<string,unknown>
 const keys=Object.keys(v)
 if(Object.hasOwn(v,'cancelled')){
  if(v.ok!==false||v.cancelled!==true||keys.length!==2||!Object.hasOwn(v,'ok'))return fail()
  return null
 }
 const successKeys=['ok','format','fileCount','rowsExported','savedPath','folderPath','message']
 if(keys.length!==7||!successKeys.every(k=>Object.hasOwn(v,k)))return fail()
 if(v.ok!==true||v.format!==format||v.fileCount!==1||v.rowsExported!==through)return fail()
 if(typeof v.savedPath!=='string'||!v.savedPath.trim()||typeof v.folderPath!=='string'||!v.folderPath.trim()||typeof v.message!=='string'||!v.message.trim())return fail()
 try{
  const receipt=confirmedReceipt(v,format,through)
  return receipt&&receipt.rowsExported===through?receipt:fail()
 }catch{
  return fail()
 }
}

function nativeErrorText(err:unknown):string|null{
 if(typeof err==='string')return err
 if(err&&typeof err==='object'&&typeof (err as {message?:unknown}).message==='string')return (err as {message:string}).message
 return null
}

function snapshotNativeError(err:unknown,stage:'prepare'|'commit'):Error{
 const code=nativeErrorText(err)
 if(code==='unsafe-sheet-text')return Error(SNAPSHOT_CSV_UNSAFE_MESSAGE)
 if(code==='export-target-exists')return Error('目标文件已存在，未覆盖原文件；请重新导出并另选新文件。')
 return stage==='prepare'
  ?Error('本机快照导出准备失败，本次未写出文件。')
  :Error('未能确认写出，请先检查目标目录，不要重复导出。')
}

async function exportOrdinarySnapshotLegacy(host:OrdinaryDataHost,p:OrdinaryPage,format:'csv'|'json',current:()=>boolean){
 const data:Record<string,string>[]=[];let offset=0
 while(offset<p.through){
  if(!current())throw Error('已切换任务，本次没有保存文件。')
  const next=await readOrdinaryPage(host,p.id,offset,250,p.through,p)
  data.push(...next.rows)
  offset=next.next
 }
 if(!current()||data.length!==p.through)throw Error('本次导出范围已失效。')
 const unsafeSheetText=(v:string)=>{const s=v.trimStart();return /^[=+@-]/.test(s)&&!/^[-+]?\d+(?:\.\d+)?$/.test(s)}
 if(format==='csv'&&(p.columns.some(unsafeSheetText)||data.some(r=>p.columns.some(k=>unsafeSheetText(r[k]!)))))throw Error(SNAPSHOT_CSV_UNSAFE_MESSAGE)
 const payload=projectM1ExportData(data,p.columns,p.columns)
 return confirmedReceipt(await host('flow_v2_m1_export',{format,taskName:p.name,payload,targetPath:null,includeBom:format==='csv',allowEmpty:false}),format,p.through)
}

export async function exportOrdinarySnapshot(host:OrdinaryDataHost,p:OrdinaryPage,format:'csv'|'json',current:()=>boolean=()=>true){
 if(!p.through)throw Error('没有已落库记录可导出。')
 if(!isSnapshotExportCandidate(p,format))return exportOrdinarySnapshotLegacy(host,p,format,current)
 const frozen:FrozenSnapshotBinding=Object.freeze({id:p.id,owner:p.sourceTaskId,through:p.through,columns:Object.freeze([...p.columns]),format})
 const stillCurrent=()=>current()
  &&p.id===frozen.id
  &&p.sourceTaskId===frozen.owner
  &&p.through===frozen.through
  &&Array.isArray(p.columns)
  &&p.columns.length===frozen.columns.length
  &&p.columns.every((k,i)=>k===frozen.columns[i])
 if(!stillCurrent())throw Error(SNAPSHOT_CANCEL_MESSAGE)
 const spec4=()=>({owner:frozen.owner,through:frozen.through,columns:[...frozen.columns],format:frozen.format})
 let prepared:unknown
 try{
  prepared=await host('ordinary_task_action',{op:'prepare-snapshot-file-export',id:frozen.id,spec:spec4(),confirmed:false})
 }catch(err){
  if(!stillCurrent())throw Error(SNAPSHOT_CANCEL_MESSAGE)
  if(nativeErrorText(err)==='unknown-ordinary-operation')return exportOrdinarySnapshotLegacy(host,p,format,current)
  throw snapshotNativeError(err,'prepare')
 }
 const receipt=parseSnapshotPreparation(prepared,frozen)
 if(!stillCurrent()){
  if(receipt.kind==='ready'){
   try{await host('ordinary_task_action',{op:'cancel-snapshot-file-export',id:frozen.id,spec:{...spec4(),token:receipt.token},confirmed:false})}catch{/* Best-effort revocation of a stale token; never write or fall back. */}
  }
  throw Error(SNAPSHOT_CANCEL_MESSAGE)
 }
 if(receipt.kind==='legacy')return exportOrdinarySnapshotLegacy(host,p,format,current)
 let committed:unknown
 try{
  committed=await host('ordinary_task_action',{op:'commit-snapshot-file-export',id:frozen.id,spec:{...spec4(),token:receipt.token},confirmed:true})
 }catch(err){
  throw snapshotNativeError(err,'commit')
 }
 return snapshotCommitReceipt(committed,frozen.format,frozen.through)
}
