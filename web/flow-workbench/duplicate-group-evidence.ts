export type EvidenceLimits={batch:number;pair:number;smallGroupRows:number;listLimit:number}
export type EvidenceBudget={limits:EvidenceLimits;spent:number;pairSpent:number}
export type EvidenceRow={line:number;tokens:string[];sizes:number[];sig:string}

export const DEFAULT_EVIDENCE_LIMITS:EvidenceLimits={batch:3_000_000,pair:600_000,smallGroupRows:64,listLimit:6}

export function createEvidenceBudget(overrides:Partial<EvidenceLimits>={}):EvidenceBudget{
 return {limits:{...DEFAULT_EVIDENCE_LIMITS,...overrides},spent:0,pairSpent:0}
}

// Each token is the complete JSON text of one canon(value). Joining complete JSON values
// with commas inside brackets is ordinary JSON array syntax, so tuple keys stay injective
// even when strings contain pipes, commas, quotes or Unicode separators.
export function canonicalTupleSignature(tokens:readonly string[]):string{
 return '['+tokens.join(',')+']'
}

// UTF-8 byte length without allocating an encoded copy of potentially large nested values.
export function canonicalTokenBytes(token:string):number{
 let bytes=0
 for(let i=0;i<token.length;i++){
  const code=token.charCodeAt(i)
  if(code<0x80)bytes+=1
  else if(code<0x800)bytes+=2
  else if(code>=0xd800&&code<=0xdbff&&i+1<token.length&&token.charCodeAt(i+1)>=0xdc00&&token.charCodeAt(i+1)<=0xdfff){bytes+=4;i++}
  else bytes+=3
 }
 return bytes
}

const MISSING='〈缺失〉'
const TRUNC_NOTE='显示提示：带“…”的内容只是截断展示，底层仍按完整值比较；相同显示片段不一定代表原值相同，请以原始来源值核对。'
type DisplayState={truncated:boolean}
const clip=(s:string,state:DisplayState)=>{if(s.length<=160)return s;state.truncated=true;return s.slice(0,159)+'…'}
const clipWide=(s:string,state:DisplayState)=>{if(s.length<=320)return s;state.truncated=true;return s.slice(0,319)+'…'}

function renderNumber(token:string):string{
 if(token==='0')return '0'
 const m=/^(-?)(\d+)e(-?\d+)$/.exec(token)
 if(!m)return token
 const sign=m[1]??'',digits=m[2]??'',exp=Number(m[3]??0)
 if(exp>=0&&exp<=18)return sign+digits+'0'.repeat(exp)
 if(exp<0&&exp>=-18){
  const pos=digits.length+exp
  if(pos>0)return sign+digits.slice(0,pos)+'.'+digits.slice(pos)
  return sign+'0.'+'0'.repeat(-pos)+digits
 }
 return sign+digits+'e'+exp
}

function renderCanon(v:unknown):string{
 if(!Array.isArray(v))return JSON.stringify(v)??String(v)
 const head=v[0]
 if(head==='missing')return MISSING
 if(head==='null')return 'null'
 if(head==='n')return renderNumber(String(v[1]))
 if(head==='a'){
  const items=v[1]
  return '['+(Array.isArray(items)?items.map((item:unknown)=>renderCanon(item)).join(', '):'')+']'
 }
 if(head==='o'){
  const entries=v[1]
  if(!Array.isArray(entries))return '{}'
  return '{'+entries.map((entry:unknown)=>{
   const pair=Array.isArray(entry)?entry:[]
   return JSON.stringify(pair[0])+': '+renderCanon(pair[1])
  }).join(', ')+'}'
 }
 if(head==='string')return JSON.stringify(v[1])
 if(head==='boolean'||head==='number')return String(v[1])
 return JSON.stringify(v)??String(v)
}

function describeToken(token:string,state:DisplayState):string{
 if(token.length>4096)return clip(token,state)
 try{return clip(renderCanon(JSON.parse(token) as unknown),state)}catch{return clip(token,state)}
}

