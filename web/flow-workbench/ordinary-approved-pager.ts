const blocked=/credential|password|passwd|username|session|token|secret|account|cookie|authori[sz]ation|api[-_]?key|private[-_]?key/i
const path=/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.html$/
export function validApprovedPagerPaths(value:unknown,source:unknown,target:unknown,cap:unknown,selector:unknown):value is string[]{
 return Array.isArray(value)&&typeof cap==='number'&&Number.isInteger(cap)&&cap>=2&&cap<=30&&value.length===cap
  &&typeof selector==='string'&&/^a\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/.exec(selector)?.[0]===selector&&!blocked.test(selector)
  &&value.every(p=>typeof p==='string'&&p.length<=160&&path.exec(p)?.[0]===p&&!blocked.test(p))&&new Set(value).size===cap&&value[0]===source&&value[1]===target
}
export function sameApprovedPrefix(value:unknown,declared:unknown,source:unknown,target:unknown,cap:number,selector:unknown):value is string[]{
 return validApprovedPagerPaths(value,source,target,cap,selector)&&Array.isArray(declared)&&validApprovedPagerPaths(declared,source,target,declared.length,selector)&&value.every((p,i)=>declared[i]===p)
}
