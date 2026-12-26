import {parseCookie} from "cookie";
import {createTwoFilesPatch} from "diff";
import {decode as decodeEntity} from "he";
import {parse as parseLossless,stringify as stringifyLossless,isLosslessNumber,isSafeNumber} from "lossless-json";
import {protectedPairs} from "./toolboxCurl";
import type {Pair} from "./toolboxCurl";

export class UtilityIssue extends Error{}
function fail(reason:string):never{throw new UtilityIssue(reason)}
function bound(input:string,max=128*1024){
  if(input.length>max)fail("内容超出本工具的本地处理上限，请分批处理。");
}
export function pairText(list:Pair[]){
  return JSON.stringify(list,null,2).replace(/\[\n +("(?:\\.|[^"\\])*"),\n +("(?:\\.|[^"\\])*")\n +\]/g,"[$1, $2]");
}
// These tools preserve order and duplicates instead of silently coercing
// inputs to ordinary objects. Common browser pseudo-headers are recognized
// as text but are never used to create an HTTP request.
const field=/^[A-Za-z0-9!#$%&'*+.^_\x60|~-]+$/;
export function formatPairs(raw:string,kind:"header"|"cookie",showRaw=false){
  bound(raw,65536);
  let pairs:Pair[];
  if(kind==="header"){
    const rows=raw.trimEnd().split(/\r?\n/);
    if(/^(?:[A-Z]+ \S+ HTTP\/|HTTP\/\d)/.test(rows[0]??""))rows.shift();
    pairs=rows.filter(s=>s.trim()).map((line,i)=>{
      const split=line.indexOf(":",line.startsWith(":")?1:0);
      const name=line.substring(0,split);
      const value=line.slice(split+1).replace(/^[ \t]+|[ \t]+$/g,"");
      if(split<1||(!field.test(name)&&!/^:[a-z-]+$/.test(name))||/[\x00-\x08\x0a-\x1f\x7f]/.test(value))
        fail("第 "+(i+1)+" 行不是单行请求头（名称: 值）。");
      return [name,value];
    });
  }else{
    if(/\bset-cookie:/i.test(raw)||/[\r\n\x00]/.test(raw.trim()))fail("请输入单行 Cookie 请求头，不是服务端 Set-Cookie。");
    // Use jshttp's parser for each semicolon-delimited RFC 6265 pair. A
    // single object for the full line would silently drop duplicate names.
    pairs=raw.trim().replace(/^Cookie:\s*/i,"").split(";").filter(s=>s.trim()).map((segment,i)=>{
      const at=segment.indexOf("=");
      if(at<1||!field.test(segment.slice(0,at).trim())||/[\x00-\x1f\x7f]/.test(segment))fail("第 "+(i+1)+" 项不是 Cookie 键值对。");
      const records=Object.entries(parseCookie(segment,{decode:v=>v}));
      const pair=records[0];
      if(records.length!==1||!pair||typeof pair[1]!=="string")fail("Cookie 需要分号分隔的名称=值。");
      return [pair[0],pair[1]];
    });
  }
  if(!pairs.length||pairs.length>256)fail("需要 1–256 项，过长请分批格式化。");
  return pairText(showRaw?pairs:protectedPairs(pairs,kind==="header"?"header":"field"));
}

function readJson(text:string,max?:number){
  bound(text,max);
  try{return parseLossless(text,undefined,{onDuplicateKey:()=>fail("JSON 有相互冲突的同名字段，请先修正。")})}
  catch(e){if(e instanceof UtilityIssue)throw e;return fail("JSON 格式不完整或嵌套过深，请检查括号、引号和逗号。")}
}
export function prettyJSON(input:string,compact=false,indent:2|4=2){
  return stringifyLossless(readJson(input,1024*1024),null,compact?0:indent)??"";
}
export function jsonArrayToLines(input:string){
  const rows=readJson(input,1024*1024);
  if(!Array.isArray(rows))fail('请输入 JSON 数组，例如 [{"id":1},{"id":2}]。');
  return rows.map(row=>stringifyLossless(row)??"").join("\n");
}
export function jsonLinesToArray(input:string,indent:2|4=2){
  bound(input,1024*1024);
  const rows:unknown[]=[];
  for(const [index,line] of input.split(/\r?\n/).entries()){
    if(!line.trim())continue;
    try{rows.push(readJson(line,1024*1024))}
    catch(error){if(error instanceof UtilityIssue)fail("第 "+(index+1)+" 行："+error.message);throw error}
  }
  return stringifyLossless(rows,null,indent)??"[]";
}
function pyString(s:string){
  return JSON.stringify(s).replace(/[\u007f-\u00a0\u2028\u2029]/g,c=>"\\u"+c.charCodeAt(0).toString(16).padStart(4,"0"));
}
export function pythonDict(raw:string){
  const root=readJson(raw);
  if(!root||typeof root!=="object"||Array.isArray(root)||isLosslessNumber(root))
    fail("请输入 JSON 对象；此模式不会执行 Python。");
  function body(value:unknown,depth:number):string{
    if(depth>32)fail("对象嵌套超过 32 层，请先精简。");
    if(typeof value==="string")return pyString(value);
    if(typeof value==="boolean")return value?"True":"False";
    if(value===null)return "None";
    if(isLosslessNumber(value)){
      const text=value.toString();
      if(!isSafeNumber(text)&&!/^[-+]?\d+$/.test(text))
        fail("含不能安全转换的高精度小数，请使用字符串。");
      return text;
    }
    const indent="  ".repeat(depth),child="  ".repeat(depth+1);
    if(Array.isArray(value))return value.length?"[\n"+value.map(v=>child+body(v,depth+1)).join(",\n")+",\n"+indent+"]":"[]";
    const pairs=Object.entries(value as Record<string,unknown>);
    return pairs.length?"{\n"+pairs.map(([key,value])=>child+pyString(key)+": "+body(value,depth+1)).join(",\n")+",\n"+indent+"}":"{}";
  }
  return body(root,0);
}

export type Dialect="sqlite"|"postgres";
const identifier=/^[\p{L}_][\p{L}\p{N}_]{0,62}$/u;
function columnSafe(value:string){return identifier.test(value)&&new TextEncoder().encode(value).length<=63}
export function sqlInsert(raw:string,tableName:string,dialect:Dialect){
  const table=tableName.trim().split(".");
  if(table.length>2||!table.every(columnSafe))fail("表名只允许字母、数字、汉字和下划线，可用 schema.table。");
  const value=readJson(raw),list=Array.isArray(value)?value:[value];
  const object=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==="object"&&!Array.isArray(x)&&!isLosslessNumber(x);
  if(!list.length||list.length>100||!list.every(object))fail("请输入对象或最多 100 行的对象数组。");
  const keys=Object.keys(list[0]!);
  if(!keys.length||keys.length>50||keys.length*list.length>999||
      !keys.every(columnSafe)||new Set(keys.map(name=>dialect==="sqlite"?name.toLowerCase():name)).size!==keys.length)
    fail("列名或列数无效；最多 50 列、合计 999 个参数，SQLite 列名不区分大小写。");
  const params=list.flatMap((row,i)=>{
    if(Object.keys(row).length!==keys.length||keys.some(k=>!Object.hasOwn(row,k)))
      fail("第 "+(i+1)+" 行的字段与首行不一致。");
    return keys.map(k=>{
      const x=row[k];
      if(x===null||typeof x==="string"||typeof x==="boolean")return x;
      if(isLosslessNumber(x)){
        if(!isSafeNumber(x.toString()))fail("含可能丢失精度的数字，请把该值写成 JSON 字符串后重试。");
        return Number(x.toString());
      }
      return fail("参数仅支持文本、数值、布尔或 null；数组和对象请先转为 JSON 字符串。");
    });
  });
  const quote=(s:string)=>'"'+s+'"';
  let position=0;
  const values=list.map(()=> "  ("+keys.map(()=> dialect==="postgres"?"$"+(++position):"?").join(", ")+")");
  return {sql:"INSERT INTO "+table.map(quote).join(".")+" ("+keys.map(quote).join(", ")+")\nVALUES\n"+values.join(",\n")+";",params};
}

export function compareText(before:string,after:string){
  bound(before,65536);bound(after,65536);
  if(before===after)return "无差异";
  const patch=createTwoFilesPatch("原文本","修改后",before,after,undefined,undefined,{context:3,maxEditLength:1024,timeout:160});
  if(!patch)fail("差异过大，请缩小两个输入的范围后重试。");
  return patch;
}

export type SourceKind="js"|"html"|"css"|"xml";
export async function formatSource(input:string,kind:SourceKind,indent:2|4=2){
  bound(input,96*1024);
  if(kind==="xml"){
    if(/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(input))fail("XML 格式化不解析 DOCTYPE、ENTITY 或外部资源。");
    const {default:format}=await import("xml-formatter");
    return format(input,{indentation:" ".repeat(indent),lineSeparator:"\n",collapseContent:true,throwOnFailure:true});
  }
  const {default:beautify}=await import("../third-party/toolbox-js-beautify/beautifier.cjs");
  return beautify[kind](input,{indent_size:indent,end_with_newline:true,preserve_newlines:true});
}

export const entityText=(input:string)=>{bound(input);return decodeEntity(input)};
export function jsonText(input:string){
  bound(input);
  try{
    const value:unknown=JSON.parse(input);
    if(typeof value==="string")return value;
  }catch{/* Generic result, never echo input in errors. */}
  return fail('请输入带双引号的 JSON 字符串，例如 "\\u8863\\n"。');
}

export function urlDetails(input:string){
  bound(input,65536);
  let url:URL;
  try{url=new URL(input.trim())}catch{return fail("需要完整 HTTP(S) 地址。")}
  if(!["http:","https:"].includes(url.protocol)||url.username||url.password)fail("仅解析不含用户名或密码的 HTTP(S) 地址。");
  return JSON.stringify({scheme:url.protocol.slice(0,-1),host:url.hostname,port:url.port,path:url.pathname,
    query:[...url.searchParams.entries()],fragment:url.hash.slice(1)},null,2);
}
export function unixMillis(input:string){
  const s=input.trim();
  if(!/^-?\d{1,13}$/.test(s))fail("请输入秒或毫秒级 Unix 时间戳。");
  return Number(s)*(s.replace(/^-/,"").length<=10?1000:1);
}
export function dateMillis(input:string){
  const s=input.trim();
  const m=/^(\d{4})-(\d{2})-(\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d))?$/.exec(s);
  if(!m)fail("请输入日期或带时区的 ISO 时间，例如 2026-12-15T12:30:00+08:00。");
  const y=Number(m[1]),month=Number(m[2]),day=Number(m[3]);
  const last=[31,y%4===0&&(y%100!==0||y%400===0)?29:28,31,30,31,30,31,31,30,31,30,31][month-1]??0;
  if(day<1||day>last)fail("日期不存在，请核对月份与天数。");
  const t=Date.parse(s);
  if(!Number.isFinite(t))fail("时间无效。");
  return t;
}
export function timeDetails(input:string){
  const t=/^-?\d{1,13}$/.test(input.trim())?unixMillis(input):dateMillis(input);
  return JSON.stringify({utc:new Date(t).toISOString(),unixSeconds:Math.floor(t/1000),unixMilliseconds:t},null,2);
}

export async function digest(input:string,algorithm:"SHA-256"|"SHA-512"){
  bound(input);
  if(!globalThis.crypto?.subtle)fail("当前窗口不支持本地 Web Crypto，摘要未生成。");
  const bytes=await crypto.subtle.digest(algorithm,new TextEncoder().encode(input));
  return [...new Uint8Array(bytes)].map(n=>n.toString(16).padStart(2,"0")).join("");
}
