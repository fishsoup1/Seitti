import type {WorkflowDocV2} from './dsl-types'
import type {OrdinaryInput} from './ordinary-task-projection'
export type PublicJsonField={name:string;path:string}
function publicPath(p:string,q:string){
 if(p.length+q.length>200||!(/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.json$/.test(p)||/^\/api\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(p)))return false
 if(!q)return true
 const seen=new Set<string>(),params=q.slice(1).split('&');return params.length<=3&&params.every(x=>{const m=/^(page|limit|offset)=(0|[1-9][0-9]{0,3})$/.exec(x);const key=m?.[1] as 'page'|'limit'|'offset'|undefined;if(!key||!m?.[2]||seen.has(key))return false;seen.add(key);const n=Number(m[2]);return n>=(key==='offset'?0:1)&&n<=({page:1000,limit:250,offset:5000}[key])})
}
export function publicJsonIntent(doc:WorkflowDocV2){
 if(doc.root.jsonApi?.publicFields!==undefined)return true
 try{const u=new URL(doc.root.url);return u.protocol==='http:'&&u.hostname==='127.0.0.1'&&Number(u.port)>=49152&&Number(u.port)<=65535&&(/\.json$/i.test(u.pathname)||/^\/api(?:\/|$)/.test(u.pathname))}catch{return false}
}
export function ordinaryJsonAddress(text:string):URL|null{
 try{const u=new URL(text);return u.href===text&&u.protocol==='http:'&&u.hostname==='127.0.0.1'&&Number(u.port)>=49152&&Number(u.port)<=65535&&!u.username&&!u.password&&!u.hash&&u.href===u.origin+u.pathname+u.search&&publicPath(u.pathname,u.search)?u:null}catch{return null}
}
const sensitive=/password|credential|cookie|session|token|secret|authori[sz]ation|api.?key|private.?key|验证码|密码|密钥|凭据/i
const reserved=(k:string)=>['constructor','prototype','__proto__'].includes(k.toLowerCase())
const only=(o:object,keys:string[])=>Object.entries(o).every(([k,v])=>v===undefined||keys.includes(k))
export function jsonPointer(v:string,empty=false){if(v===''&&empty)return true;if(typeof v!=='string'||!v.startsWith('/')||v.length>180)return false;const keys=v.slice(1).split('/');return keys.length<=6&&keys.every(k=>/^[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff-]{0,47}$/.test(k)&&!reserved(k)&&!sensitive.test(k))}
export function isPlainJsonBase(d:WorkflowDocV2){
 return d.version==='2.0'&&!!ordinaryJsonAddress(d.root.url)&&d.root.type==='navigate'&&!d.root.children.length&&['auto','scrapy'].includes(d.enginePolicy)&&only(d,['version','name','enginePolicy','settings','root'])&&only(d.root,['id','type','name','url','timeoutSec','blockPopup','children','jsonApi'])&&only(d.settings,['timeoutSec','disableImages','dedupFields'])&&!d.settings.dedupFields.length&&(!d.root.jsonApi||only(d.root.jsonApi,['enabled','itemsPath','publicFields']))
}
export function projectPublicJson(d:WorkflowDocV2,urls:readonly string[]=[]):OrdinaryInput{
 if(!isPlainJsonBase(d))throw Error('这里只接受空白或已声明的本机静态 JSON 步骤；不支持旧配置、请求头或其他执行步骤，不会替换它们。')
 const u=ordinaryJsonAddress(d.root.url)!,all=urls.length?[...urls]:[u.href],j=d.root.jsonApi,fs=j?.publicFields
 if(all[0]!==u.href||all.length>30||new Set(all).size!==all.length||all.some(v=>ordinaryJsonAddress(v)?.origin!==u.origin))throw Error('请选择同一发布者的 1–30 个明确的本机 JSON 地址。')
 if(!j?.enabled||!jsonPointer(j.itemsPath,true)||!Array.isArray(fs)||!fs.length||fs.length>12||fs.some(f=>!f||!only(f,['name','path'])||typeof f.name!=='string'||!f.name.trim()||f.name!==f.name.trim()||f.name.length>48||reserved(f.name)||sensitive.test(f.name)||!jsonPointer(f.path))||new Set(fs.map(f=>f.name)).size!==fs.length||new Set(fs.map(f=>f.path)).size!==fs.length)throw Error('请填写不重复的公开列名与简单字段路径，例如 /title；数组在顶层时位置留空。')
 const t=(d.root.timeoutSec??d.settings.timeoutSec)*1000;if(!Number.isInteger(t)||t<300||t>120000)throw Error('此普通宿主支持 0.3–120 秒超时，不会改写原规则。')
 return {format:'public-json',name:d.name,origin:u.origin,paths:all.map(v=>{const u=new URL(v);return u.pathname+u.search}),list:j.itemsPath,fields:fs.map(f=>({name:f.name,selector:f.path})),timeoutMs:t,maxRowsPerPage:250}
}
