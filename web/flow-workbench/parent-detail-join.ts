export type TabularResult={fields:string[];rows:Record<string,string>[]}
export type JoinMap={parentKey:string;childKey:string;statusField?:string;failValue?:string;dropExact?:boolean;columnNames?:Readonly<Record<string,string>>}
export type JoinResult=TabularResult & {stats:{parents:number;children:number;matched:number;failed:number;unattached:number;missingParents:number;duplicateParents:number;repeats:number;partial:number};statusName:string;keyName:string;childOutput:string[]}

export function checkFields(fields:readonly string[]):void {
 if(!fields.length||fields.length>128||fields.some(v=>!v.trim()||v.trim()!==v||v.length>128||/[\u0000-\u001f]/.test(v)||Object.hasOwn(Object.prototype,v)||v==='prototype')||new Set(fields).size!==fields.length)
  throw Error('表头必须是唯一、非空的普通字段名（最多 128 列），请先整理重复、空白或保留名称。')
}
export function childTable(matrix:string[][]):TabularResult{
 const head=Array.from(matrix[0]??[],v=>(v??'').trim());checkFields(head)
 if(matrix.length-1>10000)throw Error('详情表最多支持 10,000 行，请分批处理。')
 return {fields:head,rows:matrix.slice(1).map((row,i)=>{
   if(row.length>head.length)throw Error('详情表第 '+(i+2)+' 行比表头多列，请先对齐。')
   return Object.fromEntries(head.map((h,n)=>[h,row[n]??'']))
 })}
}
const value=(row:Record<string,string>,col:string)=>Object.hasOwn(row,col)?String(row[col]??''):''
const keyOf=(v:string)=>v.trim()?v:'' // no case/whitespace folding, numeric parsing, or fuzzy joins
export function joinResults(parents:readonly Record<string,string>[],fields:readonly string[],child:TabularResult,m:JoinMap):JoinResult{
 checkFields(fields);checkFields(child.fields)
 if(parents.length>10000||child.rows.length>10000)throw Error('两侧各最多 10,000 行，请分批处理。')
 if(!fields.includes(m.parentKey)||!child.fields.includes(m.childKey))throw Error('请选择父记录标识和详情关联列。')
 if(m.statusField&&(!child.fields.includes(m.statusField)||!m.failValue?.trim()))throw Error('请选择状态列，并填写表示失败的值。')
 const pf=new Set(fields)
 function fresh(base:string){let key=base,n=2;while(pf.has(key))key=base+' ('+(n++)+')';pf.add(key);return key}
 const custom=new Map<string,string>()
 for(const [source,raw] of Object.entries(m.columnNames??{})){
  const name=raw.trim();if(!name)continue
  if(!child.fields.includes(source))throw Error('详情映射字段已变化，请重新选择。')
  checkFields([name]);if(pf.has(name))throw Error('输出列「'+name+'」与已有列重名，请换一个名称。');pf.add(name);custom.set(source,name)
 }
 const names=child.fields.map(c=>custom.get(c)??fresh('详情·'+c)),statusName=fresh('关联状态'),keyName=fresh('关联键')
 const outfields=[...fields,...names,keyName,statusName],rows:Record<string,string>[]=[]
 const nf=fields.length,nc=child.fields.length,outWidth=outfields.length
 const safeAssign=outfields.every(k=>!(k in Object.prototype))
 const emit=(p:Record<string,string>|null,c:Record<string,string>|null,key:string,status:string)=>{
  if((rows.length+1)*outWidth>300000)throw Error('结果超过 300,000 个单元格，请缩小本次数据范围。')
  if(!safeAssign){rows.push(Object.fromEntries([...fields.map(k=>[k,p?value(p,k):'']),...child.fields.map((k,i)=>[names[i]!,c?value(c,k):'']),[keyName,key],[statusName,status]]));return}
  const o:Record<string,string>={}
  for(let i=0;i<nf;i++){const k=fields[i]!;o[k]=p?value(p,k):''}
  for(let i=0;i<nc;i++){const k=child.fields[i]!;o[names[i]!]=c?value(c,k):''}
  o[keyName]=key;o[statusName]=status
  rows.push(o)
 }
 const stats={parents:parents.length,children:child.rows.length,matched:0,failed:0,unattached:0,missingParents:0,duplicateParents:0,repeats:0,partial:0}
 const counts=new Map<string,number>(),groups=new Map<string,Record<string,string>[]>(),unattached:Record<string,string>[]=[],seen=new Set<string>()
 const pkeys:string[]=[],rawKeys:string[]=[],rawCounts=new Map<string,number>()
 for(let i=0;i<parents.length;i++){const k=keyOf(value(parents[i]!,m.parentKey));pkeys.push(k);if(k)counts.set(k,(counts.get(k)??0)+1)}
 // Singleton exact raw child keys provably cannot share a whole-row serialization with any other row;
 // trimmed-blank join folding is never used for this uniqueness proof.
 for(let i=0;i<child.rows.length;i++){const rk=value(child.rows[i]!,m.childKey);rawKeys.push(rk);rawCounts.set(rk,(rawCounts.get(rk)??0)+1)}
 for(let i=0;i<child.rows.length;i++){
  const c=child.rows[i]!,rk=rawKeys[i]!,k=keyOf(rk)
  if(rawCounts.get(rk)!==1){
   const id=JSON.stringify(child.fields.map(f=>value(c,f)))
   if(seen.has(id)){stats.repeats++;if(m.dropExact)continue}else seen.add(id)
  }
  if(!k||counts.get(k)!==1){unattached.push(c);continue}
  const group=groups.get(k);if(group)group.push(c);else groups.set(k,[c])
 }
 const failed=(c:Record<string,string>)=>!!m.statusField&&value(c,m.statusField)===m.failValue
 for(let i=0;i<parents.length;i++){
  const p=parents[i]!,k=pkeys[i]!;if(!k){stats.missingParents++;emit(p,null,k,'父记录缺键');continue}
  if(counts.get(k)!==1){stats.duplicateParents++;emit(p,null,k,'父键重复，未关联');continue}
  const list=groups.get(k);if(!list){emit(p,null,k,'无详情');continue}
  const hasFail=list.some(failed);if(hasFail&&list.some(c=>!failed(c)))stats.partial++
  for(const c of list){const f=failed(c);stats.matched++;if(f)stats.failed++;emit(p,c,k,f?'详情失败':hasFail?'已关联（含失败项）':'已关联')}
 }
 for(const c of unattached){const k=keyOf(value(c,m.childKey));stats.unattached++;emit(null,c,k,(!k?'详情缺键':counts.has(k)?'父键不唯一':'找不到父记录')+(failed(c)?' · 详情失败':''))}
 return{fields:outfields,rows,stats,statusName,keyName,childOutput:names}
}
export function needsTextSafeExport(cells:readonly (readonly string[])[]):boolean{
 return cells.some(row=>row.some(s=>/^[\s\uFEFF]*[=+\-@]/.test(s)&&!/^[-+]?\d+(?:\.\d+)?$/.test(s.trim())))
}
