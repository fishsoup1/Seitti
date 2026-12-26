import {useEffect,useState} from 'react'
import type {CleanerOp,ExtractField,FlowSample} from './dsl'
import {cleanerExamples,editCleaner} from './cleaner-order'
import type {WorkflowSummary} from './visual-picker-doc'
export function CleanerOrder({field,scope,sample,apply,label}:{field:ExtractField;scope:WorkflowSummary;sample:FlowSample|null;apply:(v:CleanerOp[])=>void;label:(type:CleanerOp['type'])=>string}){
 const [seen,Y]=useState(false),[items,R]=useState<ReturnType<typeof cleanerExamples>>([])
 useEffect(()=>{Y(false);R([])},[sample,field.id,field.cleaners])
 return <section className="fw2-cleaner-order" aria-label="清洗规则顺序">
  {field.cleaners.length>0&&<ol>{field.cleaners.map((op,i)=><li key={i}><span>{label(op.type)}{op.find||op.prefix||op.suffix||op.format?' · '+(op.find||op.prefix||op.suffix||op.format):''}</span>
   <button type="button" aria-label={'上移第 '+(i+1)+' 条规则'} disabled={i===0} onClick={()=>apply(editCleaner(field.cleaners,i,'up'))}>上移</button>
   <button type="button" aria-label={'下移第 '+(i+1)+' 条规则'} disabled={i===field.cleaners.length-1} onClick={()=>apply(editCleaner(field.cleaners,i,'down'))}>下移</button>
   <button type="button" aria-label={'移除第 '+(i+1)+' 条规则'} onClick={()=>apply(editCleaner(field.cleaners,i,'remove'))}>移除</button></li>)}</ol>}
  {field.extractType==='ExtractText'&&<button type="button" onClick={()=>{R(cleanerExamples(sample,field,scope));Y(true)}}>对比样本前后</button>}
  {seen&&items.length>0&&<small>最多 3 条，长值仅显示前 100 个字符</small>}
  {seen&&(items.length?<table aria-label="清洗前后样本"><thead><tr><th>记录</th><th>处理前</th><th>处理后</th></tr></thead><tbody>{items.map(r=><tr key={r.row}><td>{r.row}</td><td>{r.raw||'（空）'}</td><td>{r.skip?'（跳过）':r.cleaned||'（空）'}</td></tr>)}</tbody></table>:<small>没有可复核的短文本样本，不会读取新页面。</small>)}
 </section>
}
