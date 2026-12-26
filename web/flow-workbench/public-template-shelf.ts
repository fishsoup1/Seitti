import{useEffect,useRef,useState}from'react'
import {serializePublicFields,importFields,type PortableField} from './portable-fields'
export type ShelfHost=(command:string,args?:Record<string,unknown>)=>Promise<unknown>
export type ShelfCard={id:string;name:string;count:number}
type Snapshot={marks:string[];templates:ShelfCard[]}
export const shelfCall=(h:ShelfHost,p:Record<string,unknown>)=>h('flow_v2_m1_store',{op:'ordinary_template_shelf',payload:p})
export function readShelf(v:unknown):Snapshot{const a=v as Snapshot
 if(!a||!Array.isArray(a.marks)||a.marks.length>256||a.marks.some(s=>typeof s!=='string'||!/^recipe_[A-Za-z0-9_]{1,80}$/.test(s))||new Set(a.marks).size!==a.marks.length||!Array.isArray(a.templates)||a.templates.length>128||a.templates.some(t=>!t||typeof t.id!=='string'||!/^[a-f0-9]{32}$/.test(t.id)||typeof t.name!=='string'||!Number.isInteger(t.count)||t.count<1||t.count>64)||new Set(a.templates.map(t=>t.id)).size!==a.templates.length)throw Error('本地模板目录未得到确认。');return a}
export async function getTemplate(h:ShelfHost,c:ShelfCard){const r=await shelfCall(h,{action:'get',id:c.id}) as {id:string;name:string;fields:PortableField[]};if(r?.id!==c.id||r.name!==c.name||!Array.isArray(r.fields)||r.fields.length!==c.count)throw Error('模板读取回执不一致。');const raw=serializePublicFields(r.fields);if(importFields(raw).length!==c.count)throw Error('模板字段不完整。');return raw}
export function useShelfMarks(h?:ShelfHost){
 const[marks,set]=useState<string[]>([]),[ready,done]=useState(false),[busy,working]=useState(false),[error,fail]=useState(''),n=useRef(0),inflight=useRef(false)
 useEffect(()=>{let alive=true;async function load(){if(!h||inflight.current)return;const token=++n.current;try{const s=readShelf(await shelfCall(h,{action:'list'}));if(alive&&n.current===token){set(s.marks);done(true);fail('')}}catch(e){if(alive&&n.current===token){done(false);fail(String(e instanceof Error?e.message:e))}}}done(false);set([]);void load();const vis=()=>{if(!document.hidden)void load()};document.addEventListener('visibilitychange',vis);return()=>{alive=false;n.current++;document.removeEventListener('visibilitychange',vis)}},[h])
 async function mark(id:string){if(!h||!ready||inflight.current)return;const token=++n.current,on=!marks.includes(id);inflight.current=true;working(true)
  try{const r=await shelfCall(h,{action:'mark',id,on}) as {id:string;on:boolean};if(r?.id!==id||r.on!==on)throw Error('收藏未获本地写入确认。');if(token===n.current){set(v=>on?[...new Set([...v,id])]:v.filter(x=>x!==id));fail('')}}
  catch(e){if(token===n.current)fail(String(e instanceof Error?e.message:e))}finally{inflight.current=false;if(token===n.current)working(false)}}
 return {marks,mark,busy:busy||!ready,error}
}
