import {resolveOrdinaryVariable,type OrdinaryUrlVariable} from './ordinary-url-variable'
import {ordinaryReferenceValid} from './ordinary-typed-values'
import {validateViewport,type ViewportPlan} from './ordinary-viewport'
import type { WorkflowDocV2,LoopNode,CleanerOp } from './dsl-types'
export type OrdinaryEngine='auto'|'scrapy'|'playwright'
export type PlainCleaner={type:'Trim'|'HtmlDecode'}|{type:'Replace';find?:string;replace?:string}|{type:'AddPrefix';prefix?:string}|{type:'AddSuffix';suffix?:string}
export function ordinaryCleaners(ops:readonly CleanerOp[]):PlainCleaner[]{
 if(!Array.isArray(ops)||ops.length>20)throw Error('每字段最多 20 个本地清洗步骤。')
 return ops.map(op=>{const keys:Record<string,string[]>={Trim:[],HtmlDecode:[],Replace:['find','replace'],AddPrefix:['prefix'],AddSuffix:['suffix']};const ok=op&&Object.prototype.hasOwnProperty.call(keys,op.type)?keys[op.type]:undefined
  if(!ok||!only(op,['type',...ok])||Object.entries(op).some(([k,v])=>k!=='type'&&v!==undefined&&(typeof v!=='string'||v.length>256)))throw Error('仅支持去空格、字面替换、加前后缀和 HTML 解码；不会忽略其他清洗步骤。')
  return {...op} as PlainCleaner})
}
type ConditionCleaner={type:'Trim'|'HtmlDecode'}|{type:'Replace';find:string;replace:string}
function comparisonCleaners(ops:CleanerOp[]|undefined):ConditionCleaner[]{
 if(ops===undefined)return []
 if(!Array.isArray(ops)||ops.length>4)throw Error('每个条件最多四步字面处理。')
 return ops.map(o=>{if(o&&(o.type==='Trim'||o.type==='HtmlDecode')&&only(o,['type']))return{type:o.type}
  if(o?.type==='Replace'&&only(o,['type','find','replace'])&&typeof o.find==='string'&&o.find.length>0&&o.find.length<=128&&typeof (o.replace??'')==='string'&&Array.from(o.replace??'').length<=Array.from(o.find).length)return{type:'Replace',find:o.find,replace:o.replace??''}
  throw Error('条件只支持去空格、HTML 解码和不扩写的固定文本替换；原字段值不会修改。')})
}
export type LocalRowRule={name:string;priority:number;action:'NotSave'|'BreakLoop'|'EndWorkflow';loopLevel:number;groups:{field:string;op:string;value:string;dateBase?:'CurrentTime'|'ZeroPoint';cleaners?:ConditionCleaner[]}[][]}
export type OrdinaryInput={sourceVariable?:OrdinaryUrlVariable;format?:'public-json';publisherRetry?:true;viewport?:ViewportPlan;waitBeforeSec?:number;waitAfterSec?:number;dedupeFields?:string[];rowRules?:LocalRowRule[];name:string;origin:string;paths:string[];list:string;fields:{name:string;selector:string;missingText?:string;scope?:'page';cleaners?:PlainCleaner[];extract?:'href'|'page-url'|'page-title'|'fixed'|'run-time';literal?:string}[];timeoutMs:number;maxRowsPerPage:number;pagination?:{next:string;maxPages:number;declaredTarget?:string;approvedPaths?:string[];exit?:{field:string;op:'eq'|'contains'|'empty';value:string}}}
import {ordinaryPagerLocator} from './ordinary-pager-locator'
import {validApprovedPagerPaths} from './ordinary-approved-pager'
import {pickedListCSS} from './ordinary-picked-list-xpath'
import {staticCSS as safeCSS,staticLocator} from './ordinary-static-locator'
const only=(o:object,n:string[])=>Object.entries(o).every(([k,v])=>v===undefined||n.includes(k))
export const ordinaryNextCSS=(s:unknown):s is string=>safeCSS(s)||s==='a[rel~="next"]'
export function ordinaryAddress(v:string):URL|null{
 try { const u=new URL(v);return u.href===v&&u.protocol==='http:'&&u.hostname==='127.0.0.1'&&Number(u.port)>=49152&&Number(u.port)<=65535&&!u.username&&!u.password&&!u.search&&!u.hash&&/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.html$/.test(u.pathname)?u:null } catch{return null}
}
export function projectOrdinary(doc:WorkflowDocV2,urls:readonly string[]=[]):OrdinaryInput{
 const r=doc.root,u=ordinaryAddress(r.url);if(!u)throw Error('仅支持已授权的本机静态 HTML 地址。')
 const seeds=urls.length?[...urls]:[r.url]
 if(seeds.length>30||new Set(seeds).size!==seeds.length||seeds.some(v=>ordinaryAddress(v)?.origin!==u.origin)||r.useLoopUrl!==undefined&&typeof r.useLoopUrl!=='boolean'||!seeds.includes(r.url))throw Error('须为同一发布方的 1 至 30 个明确且不同的静态网址，运行入口也须在任务来源中。')
 const variable=r.ordinaryUrlVariable;if(variable&&(r.useLoopUrl!==undefined||r.jsonApi||r.children.some(n=>n.type==='loop'&&n.loopType==='FixedItem')))throw Error('网址变量不能与固定翻页、JSON或另一种来源循环混用。')
 const all=variable?resolveOrdinaryVariable(variable,u.origin,seeds):r.useLoopUrl===true||r.useLoopUrl===undefined&&seeds[0]===r.url?seeds:[r.url]
 if(doc.version!=='2.0'||!only(doc,['version','name','enginePolicy','settings','root','localPreviewDedup','ordinaryViewport'])||!only(doc.settings,['timeoutSec','disableImages','dedupFields'])||!Array.isArray(doc.settings.dedupFields))throw Error('任务包含独立只读引擎尚未支持的设置，不会忽略后启动。')
 if(!only(r,['id','type','name','url','timeoutSec','blockPopup','children','waitBeforeSec','ordinaryWaitAfterSec','useLoopUrl','ordinaryPublisherRetry','ordinaryUrlVariable'])||r.type!=='navigate'||r.children.length!==1)throw Error('须为「打开网页 → 循环列表 → 提取文字」；不执行其他步骤。')
 if(r.ordinaryPublisherRetry!==undefined&&r.ordinaryPublisherRetry!==true)throw Error('发布方重读开关无效。')
 if(r.waitBeforeSec!==undefined&&(!Number.isInteger(r.waitBeforeSec)||r.waitBeforeSec<0||r.waitBeforeSec>600))throw Error('打开网页前等待须为 0 至 600 秒。')
 if(r.ordinaryWaitAfterSec!==undefined&&(!Number.isInteger(r.ordinaryWaitAfterSec)||r.ordinaryWaitAfterSec<1||r.ordinaryWaitAfterSec>600))throw Error('执行后等待须为 1 至 600 的整数秒；不启用请删除该属性。')
 let l=r.children[0];let pagination:OrdinaryInput['pagination'];let pageExit:LoopNode['ordinaryPageExit']
 if(l?.type==='loop' && l.loopType==='FixedItem'){
  const outer=l,click=outer.children[1],loc=outer.locator;const cap=outer.maxIterations,append=(v:unknown)=>typeof v==='string'&&/^button\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/.test(v),nextLoc=(v:typeof loc)=>v&&ordinaryPagerLocator(v.kind,v.value,!!outer.ordinaryDeclaredTarget),next=nextLoc(loc)
  if(all.length!==1||outer.children.length!==2||!only(outer,['id','type','name','loopType','maxIterations','paginationMode','locator','children','ordinaryPageExit','ordinaryDeclaredTarget','ordinaryApprovedPagerPaths'])||(outer.paginationMode&&outer.paginationMode!=='fixed')||
   !Number.isInteger(cap)||cap!<2||cap!>30||!loc||!only(loc,['kind','value'])||!next||
   !click||click.type!=='click'||!only(click,['id','type','name','useLoopItem','ajaxLoad','ajaxTimeoutSec','locator'])||!click.useLoopItem||click.ajaxLoad||
   !click.locator||!only(click.locator,['kind','value'])||nextLoc(click.locator)!==next)throw Error('仅支持唯一普通下一页链接、同一入口、2 至 30 页的固定上限。')
  const target=outer.ordinaryDeclaredTarget;if(target!==undefined&&(typeof target!=='string'||!target.startsWith('/')||target===u.pathname||ordinaryAddress(u.origin+target)?.pathname!==target||!/^(?:a|button)\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/.test(next)))throw Error('发布方声明的翻页地址或定位无效。')
  if(append(next)&&(cap!>5||r.waitBeforeSec||r.ordinaryPublisherRetry||doc.ordinaryViewport||doc.settings.dedupFields.length||outer.ordinaryPageExit))throw Error('声明式追加限首批在内 2 至 5 批，不与额外翻页、滚动或去重配置混用。')
  const paths=outer.ordinaryApprovedPagerPaths;if(paths!==undefined&&!validApprovedPagerPaths(paths,u.pathname,target,cap,next))throw Error('已锁定的翻页路径与入口、控件或上限不一致；请在当前声明页重新审阅。')
  pagination={next,maxPages:cap!,...(target?{declaredTarget:target}:{}),...(paths?{approvedPaths:[...paths]}:{})};pageExit=outer.ordinaryPageExit;l=outer.children[0]
 }
 const list=l?.type==='loop'&&l.locator?(l.locator.kind==='xpath'?pickedListCSS(l.locator.value):null)??staticLocator(l.locator.kind,l.locator.value,'page'):null
 if(!l||l.type!=='loop'||l.loopType!=='VariableItemList'||(l.dedupOnScroll!==undefined&&l.dedupOnScroll!==false)||!only(l,['id','type','name','loopType','locator','maxIterations','children','dedupOnScroll'])||!l.locator||!only(l.locator,['kind','value'])||!list||l.children.length!==1)throw Error('仅支持单层普通列表的 CSS 或有限 XPath（标签、固定 id/class）；不会执行不明确的规则。')
 const x=l.children[0];if(!x||x.type!=='extract_data'||typeof x.useLoopItem!=='boolean'||!only(x,['id','type','name','useLoopItem','fields','triggers'])||!Array.isArray(x.triggers)||x.triggers.length>12||x.fields.length<1||x.fields.length>12)throw Error('仅支持列表内 1 至 12 个公开文字字段和有限的本地文字规则。')
 // Without a current row only one iteration with explicit, globally unique page text has an unambiguous meaning.
 if(!x.useLoopItem&&(l.maxIterations!==1||x.fields.some(f=>f.useRelative!==false)))throw Error('未使用当前循环项时，仅支持单次循环，并为所有字段明确填写整页 CSS。')
 const fields=x.fields.map((f):OrdinaryInput['fields'][number]=>{
  const meta=f.extractType==='ExtractPageURL'?'page-url':f.extractType==='ExtractPageTitle'?'page-title':f.extractType==='GenerateFixedValue'?'fixed':f.extractType==='GenerateCurrentDateTime'?'run-time':null
  if(meta){
   if(!only(f,['id','name','extractType','selectorKind','useRelative','relativeSelector','absSelector','cleaners','fixedValue'])||f.selectorKind!=='css'||f.useRelative!==false||f.relativeSelector!==''||f.absSelector!==''||!Array.isArray(f.cleaners)||f.cleaners.length||!f.name||f.name.length>48||f.name!==f.name.trim()||/^[A-Za-z0-9\u3400-\u9fff _.\-]+$/.exec(f.name)?.[0]!==f.name||/password|credential|passwd|username|session|token|secret|account|cookie|authorization|authorisation|api[-_. ]?key|private[-_. ]?key|密码|账号|帐号|账户|密钥|凭据|口令|验证码/i.test(f.name)||['__proto__','prototype','constructor'].includes(f.name.toLowerCase())||pagination||doc.ordinaryViewport||variable||r.ordinaryPublisherRetry||all.length!==1||seeds.length!==1)throw Error('页面元数据字段只支持当前已授权普通静态页的明确字面值、网址、公开标题或本次启动UTC时间，不和翻页、滚动、重读、任意定位或处理混用。')
   if(meta==='fixed'){if(typeof f.fixedValue!=='string'||Array.from(f.fixedValue).length>256||/[\p{Cc}\p{Cs}]/u.test(f.fixedValue))throw Error('固定值须为最多256字的普通字面文本；保持原空格和前导零。')}
   else if(f.fixedValue!==undefined)throw Error('页面元数据字段不能携带其他值。')
   return {name:f.name,selector:meta==='page-title'?'title':'',extract:meta,...(meta==='fixed'?{literal:f.fixedValue!}:{})}
  }
  const href=f.extractType==='ExtractHref',page=f.useRelative===false,sel=staticLocator(f.selectorKind,page?f.absSelector:f.relativeSelector,page?'page':'row')
  if(!only(f,['id','name','extractType','selectorKind','useRelative','relativeSelector','absSelector','cleaners','allowDefault','defaultValue'])||!['ExtractText','ExtractHref'].includes(f.extractType)||typeof f.useRelative!=='boolean'||!sel)throw Error('字段须明确使用普通文字定位或明示链接；行内 XPath 仅支持标签及固定 id/class。')
  if(href&&(page||f.selectorKind!=='css'||!/^a\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/.test(sel)||f.cleaners.length||f.allowDefault!==undefined||f.defaultValue!==undefined||!x.useLoopItem||pagination||doc.ordinaryViewport||variable||r.ordinaryPublisherRetry||all.length!==1||seeds.length!==1))throw Error('链接字段仅限当前已授权静态列表的明示固定 a.class 路径，不执行链接、不合用翻页、滚动、重读、清洗或默认值。')
  if(page&&(pagination||doc.ordinaryViewport||!/^(?:h[1-6]|p|span|strong|time)(?:[.#][A-Za-z_][A-Za-z0-9_-]{0,32}|\[(?:id|class)="[A-Za-z_][A-Za-z0-9_-]{0,32}"\])$/.test(sel)))throw Error('整页字段须为发布方声明的单个文字标签＋类名/ID，暂不与跟随下一页或视口滚动混用。')
  if(!f.name.trim()||f.name.length>48||/password|credential|cookie|sessionid|token|secret|验证码|密码|密钥/i.test(f.name+' '+sel)||['__proto__','constructor','prototype'].includes(f.name))throw Error('仅允许正常公开的文字字段名。')
  if(f.allowDefault!==undefined&&f.allowDefault!==true||f.allowDefault&&(!x.useLoopItem||page||!['未提供','—'].includes(f.defaultValue??''))||!f.allowDefault&&f.defaultValue!==undefined)throw Error('缺项标记只适用于当前行的普通文字字段。')
  const cleaners=ordinaryCleaners(f.cleaners);return {name:f.name,selector:sel,...(href?{extract:'href' as const}:{}),...(f.allowDefault?{missingText:f.defaultValue}:{}),...(page?{scope:'page' as const}:{}),...(cleaners.length?{cleaners}:{})}
 })
 if(fields.filter(f=>f.extract==='href').length>1||fields.some(f=>f.extract==='href')&&!/^(?:article|section|div|li|tr)\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/.test(list))throw Error('仅允许一项明示固定链接字段，列表必须是普通标签与类名。')
 if(!fields.some(f=>f.missingText===undefined))throw Error('至少保留一个必须实际命中的普通字段。')
 if(fields.some(f=>f.missingText!==undefined&&(doc.settings.dedupFields.includes(f.name)||pageExit?.fieldId===x.fields.find(w=>w.name===f.name)?.id)))throw Error('缺项标记不能作为去重依据或分页停止依据。')
 let cleanerBudget=0
 const rules:LocalRowRule[]=x.triggers.filter(r=>r.enabled).map(r=>{
  if(!only(r,['id','name','enabled','priority','action','loopLevel','groups'])||!r.name||r.name.length>60||!Number.isInteger(r.priority)||Math.abs(r.priority)>10000||r.action==='UploadExtractedData'||!['NotSave','BreakLoop','EndWorkflow'].includes(r.action)||!Number.isInteger(r.loopLevel)||r.loopLevel<0||r.loopLevel>(pagination&&r.action==='BreakLoop'?1:0)||!Array.isArray(r.groups)||r.groups.length<1||r.groups.length>8)throw Error('此触发器不属于本机只读操作，不会忽略或执行。')
  const groups=r.groups.map(g=>{if(!only(g,['conditions'])||!Array.isArray(g.conditions)||!g.conditions.length||g.conditions.length>8)throw Error('触发器条件组不完整。')
   return g.conditions.map(c=>{if(!only(c,['field','op','value','cleaners','dateTimeType'])||(c.dateTimeType!==undefined&&(!c.op.startsWith('Date')||!['Custom','CurrentTime','ZeroPoint'].includes(c.dateTimeType)))||!fields.some(f=>f.name===c.field)||!['StringEqual','StringNotEqual','StringContains','StringNotContains','StringEmpty','StringNotEmpty','IntGreaterThan','IntLessThan','IntGreaterThanOrEqual','IntLessThanOrEqual','DateGreaterThan','DateLessThan','DateGreaterThanOrEqual','DateLessThanOrEqual'].includes(c.op)||typeof c.value!=='string'||c.value.length>120)throw Error('仅接受公开字段的文字、数字及明确日期比较；不执行表达式。')
    const base=c.dateTimeType==='CurrentTime'||c.dateTimeType==='ZeroPoint'?c.dateTimeType:undefined;if(base?c.value!=='':!ordinaryReferenceValid(c.op,c.value))throw Error('数字参考值或日期无效；请使用明确数字、YYYY-MM-DD 或 ISO 时间。')
    const cleaners=comparisonCleaners(c.cleaners);cleanerBudget+=cleaners.length;if(cleanerBudget>32)throw Error('此任务的启用条件最多合计 32 步本地文本处理。')
    return {field:c.field,op:c.op,value:c.value,...(base?{dateBase:base}:{}),...(cleaners.length?{cleaners}:{})}})})
  return {name:r.name,priority:r.priority,action:r.action,loopLevel:r.loopLevel,groups}
 })
 if(pageExit&&pagination){const f=x.fields.find(field=>field.id===pageExit.fieldId)
  if(!f||!only(pageExit,['fieldId','op','value'])||!['eq','contains','empty'].includes(pageExit.op)||typeof pageExit.value!=='string'||pageExit.value.length>120||(pageExit.op==='empty'?pageExit.value!=='':!pageExit.value))throw Error('翻页停止条件引用的字段或比较值无效，请重新选定。')
  pagination.exit={field:f.name,op:pageExit.op,value:pageExit.value}
 }
 if(new Set(fields.map(f=>f.name)).size!==fields.length)throw Error('存在同名字段，请先在编辑器中处理。')
 const dedupeFields=doc.settings.dedupFields;if(new Set(dedupeFields).size!==dedupeFields.length||dedupeFields.some(k=>!fields.some(f=>f.name===k)))throw Error('正式去重字段重复或已不存在，请先更正；不会按错误字段运行。')
 const maxRowsPerPage=l.maxIterations??250,timeoutMs=(r.timeoutSec??doc.settings.timeoutSec)*1000
 if(!Number.isInteger(maxRowsPerPage)||maxRowsPerPage<1||maxRowsPerPage>250||!Number.isInteger(timeoutMs)||timeoutMs<300||timeoutMs>120000)throw Error('超时必须为 0.3 至 120 秒，每页最多 250 行；不会改写原任务。')
 if(pagination?.next.startsWith('button.')&&(rules.length||fields.some(f=>f.scope||f.missingText!==undefined)))throw Error('声明式追加仅支持已授权的行内必需字段，不与行触发器或缺项默认值混用。')
 if(r.ordinaryWaitAfterSec!==undefined&&((pagination&&!(pagination.declaredTarget&&pagination.approvedPaths&&/^a\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/.test(pagination.next)))||variable||r.ordinaryPublisherRetry||doc.ordinaryViewport||fields.some(f=>f.extract!==undefined)))throw Error('执行后等待仅支持手动固定静态 HTML 的纯文字列表字段，不与翻页、滚动、网址变量、发布方重读、链接、元数据或其他模式混用。')
 return {name:doc.name,origin:u.origin,...(variable?{sourceVariable:{pattern:variable.pattern,values:[...variable.values]}}:{}),...(r.ordinaryPublisherRetry?{publisherRetry:true as const}:{}),paths:all.map(v=>new URL(v).pathname),list,fields,timeoutMs,maxRowsPerPage,...(doc.ordinaryViewport?{viewport:validateViewport(doc.ordinaryViewport)}:{}),...(r.waitBeforeSec?{waitBeforeSec:r.waitBeforeSec}:{}),...(r.ordinaryWaitAfterSec?{waitAfterSec:r.ordinaryWaitAfterSec}:{}),...(dedupeFields.length?{dedupeFields:[...dedupeFields]}:{}),...(pagination?{pagination}:{}),...(rules.length?{rowRules:rules}:{})}
}
/** Phase-1 scope probe: true only when this manual fixed static HTML document can legally carry ordinaryWaitAfterSec. */
export function ordinaryWaitAfterEligible(doc:WorkflowDocV2,urls:readonly string[]=[]):boolean{
 try{const probe=structuredClone(doc);if(probe.root.ordinaryWaitAfterSec===undefined)probe.root.ordinaryWaitAfterSec=1;return projectOrdinary(probe,urls).waitAfterSec!==undefined}catch{return false}
}
