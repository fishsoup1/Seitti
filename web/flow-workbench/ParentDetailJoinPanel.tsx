import {useRef,useState} from 'react'
import {childTable,joinResults,type JoinResult,type TabularResult} from './parent-detail-join'
export function ParentDetailJoinPanel({parents,fields,apply,cancel}:{parents:readonly Record<string,string>[];fields:readonly string[];apply:(r:JoinResult)=>void;cancel:()=>void}){
 const [data,D]=useState<TabularResult|null>(null),[name,N]=useState(''),[pk,P]=useState(''),[fk,F]=useState(''),[status,S]=useState(''),[failed,X]=useState('失败'),[dedup,Q]=useState(false),[result,R]=useState<JoinResult|null>(null),[error,E]=useState(''),[busy,B]=useState(false)
 const [aliases,H]=useState<Record<string,string>>({});const epoch=useRef(0)
 async function read(file:File|undefined){
  if(!file)return
  const t=++epoch.current;D(null);R(null);E('');B(true);N(file.name);F('');S('');X('失败');Q(false);H({})
  try{if(!/\.(csv|tsv)$/i.test(file.name)||file.size>4*1024*1024)throw Error('请选择 4 MiB 内的 CSV 或 TSV 详情结果表。')
   const {readTableFile}=await import('./tabular-import');const sheet=readTableFile(file.name,new Uint8Array(await file.arrayBuffer()))[0];if(!sheet)throw Error('未读取到详情表。')
   const tbl=childTable(sheet.rows);if(t===epoch.current)D(tbl)
  }catch(e){if(t===epoch.current)E(e instanceof Error?e.message:String(e))}finally{if(t===epoch.current)B(false)}
 }
 function invalidate(){R(null);E('')}
 function preview(){if(!data)return;try{const res=joinResults(parents,fields,data,{parentKey:pk,childKey:fk,statusField:status,failValue:failed,dropExact:dedup,columnNames:aliases});R(res);E('')}catch(e){R(null);E(e instanceof Error?e.message:String(e))}}
 return <section className="fw2-join-panel" aria-label="关联本地详情结果"><strong>关联已取得的详情</strong><p>仅处理本次导出的 {parents.length} 条父记录，不打开网页，不改原结果。</p>
  <label>详情结果表 <input type="file" accept=".csv,.tsv" aria-label="选择详情结果表" onChange={e=>void read(e.target.files?.[0])}/></label>
  {data&&<><p>{name} · {data.rows.length} 条详情</p><div className="fw2-join-keys">
  <label>父记录标识 <select aria-label="父记录标识" value={pk} onChange={e=>{invalidate();P(e.target.value)}}><option value="">选择字段</option>{fields.map(f=><option key={f}>{f}</option>)}</select></label>
  <label>详情关联列 <select aria-label="详情关联列" value={fk} onChange={e=>{invalidate();F(e.target.value)}}><option value="">选择字段</option>{data.fields.map(f=><option key={f}>{f}</option>)}</select></label>
  <label>失败状态列 <select aria-label="失败状态列" value={status} onChange={e=>{invalidate();S(e.target.value)}}><option value="">不区分</option>{data.fields.map(f=><option key={f}>{f}</option>)}</select></label>
  {status&&<label>失败值 <input aria-label="失败值" value={failed} onChange={e=>{invalidate();X(e.target.value)}}/></label>}</div>
  <details className="fw2-join-aliases"><summary>自定义详情输出列名（可选）</summary><div>{data.fields.map(f=><label key={f}>{f} <input aria-label={'详情输出列名：'+f} placeholder={'详情·'+f} value={aliases[f]??''} onChange={e=>{invalidate();H({...aliases,[f]:e.target.value})}}/></label>)}</div></details>
  <label><input type="checkbox" checked={dedup} onChange={e=>{invalidate();Q(e.target.checked)}}/>仅删除各列完全相同的重复详情</label>
  <button type="button" disabled={!pk||!fk||busy} onClick={preview}>预览关联结果</button></>}
  {result&&<div role="status"><p>将导出 {result.rows.length} 行 · 关联 {result.stats.matched} 条详情 · 未归属 {result.stats.unattached} 条 · 原样重复 {result.stats.repeats} 条</p>
    <p>{result.stats.partial} 组部分失败 · {result.stats.duplicateParents} 条父键重复 · {result.stats.missingParents} 条父记录缺键。未匹配记录单独保留。</p>
    <ul aria-label="关联样例">{result.rows.slice(0,3).map((r,i)=><li key={i}>{r[result.keyName]||'无标识'} · {data&&r[result.childOutput[data.fields.findIndex(f=>f!==fk&&f!==status)]??'']||'—'} · {r[result.statusName]}</li>)}</ul>
    <button type="button" onClick={()=>apply(result)}>使用这份关联结果</button></div>}
  {error&&<p role="alert">{error}</p>}<button type="button" onClick={cancel}>取消关联设置</button>
 </section>
}
