import{useEffect,useRef,useState}from'react'
import{PublicTemplateManagement}from'./PublicTemplateManagement'
import{importFields,type PortableField}from'./portable-fields'
import{getTemplate,readShelf,shelfCall,type ShelfCard,type ShelfHost}from'./public-template-shelf'
type Pending={name:string;fields:PortableField[]}
export function PublicTemplateShelf({host,choose}:{host:ShelfHost;choose:(raw:string,name:string,count:number)=>void}){
 const[open,show]=useState(false),[cards,setCards]=useState<ShelfCard[]>([]),[draft,setDraft]=useState<Pending[]>([]),[busy,working]=useState(false),[msg,tell]=useState(''),[error,fail]=useState(''),[query,search]=useState('')
 const[manage,setManage]=useState(false)
 const tick=useRef(0),active=useRef(false),locked=useRef(false),dir=useRef(0)
 useEffect(()=>{active.current=true;return()=>{active.current=false;tick.current++;dir.current++}},[])
 async function refresh(){const n=++dir.current;try{const data=readShelf(await shelfCall(host,{action:'list'}));if(active.current&&n===dir.current)setCards(data.templates)}catch(e){if(active.current&&n===dir.current)fail('模板目录暂不可读：'+String(e instanceof Error?e.message:e))}}
 useEffect(()=>{if(open)void refresh();else dir.current++},[open,host])
 async function files(picks:File[]){if(locked.current)return;const n=++tick.current;setDraft([]);tell('');fail('');if(!picks.length)return;working(true)
  try{if(picks.length>16||picks.reduce((v,f)=>v+f.size,0)>2097152)throw Error('每批最多 16 个文件，合计不超过 2 MiB。');const next:Pending[]=[]
   for(const f of picks){if(f.size>131072)throw Error(f.name+'：文件超过 128 KiB。');try{next.push({name:f.name.replace(/\.json$/i,'').trim(),fields:importFields(await f.text())})}catch(e){throw Error(f.name+'：'+String(e instanceof Error?e.message:e))}}
   if(n===tick.current)setDraft(next)
  }catch(e){if(n===tick.current)fail(String(e instanceof Error?e.message:e))}finally{if(n===tick.current)working(false)}}
 function clear(){if(locked.current)return;tick.current++;setDraft([]);working(false);tell('');fail('')}
 async function save(){if(locked.current||busy||!draft.length)return;const n=++tick.current;locked.current=true;working(true);tell('');fail('')
  try{const requestId=crypto.randomUUID().replaceAll('-','');const r=await shelfCall(host,{action:'import',items:draft,requestId}) as {requestId:string;items:ShelfCard[];added:number;same:number;count:number};if(!r||r.requestId!==requestId||!Array.isArray(r.items)||r.items.length!==draft.length||r.items.some((x,i)=>!x||typeof x.id!=='string'||!/^[a-f0-9]{32}$/.test(x.id)||x.name!==draft[i]!.name.trim()||x.count!==draft[i]!.fields.length)||r.count!==draft.length||!Number.isInteger(r.added)||r.added<0||!Number.isInteger(r.same)||r.same<0||r.added+r.same!==r.count)throw Error('没有收到一致的整批保存回执，请重新读取目录。')
   if(n===tick.current){setDraft([]);tell('新增 '+r.added+' 个，已有相同模板 '+r.same+' 个。');await refresh()}
  }catch(e){if(n===tick.current)fail(String(e instanceof Error?e.message:e))}finally{locked.current=false;if(n===tick.current)working(false)}}
 async function pick(c:ShelfCard){if(busy||locked.current)return;const n=++tick.current;working(true);fail('')
  try{const raw=await getTemplate(host,c);if(n===tick.current)choose(raw,c.name,c.count)}
  catch(e){if(n===tick.current)fail(String(e instanceof Error?e.message:e))}finally{if(n===tick.current)working(false)}}
 return <details className="fw2-nt-field" onToggle={e=>show(e.currentTarget.open)}><summary>本地字段模板库</summary>{open&&<div aria-label="本地字段模板库" role="region">
 {manage?<PublicTemplateManagement host={host} finish={()=>{setManage(false);void refresh()}}/>:<><label>批量选择公开字段模板<input type="file" multiple accept=".json" disabled={busy} onChange={e=>{const a=Array.from(e.currentTarget.files??[]);e.currentTarget.value='';void files(a)}}/></label>
 {draft.map((x,i)=><label key={i}>模板 {i+1} 名称 <input maxLength={64} value={x.name} disabled={busy} onChange={e=>{const name=e.target.value;setDraft(old=>old.map((it,j)=>j===i?{...it,name}:it));fail('')}}/> <small>{x.fields.length} 个字段</small></label>)}
 {!!draft.length&&<div><button type="button" disabled={busy} onClick={()=>void save()}>保存这批模板</button><button type="button" disabled={busy} onClick={clear}>取消这批</button></div>}
 {!!cards.length&&<label>查找已保存模板<input value={query} onChange={e=>search(e.target.value)}/></label>}
 <ul>{cards.filter(x=>x.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).map(c=><li key={c.id}><button type="button" disabled={busy} onClick={()=>void pick(c)}>{c.name} · {c.count} 个字段</button></li>)}</ul>
 {error&&<p role="alert">{error}</p>}{msg&&<p role="status">{msg}</p>}
 <button type="button" disabled={busy||!!draft.length} onClick={()=>{fail('');tell('');setManage(true)}}>管理已保存模板</button></>}
 </div>}</details>
}