function describeTuple(keys:string[],key:string,state:DisplayState):string{
 try{
  const parsed:unknown=JSON.parse(key)
  if(Array.isArray(parsed)&&parsed.length===keys.length)return clipWide(keys.map((field,i)=>field+'='+renderCanon(parsed[i])).join('，'),state)
 }catch{}
 return clipWide(keys.join(' + ')+'='+key,state)
}

type CountEntry={key:string;before:number;after:number}

function countRows(rows:EvidenceRow[],keyOf:(row:EvidenceRow)=>string):Map<string,number>{
 const counts=new Map<string,number>()
 for(const row of rows){const key=keyOf(row);counts.set(key,(counts.get(key)??0)+1)}
 return counts
}

function sameCounts(before:Map<string,number>,after:Map<string,number>):boolean{
 if(before.size!==after.size)return false
 for(const [key,count] of before)if(after.get(key)!==count)return false
 return true
}

function sameKeySet(before:Map<string,number>,after:Map<string,number>):boolean{
 if(before.size!==after.size)return false
 for(const key of before.keys())if(!after.has(key))return false
 return true
}

function changedCounts(before:Map<string,number>,after:Map<string,number>):CountEntry[]{
 const keys=new Set<string>([...before.keys(),...after.keys()]),out:CountEntry[]=[]
 for(const key of keys){
  const b=before.get(key)??0,a=after.get(key)??0
  if(b!==a)out.push({key,before:b,after:a})
 }
 out.sort((x,y)=>x.key<y.key?-1:x.key>y.key?1:0)
 return out
}

function formatChanges(changes:CountEntry[],label:(key:string)=>string,limit:number):string[]{
 const max=Math.max(0,Math.floor(limit))
 const lines=changes.slice(0,max).map(entry=>`${label(entry.key)}：基准 ${entry.before} 次，当前 ${entry.after} 次`)
 if(changes.length>max)lines.push(`另有 ${changes.length-max} 种取值计数不同，未逐一列出。`)
 return lines
}

function finish(lines:string[],state:DisplayState):string[]{
 return state.truncated?[...lines,TRUNC_NOTE]:lines
}

// Work is counted from actual rows, projected field count and UTF-8 JSON signature bytes.
function projectionCost(before:EvidenceRow[],after:EvidenceRow[],indexes:number[]):number{
 const k=indexes.length
 let rows=0,bytes=0
 for(const list of [before,after])for(const row of list){
  rows++
  bytes+=k+1
  for(const i of indexes)bytes+=row.sizes[i]!
 }
 return rows*k+bytes
}

