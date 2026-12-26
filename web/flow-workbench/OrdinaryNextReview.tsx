import{useState}from'react'
import{inspectOrdinaryNext}from'./ordinary-task-authoring'
export function OrdinaryNextReview({sample,selected,onApply}:{sample:{html:string;url:string};selected:string|null;onApply:(v:string)=>void}){
 const [open,setOpen]=useState(false),[draft,setDraft]=useState('');const v=open?inspectOrdinaryNext(sample,draft):null
 if(!open)return <button type="button" onClick={()=>{setDraft(selected||'');setOpen(true)}}>核对翻页识别结果</button>
 return <section className="fw2-smart-card" aria-label="翻页识别结果"><strong>翻页识别结果</strong><small>只检查当前已取得的网页样本，不会打开下一页。</small><label>下一页固定 CSS <input maxLength={120} value={draft} onChange={e=>setDraft(e.target.value)}/></label>{v&&<p role="status">{v.message}{v.ok&&<> · 元素：{v.text||'无文字'} · 目标：<code>{v.path}</code></>}</p>}<div className="fw2-inline"><button type="button" onClick={()=>setOpen(false)}>取消调整</button><button type="button" disabled={!v?.ok} onClick={()=>{onApply(draft);setOpen(false)}}>应用此下一页定位</button></div></section>
}
