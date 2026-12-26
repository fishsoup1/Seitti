import {useEffect,useRef,useState} from 'react'
import type {FlowSample,WorkflowDocV2} from './dsl'
import {reviewOrdinarySnapshot} from './ordinary-snapshot-review'
type R=ReturnType<typeof reviewOrdinarySnapshot>
export function SnapshotReviewPane({doc,sample,current,removed,apply,close}:{doc:WorkflowDocV2;sample:FlowSample;current:string[][];removed:number;apply:(r:R)=>void;close:()=>void}){
 const [candidate,set]=useState<{r:R;file:string;src:WorkflowDocV2;s:FlowSample;before:string[][]}|null>(null),[message,say]=useState(''),token=useRef(0)
 useEffect(()=>{set(null);say('');return()=>{token.current++}},[doc,sample,current])
 function check(html:string,file:string){set(null);try{const r=reviewOrdinarySnapshot(doc,{...sample,html},document);set({r,file,src:doc,s:sample,before:current});say(file?'文件仅供对照，不替换原始快照或数据。':'只重算已取得的快照，不访问网页。')}catch(e){say((e as Error).message)}}
 async function pick(f:File|undefined){const k=++token.current;set(null);say('');if(!f)return
  if(!/\.html?$/i.test(f.name)||f.size>720000){say('请选择不超过 720 KB 的 HTML 文件；原预览未变。');return}
  try{const html=await f.text();if(token.current===k)check(html,f.name)}catch{if(token.current===k)say('文件读取失败；原预览未变。')}
 }
 const safe=candidate&&candidate.src===doc&&candidate.s===sample&&candidate.before===current?candidate:null
 return <section className="fw2-scroll-review" aria-label="本地快照核对"><strong>本地快照核对</strong><p>使用当前规则检查已取得的静态文本列表，不重新识别、不联网。最多对照前 12 行，按行位置比较。</p>
 <button type="button" className="fw2-quiet" onClick={()=>{++token.current;check(sample.html,'')}}>按当前字段重算</button>
 <label>对照其他本地 HTML<input type="file" accept=".html,.htm" onChange={e=>{const f=e.currentTarget.files?.[0];e.currentTarget.value='';void pick(f)}}/></label>
 <output aria-live="polite">{message}</output>
 {safe&&<><p>{safe.file?'文件：'+safe.file:'当前已取快照'} · 共 {safe.r.total} 行，核对 {safe.r.rows.length} 行</p>
 <table aria-label="快照行对照"><thead><tr><th>位置</th><th>字段变化（当前预览 → 对照值）</th></tr></thead><tbody>{safe.r.rows.map((row,i)=>{const prev=current[i],entries=safe.r.columns.flatMap((c,j)=>prev?.[j]===row[j]?[]:[c+'：'+(prev?.[j]??'（无）')+' → '+(row[j]||'（空）')]);return <tr key={i}><th>{i+1}</th><td>{entries.length?entries.join('；'):'一致'}</td></tr>})}</tbody></table>
 {safe.r.total<current.length&&<p>原预览末尾 {current.length-safe.r.total} 行在这份快照中不存在。</p>}
 {!safe.file&&safe.r.rows.length<current.length&&safe.r.total>=current.length&&<p>只核对前 12 行；不会用局部结果替换较大的预览。</p>}
 {!safe.file&&(safe.r.rows.length>=current.length||safe.r.total<current.length&&safe.r.rows.length===safe.r.total)&&<button type="button" className="fw2-quiet" onClick={()=>{const same=safe.r.rows.length===current.length&&safe.r.rows.every((r,i)=>r.length===current[i]?.length&&r.every((v,j)=>v===current[i]?.[j]));apply({...safe.r,rows:same?current:safe.r.rows});close()}}>应用重算到当前预览</button>}
 {!safe.file&&removed>0&&<p>若重算结果变化，之前手动移除的小样行将恢复。</p>}</>}
 <button type="button" className="fw2-quiet" onClick={close}>关闭核对</button></section>
}
