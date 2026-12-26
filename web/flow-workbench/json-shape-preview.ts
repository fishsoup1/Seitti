import {isLosslessNumber,parse} from 'lossless-json'

type Kind='字符串'|'数字'|'布尔'|'对象'|'数组'
type Field={seen:number;nulls:number;kinds:Set<Kind>}
type Shape={rows:number;fields:Map<string,Field>}
export type Comparison={path:string;previous:string;current:string;notes:string[]}
export type SchemaPreview={before:number;after:number;fields:Comparison[]}
const esc=(x:string)=>x.replaceAll('~','~0').replaceAll('/','~1')
function record(v:unknown):v is Record<string,unknown>{
 return v!==null&&typeof v==='object'&&!Array.isArray(v)&&!isLosslessNumber(v)&&[null,Object.prototype].includes(Object.getPrototypeOf(v))
}
function kind(v:unknown):Kind {
 if(isLosslessNumber(v)||typeof v==='number')return '数字'
 if(typeof v==='string')return '字符串'
 if(typeof v==='boolean')return '布尔'
 if(Array.isArray(v))return '数组'
 if(record(v))return '对象'
 throw Error('含不支持的对象结构。')
}
export function sampleRecords(text:string,pointer:string):Record<string,unknown>[] {
 if(!text.trim()||text.length>128*1024)throw Error('每份样本需为 1–131,072 个字符的 JSON。')
 let value:unknown
 try{value=parse(text,undefined,{onDuplicateKey:()=>{throw Error('同名键')}})}catch{throw Error('JSON 无效、含取值冲突的同名键或嵌套过深。')}
 if(pointer){
   if(pointer.length>512||!pointer.startsWith('/')||/~(?![01])/.test(pointer))throw Error('数组位置应为空或 JSON Pointer，例如 /data/items。')
   for(const token of pointer.slice(1).split('/')){
     const key=token.replaceAll('~1','/').replaceAll('~0','~')
     if(Array.isArray(value)&&/^(0|[1-9][0-9]*)$/.test(key)&&Number(key)<value.length)value=value[Number(key)]
     else if(record(value)&&Object.hasOwn(value,key))value=value[key]
     else throw Error('找不到数组位置：'+pointer)
   }
 }
 if(!Array.isArray(value))throw Error('指定位置不是记录数组。')
 if(value.length>500)throw Error('每份样本最多 500 条，请缩小样本。')
 value.forEach((row,i)=>{if(!record(row))throw Error('第 '+(i+1)+' 条不是记录对象。')});return value as Record<string,unknown>[]
}
function shape(text:string,pointer:string):Shape{
 const value=sampleRecords(text,pointer)
 const fields=new Map<string,Field>();let cells=0
 function visit(obj:Record<string,unknown>,base:string,depth:number){
   if(depth>8)throw Error('字段结构超过 8 层，请缩小样本。')
   for(const [k,v] of Object.entries(obj)){
     const path=base+'/'+esc(k)
     if(++cells>20000||path.length>512||(!fields.has(path)&&fields.size>=64))throw Error('样本字段过多或路径过长：最多 64 个字段、20,000 次字段观察。')
     const stat=fields.get(path)??{seen:0,nulls:0,kinds:new Set<Kind>()};fields.set(path,stat);stat.seen++
     if(v===null){stat.nulls++;continue}
     const t=kind(v);stat.kinds.add(t);if(t==='对象')visit(v as Record<string,unknown>,path,depth+1)
   }
 }
 value.forEach(row=>visit(row,'',1))
 return {rows:value.length,fields}
}
const types=(s?:Field)=>s?[...s.kinds].sort().join('、'):''
function describe(s:Field|undefined,n:number){
 if(!n)return '无样本'
 return (types(s)||'无非空类型')+'；缺失 '+(n-(s?.seen??0))+'/'+n+'；null '+(s?.nulls??0)+'/'+n
}
export function compareJsonShape(before:string,after:string,pointer=''):SchemaPreview{
 const get=(text:string,label:string)=>{try{return shape(text,pointer.trim())}catch(e){throw Error(label+'：'+(e instanceof Error?e.message:String(e)))}}
 const a=get(before,'基准样本'),b=get(after,'当前样本'),names=new Set([...a.fields.keys(),...b.fields.keys()])
 const fields:Comparison[]=[]
 for(const path of names){
   const prev=a.fields.get(path),cur=b.fields.get(path),notes:string[]=[]
   if(!a.rows||!b.rows)notes.push('无样本，不能判断变化')
   else {
     if(!prev&&cur)notes.push('新增字段')
     if(prev&&!cur)notes.push('当前样本全部缺失')
     if(cur&&(cur.seen<b.rows))notes.push('部分记录缺失')
     if(cur?.nulls)notes.push(cur.nulls===cur.seen?'出现值均为 null':'存在 null')
     if(prev?.kinds.size&&cur?.kinds.size&&types(prev)!==types(cur))notes.push('非空类型变化')
     if((cur?.kinds.size??0)>1)notes.push('当前含多种类型')
   }
   fields.push({path,previous:describe(prev,a.rows),current:describe(cur,b.rows),notes:notes.length?notes:['未见异常']})
 }
 return {before:a.rows,after:b.rows,fields}
}
