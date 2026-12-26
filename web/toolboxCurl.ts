import parseShell from "shell-quote/parse";

// The input is data. Never execute it, expand the environment, dereference
// files, follow the URL or forward any part of it to a host command.
const start=/^\s*(?:\$\s+)?curl(?:\.exe)?(?=\s|$)/i;
export const looksLikeCurl=(s:string)=>start.test(s);
export class CurlIssue extends Error {}
function reject(reason:string):never{throw new CurlIssue(reason)}
const multiple="只支持单条 cURL；请删除管道、重定向、注释或其他命令。";
const dynamic="不展开变量、命令替换或动态表达式，请使用静态参数。";
const quotes="引号或转义不完整，请重新复制为 cURL (bash)。";
const files="不读取文件、标准输入或上传内容，请改用内联文本。";
const unknown="包含暂不支持的选项；没有忽略参数或生成不完整请求。";
const tooLarge="请求过大或嵌套过深，请缩小后再解析。";
const noURL="需要一个完整的 HTTP(S) 地址，不能包含用户名或密码。";
const masked="<已隐藏>";

// Validate before shell-quote, whose general parser tolerates unbalanced
// quotes and expands variables by default. Windows support is deliberately
// narrow: DevTools caret wrappers, and curl.exe with continued literal args.
function canonical(raw:string){
  if(raw.length>65536)reject(tooLarge);
  const source=raw.trim().replace(/^\$\s+/,"").replace(/\r\n/g,"\n");
  if(!start.test(source))reject("请粘贴以 curl 或 curl.exe 开头的请求。");
  if(/[\x00-\x08\x0b-\x1f\x7f\u2028\u2029]/.test(source))reject(quotes);
  const exe=/^curl\.exe\b/i.test(source);
  const cmd=/\^\n|(?:^|\s)\^"/.test(source);
  const ps=exe&&source.includes("\x60\n");
  if(cmd&&ps)reject(quotes);
  let mode:""|"single"|"ansi"|"double"|"cmd"="",out="";
  for(let i=0;i<source.length;i++){
    const c=source.charAt(i),next=source.charAt(i+1);
    if(c==="\n")reject(multiple);
    if(mode==="single"||mode==="ansi"){
      if(mode==="ansi"&&c==="\\"){
        if(!next||next==="\n"||/^\\(?:[0-7]|x|c|U|u0000)/.test(source.slice(i,i+6)))reject(quotes);
        out+=c+next;i++;continue;
      }
      if(c==="'"){
        if(ps&&next==="'")reject(quotes);
        mode="";
      }
      out+=c;continue;
    }
    if(mode==="cmd"){
      if(source.startsWith('^"^"',i)){out+='\\"';i+=3;continue}
      if(source.startsWith('^\\^"',i)){out+='\\"';i+=3;continue}
      if(c==="^"&&next==='"'){mode="";out+='"';i++;continue}
      if(c==="^"){
        if(!next||/[\n$\x60!]/.test(next))reject(dynamic);
        if(next==="%"&&source[i+2]==="^"&&/^[\da-f]{2}/i.test(source.slice(i+3,i+5))){
          out+="%";i+=2;continue;
        }
        if(next==="%")reject(dynamic);
        out+=next;i++;continue;
      }
      if(/[$\x60!%]/.test(c))reject(dynamic);
      if(/["&|<>]/.test(c))reject(quotes);
      out+=c;continue;
    }
    if(!mode&&cmd&&c==="^"&&next==='"'){
      mode="cmd";out+='"';i++;continue;
    }
    if(!mode&&next==="\n"&&((cmd&&c==="^")||(ps&&c==="\x60")||(!cmd&&!ps&&c==="\\"))){
      i++;continue;
    }
    if(!mode&&c==="'"){if(cmd)reject(quotes);mode="single";out+=c;continue}
    if(!mode&&!cmd&&!ps&&c==="$"&&next==="'"){mode="ansi";out+="$'";i++;continue}
    if(c==='"'){mode=mode==="double"?"":"double";out+=c;continue}
    if(c==="\\"&&!cmd&&!ps){
      if(!next||next==="\n")reject(quotes);
      out+=c+next;i++;continue;
    }
    if((cmd||ps)&&c==="\\")reject(quotes);
    if(c==="$"||c==="\x60"||c==="^"||((cmd||exe)&&c==="!")||
      (cmd&&c==="%")||(exe&&c==="%"&&/^%[^%\s]+%/.test(source.slice(i))))reject(dynamic);
    if(!mode&&/[;|&()<>\x23]/.test(c))reject(multiple);
    out+=c;
  }
  if(mode)reject(quotes);
  return out;
}

function argv(raw:string):string[]{
  const command=canonical(raw);
  try{
    const words=parseShell(command,()=>reject(dynamic));
    if(words.length>256)reject(tooLarge);
    return words.slice(1).map(w=>{
      if(typeof w==="string")return w;
      // A literal '?' in a common unquoted URL is not a wildcard here.
      if("op" in w&&w.op==="glob"&&/^https?:\/\/[^*]+$/i.test(w.pattern))return w.pattern;
      return reject(multiple);
    });
  }catch(e){if(e instanceof CurlIssue)throw e;return reject(quotes)}
}

export type Pair=[string,string];
export type PythonKind="requests"|"feapder";
function readOptions(args:string[]){
  const headers:Pair[]=[],data:string[]=[];
  let address="",method="",compressed=false,get=false,head=false;
  function url(value:string){
    if(address)reject("检测到多个 URL，请每次只粘贴一条请求。");
    if(!/^https?:\/\/[^/\s?#]+/i.test(value)||/[\s\\\x00-\x1f]/.test(value))reject(noURL);
    if(/[{}]|\[[^\]]*(?:,|-)[^\]]*\]/.test(value))reject("不支持 URL 范围展开，请改用单个地址。");
    address=value;
  }
  for(let i=0;i<args.length;i++){
    const arg=args[i]!;
    if(!arg.startsWith("-")){url(arg);continue}
    const short=/^-[XHAdbe].+/.test(arg);
    const equal=/^--(?:url|request|header|user-agent|referer|cookie|data|data-raw|data-binary|data-ascii|data-urlencode)=/.test(arg)?arg.indexOf("="):-1;
    const key=short?arg.slice(0,2):equal>0?arg.slice(0,equal):arg;
    const take=()=>{
      const value=short?arg.slice(2):equal>0?arg.slice(equal+1):args[++i];
      if(value===undefined||(!short&&equal<0&&value.startsWith("-")))reject("选项缺少参数，不能将其他开关当作参数。");
      if(value.trimStart().startsWith("@"))reject(files);
      return value;
    };
    switch(key){
      case "--url":url(take());break;
      case "-X":case "--request":
        if(method)reject("请求方法重复，请仅保留一个。");
        method=take();
        if(!/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method))reject("仅支持常见的大写 HTTP 方法。");
        break;
      case "-H":case "--header":{
        const value=take();
        const m=/^([A-Za-z0-9_-]{1,64})(?::[ \t]*(.*)|;)$/.exec(value);
        if(!m)reject("请求头应为「名称: 值」，不能包含换行。");
        if(!m[2]&&value.endsWith(":"))reject("不支持移除请求头的语法。");
        headers.push([m[1]!,m[2]??""]);break;
      }
      case "-A":case "--user-agent":headers.push(["User-Agent",take()]);break;
      case "-e":case "--referer":headers.push(["Referer",take()]);break;
      case "-b":case "--cookie":{
        const value=take();
        if(!value.includes("="))reject(files);
        headers.push(["Cookie",value]);break;
      }
      case "--data":case "-d":case "--data-raw":case "--data-binary":case "--data-ascii":data.push(take());break;
      case "--data-urlencode":{
        const value=take(),pos=value.indexOf("=");
        if(pos<1||value.slice(0,pos).includes("@"))reject("仅支持 --data-urlencode 的「名称=值」形式，不读取文件。");
        data.push(value.slice(0,pos+1)+encodeURIComponent(value.slice(pos+1)).replace(/[!'()*]/g,c=>"%"+c.charCodeAt(0).toString(16).toUpperCase()));break;
      }
      case "-G":case "--get":get=true;break;
      case "--compressed":compressed=true;break;
      case "-I":case "--head":head=true;break;
      // Progress/error-display flags do not change the HTTP request.
      case "-s":case "--silent":case "-S":case "--show-error":case "-sS":break;
      default:
        if(/^-(?:F|T|K|o|O)|^--(?:form|upload|config|output|remote-name|cookie-jar)/.test(key))reject(files);
        if(/^-[Lxk]|^--(?:location|follow|proxy|noproxy|insecure|tls|ssl|cacert|cert|key|resolve|connect-to|preproxy)/.test(key))
          reject("暂不支持跟随重定向、代理、自定义地址或 TLS 选项，未生成请求。");
        if(/^-[uU]|^--(?:user|oauth|netrc)/.test(key))reject("不解析账号口令或身份文件，请先移除对应选项。");
        reject(unknown);
    }
  }
  if(!address)reject(noURL);
  let parsed:URL;
  try{parsed=new URL(address)}catch{return reject(noURL)}
  if(parsed.username||parsed.password||!parsed.hostname)reject(noURL);
  if(address.includes("#"))reject("网址包含不会发给服务器的片段，请移除后重试。");
  if(headers.some(([,v])=>/[\r\n\x00]/.test(v)))reject("请求头不能包含控制字符。");
  if(head&&(method||data.length||get))reject("不支持把 -I / --head 与显式方法或正文同时转换。");
  if(get&&data.length){
    const joined=data.join("&");
    if(/[\s#]/.test(joined))reject("查询中含未编码字符，请使用 --data-urlencode。");
    if(joined)address+=(/[?&]$/.test(address)?"":address.includes("?")?"&":"?")+joined;
    parsed=new URL(address);
  }
  const body=get||!data.length?null:data.join("&");
  return {parsed,address,method:method||(head?"HEAD":body===null?"GET":"POST"),headers,body,compressed};
}

// Only retain schema, field order and a few canonical media types. No body
// values, query values, arbitrary header values, fragments or raw path IDs.
const types=new Set(["application/json","application/x-www-form-urlencoded","text/plain","text/html","*/*"]);
const publicKeys=new Set(("q a id ids page pageSize size start end page_size cursor offset limit sort order asc desc keyword query filter category tag tags name type action item items title url lang locale version data result results "+
  "code value values key status session token access_token api_key password user email n nested empty").split(" "));
const publicHeaders=("Accept Accept-Encoding Accept-Language User-Agent Content-Type Content-Length Transfer-Encoding Host Location "+
  "Authorization Cookie Referer Origin Cache-Control Pragma Connection If-None-Match If-Modified-Since X-Requested-With X-Trace X-API-Key X-CSRF-Token X-Request-Id "+
  "Sec-CH-UA Sec-CH-UA-Mobile Sec-CH-UA-Platform Sec-Fetch-Dest Sec-Fetch-Mode Sec-Fetch-Site Sec-Fetch-User Upgrade-Insecure-Requests").split(" ");
function redactor(){
  const aliases=new Map<string,string>(),customHeaders=new Map<string,string>();
  let count=0;
  function key(value:string){
    if(++count>1024)reject(tooLarge);
    if(publicKeys.has(value))return value;
    if(!aliases.has(value))aliases.set(value,"field_"+(aliases.size+1));
    return aliases.get(value)!;
  }
  function header(name:string){
    const value=name.toLowerCase();
    const known=publicHeaders.find(candidate=>candidate.toLowerCase()===value);
    if(known)return known;
    if(!customHeaders.has(value))customHeaders.set(value,"X-Header-"+(customHeaders.size+1));
    return customHeaders.get(value)!;
  }
  return {key,header};
}
// Standalone Header/Cookie tools only. cURL never calls this helper.
export function protectedPairs(rows:Pair[],kind:"header"|"field"):Pair[]{
  const {header,key}=redactor();
  return rows.map(([name,value])=>[kind==="header"?header(name):key(name),kind==="header"&&
    ["content-type","accept"].includes(name.toLowerCase())&&types.has(value.trim().toLowerCase())?value.trim().toLowerCase():masked]);
}

export function inspectCurl(raw:string){
  const {parsed,address,method,headers,body,compressed}=readOptions(argv(raw));
  return {method,url:address,query:[...parsed.searchParams.entries()],headers,
    body:body===null?null:{type:"原始正文",value:body},compressed};
}

function pythonHeaders(rows:Pair[]){
  const names=rows.map(([name])=>name.toLowerCase());
  if(new Set(names).size!==names.length)
    reject("Requests/Feapder 会合并重复请求头，不能无损生成模板。请复制有序结构。");
  if(names.some(name=>["content-length","transfer-encoding","host"].includes(name)))
    reject("含由传输层管理的请求头，不能直接转换。请查看请求结构。");
}
function pythonHead(kind:PythonKind,method:string,url:string){
  const base=["import "+kind,"","request = "+kind+".Request(","    method="+JSON.stringify(method)+",","    url="+JSON.stringify(url)+","];
  if(kind==="feapder")base.push("    auto_request=False,","    random_user_agent=False,","    verify=True,","    allow_redirects=False,");
  return base;
}

// Keep target URL and its encoded query together, and preserve body bytes
// instead of JSON-decoding, reserializing or collapsing repeated keys.
export function pythonTemplate(request:ReturnType<typeof inspectCurl>,kind:PythonKind="requests"){
  const {method,url,compressed}=request;
  const headers=[...request.headers],body=request.body?.value??null;
  pythonHeaders(headers);
  if(headers.some(([,value])=>/[^\u0009\u0020-\u007e\u0080-\u00ff]/.test(value)))
    reject("请求头包含此 Python 客户端不能传输的字符，请查看请求结构。");
  if(body!==null&&new TextDecoder("utf-8",{ignoreBOM:true}).decode(new TextEncoder().encode(body))!==body)
    reject("正文含无效的 Unicode 字符。");
  if(body!==null&&!headers.some(([name])=>name.toLowerCase()==="content-type"))
    headers.push(["Content-Type","application/x-www-form-urlencoded"]);
  const literal=(s:string)=>JSON.stringify(s).replace(/[\u007f-\u00a0\u2028\u2029]/g,c=>"\\u"+c.charCodeAt(0).toString(16).padStart(4,"0"));
  const code=["# 此代码只构造请求，不发送。"];
  if(compressed)code.push("# 原请求使用 --compressed；这里只保留显式头，传输阶段的压缩协商由客户端处理。");
  code.push(...pythonHead(kind,method,url));
  if(headers.length){
    code.push("    headers={",...headers.map(([k,v])=>"        "+literal(k)+": "+literal(v)+","),"    },");
  }
  if(body!==null)code.push("    data="+literal(body)+".encode(\"utf-8\"),");
  return [...code,")"].join("\n");
}
