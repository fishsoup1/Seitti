export const OFFLINE_DRAFT_URL='https://draft.example.invalid/'
const fieldLimit=20
const sampleLimit=512*1024
const scanRows=20
const forbidden=/密码|密钥|凭据|令牌|验证码|登录|代理|绕过|破解|脱库|分页|翻页|定时|上传|联网|生成代码|执行脚本|https?:\/\/|[<>{}\x00-\x1f]|(?:^|[\s，、])(?:cookie|authorization|passwd|password|token|secret|api[_ -]?key|proxy|captcha|fetch|curl|https?|schedule|pagination)\b/i
const reserved=new Set(['__proto__','constructor','prototype'])
const privateKey=/^(?:password|passwd|token|access.?token|refresh.?token|session.?id|authorization|cookie|credentials|api.?key|x.?api.?key|auth|secret|private.?key)$/i
const normalize=(key:string)=>key.normalize('NFKC').toLowerCase().replace(/[\s_-]/g,'')
const pathKey=(v:string)=>/^[\p{L}\p{N}_-]{1,64}$/u.test(v)&&!reserved.has(v)&&!privateKey.test(v)
const validPath=(s:string)=>s==='$'||s.length<=200&&s.split('.').every(pathKey)
const modeAttrs=['href','src','alt','datetime','title','data-id'] as const
export type ReadMode='text'|typeof modeAttrs[number]
export type Mapping={name:string;selector:string;mode:ReadMode}
type RuleHint={mode:'html'|'json';list:string;fields:{name:string;selector:string;selectorType:string;extract:string;attribute:string}[]}
type Choice={path:string;mode:ReadMode;matched:number;checked:number;weight:number}
type HtmlRows=Element[]
type JsonRow=Record<string,unknown>
type JsonRows=JsonRow[]
type DraftSource={path:string;count:number;selectable:boolean}
type StudyBase={requested:string[];hint:string;lists:DraftSource[];list:string;prior?:RuleHint}
export type Study=StudyBase&({mode:'html';root:DocumentFragment}|{mode:'json';root:unknown})
export type DraftIR={version:'1.0';name:string;startUrl:typeof OFFLINE_DRAFT_URL;nodes:[Record<string,unknown>,Record<string,unknown>]}

const namesets=[
  ['标题','书名','题目','名称','商品名','产品名','title','name','headline','booktitle','productname'],
  ['作者','创作者','author','writer','creator','byline'],
  ['价格','售价','到手价','商品价格','单价','金额','price','cost','amount','currentprice'],
  ['链接','网址','详情链接','商品链接','文章链接','link','url','href','detailurl'],
  ['图片','封面','缩略图','image','img','thumbnail','cover','imageurl'],
  ['日期','时间','发布时间','date','time','publishedat','publishdate'],
  ['评分','得分','rating','score','stars'],
  ['描述','摘要','简介','description','summary','desc'],
  ['编号','序号','商品编号','id','sku','itemid','code'],
].map(group=>group.map(normalize))

function aliases(label:string){
  const k=normalize(label)
  return namesets.find(group=>group.includes(k))??[k]
}

