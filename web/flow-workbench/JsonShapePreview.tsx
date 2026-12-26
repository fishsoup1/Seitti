import './source-dialogs.css'
import {useRef,useState} from 'react'
import {BatchRecordPreview} from './BatchRecordPreview'
import {compareJsonShape,type SchemaPreview} from './json-shape-preview'
export function JsonShapePreview(){
 const dlg=useRef<HTMLDialogElement>(null),[base,A]=useState(''),[current,B]=useState(''),[path,P]=useState(''),[result,R]=useState<SchemaPreview|null>(null),[error,E]=useState('')
 const [mode,V]=useState<'shape'|'record'>('shape'),[revision,Q]=useState(0)
 const reset=()=>{V('shape');Q(n=>n+1);A('');B('');P('');R(null);E('')}
 const edit=(set:(s:string)=>void,s:string)=>{Q(n=>n+1);R(null);if(s.length>128*1024){E('输入超过 131,072 个字符，已保留原输入。');return}set(s);E('')}
 function compare(){try{R(compareJsonShape(base,current,path));E('')}catch(x){R(null);E(x instanceof Error?x.message:String(x))}}
 return <><button type="button" className="fw2-mon-btn" onClick={()=>dlg.current?.showModal()}>JSON 结构对比</button>
 <dialog ref={dlg} className="fw2-shape-dialog" aria-label="JSON 结构对比" onClose={reset}>
 <header><strong>JSON 结构对比</strong><button type="button" aria-label="关闭结构对比" onClick={()=>dlg.current?.close()}>关闭</button></header>
 <p>粘贴两份普通采集样本，只检查字段，不执行内容或写入数据中心。嵌套对象逐层比较，数组只比较类型。</p>
 <label>数组位置 <input value={path} maxLength={512} placeholder="顶层数组留空；例如 /data/items" onChange={e=>edit(P,e.target.value)}/></label>
 <div className="fw2-shape-samples">{([['基准样本',base,A],['当前样本',current,B]] as const).map(([label,v,set])=><label key={label}>{label}<textarea aria-label={label} rows={5} value={v} spellCheck={false} onChange={e=>edit(set,e.target.value)}/></label>)}</div>
 <label>对比方式 <select value={mode} onChange={e=>{V(e.target.value==='record'?'record':'shape');R(null);E('')}}><option value="shape">字段结构</option><option value="record">按字段对比两批记录</option></select></label>
 {mode==='shape'?<button type="button" className="fw2-primary" onClick={compare}>比较结构</button>:<BatchRecordPreview key={revision} before={base} after={current} pointer={path}/>} 
 {error&&<p role="alert">{error}</p>}{result&&<section aria-label="结构对比结果"><p>基准 {result.before} 条 · 当前 {result.after} 条。{!result.before||!result.after?'空数组不能证明字段已删除。':'缺失是记录中没有这个键；null 是键存在但没有值。'}</p>
 {result.fields.length>0&&<table className="fw2-table"><thead><tr>{['字段路径','基准','当前','判断'].map(x=><th key={x}>{x}</th>)}</tr></thead><tbody>{result.fields.map(x=><tr key={x.path}><th scope="row">{x.path}</th><td>{x.previous}</td><td>{x.current}</td><td>{x.notes.join('；')}</td></tr>)}</tbody></table>}</section>}</dialog></>
}
