import {useLayoutEffect,useMemo,useRef,useState} from 'react'
import type {ExtractField,FlowSample,WorkflowDocV2} from './dsl'
import {detailRecipe,eligibleDetail,extractDetailSample,isDetailLink} from './detail-sample'

import {localDetailContext,detailTarget,detailInput,detailOutput,publicDetailError} from './ordinary-detail'
import type {PreviewDetailReceipt} from './ScopedPreviewExport'
export function DetailSamplePane({doc,rows,fields,load,rebind,host,publish}:{publish?:(receipt:PreviewDetailReceipt|null)=>void;host?:(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>;doc:WorkflowDocV2;rows:Record<string,string>[];fields:ExtractField[];rebind:()=>void;load:(url:string)=>Promise<{sample:FlowSample}|null>}) {
  const recipe=useMemo(()=>detailRecipe(doc),[doc])
  const validLink=Boolean(recipe&&fields.some(f=>f.name===recipe.link&&isDetailLink(f)))
  const local=localDetailContext(doc.root.url),[site,S]=useState(''),[consent,C]=useState(false)
  const options=useMemo(()=>validLink&&recipe?rows.map((row,i)=>({i,url:(local?detailTarget:eligibleDetail)(row[recipe.link]||'',doc.root.url),
    label:Object.entries(row).find(([k,v])=>k!==recipe.link&&v.trim()&&!/^https?:/i.test(v))?.[1]?.slice(0,64)||''})).filter(r=>r.url):[],[doc,recipe,rows,validLink,local])
  const [i,select]=useState(0),[busy,B]=useState(false),[error,E]=useState(''),[out,O]=useState<ReturnType<typeof extractDetailSample>|null>(null)
  const request=useRef(0), item=options[i]
  function reset(){++request.current;B(false);E('');O(null);C(false);publish?.(null)}
  useLayoutEffect(()=>{reset();S('');select(0);return()=>{++request.current;publish?.(null)}},[doc,rows,publish])
  async function preview(){
    if(!item?.url||!recipe||busy)return
    const token=++request.current;B(true);E('');O(null);publish?.(null)
    try{
      if(local){
        if(!host||!consent)return
        const spec=detailInput(doc.root.url,item.url,site,recipe.rule)
        let value:unknown;try{value=await host('ordinary_task_action',{op:'detail-preview',spec,confirmed:true})}catch(e){throw Error(publicDetailError(e))}
        if(token===request.current){const sample=detailOutput(value,spec.fields);O(sample);publish?.({doc,source:rows,columns:sample.columns,values:sample.values})}return
      }
      const res=await load(item.url);if(token!==request.current)return
      if(!res)throw Error('未获得详情样本。')
      const target=eligibleDetail(res.sample.url,doc.root.url);if(target!==item.url)throw Error('详情地址已变化，请重新确认。')
      O(extractDetailSample(doc,recipe.rule,res.sample))
    }catch(e){if(token===request.current)E(e instanceof Error?e.message:'无法读取此详情。')}
    finally{if(token===request.current)B(false)}
  }
  return <section className="fw2-detail-sample" aria-label="单条详情预览"><div className="fw2-ds-heading"><strong>详情样本</strong><span>只预览选中的一条，不写入采集结果</span></div>
    {!validLink?<p>原详情入口不是有效链接字段。{fields.some(isDetailLink)?<button type="button" onClick={rebind}>重新选择链接字段</button>:'请先返回一级页面添加链接字段。'}</p>:!options.length?<p>当前列表没有可预览的同站详情链接。请先在列表小样中保留链接字段。</p>:<>
      <div className="fw2-ds-controls"><label>来源记录 <select aria-label="详情来源记录" value={i} onChange={e=>{reset();select(Number(e.target.value))}}>{options.map((o,k)=><option key={o.i} value={k}>第 {o.i+1} 条{o.label?' · '+o.label:''}</option>)}</select></label>
      {local&&<><label>发布方编号 <input aria-label="详情发布方编号" value={site} maxLength={64} onChange={e=>{reset();S(e.target.value)}}/></label><label><input type="checkbox" checked={consent} onChange={e=>{reset();C(e.target.checked)}}/>我有权读取所选这一条公开详情</label></>}
      <button type="button" disabled={busy||local&&(!host||!consent||!/^[A-Za-z0-9_-]{3,64}$/.test(site))} onClick={()=>void preview()}>{busy?'读取中…':'预览这一条'}</button></div>
      {error&&<p role="alert">{error}</p>}
      {out&&<dl aria-label="详情字段样本">{out.columns.map(k=><div key={k}><dt>{k}</dt><dd>{out.values[k]||'—'}</dd></div>)}</dl>}
    </>}</section>
}
