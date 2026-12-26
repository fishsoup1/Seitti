import {useState} from 'react'
import {OrdinaryUrlVariableDialog} from './OrdinaryUrlVariableDialog'
import type {OrdinaryUrlVariable} from './ordinary-url-variable'
import type{NavigateNode}from './dsl-types'
import{ordinaryAddress}from './ordinary-task-projection'
export function ordinarySeedList(root:NavigateNode,urls:readonly string[]):readonly string[]|null{
 const u=ordinaryAddress(root.url);return u&&urls.length>=2&&urls.length<=30&&urls.includes(root.url)&&new Set(urls).size===urls.length&&urls.every(s=>ordinaryAddress(s)?.origin===u.origin)&&root.loopUrlField===undefined?urls:null
}
export function OrdinarySeedField({root,urls,apply,onVariable}:{root:NavigateNode;urls:readonly string[];apply:(loop:boolean,address:string)=>void;onVariable:(v:OrdinaryUrlVariable)=>void}){
 const [editing,edit]=useState(false),variable=root.ordinaryUrlVariable,loop=root.useLoopUrl??root.url===urls[0];return <>{!variable&&<><label className="fw2-vpick-check-inline"><input type="checkbox" checked={loop} onChange={e=>apply(e.target.checked,e.target.checked?urls[0]!:root.url)}/><span>使用当前循环网址（任务来源列表）</span></label><label className="fw2-vpick-field-label"><span>{loop?'运行网址顺序':'固定运行网址'}</span>{loop?<output>{urls.length} 个网址，按任务来源顺序</output>:<select aria-label="固定运行网址" value={root.url} onChange={e=>apply(false,e.target.value)}>{urls.map((u,i)=><option key={u} value={u}>{i+1}. {new URL(u).pathname}</option>)}</select>}</label></>}{variable&&<p>{variable.pattern} · 按 {variable.values.length} 个值依次读取</p>}<button type="button" onClick={()=>edit(true)}>{variable?'编辑网址变量':'配置网址变量'}</button>{variable&&<button type="button" onClick={()=>apply(true,urls[0]!)}>恢复来源列表顺序</button>}{editing&&<OrdinaryUrlVariableDialog origin={new URL(root.url).origin} active={variable} urls={urls} close={()=>edit(false)} apply={onVariable}/>}</>
}
