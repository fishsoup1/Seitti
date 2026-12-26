import {validApprovedPagerPaths} from './ordinary-approved-pager'
const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const REVISION_PATTERN = /^[0-9a-f]{64}$/;
const ORIGIN_PATTERN = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{4})$/;
const PATH_PATTERN = /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.html$/;
const JSON_PATH_PATTERN = /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.json$/;
const SENSITIVE = /credential|password|passwd|username|account|cookie|session|token|secret|authori[sz]ation|api[ _.-]?key|private[ _.-]?key|密钥|密码|凭据|口令|账号|帐号|账户|验证码/i;
const reserved=(s:string)=>['constructor','prototype','__proto__'].includes(s.toLowerCase());
function pointer(v:unknown,allowEmpty=false):v is string{if(v===''&&allowEmpty)return true;if(typeof v!=='string'||!v.startsWith('/')||v.length>180)return false;const keys=v.slice(1).split('/');return keys.length<=6&&keys.every(k=>matchesWhole(/^[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff-]{0,47}$/,k)&&!reserved(k)&&!SENSITIVE.test(k));}
const SITE_PATTERN = /^[A-Za-z0-9_-]{3,64}$/;
const CONTROL_OR_LINE_BREAK = /[\u0000-\u001F\u007F\u2028\u2029]/;

function matchesWhole(pattern: RegExp, text: string): boolean {
  const match = pattern.exec(text);
  return match !== null && match[0] === text;
}

type HtmlReviewField={name:string;selector:string;scope:'row'|'page';cleaners:Record<string,string>[];missing?:string;extract?:'href'|'page-url'|'page-title'|'fixed'|'run-time';literal?:string}
type HtmlReview={list:string;fields:HtmlReviewField[]}
const literal=(v:unknown):v is string=>typeof v==='string'&&v.length<=40&&matchesWhole(/^[A-Za-z0-9\u3400-\u9fff _\-.,，。！？：；（）()【】\[\]元￥¥—]*$/,v)&&!SENSITIVE.test(v)
function htmlReview(spec:Record<string,unknown>):HtmlReview|null{
 const list=spec.list,raw=spec.fields;
 if(typeof list!=='string'||!matchesWhole(/^(?:article|section|div|li|tr)\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/,list)||SENSITIVE.test(list)||!Array.isArray(raw)||raw.length<1||raw.length>12)return null
 const fields:HtmlReviewField[]=[],names=new Set<string>();let hasRequired=false,hasLink=false
 for(const f of raw){
  if(f&&typeof f==='object'&&!Array.isArray(f)&&Object.hasOwn(f,'extract')){
   const kind=f.extract,keys=kind==='fixed'?['name','selector','extract','literal']:['name','selector','extract']
   if(!['href','page-url','page-title','fixed','run-time'].includes(kind)||Reflect.ownKeys(f).length!==keys.length||!keys.every(k=>Object.hasOwn(f,k))||typeof f.name!=='string'||f.name.length<1||f.name.length>48||f.name!==f.name.trim()||!matchesWhole(/^[A-Za-z0-9\u3400-\u9fff _.\-]+$/,f.name)||reserved(f.name)||SENSITIVE.test(f.name)||names.has(f.name)||typeof f.selector!=='string')return null
   if(kind==='href'){if(hasLink||!matchesWhole(/^a\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/,f.selector)||SENSITIVE.test(f.selector))return null;hasLink=true}
   else if(f.selector!==(kind==='page-title'?'title':'')||kind==='fixed'&&!literal(f.literal))return null
   names.add(f.name);hasRequired=true;fields.push({name:f.name,selector:f.selector,extract:kind,scope:kind==='href'?'row':'page',cleaners:[],...(kind==='fixed'?{literal:f.literal}:{})});continue
  }
  if(!f||typeof f!=='object'||Array.isArray(f)||Object.keys(f).some(k=>!['name','selector','scope','cleaners','missingText'].includes(k))||typeof f.name!=='string'||f.name.length<1||f.name.length>48||f.name!==f.name.trim()||!matchesWhole(/^[A-Za-z0-9\u3400-\u9fff _.\-（）]+$/,f.name)||reserved(f.name)||SENSITIVE.test(f.name)||names.has(f.name)||typeof f.selector!=='string'||!matchesWhole(/^(?:h[1-6]|p|span|strong|time|td)\.[A-Za-z_][A-Za-z0-9_-]{0,32}$/,f.selector)||SENSITIVE.test(f.selector))return null
  const page=f.scope==='page';if((f.scope!==undefined&&!page)||(page?f.selector.startsWith('td.'):list.startsWith('tr.')!==f.selector.startsWith('td.')))return null
  const missing=f.missingText;if(missing!==undefined&&(page||!['未提供','—'].includes(missing)))return null;if(missing===undefined)hasRequired=true
  const cleaners:Record<string,string>[]=[]
  if(f.cleaners!==undefined){if(!Array.isArray(f.cleaners)||f.cleaners.length<1||f.cleaners.length>20)return null;for(const c of f.cleaners){if(!c||typeof c!=='object'||Array.isArray(c))return null
   const k=c.type,n=Reflect.ownKeys(c).length
   if((k==='Trim'||k==='HtmlDecode')&&n===1)cleaners.push({type:k})
   else if(k==='Replace'&&n===3&&literal(c.find)&&c.find.length&&literal(c.replace))cleaners.push({type:k,find:c.find,replace:c.replace})
   else if(k==='AddPrefix'&&n===2&&literal(c.prefix))cleaners.push({type:k,prefix:c.prefix})
   else if(k==='AddSuffix'&&n===2&&literal(c.suffix))cleaners.push({type:k,suffix:c.suffix})
   else return null
  }}
  names.add(f.name);fields.push({name:f.name,selector:f.selector,scope:page?'page':'row',cleaners,...(missing===undefined?{}:{missing})})
 }
 return hasRequired?{list,fields}:null
}
export function cleanerDisplay(c:Record<string,string>):string{switch(c.type){case 'Trim':return '去首尾空格';case 'HtmlDecode':return 'HTML 解码';case 'Replace':return '替换 '+JSON.stringify(c.find)+' 为 '+JSON.stringify(c.replace);case 'AddPrefix':return '前缀 '+JSON.stringify(c.prefix);case 'AddSuffix':return '后缀 '+JSON.stringify(c.suffix);default:return ''}}

