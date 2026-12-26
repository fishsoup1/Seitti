import {useEffect,useRef,useState} from 'react'
import {readShelf,shelfCall,type ShelfHost} from './public-template-shelf'
type Card={id:string;name:string;count:number;revision:number}
const valid=(v:unknown):v is Card=>{const c=v as Card;return !!c&&typeof c.id==='string'&&/^[a-f0-9]{32}$/.test(c.id)&&typeof c.name==='string'&&!!c.name&&Number.isSafeInteger(c.count)&&c.count>=1&&c.count<=64&&Number.isSafeInteger(c.revision)&&c.revision>=0}
export function PublicTemplateManagement({host,finish}:{host:ShelfHost;finish:()=>void}){
 const[where,W]=useState<'active'|'archived'>('active'),[cards,C]=useState<Card[]>([]),[more,M]=useState<number|null>(null),[id,I]=useState(''),[name,N]=useState(''),[err,E]=useState(''),[msg,S]=useState(''),[busy,U]=useState(false)
 const epoch=useRef(0),writing=useRef(false),chosen=cards.find(x=>x.id===id)
 async function read(area:typeof where,after:number|null=null,keep=false){const k=++epoch.current;U(true);E('');if(!keep)S('');if(after===null){I('');N('');C([]);M(null)}
  try{let data:unknown[],next:number|null=null
   if(area==='active')data=readShelf(await shelfCall(host,{action:'list'})).templates
   else{const r=await shelfCall(host,{action:'archived',before:after}) as {cards:unknown[];before:number|null};if(!r||!Array.isArray(r.cards)||r.cards.length>20||!(r.before===null||Number.isSafeInteger(r.before)&&r.before>0&&(after===null||r.before<after)))throw Error('已移出目录回执不一致。');data=r.cards;next=r.before}
   if(!data.every(valid)||new Set(data.map(x=>x.id)).size!==data.length||after!==null&&data.some(v=>cards.some(c=>c.id===v.id)))throw Error('无法确认模板编号和版本，请刷新。')
   if(k===epoch.current){C(old=>after===null?data as Card[]:[...old,...data as Card[]]);M(next)}
  }catch(e){if(k===epoch.current)E(String((e as Error).message||e))}finally{if(k===epoch.current)U(false)}
 }
 useEffect(()=>{void read('active');return()=>{epoch.current++}},[host])
 function area(v:typeof where){W(v);void read(v)}
 function select(v:string){I(v);N(cards.find(x=>x.id===v)?.name??'');E('');S('')}
 async function change(action:'rename'|'archive'|'restore'){if(!chosen||writing.current||busy)return;const c=chosen,newName=action==='archive'?c.name:name.trim(),nonce=crypto.randomUUID().replaceAll('-',''),k=++epoch.current
  writing.current=true;U(true);E('');S('');try{const r=await shelfCall(host,{action,id:c.id,expectedName:c.name,revision:c.revision,name:newName,requestId:nonce}) as Card&{requestId:string;action:string;archived:boolean}
   if(!valid(r)||r.requestId!==nonce||r.action!==action||r.id!==c.id||r.name!==newName||r.count!==c.count||r.revision!==c.revision+1||r.archived!==(action==='archive'))throw Error('未收到一致的修改回执。请刷新目录确认；未自动重试。')
   if(k===epoch.current){S(action==='archive'?'已移出，可在「已移出」还原。':action==='restore'?'已还原：'+newName:'已更名：'+newName);await read(where,null,true)}
  }catch(e){if(k===epoch.current)E(String((e as Error).message||e))}finally{writing.current=false;if(k===epoch.current)U(false)}
 }
 return <section aria-label="管理本地字段模板"><label>模板位置 <select aria-label="模板位置" value={where} disabled={busy} onChange={e=>area(e.target.value as typeof where)}><option value="active">库内</option><option value="archived">已移出</option></select></label>
 <label>选择模板 <select aria-label="选择要管理的模板" value={id} disabled={busy||!cards.length} onChange={e=>select(e.target.value)}><option value="">选择模板</option>{cards.map(c=><option key={c.id} value={c.id}>{c.name} · {c.count} 个字段 · {c.id.slice(0,8)}</option>)}</select></label>
 {!busy&&!cards.length&&!err&&<p>{where==='active'?'库内暂无模板。':'没有已移出的模板。'}</p>}{more!==null&&<button type="button" disabled={busy} onClick={()=>void read(where,more)}>更早移出的模板</button>}
 {chosen&&<><label>{where==='active'?'模板新名称':'还原名称'} <input aria-label={where==='active'?'模板新名称':'还原名称'} maxLength={64} value={name} disabled={busy} onChange={e=>{N(e.target.value);E('');S('')}}/></label>
 {where==='active'?<><button type="button" disabled={busy||!name.trim()||name.trim()===chosen.name} onClick={()=>void change('rename')}>保存名称</button><button type="button" disabled={busy} onClick={()=>void change('archive')}>移出模板库</button></>:<button type="button" disabled={busy||!name.trim()} onClick={()=>void change('restore')}>还原到模板库</button>}</>}
 {err&&<p role="alert">{err}</p>}{msg&&<p role="status">{msg}</p>}<button type="button" disabled={busy} onClick={()=>void read(where)}>刷新模板列表</button> <button type="button" disabled={busy} onClick={finish}>返回模板选择</button></section>
}
