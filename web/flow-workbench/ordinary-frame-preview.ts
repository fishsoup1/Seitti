const sensitive=/credential|password|passwd|username|session|token|secret|account|cookie|authori[sz]ation|api[-_. ]?key|private[-_. ]?key|密码|账号|帐号|账户|密钥|凭据|口令|验证码/i
const exact=(r:RegExp,v:unknown):v is string=>typeof v==='string'&&r.exec(v)?.[0]===v
const path=(v:unknown):v is string=>exact(/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.html$/,v)&&v.length<=160&&!sensitive.test(v)
const only=(v:unknown,k:string[]):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(p=>Object.hasOwn(v,p))
const name=(v:unknown,n:number):v is string=>exact(/^[A-Za-z0-9\u3400-\u9fff _.\-]+$/,v)&&v.length>=1&&v.length<=n&&v===v.trim()&&!sensitive.test(v)
export type StaticFrame={name:string;selector:string;target:string}
export type FrameReceipt={path:string;frames:StaticFrame[];revision:string}
export type FrameView={path:string;list:string;fields:{name:string;selector:string}[];rows:string[][]}
function readEntry(raw:unknown,parent:string):StaticFrame{
 if(!only(raw,['name','selector','target'])||!name(raw.name,40)||!exact(/^iframe[.#][A-Za-z_][A-Za-z0-9_-]{0,32}$/,raw.selector)||sensitive.test(raw.selector)||!path(raw.target)||raw.target===parent)throw Error('未确认发布方的单层静态子文档。')
 return {name:raw.name,selector:raw.selector,target:raw.target}
}
export function readFrameReceipt(raw:unknown,parent:string):FrameReceipt{
 if(!path(parent)||!only(raw,['path','frames','revision'])||raw.path!==parent||!exact(/^[a-f0-9]{64}$/,raw.revision)||!Array.isArray(raw.frames)||raw.frames.length<1||raw.frames.length>4)throw Error('未确认发布方的单层静态子文档。')
 const frames=raw.frames.map(f=>readEntry(f,parent))
 if(['name','selector','target'].some(k=>new Set(frames.map(f=>f[k as keyof StaticFrame])).size!==frames.length))throw Error('子文档声明存在重复，未采用。')
 return {path:parent,frames,revision:raw.revision}
}
export function readFrameView(raw:unknown,receipt:FrameReceipt,selected:StaticFrame):FrameView{
 if(!only(raw,['parentPath','revision','frame','view'])||raw.parentPath!==receipt.path||raw.revision!==receipt.revision)throw Error('本次子文档回执已变化。')
 const f=readEntry(raw.frame,receipt.path)
 if(f.name!==selected.name||f.selector!==selected.selector||f.target!==selected.target||!receipt.frames.some(a=>a.name===f.name&&a.selector===f.selector&&a.target===f.target))throw Error('本次子文档地址未确认。')
 const v=raw.view
 if(!only(v,['path','list','fields','rows'])||v.path!==f.target||!exact(/^(?:article|section|div|li|tr)\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/,v.list)||sensitive.test(v.list)||!Array.isArray(v.fields)||v.fields.length<1||v.fields.length>6||!Array.isArray(v.rows)||v.rows.length>120)throw Error('子文档未返回合法的公开文字列表。')
 const list=v.list,fields:{name:string;selector:string}[]=[]
 for(const x of v.fields){if(!only(x,['name','selector'])||!name(x.name,40)||!exact(/^(?:h[1-6]|p|span|strong|time|td)\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/,x.selector)||sensitive.test(x.selector)||list.startsWith('tr.')!==x.selector.startsWith('td.')||fields.some(f=>f.name===x.name||f.selector===x.selector))throw Error('子文档字段无效。');fields.push({name:x.name,selector:x.selector})}
 if(v.rows.some(r=>!Array.isArray(r)||r.length!==fields.length||r.some(c=>typeof c!=='string'||Array.from(c).length>350)))throw Error('子文档文字回执无效。')
 return {path:f.target,list,fields,rows:v.rows.map(r=>[...r]) as string[][]}
}
