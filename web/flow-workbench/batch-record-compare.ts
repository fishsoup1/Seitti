import {isLosslessNumber,stringify} from 'lossless-json'
import {sampleRecords} from './json-shape-preview'
import {createEvidenceBudget,analyzeDuplicateGroup,canonicalTupleSignature,canonicalTokenBytes} from './duplicate-group-evidence'
import type {EvidenceLimits} from './duplicate-group-evidence'
type Row=Record<string,unknown>
type Ref={row:Row;line:number}
type Group={before:Ref[];after:Ref[]}
export type BatchRow={label:string;key:string;before:number[];after:number[];details:string[];memo?:()=>string[]}
export function readBatches(a:string,b:string,pointer:string){
 const read=(s:string,side:string)=>{try{return sampleRecords(s,pointer.trim())}catch(e){throw Error(side+'：'+(e instanceof Error?e.message:String(e)))}}
 const before=read(a,'基准'),after=read(b,'当前'),fields=[...new Set([...before,...after].flatMap(Object.keys))]
 if(fields.length>64)throw Error('每组最多 64 种顶层字段。')
 return {before,after,fields}
}
const show=(x:unknown)=>x===undefined?'〈缺失〉':(stringify(x)??'〈缺失〉')
function numberToken(raw:string):string{
 const m=/^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw)
 if(!m||(m[4]??'').length>13)throw Error('数字指数过长，不能可靠比较。')
 const frac=m[3]??'',digits=((m[2]??'')+frac).replace(/^0+/,'');if(!digits)return '0'
 const core=digits.replace(/0+$/,'')
 return (m[1]??'')+core+'e'+(Number(m[4]??0)-frac.length+digits.length-core.length)
}
function canon(x:unknown,depth=0):unknown{
 if(depth>12)throw Error('记录嵌套超过 12 层。')
 if(x===undefined)return ['missing'];if(x===null)return ['null']
 if(isLosslessNumber(x))return ['n',numberToken(x.toString())]
 if(Array.isArray(x))return ['a',x.map(v=>canon(v,depth+1))]
 if(typeof x==='object')return ['o',Object.entries(x).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>[k,canon(v,depth+1)])]
 return [typeof x,x]
}
const cell=(r:Row,f:string)=>Object.hasOwn(r,f)?r[f]:undefined
const small=(v:unknown)=>{const s=show(v);return s.length<=160?s:s.slice(0,159)+'…'}
function values(r:Row,fields:string[]){
 return fields.map(f=>f+'='+small(cell(r,f))).join('，')
}
export function compareBatches(samples:ReturnType<typeof readBatches>,keys:string[],fields:string[],evidenceLimits?:Partial<EvidenceLimits>):BatchRow[]{
 const {before,after}=samples;const all=[...keys,...fields]
 if(!keys.length||keys.length>8||!fields.length||fields.length>32||new Set(all).size!==all.length||all.some(f=>!samples.fields.includes(f)))throw Error('显式选 1–8 个匹配字段和 1–32 个不同的比较字段。')
 const groups=new Map<string,Group>(),missing:BatchRow[]=[]
 const read=(xs:Row[],side:'before'|'after')=>xs.forEach((row,i)=>{
 const vals=keys.map(f=>cell(row,f));const bad=keys.filter((_,j)=>{const v=vals[j];return v==null||(typeof v==='string'&&!v.trim())||!(isLosslessNumber(v)||['number','string','boolean'].includes(typeof v))})
 if(bad.length){missing.push({label:'键缺失或无效',key:'—',before:side==='before'?[i+1]:[],after:side==='after'?[i+1]:[],details:bad.map(f=>f+' = '+small(cell(row,f)))});return}
 const key=JSON.stringify(vals.map(v=>canon(v))),g=groups.get(key)??{before:[],after:[]};g[side].push({row,line:i+1});groups.set(key,g)
 })
 read(before,'before');read(after,'after')
 const evidence=createEvidenceBudget(evidenceLimits)
 const output:BatchRow[]=[]
 for(const g of groups.values()){
 const b=g.before,a=g.after,first=(b[0]??a[0])!.row,item:BatchRow={label:'',key:keys.map(f=>f+'='+small(cell(first,f))).join(' · '),before:b.map(x=>x.line),after:a.map(x=>x.line),details:[]}
 if(b.length>1||a.length>1){
 const signature=(r:Ref)=>JSON.stringify(fields.map(f=>canon(cell(r.row,f))))
 const beforeValues=new Set(b.map(signature)),afterValues=new Set(a.map(signature))
 // Do not pair ambiguous rows. Uniform sides still permit a factual comparison of observed values and counts.
 item.label=beforeValues.size>1||afterValues.size>1?'同键冲突':
   b.length&&a.length&&!beforeValues.has(afterValues.values().next().value!)?'同键重复，字段变化':
   b.length&&a.length&&b.length!==a.length?'同键重复，数量变化':'同键重复（所选字段）';item.details.push('保留全部行，未自动选择配对。',...b.map(x=>'基准 #'+x.line+'：'+values(x.row,fields)),...a.map(x=>'当前 #'+x.line+'：'+values(x.row,fields)))
 let cached:string[]|null=null
 const memo=()=>{
  if(cached!==null)return cached
  const tokenRef=(r:Ref)=>{const tokens=fields.map(f=>JSON.stringify(canon(cell(r.row,f))));return {line:r.line,tokens,sizes:tokens.map(canonicalTokenBytes),sig:canonicalTupleSignature(tokens)}}
  cached=analyzeDuplicateGroup(fields,b.map(tokenRef),a.map(tokenRef),evidence)
  return cached
 }
 Object.defineProperty(item,'memo',{value:memo,enumerable:false})
 }else if(!b.length)item.label='仅当前样本'
 else if(!a.length)item.label='仅基准样本'
 else{let changed=false;for(const f of fields){const old=cell(b[0]!.row,f),now=cell(a[0]!.row,f);if(typeof old==='string'&&typeof now==='string'?old!==now:JSON.stringify(canon(old))!==JSON.stringify(canon(now))){changed=true;item.details.push(f+'：'+small(old)+' → '+small(now))}else if(old===undefined)item.details.push(f+'：两边均缺失')}item.label=changed?'字段变化':'所选字段相同'}
 output.push(item)
 }
 return [...output,...missing]
}
