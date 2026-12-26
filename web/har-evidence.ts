export const HAR_FILE_LIMIT=16*1024*1024
const SAMPLE_LIMIT=1024*1024
const ENTRY_LIMIT=1000
const utf8=new TextDecoder('utf-8',{fatal:true})
const bytes=new TextEncoder()
type Item=Record<string,unknown>
function dict(value:unknown):Item|null{
  return value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Item:null
}
export type HarRow={method:string;target:string;status:number;kind:'json'|'html'|null;reason:string;sample?:string}

// Carry only the visible origin/path and eligible response text. Never retain or
// import request headers, cookies, query values, post data or a runnable request.
export function readHar(input:ArrayBuffer):HarRow[]{
  if(!input.byteLength||input.byteLength>HAR_FILE_LIMIT)throw Error('请选择不超过 16 MiB 的 UTF-8 HAR 文件。')
  let root:Item|null
  try{root=dict(JSON.parse(utf8.decode(input)))}catch{throw Error('不是有效的 UTF-8 HAR JSON。')}
  const entries=dict(root?.log)?.entries
  if(!Array.isArray(entries)||!entries.length)throw Error('HAR 没有请求记录。')
  if(entries.length>ENTRY_LIMIT)throw Error('最多导入 1,000 条记录，请先在 DevTools 缩小范围。')
  return entries.map(readEntry)
}
function readEntry(value:unknown):HarRow{
  const entry=dict(value),req=dict(entry?.request),res=dict(entry?.response),content=dict(res?.content)
  let target='未识别的来源'
  try{
    const raw=req?.url
    if(typeof raw==='string'&&raw.length<=4096){
      const u=new URL(raw)
      if(u.protocol==='https:'||u.protocol==='http:')target=(u.origin+u.pathname).slice(0,240)
    }
  }catch{/* display a generic label, never echo unusable URLs */}
  const method=typeof req?.method==='string'&&/^[A-Z]{1,12}$/.test(req.method)?req.method:'—'
  const status=typeof res?.status==='number'&&Number.isInteger(res.status)&&res.status>=100&&res.status<=599?res.status:0
  const extra=(reason:string):HarRow=>({method,target,status,kind:null,reason})
  if(status<200||status>=300)return extra('不是成功响应')
  const body=content?.text
  if(typeof body!=='string'||!body.trim())return extra('HAR 未保存响应正文')
  let sample=body
  try{
    if(content?.encoding==='base64'){
      if(body.length>Math.ceil(SAMPLE_LIMIT/3)*4)return extra('正文超过 1 MiB')
      sample=utf8.decode(Uint8Array.from(atob(body),c=>c.charCodeAt(0)))
    }else if(content?.encoding!==undefined&&content.encoding!=='')return extra('不支持该正文编码')
  }catch{return extra('正文不是有效的 UTF-8 文本')}
  if(sample.length>SAMPLE_LIMIT||bytes.encode(sample).byteLength>SAMPLE_LIMIT)return extra('正文超过 1 MiB')
  const mime=typeof content?.mimeType==='string'?content.mimeType.split(';')[0]?.trim().toLowerCase()??'':''
  const trimmed=sample.trimStart()
  const readsJson=/^(?:application|text)\/(?:[a-z0-9.-]+\+)?json$/.test(mime)||!mime&&/^[\[{]/.test(trimmed)
  const readsHtml=mime==='text/html'||mime==='application/xhtml+xml'||!mime&&/^\s*<(?:!doctype\s+html|html\b)/i.test(trimmed)
  if(readsJson){
    try{
      const parsed:unknown=JSON.parse(sample)
      if(!dict(parsed)&&!Array.isArray(parsed))return extra('只接受 JSON 对象或数组')
    }catch{return extra('响应正文不是有效 JSON')}
    return {method,target,status,kind:'json',reason:'可作 JSON 样本',sample}
  }
  if(readsHtml&&trimmed.startsWith('<'))return {method,target,status,kind:'html',reason:'可作 HTML 样本',sample}
  return extra('不是 HTML 或 JSON 样本')
}
