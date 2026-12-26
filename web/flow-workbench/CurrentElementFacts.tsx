import {useEffect,useRef,useState} from 'react'
import type {ElementCursor,PublicElementFacts} from './ordinary-element-facts'
export type ElementCheck={cursor:ElementCursor|null;role:'row'|'next';selector:string;adoptPicked?:()=>void;read:(c:ElementCursor)=>Promise<PublicElementFacts>}
export function CurrentElementFacts({check}:{check:ElementCheck}){
 const {cursor,role,selector}=check,tag=cursor?.role===role&&cursor.selector===selector?cursor:null
 const latest=useRef(check);latest.current=check
 const tick=useRef(0),[result,set]=useState<{from:ElementCursor;facts:PublicElementFacts}|null>(null),[msg,say]=useState(''),[busy,wait]=useState(false)
 useEffect(()=>{set(null);say('');wait(false);return()=>{tick.current++}},[cursor,role,selector])
 async function read(){if(!tag||busy)return;const key=++tick.current;set(null);say('');wait(true);try{const f=await check.read(tag);if(key===tick.current)set({from:tag,facts:f})}catch(e){if(key===tick.current)say(e instanceof Error?e.message:'未取得当前元素。')}finally{if(key===tick.current)wait(false)}}
 async function adopt(){if(!tag||busy||!check.adoptPicked)return;const snapshot=check,key=++tick.current;wait(true);say('')
  try{await snapshot.read(tag);if(key!==tick.current)return;if(latest.current!==snapshot)throw Error('当前规则已变化，请重新核对。');snapshot.adoptPicked!()}
  catch(e){if(key===tick.current){set(null);say(e instanceof Error?e.message:'未采用当前元素定位。')}}finally{if(key===tick.current)wait(false)}}
 const f=result?.from===tag?result?.facts:null
 return <div role="group" aria-label="当前页元素事实"><button type="button" className="fw2-quiet" title="重新读取本机已授权静态页，在标准 Chrome 中核对，不运行网页脚本。" disabled={!tag||busy} onClick={()=>void read()}>{busy?'正在核对当前元素':'检查当前页元素'}</button>
 {tag?<small>{role==='row'?' 已点选第 '+(tag.index+1)+' 项':' 已点选翻页控件'}</small>:<small> 先在授权本页点选此步骤对应的{role==='row'?'列表项':'翻页控件'}。</small>}
 {msg&&<p role="alert">{msg}</p>}{f&&<dl><dt>当前元素标签</dt><dd>{f.tag}</dd><dt>当前 DOM 层级</dt><dd>{f.path}</dd><dt>{f.complete?'当前元素文字':'已授权字段文字（非整项）'}</dt><dd>{f.text||'（无文字）'}</dd></dl>}{f&&check.adoptPicked&&<button type="button" className="fw2-quiet" disabled={busy} onClick={()=>void adopt()}>{role==='row'?'将点选列表用作 XPath':'将点选翻页用作 XPath'}</button>}</div>
}