export function analyzeDuplicateGroup(fields:string[],before:EvidenceRow[],after:EvidenceRow[],budget:EvidenceBudget):string[]{
 const rows=before.length+after.length,F=fields.length,limits=budget.limits,listLimit=limits.listLimit
 const sideCount=`基准 ${before.length} 行、当前 ${after.length} 行`
 const oneSide=!before.length?'该键组仅出现在当前；':!after.length?'该键组仅出现在基准；':''
 const note='只看组级计数，不配对具体行'
 const display:DisplayState={truncated:false}

 let sigBytes=0
 for(const list of [before,after])for(const row of list){
  sigBytes+=F+1
  for(const size of row.sizes)sigBytes+=size
 }
 const baseCost=rows*F+sigBytes,available=limits.batch-budget.spent
 if(baseCost>available)return [`重复组证据未分析：全批证据预算不足（本组基础核算需 ${baseCost}，剩余 ${available}；保留旧有判定与行明细）。`]
 budget.spent+=baseCost

 const bFull=countRows(before,row=>row.sig),aFull=countRows(after,row=>row.sig)
 if(sameCounts(bFull,aFull))return finish([`重复组证据：所选 ${F} 个字段（${clipWide(fields.join('、'),display)}）的完整元组多重集相同（${sideCount}，共 ${bFull.size} 种取值且每种出现次数一致；${note}）。`],display)

 const multiplicity=sameKeySet(bFull,aFull)
 const intro: string[]=[]
 if(multiplicity)intro.push(`重复组证据：字段组合（${clipWide(fields.join('、'),display)}）的取值种类相同（共 ${bFull.size} 种），但出现次数（多重性）变化；只看组级计数，不表示具体行配对或转换。`)

 let cachedChanges:CountEntry[]|null=null
 const fullChanges=()=>cachedChanges??(cachedChanges=changedCounts(bFull,aFull))
 const describeFull=(key:string)=>describeTuple(fields,key,display)

 let single:{index:number;before:Map<string,number>;after:Map<string,number>}|null=null
 for(let i=0;i<F;i++){
  const cost=projectionCost(before,after,[i])
  if(cost>limits.batch-budget.spent)return finish([
   ...intro,
   `重复组证据：已确认全字段联合分布不同（${sideCount}）；全批证据预算不足，单列投影搜索中止（未求得最短见证）；${note}。`,
   ...formatChanges(fullChanges(),describeFull,listLimit)
  ],display)
  budget.spent+=cost
  const bm=countRows(before,row=>row.tokens[i]!),am=countRows(after,row=>row.tokens[i]!)
  if(!sameCounts(bm,am)){single={index:i,before:bm,after:am};break}
 }

 if(single){
  const field=fields[single.index]!
  return finish([
   ...intro,
   `重复组证据：${oneSide}单列“${field}”的前后取值分布不同（${sideCount}；${note}）。`,
   ...formatChanges(changedCounts(single.before,single.after),key=>`${field}=${describeToken(key,display)}`,listLimit)
  ],display)
 }

 if(F===2)return finish([
  ...intro,
  `重复组证据：各单列分布分别相同，但双列组合“${fields[0]!} + ${fields[1]!}”的联合分布不同（${oneSide}${sideCount}；${note}）。`,
  ...formatChanges(fullChanges(),key=>describeTuple(fields,key,display),listLimit)
 ],display)

 if(rows>limits.smallGroupRows)return finish([
  ...intro,
  `重复组证据：所有单列分布均相同，但 ${F} 个字段的完整联合分布不同（${sideCount}）；该组共 ${rows} 行，超过双列组合搜索上限（${limits.smallGroupRows} 行），未求得最短见证；${note}。`,
  ...formatChanges(fullChanges(),describeFull,listLimit)
 ],display)

 let pairWitness:{i:number;j:number;before:Map<string,number>;after:Map<string,number>}|null=null
 let stopped:''|'pair'|'batch'=''
 search: for(let i=0;i<F-1;i++)for(let j=i+1;j<F;j++){
  const cost=projectionCost(before,after,[i,j])
  if(budget.spent+cost>limits.batch){stopped='batch';break search}
  if(budget.pairSpent+cost>limits.pair){stopped='pair';break search}
  budget.spent+=cost;budget.pairSpent+=cost
  const keyOf=(row:EvidenceRow)=>canonicalTupleSignature([row.tokens[i]!,row.tokens[j]!])
  const bm=countRows(before,keyOf),am=countRows(after,keyOf)
  if(!sameCounts(bm,am)){pairWitness={i,j,before:bm,after:am};break search}
 }

 if(pairWitness){
  const f1=fields[pairWitness.i]!,f2=fields[pairWitness.j]!
  return finish([
   ...intro,
   `重复组证据：各单列分布分别相同，但双列组合“${f1} + ${f2}”的联合分布不同（${oneSide}${sideCount}；${note}）。`,
   ...formatChanges(changedCounts(pairWitness.before,pairWitness.after),key=>describeTuple([f1,f2],key,display),listLimit)
  ],display)
 }

 if(stopped){
  const why=stopped==='pair'?'双列组合投影预算耗尽，未求得最短见证':'全批证据预算耗尽，双列组合搜索中止（未求得最短见证）'
  return finish([
   ...intro,
   `重复组证据：所有单列分布均相同，且已确认全字段联合分布不同（${sideCount}）；${why}；${note}。`,
   ...formatChanges(fullChanges(),describeFull,listLimit)
  ],display)
 }

 return finish([
  ...intro,
  `重复组证据：所有单列与双列组合的分布均相同，但 ${F} 个字段的完整联合分布不同（${sideCount}；列间更高阶组合变化）；${note}。`,
  ...formatChanges(fullChanges(),describeFull,listLimit)
 ],display)
}