export function parseRequest(input:string){
  const text=input.trim().normalize('NFKC').replace(/[。！!？?]+$/,'')
  if(!text||text.length>260||forbidden.test(text))throw Error('只接受本地样本中的字段需求，例如「从图书列表提取标题、作者和价格」。')
  const match=text.match(/(?:提取|抽取|读取|获取|抓取|extract(?:\s+fields?)?|fields?)\s*[:：]?\s*/i)
  if(!match)throw Error('请用「提取标题、价格」这样的句式，或使用 extract title, price。')
  const start=match.index??0
  const prefix=text.slice(0,start).match(/从\s*(.{1,60}?)\s*(?:中|里|内)?\s*$/)?.[1]?.trim()??''
  let rest=text.slice(start+match[0].length).replace(/^(?:出|这些字段[:：]\s*)/,'').trim()
  const english=rest.match(/\s+from\s+(?:the\s+|each\s+)?(.{1,60})$/i)
  if(english)rest=rest.slice(0,english.index).trim()
  const parts=rest.replace(/(?:这些字段|这几个字段|等字段|字段|即可)\s*$/,'').split(/[,，、;；\/\n]+|\s+and\s+|以及|和|与/iu)
    .map(s=>s.trim().replace(/^["“]|["”]$/g,'')).filter(Boolean)
  if(!parts.length||parts.length>fieldLimit||parts.some(s=>!/^[\p{L}\p{N}_ -]{1,36}$/u.test(s)||reserved.has(s)||privateKey.test(s)))
    throw Error('请列出 1–20 个简短字段名，用顿号或逗号分隔。其他逻辑请在原编辑器处理。')
  if(new Set(parts.map(normalize)).size!==parts.length)throw Error('字段名重复，请保留一项。')
  return {requested:parts,hint:prefix||english?.[1]||''}
}
function object(value:unknown):value is JsonRow{
  return value!==null&&typeof value==='object'&&!Array.isArray(value)
}
function jsonAt(value:unknown,path:string):unknown{
  if(path==='$')return value
  for(const key of path.split('.')){
    if(!object(value)||!Object.hasOwn(value,key))return undefined
    value=value[key]
  }
  return value
}
function cssRows(root:ParentNode,selector:string,allowSelf=false):Element[]{
  if(allowSelf&&selector===':scope'&&'tagName' in root)return [root as Element]
  if(selector.length>140||!/^[a-zA-Z0-9_.#\-\[\]="' >]+$/.test(selector))return []
  try{return [...root.querySelectorAll(selector)].filter(e=>!e.closest('form,script,style,iframe,object,template,select,textarea,input'))}
  catch{return []}
}
function htmlLists(root:DocumentFragment,prior?:RuleHint):DraftSource[]{
  const found=new Set<string>()
  if(prior?.list)found.add(prior.list)
  const tags=root.querySelectorAll('article,li,tr,section,div,a')
  for(const item of [...tags].slice(0,2500)){
    const tag=item.localName
    const structured=['article','li','tr'].includes(tag)
    for(const cls of [...item.classList].slice(0,6)){
      if(/^[a-zA-Z_-][a-zA-Z0-9_-]{0,40}$/.test(cls)&&(structured||/(?:item|row|card|entry|result|product|book|post|goods|record)/i.test(cls)))
        found.add(tag+'.'+cls)
    }
    if(structured)found.add(tag)
    if(found.size>=36)break
  }
  const groups:{source:DraftSource;nodes:Element[]}[]=[]
  const order=[...found].sort((a,b)=>Number(b===prior?.list)-Number(a===prior?.list)||Number(b.includes('.'))-Number(a.includes('.')))
  for(const path of order){
    const nodes=cssRows(root,path)
    if(!nodes.length||(nodes.length<2&&path!==prior?.list))continue
    if(groups.some(x=>x.nodes.length===nodes.length&&x.nodes.every((e,i)=>nodes[i]===e)))continue
    groups.push({source:{path,count:nodes.length,selectable:true},nodes})
  }
  return groups.slice(0,16).map(x=>x.source)
}
function jsonLists(root:unknown):DraftSource[]{
  const result:DraftSource[]=[]
  let scanned=0
  function walk(value:unknown,path:string[],depth:number){
    if(++scanned>450||depth>5||result.length>=16)return
    if(Array.isArray(value)){
      if(value.length&&value.slice(0,scanRows).every(object))result.push({path:path.join('.')||'$',count:value.length,selectable:true})
    }else if(object(value)){
      for(const key of Object.keys(value).slice(0,60))if(pathKey(key))walk(value[key],[...path,key],depth+1)
    }
  }
  walk(root,[],0)
  return result
}
export function sourceCount(study:Study,list:string){
  if(study.mode==='html')return cssRows(study.root,list).length
  if(!validPath(list))return 0
  const value=jsonAt(study.root,list)
  return Array.isArray(value)&&value.length&&value.slice(0,scanRows).every(object)?value.length:0
}
function evidence(study:Study,items:HtmlRows|JsonRows,path:string,mode:ReadMode){
  if(study.mode==='json'){
    if(mode!=='text'||path==='$'||!validPath(path))return 0
    let count=0
    for(const row of items as JsonRows){
      const value=jsonAt(row,path)
      if(value===undefined||value===null||typeof value==='string'&&!value.trim())continue
      if(typeof value==='object')return 0
      count++
    }
    return count
  }
  let count=0
  for(const row of items as HtmlRows){
    const matches=cssRows(row,path,true)
    if(matches.length>1)return 0
    const node=matches[0]
    if(node&&(mode==='text'?node.textContent:node.getAttribute(mode))?.trim())count++
  }
  return count
}
function fieldOptions(study:Study,items:HtmlRows|JsonRows,label:string){
  const labels=aliases(label),exact=normalize(label)
  const candidates=new Map<string,{path:string;mode:ReadMode;weight:number}>()
  function add(path:string,mode:ReadMode,weight:number){
    const key=mode+'\0'+path
    if(!path||candidates.size>=40||weight<1)return
    if(!candidates.has(key)||candidates.get(key)!.weight<weight)candidates.set(key,{path,mode,weight})
  }
  for(const field of study.prior?.fields??[]){
    if(!labels.includes(normalize(field.name))||study.mode==='html'&&field.selectorType!=='css')continue
    const mode=field.extract==='attribute'?modeAttrs.find(a=>a===field.attribute):field.extract==='text'?'text':undefined
    if(mode)add(field.selector,mode,normalize(field.name)===exact?9:8)
  }
  if(study.mode==='json'){
    for(const row of (items as JsonRows).slice(0,8)){
      let count=0
      function keys(value:JsonRow,path:string[],depth:number){
        if(depth>3||++count>96)return
        for(const key of Object.keys(value).slice(0,32)){
          if(!pathKey(key))continue
          const nested=[...path,key],child=value[key]
          if(object(child)){keys(child,nested,depth+1);continue}
          if(Array.isArray(child))continue
          const k=normalize(key)
          if(labels.includes(k))add(nested.join('.'),'text',k===exact?7:5)
        }
      }
      keys(row,[],0)
    }
  }else{
    const read:ReadMode=labels.includes('href')?'href':labels.includes('image')?'src':'text'
    for(const row of (items as HtmlRows).slice(0,5)){
      const nodes=[row,...[...row.querySelectorAll('[class],[itemprop],h1,h2,h3,a,img,time')].slice(0,60)]
      for(const item of nodes){
        for(const cls of [...item.classList].slice(0,6)){
          const k=normalize(cls)
          if(labels.includes(k)&&/^[a-zA-Z_-][a-zA-Z0-9_-]{0,40}$/.test(cls))
            add(item===row?':scope':'.'+cls,read,k===exact?7:5)
        }
        const prop=item.getAttribute('itemprop')??''
        if(labels.includes(normalize(prop))&&/^[a-zA-Z][a-zA-Z0-9-]{0,38}$/.test(prop))
          add(item===row?':scope':'[itemprop="'+prop+'"]',read,5)
      }
    }
    if(labels.includes('title'))for(const tag of ['h1','h2','h3'])add(tag,'text',2)
    if(labels.includes('href'))add('a[href]','href',2)
    if(labels.includes('image'))add('img[src]','src',2)
    if(labels.includes('time'))add('time[datetime]','datetime',2)
  }
  const choices:Choice[]=[]
  for(const item of candidates.values()){
    const matched=evidence(study,items,item.path,item.mode)
    if(matched)choices.push({...item,matched,checked:items.length})
  }
  return choices.sort((a,b)=>b.weight-a.weight||b.matched-a.matched).slice(0,6)
}
function sourceRows(study:Study,path:string):HtmlRows|JsonRows{
  if(study.mode==='html')return cssRows(study.root,path).slice(0,scanRows)
  const array=validPath(path)?jsonAt(study.root,path):null
  return Array.isArray(array)&&array.slice(0,scanRows).every(object)?array.slice(0,scanRows):[]
}
export function draftMappings(study:Study,list:string){
  const items=sourceRows(study,list)
  return study.requested.map(name=>{
    const options=fieldOptions(study,items,name)
    const [top,other]=options
    const choice=top&&(!other||top.weight>other.weight||top.matched>other.matched)?top:undefined
    return {name,selector:choice?.path??'',mode:choice?.mode??'text' as ReadMode,options}
  })
}
export function studySample(doc:Document,sample:string,prompt:string,prior?:RuleHint):Study{
  const request=parseRequest(prompt)
  const text=sample.trim()
  if(!text||new TextEncoder().encode(sample).length>sampleLimit)throw Error('请在工作台粘贴或载入非空 HTML / JSON，本助手每份样本最多 512 KiB。')
  const base:StudyBase={...request,lists:[],list:''}
  let study:Study
  if(/^[{\[]/.test(text)){
    let root:unknown
    try{root=JSON.parse(text)}catch{throw Error('JSON 格式无效，请修正样本后再生成草稿。')}
    study={...base,mode:'json',root}
    study.lists=jsonLists(root)
  }else if(text.startsWith('<')){
    const memory=doc.createElement('template')
    // Template content is inert and deliberately never mounted or adopted.
    memory.innerHTML=sample
    if(memory.content.querySelectorAll('*').length>6000)throw Error('HTML 元素过多，请保留少量完整记录再试。')
    const root=memory.content
    study={...base,mode:'html',root}
    study.lists=htmlLists(root,prior?.mode==='html'?prior:undefined)
  }else throw Error('需要能解析的 HTML 或 JSON 样本，不会访问网址来补齐样本。')
  if(prior?.mode===study.mode)study.prior=prior
  const explicit=study.hint&&sourceCount(study,study.hint)?study.hint:''
  if(explicit&&!study.lists.some(s=>s.path===explicit))study.lists.unshift({path:explicit,count:sourceCount(study,explicit),selectable:true})
  const scored=study.lists.map(({path})=>({path,score:draftMappings(study,path).filter(x=>x.selector).length}))
    .sort((a,b)=>b.score-a.score)
  const top=scored[0],pair=scored[1]
  // Existing mappings help resolve ties only when the sentence did not specify a different source.
  const hinted=study.hint?study.lists.filter(s=>normalize(s.path).includes(normalize(study.hint.replace(/列表|数组|每个|每条/g,'')))):[]
  const known=study.prior?.list
  study.list=explicit||(hinted.length===1?hinted[0]!.path:'')||
    (scored.length===1?top!.path:top&&top.score>0&&top.score>pair!.score?top.path:'')||
    (!study.hint&&known&&scored.find(s=>s.path===known)?.score===top?.score&&top?.score?known:'')
  return study
}
export function makeDraft(study:Study,list:string,fields:Mapping[]):{ir:DraftIR;rows:number;coverage:number[]}{
  const items=sourceRows(study,list)
  const rows=sourceCount(study,list)
  if(!rows||!items.length)throw Error('列表没有匹配到本地样本，请改用真实的列表 CSS 或 JSON 数组路径。')
  if(fields.length!==study.requested.length||fields.some((f,i)=>f.name!==study.requested[i]))
    throw Error('字段与请求不一致，请重新识别。')
  const coverage=fields.map(f=>{
    if(!f.selector||f.mode!=='text'&&!modeAttrs.includes(f.mode))throw Error('请补齐「'+f.name+'」的有效映射。')
    const count=evidence(study,items,f.selector,f.mode)
    if(!count)throw Error('「'+f.name+'」在样本中没有唯一且可读的匹配，请检查路径、选择器或取值方式。')
    return count
  })
  const fieldsIR=fields.map(f=>study.mode==='json'?{name:f.name,sourceKey:f.selector}:
    {name:f.name,selector:f.selector,selectorType:'css',extract:f.mode==='text'?'text':'attribute',
      ...(f.mode==='text'?{}:{attribute:f.mode})})
  return {rows,coverage,ir:{version:'1.0',name:'本地样本草稿 · '+study.mode.toUpperCase(),startUrl:OFFLINE_DRAFT_URL,nodes:[
    {type:study.mode==='json'?'http_request':'navigate',id:'start',url:OFFLINE_DRAFT_URL},
    {type:'extract',id:'rows',...(study.mode==='json'?{itemsKey:list}:{itemSelector:list,selectorType:'css'}),fields:fieldsIR}
  ]}}
}

// This richer candidate pass runs only on demand, never during normal local
// recognition. It does not expose DOM, values, sample text, paths or prior IR.
export function structuralChoices(study:Study,list:string){
  const items=sourceRows(study,list)
  if(!items.length)throw Error('先选择一组有记录的列表。')
  if(study.mode==='json'&&object(study.root)&&object(study.root.log)&&Array.isArray(study.root.log.entries))
    throw Error('不向模型发送 HAR；请只载入已选的响应样本。')
  const choices:{name:string;path:string;mode:ReadMode;hits:number}[]=[]
  const seen=new Set<string>()
  const add=(name:string,path:string,mode:ReadMode)=>{
    const key=mode+':'+name
    if(seen.has(key)||seen.size>=80||choices.length>=32||!shareableName(name))return
    seen.add(key)
    const hits=evidence(study,items,path,mode)
    if(hits>0)choices.push({name,path,mode,hits})
  }
  if(study.mode==='json'){
    let walked=0
    function visit(value:JsonRow,path:string[]){
      if(path.length>=5||++walked>140)return
      for(const [key,child] of Object.entries(value).slice(0,40)){
        if(!pathKey(key)||!shareableName(key))continue
        const nested=[...path,key]
        if(object(child))visit(child,nested)
        else if(!Array.isArray(child))add(nested.join('.'),nested.join('.'),'text')
      }
    }
    for(const row of (items as JsonRows).slice(0,5))visit(row,[])
  }else{
    for(const row of (items as HtmlRows).slice(0,4)){
      for(const item of [...row.querySelectorAll('[class],[itemprop],h1,h2,h3,a,img,time')].slice(0,60)){
        const tag=item.localName
        const cls=[...item.classList].slice(0,6).find(x=>/^[a-zA-Z_-][a-zA-Z_-]{0,23}$/.test(x)&&shareableName(x))
        const prop=item.getAttribute('itemprop')??''
        const byProp=/^[a-zA-Z][a-zA-Z-]{0,23}$/.test(prop)&&shareableName(prop)
        if(!byProp&&!cls&&!['h1','h2','h3','a','img','time'].includes(tag))continue
        const name=byProp?prop:(cls||tag)
        const path=byProp?'[itemprop="'+prop+'"]':cls?'.'+cls:tag
        add(name,path,'text')
        for(const mode of modeAttrs)if(item.hasAttribute(mode))add(name,path,mode)
      }
    }
  }
  if(!choices.length||!study.requested.every(shareableName))
    throw Error('缺少可共享的字段结构，请手动映射。')
  return {rows:items.length,choices}
}
function shareableName(name:string){
  const parts=name.split('.')
  if(name.length>64||parts.length>5||!parts.every(x=>/^(?:h[123]|[A-Za-z\u4e00-\u9fff_ -]{1,24})$/.test(x)))return false
  const k=normalize(name).replaceAll('.','')
  if(['author','authors','authorname','description','keywords'].includes(k))return true
  return !!k&&!reserved.has(k)&&!/(cookie|token|session|auth|key|password|passwd|secret|bearer|credential|csrf|xsrf|header|request|response|postdata|querystring|script|prototype|constructor|密码|令牌|密钥|登录|凭据|验证码)/i.test(k)
}
