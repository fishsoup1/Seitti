import type {WorkflowDocV2} from './dsl-types'
import {localDetailContext} from './ordinary-detail'
type Row=Record<string,string>
export type PreviewDetailReceipt={doc:WorkflowDocV2;source:Row[];columns:string[];values:Row}
const confirmed=(doc:WorkflowDocV2,parents:Row[],detail:PreviewDetailReceipt|null)=>detail?.doc===doc&&detail.source===parents?detail:null
export const detailCountLabel=(doc:WorkflowDocV2,parents:Row[],detail:PreviewDetailReceipt|null)=>localDetailContext(doc.root.url)?'详情样本 '+(confirmed(doc,parents,detail)?1:0)+' 条':'详情样本'
export function usablePreviewNames(columns:readonly string[]){
 const trimmed=columns.map(s=>s.trim())
 return !!columns.length&&trimmed.every(Boolean)&&new Set(trimmed).size===trimmed.length
}
export function ScopedPreviewExport({doc,parents,columns,view,detail,open,unavailable}:{doc:WorkflowDocV2;parents:Row[];columns:string[];view:'list'|'detail'|'overview'|'pager';detail:PreviewDetailReceipt|null;open?:((rows:Row[],columns:string[])=>void);unavailable:()=>void}){
 const selected=view==='detail'?confirmed(doc,parents,detail):null
 const names=selected?.columns??columns,rows=view==='list'?parents:selected?[selected.values]:[]
 const namesOK=usablePreviewNames(names),ready=view!=='overview'&&!!rows.length&&namesOK
 return <button type="button" className="fw2-quiet" disabled={!ready}
  title={ready?undefined:view==='pager'||view==='overview'?'选择一级或详情数据分组后导出。':!namesOK?'字段名不能为空或重名。':view==='detail'?'请先确认并预览一条本机详情。':'当前没有可导出的样本。'}
  onClick={()=>{if(!ready)return;if(!open){unavailable();return}open(rows.map(row=>({...row})),[...names])}}>导出</button>
}
