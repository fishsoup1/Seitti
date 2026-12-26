import {projectOrdinary,type PlainCleaner} from './ordinary-task-projection'
import {applyCleaner} from './dsl-cleaners'
import type {WorkflowDocV2} from './dsl'
import type {GrantedView} from './ordinary-view-fields'

function boundedText(initial:string,ops:PlainCleaner[]=[]):string {
 let v=initial
 for(const op of ops){
  if(op.type==='Replace' && op.find && (op.replace||'').length>op.find.length){
   const n=v.split(op.find).length-1
   if(v.length+n*((op.replace||'').length-op.find.length)>4096)throw Error('文字清洗超出预览上限。')
  }
  v=applyCleaner(v,op)
  if(v.length>4096)throw Error('文字清洗超出预览上限。')
 }
 return v
}
// A preview of this page under the user's *current* column names/order, not a run or a stored result.
export function freshFieldPlan(doc:WorkflowDocV2,urls:readonly string[],url:string,v:GrantedView){
 const s=projectOrdinary(doc,urls)
 if(doc.root.url!==url||new URL(url).pathname!==v.path||s.list!==v.list||s.rowRules?.length||s.dedupeFields?.length||s.viewport||s.format||s.sourceVariable)
  throw Error('当前视图与此页的普通列表不一致，或规则需要正式执行。')
 const cols=s.fields.map(f=>{const i=v.fields.findIndex(c=>c.selector===f.selector)
  if(i<0||f.scope||f.missingText!==undefined)throw Error('字段「'+f.name+'」不再是本页明确声明的行内字段。')
  return {i,clean:f.cleaners}
 })
 return {s,cols}
}
export function freshDeclaredRows(doc:WorkflowDocV2,urls:readonly string[],url:string,v:GrantedView){
 const {s,cols}=freshFieldPlan(doc,urls,url,v)
 let size=0
 const rows=v.rows.slice(0,s.maxRowsPerPage).map(row=>cols.map(c=>{const val=boundedText(row[c.i]!,c.clean);size+=val.length;if(size>180000)throw Error('结果超过本地小样容量。');return val}))
 return rows
}