const WAIT_SPEC_REQUIRED=['name','sourceTaskId','origin','siteId','paths','engine','list','fields','timeoutMs','maxRowsPerPage','authorized'] as const;
const WAIT_SPEC_KEYS=new Set<string>([...WAIT_SPEC_REQUIRED,'waitBeforeSec','waitAfterSec','pagination','autoExport','alerts']);
const WAIT_FIELD_KEYS=new Set<string>(['name','selector','scope','cleaners','missingText']);
function strictWaitSpec(spec:Record<string,unknown>):boolean{
 const keys=Reflect.ownKeys(spec);
 if(keys.some(k=>typeof k!=='string'||!WAIT_SPEC_KEYS.has(k)))return false;
 if(!WAIT_SPEC_REQUIRED.every(k=>Object.prototype.hasOwnProperty.call(spec,k)))return false;
 if(spec.authorized!==true)return false;
 const hasBefore=Object.prototype.hasOwnProperty.call(spec,'waitBeforeSec');
 const hasAfter=Object.prototype.hasOwnProperty.call(spec,'waitAfterSec');
 if(!hasBefore&&!hasAfter)return false;
 for(const key of ['waitBeforeSec','waitAfterSec'] as const){
  if(!Object.prototype.hasOwnProperty.call(spec,key))continue;
  const w=spec[key];
  if(typeof w!=='number'||!Number.isInteger(w)||w<1||w>600)return false;
 }
 const timeoutMs=spec.timeoutMs,maxRows=spec.maxRowsPerPage,rawFields=spec.fields;
 if(typeof timeoutMs!=='number'||!Number.isInteger(timeoutMs)||timeoutMs<1000||timeoutMs>120000||timeoutMs%1000!==0)return false;
 if(typeof maxRows!=='number'||!Number.isInteger(maxRows)||maxRows<1||maxRows>250)return false;
 if(!Array.isArray(rawFields))return false;
 for(const f of rawFields){
  if(!f||typeof f!=='object'||Array.isArray(f))return false;
  if(Reflect.ownKeys(f).some(k=>typeof k!=='string'||!WAIT_FIELD_KEYS.has(k)))return false;
 }
 return true;
}

