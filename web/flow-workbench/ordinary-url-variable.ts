export type OrdinaryUrlVariable={pattern:string;values:string[]}
// One literal filename stem placeholder only, never evaluate expressions, URL-encode input or synthesize new destinations.
export function resolveOrdinaryVariable(v:OrdinaryUrlVariable,origin:string,urls:readonly string[]){
 if(!v||typeof v!=='object'||Object.keys(v).sort().join(',')!=='pattern,values'||typeof v.pattern!=='string'||v.pattern.length>128||!/^\/(?:[A-Za-z0-9_-]+\/)*\{[A-Za-z][A-Za-z0-9_]{0,23}\}\.html$/.test(v.pattern)||v.pattern.trim()!==v.pattern)throw Error('模板须为本机路径，如 /books/{city}.html，只允许一个文件名变量。')
 if(!Array.isArray(v.values)||v.values.length<1||v.values.length>30||new Set(v.values).size!==v.values.length||v.values.some(x=>typeof x!=='string'||x.trim()!==x||!/^[-A-Za-z0-9_]{1,48}$/.test(x)))throw Error('每行填写一个不重复的字母、数字、短横线或下划线值，最多 30 个。')
 const out=v.values.map(x=>origin+v.pattern.replace(/\{[^{}]+\}/,x))
 if(out.some(u=>u.length-origin.length>160||!urls.includes(u)))throw Error('展开后的每个网址都必须已在当前任务来源中；未添加或访问新网址。')
 return out
}
