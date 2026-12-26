import {useMemo,useState} from 'react'
import type {ReviewedList,StagedLists} from './list-choice'
import {readManualRows,readManualPoints,useManualFields} from './ordinary-manual-fields'
export function ManualInertFields({stage,apply,cancel}:{stage:StagedLists;apply:(x:ReviewedList)=>void;cancel:()=>void}){
 const scan=useMemo(()=>{try{return {groups:readManualRows(stage,document),err:''}}catch(e){return {groups:[],err:e instanceof Error?e.message:'不可用的样本'}}},[stage])
 const [at,A]=useState<number|null>(null),[sel,S]=useState<{name:string;css:string}[]>([]),[err,X]=useState('');const g=at===null?undefined:scan.groups[at],points=useMemo(()=>readManualPoints(g?.els??[]),[g])
 const preview=useMemo(()=>{if(!g||!sel.length)return null;try{return {data:useManualFields(stage,g,sel),err:''}}catch(e){return {data:null,err:e instanceof Error?e.message:'字段不成立'}}},[stage,g,sel])
 return <section aria-label="手动选择已有样本" className="fw2-lc-manual"><h3>从已有样本手动选择</h3><p>先点一组行，再按列顺序点字段。最多展示 40 组，每组最多展示 48 个字段位置。不打开网页，不需要提交反馈。</p>
 {scan.err&&<p role="alert">{scan.err}</p>}<fieldset><legend>1. 选择列表行所在位置</legend>{scan.groups.map((row,i)=><label key={row.css}><input type="radio" name="ordinary-manual-list" aria-label={'选择列表 '+row.css} checked={at===i} onChange={()=>{A(i);S([]);X('')}}/><span><b>{row.sample}</b><small>{row.css} · {row.els.length} 行</small></span></label>)}{!scan.groups.length&&!scan.err&&<p>未找到能可靠定位的普通文字行；未更改规则。</p>}</fieldset>
 {g&&<fieldset><legend>2. 点选行内字段</legend>{points.map((p,i)=>{const on=!!p.css&&sel.some(v=>v.css===p.css);return <div key={i}><label><input type="checkbox" checked={on} disabled={!p.css||(!on&&sel.length>=12)} aria-label={'选字段 '+p.label} onChange={e=>{S(e.target.checked?[...sel,{name:'字段'+(i+1),css:p.css}]:sel.filter(x=>x.css!==p.css));X('')}}/>{p.label} <small>{p.css||'同一行有歧义，不能选取'}</small></label>{on&&<label>字段名<input aria-label={'字段名 '+p.label} maxLength={48} value={sel.find(x=>x.css===p.css)!.name} onChange={e=>S(sel.map(x=>x.css===p.css?{...x,name:e.target.value}:x))}/></label>}</div>})}</fieldset>}
 {preview?.data&&<p aria-live="polite">已用原文核对 {preview.data.rows.length} 行、{preview.data.columns.length} 个字段。仅在点击应用后建立草稿。</p>}{(err||preview?.err)&&<p role="alert">{err||preview?.err}</p>}
 <button type="button" disabled={!preview?.data} onClick={()=>{if(preview?.data)apply(preview.data)}}>使用手选字段</button><button type="button" onClick={cancel}>取消手选</button>
 </section>
}
