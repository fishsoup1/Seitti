import {useEffect,useMemo,useState} from 'react'
type Mask={base:string[][];view:string[][];scope:string;removed:number[]}
function sameView(m:Mask|null,base:string[][],view:string[][],scope:string):m is Mask{
 return !!m&&m.base===base&&m.scope===scope&&(m.view===view||
   (m.view.length===view.length&&m.view.every((row,i)=>row===view[i])))
}
export function useSampleRows(source:string[][],base=source,scope=''){
 const [mask,setMask]=useState<Mask|null>(null)
 // Dedupe creates a fresh outer array after a field rename. Keep exclusions only
 // when the underlying sample, rule and exact sequence of row objects are unchanged.
 useEffect(()=>setMask(prev=>sameView(prev,base,source,scope)?prev:null),[source,base,scope])
 const indexes=useMemo(()=>{const hide=new Set(sameView(mask,base,source,scope)?mask.removed:[]);return source.map((_,n)=>n).filter(n=>!hide.has(n))},[source,base,scope,mask])
 const rows=useMemo(()=>indexes.map(i=>source[i]!),[source,indexes]);const count=source.length-indexes.length
 return {rows,count,remove:(position:number)=>{const i=indexes[position];if(i===undefined)return
 setMask(prev=>({base,view:source,scope,removed:[...(sameView(prev,base,source,scope)?prev.removed:[]).filter(v=>v!==i),i]}))},undo:()=>setMask(prev=>sameView(prev,base,source,scope)?{...prev,removed:prev.removed.slice(0,-1)}:null)}
}
/** Bounded in-memory display only; keep full strings or stop before a complete row, never export silently truncated cells. */
export function retainSampleRows(rows:readonly string[][]){let bytes=0;const data:string[][]=[];for(const row of rows){const n=row.reduce((s,c)=>s+c.length*2,0);if(data.length>=250||bytes+n>2097152)break;data.push(row);bytes+=n}return data}
export function sampleRowText(names:string[],row:string[]){return JSON.stringify(names.map((字段,i)=>({字段,值:row[i]??''})),null,2)}
export function SampleRowCards({names,rows,open,offset=0}:{names:string[];rows:string[][];open:(i:number)=>void;offset?:number}){
 return <div className="fw2-sample-cards" aria-label="纵向字段卡">{!rows.length&&<p>当前没有可显示的样本行。</p>}
 {rows.map((row,n)=><article key={n} aria-label={'第 '+(n+1+offset)+' 条样本'}><header><strong>样本 {n+1+offset}</strong> <button type="button" className="fw2-quiet" onClick={()=>open(n+offset)} aria-label={'查看第 '+(n+1+offset)+' 行详情'}>行操作</button></header><dl>{names.map((k,i)=><div key={i}><dt>{k}</dt><dd>{row[i]===''||row[i]===undefined?'（空）':row[i]}</dd></div>)}</dl></article>)}</div>
}
