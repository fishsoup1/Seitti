import {compareBatches} from './batch-record-compare'
export function reviewSampleDuplicates(fields:ReadonlyArray<{id:string;name:string}>,rows:string[][],keys:readonly string[]){
 const base={rows,duplicates:0,conflicts:0,incomplete:0,problem:''};if(!keys.length)return base
 const bad={...base,problem:'匹配字段已变化，请重新选择。未移除任何行。'};if(keys.length>8||keys.some(k=>typeof k!=='string'||!k||k.length>180))return bad
 const ids=fields.map(f=>f.id),at=keys.map(id=>ids.indexOf(id));if(new Set(keys).size!==keys.length||at.includes(-1)||new Set(ids).size!==ids.length)return bad
 const cols=keys.map((_,j)=>'k'+j),data=rows.map(row=>Object.fromEntries([...cols.map((col,j)=>[col,row[at[j]!]]),['v',JSON.stringify(fields.map((_,i)=>i<row.length?[row[i]]:[]))]]))
 const groups=compareBatches({before:[],after:data,fields:[...cols,'v']},cols,['v']),omit=new Set<number>();let conflicts=0,incomplete=0
 for(const g of groups){if(g.label==='同键重复（所选字段）')for(const n of g.after.slice(1))omit.add(n-1)
  else if(g.label==='同键冲突')conflicts+=g.after.length;else if(g.label==='键缺失或无效')incomplete+=g.after.length}
 return {rows:omit.size?rows.filter((_,i)=>!omit.has(i)):rows,duplicates:omit.size,conflicts,incomplete,problem:''}
}