export function reviewedSchedule(
  value: unknown,
  owner: string,
  site: string,
  engine: 'scrapy' | 'playwright'
): {
  owner: string;
  revision: string;
  minutes: number;
  spec: {
    name: string;
    sourceTaskId: string;
    origin: string;
    paths: string[];
    siteId: string;
    engine: 'scrapy' | 'playwright';
    autoExport?: {format:string;template:string;empty:boolean};
    alerts?: ('run_failed'|'run_blocked'|'run_empty')[];
    json?: {items:string;fields:{name:string;selector:string}[]};
    html?: HtmlReview;
    pagination?: {next:string;maxPages:number;declaredTarget:string;approvedPaths:string[]};
    waitBeforeSec?: number;
    waitAfterSec?: number;
  };
} | null {
  if (typeof owner !== 'string' || !matchesWhole(OWNER_PATTERN, owner)) return null;
  if (typeof site !== 'string' || !matchesWhole(SITE_PATTERN, site)) return null;
  if (engine !== 'scrapy' && engine !== 'playwright') return null;

  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;

  const ownKeys = Reflect.ownKeys(record);
  if (ownKeys.length !== 4) return null;
  const requiredTopKeys = ['owner', 'revision', 'minutes', 'spec'] as const;
  for (const key of requiredTopKeys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) return null;
  }

  if (record.owner !== owner) return null;

  const revision = record.revision;
  if (typeof revision !== 'string' || !matchesWhole(REVISION_PATTERN, revision)) return null;

  const minutes = record.minutes;
  if (
    typeof minutes !== 'number' ||
    !Number.isInteger(minutes) ||
    minutes < 1 ||
    minutes > 1439
  ) {
    return null;
  }

  const rawSpec = record.spec;
  if (typeof rawSpec !== 'object' || rawSpec === null || Array.isArray(rawSpec)) return null;
  const spec = rawSpec as Record<string, unknown>;
  const hasWaitBeforeSec=Object.prototype.hasOwnProperty.call(spec,'waitBeforeSec');
  const hasWaitAfterSec=Object.prototype.hasOwnProperty.call(spec,'waitAfterSec');
  const hasWait=hasWaitBeforeSec||hasWaitAfterSec;
  if(hasWait&&!strictWaitSpec(spec))return null;

  const name = spec.name;
  if (typeof name !== 'string' || name.length < 1 || name.length > 80) return null;
  if (CONTROL_OR_LINE_BREAK.test(name) || name.trim().length === 0) return null;

  if (spec.sourceTaskId !== owner) return null;
  if (spec.siteId !== site) return null;
  if (spec.engine !== engine) return null;

  const origin = spec.origin;
  if (typeof origin !== 'string') return null;
  const originMatch = ORIGIN_PATTERN.exec(origin);
  if (originMatch === null || originMatch[0] !== origin) return null;
  const port = Number(originMatch[1]);
  if (port < 49152 || port > 65535) return null;

  const isJson=spec.format==='public-json';if((spec.format!==undefined&&!isJson)||(isJson&&engine!=='scrapy'))return null;
  let json: {items:string;fields:{name:string;selector:string}[]}|undefined;
  if(isJson){
    if(!pointer(spec.list,true)||!Array.isArray(spec.fields)||spec.fields.length<1||spec.fields.length>12)return null;
    const items=spec.list, fields: {name:string;selector:string}[]=[];const names=new Set<string>(),selectors=new Set<string>();
    for(const f of spec.fields){if(!f||typeof f!=='object'||Array.isArray(f)||Reflect.ownKeys(f).length!==2||typeof f.name!=='string'||f.name.length<1||f.name.length>48||f.name.trim()!==f.name||!matchesWhole(/^[A-Za-z0-9\u3400-\u9fff _.\-（）]+$/,f.name)||reserved(f.name)||SENSITIVE.test(f.name)||names.has(f.name)||!pointer(f.selector)||selectors.has(f.selector))return null;names.add(f.name);selectors.add(f.selector);fields.push({name:f.name,selector:f.selector})}
    json={items,fields};
  }
  const html=isJson?null:htmlReview(spec);if(!isJson&&!html)return null;
  const rawPaths = spec.paths;
  if (!Array.isArray(rawPaths) || rawPaths.length < 1 || rawPaths.length > 30) return null;
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const candidate of rawPaths) {
    if (typeof candidate !== 'string' || candidate.length > 160 || !matchesWhole(isJson?JSON_PATH_PATTERN:PATH_PATTERN, candidate)) return null;
    if (seen.has(candidate)) return null;
    seen.add(candidate);
    paths.push(candidate);
  }

  if(html?.fields.some(f=>f.extract)&&(paths.length!==1||Object.hasOwn(spec,'pagination')||SENSITIVE.test(paths[0]!)))return null;
  let pagination:{next:string;maxPages:number;declaredTarget:string;approvedPaths:string[]}|undefined;
  if(Object.prototype.hasOwnProperty.call(spec,'pagination')){
    const p=spec.pagination as Record<string,unknown>|null;
    if(isJson||paths.length!==1||!html||html.fields.some(f=>f.scope==='page')||!p||typeof p!=='object'||Array.isArray(p)||Reflect.ownKeys(p).length!==4||!['next','maxPages','declaredTarget','approvedPaths'].every(k=>Object.prototype.hasOwnProperty.call(p,k))||typeof p.next!=='string'||typeof p.declaredTarget!=='string'||typeof p.maxPages!=='number'||!validApprovedPagerPaths(p.approvedPaths,paths[0],p.declaredTarget,p.maxPages,p.next)||p.approvedPaths.some(v=>SENSITIVE.test(v))||SENSITIVE.test(p.next))return null;
    pagination={next:p.next,maxPages:p.maxPages,declaredTarget:p.declaredTarget,approvedPaths:[...p.approvedPaths]};
  }
  let waitBeforeSec: number|undefined;
  let waitAfterSec: number|undefined;
  if(hasWait){
    if(isJson||html!.fields.some(f=>f.extract))return null;
    if(hasWaitBeforeSec){
      const w=spec.waitBeforeSec;
      if(typeof w!=='number'||!Number.isInteger(w)||w<1||w>600)return null;
      waitBeforeSec=w;
    }
    if(hasWaitAfterSec){
      const w=spec.waitAfterSec;
      if(typeof w!=='number'||!Number.isInteger(w)||w<1||w>600)return null;
      waitAfterSec=w;
    }
  }

  let autoExport: {format:string;template:string;empty:boolean}|undefined;
  if (Object.prototype.hasOwnProperty.call(spec,'autoExport')) {
    const a = spec.autoExport;
    if (!a || typeof a!=='object' || Array.isArray(a)) return null;
    const v=a as Record<string,unknown>;
    if (Reflect.ownKeys(v).length!==3 || !['format','template','empty'].every(k=>Object.prototype.hasOwnProperty.call(v,k)) || typeof v.format!=='string' || !['Csv','Json','Jsonl','Xlsx','Sqlite','Xml','Html','Markdown'].includes(v.format) || typeof v.empty!=='boolean' || typeof v.template!=='string' || v.template.length<1 || v.template.length>72 || !matchesWhole(/^(?:(?:\{(?:task|date|time|runId)\})|[A-Za-z0-9\u4e00-\u9fff _-])+$/,v.template)) return null;
    autoExport={format:v.format,template:v.template,empty:v.empty};
  }
  let alerts: ('run_failed'|'run_blocked'|'run_empty')[]|undefined;
  if (Object.prototype.hasOwnProperty.call(spec,'alerts')) {
    const a=spec.alerts;
    if(!Array.isArray(a)||a.length<1||a.length>3||a.some(v=>!['run_failed','run_blocked','run_empty'].includes(v))||new Set(a).size!==a.length) return null;
    alerts=a.slice();
  }
  return {
    owner,
    revision,
    minutes,
    spec: {
      name,
      sourceTaskId: owner,
      origin,
      paths,
      siteId: site,
      engine,
      ...(autoExport?{autoExport}:{}),
      ...(alerts?{alerts}:{}),
      ...(json?{json}:{}),
      ...(html?{html}:{}),
      ...(pagination?{pagination}:{}),
      ...(waitBeforeSec!==undefined?{waitBeforeSec}:{}),
      ...(waitAfterSec!==undefined?{waitAfterSec}:{})
    },
  };
}
