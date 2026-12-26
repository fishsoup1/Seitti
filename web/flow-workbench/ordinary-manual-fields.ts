import {loadInertMarkup} from './ordinary-scroll'
import {ordinaryAddress} from './ordinary-task-projection'
import {ordinaryChoice} from './ordinary-task-authoring'
import type {StagedLists} from './list-choice'
const token=(s:string)=>/^[A-Za-z_][A-Za-z0-9_-]{0,32}$/.test(s)
const supported=/^(a|article|main|section|ul|ol|li|table|tbody|tr|td|p|div|span|h[1-6]|strong|time)$/
const norm=(s:string)=>(s||'').replace(/\s+/g,' ').trim()
const variants=(el:Element)=>{const t=el.localName;if(!supported.test(t))return [];const cls=[...el.classList].filter(token).slice(0,3);return [...(el.id&&token(el.id)?['#'+el.id]:[]),...cls.map(c=>t+'.'+c),t]}
const listmatch=(a:Element[],b:Element[])=>a.length===b.length&&a.every((e,i)=>e===b[i])
export function canManuallyReview(s:StagedLists){return !!ordinaryAddress(s.sample.url)&&s.base.root.url===s.sample.url&&!s.base.root.children.length&&!s.base.settings.dedupFields.length}
export function readManualRows(s:StagedLists,owner:Document){
 if(!canManuallyReview(s)||!s.sample.html||s.sample.html.length>180000)throw Error('仅能在空的普通本机任务上选取已取得的小样，不能覆盖已有规则。')
 const t=owner.createElement('template');t.innerHTML=s.sample.html;if(t.content.querySelector('form,iframe,frame,input[type=password],meta[http-equiv="refresh"]'))throw Error('此文档不属于可手动复核的普通静态列表。')
 const doc=owner.implementation.createHTMLDocument('');loadInertMarkup(doc,s.sample.html,owner,'structure')
 type Group={css:string;els:Element[];sample:string};const groups:Group[]=[];const recorded=new Set<string>(),cache=new Map<string,Element[]>()
 const find=(v:string)=>{if(!cache.has(v))cache.set(v,[...doc.querySelectorAll(v)]);return cache.get(v)!}
 for(const parent of [doc.body,...doc.body.querySelectorAll('main,section,div,ul,ol,tbody,table,article')].slice(0,180)){
  const eligible=[...parent.children].filter(e=>/^(article|li|tr|section|div|p)$/.test(e.localName)&&norm(e.textContent||'')&&e.querySelector('a,div,span,p,td,h1,h2,h3,h4,h5,h6,strong,time'))
  for(const tag of new Set(eligible.map(e=>e.localName))){
   const same=eligible.filter(e=>e.localName===tag);if(!same.length||same.length>250)continue
   const candidates=[...variants(parent).flatMap(base=>[base+' > '+tag]),tag]
   if(parent.parentElement){for(const gp of variants(parent.parentElement).slice(0,2))for(const pp of variants(parent).slice(0,2))candidates.push(gp+' > '+pp+' > '+tag)}
   const css=candidates.find(c=>c.length<=120&&listmatch(find(c),same));if(!css||recorded.has(css))continue;recorded.add(css);groups.push({css,els:same,sample:norm(same[0]!.textContent||'').slice(0,65)})
  }
 }
 groups.sort((a,b)=>b.els.length-a.els.length);return groups.slice(0,40)
}
export function readManualPoints(rows:Element[]){
 const first=rows[0];if(!first)return []
 return [...first.querySelectorAll('a,p,div,span,td,h1,h2,h3,h4,h5,h6,strong,time')].slice(0,120).flatMap(el=>{
  if(el.children.length)return [];const s=norm(el.textContent||'');if(!s)return []
  const q=variants(el),parent=el.parentElement;if(parent&&parent!==first)for(const p of variants(parent))for(const e of variants(el))q.push(p+' > '+e)
  const css=q.find(v=>v.length<=120&&first.querySelector(v)===el&&rows.every(r=>r.querySelectorAll(v).length===1))
  return [{css:css??'',label:s.slice(0,75),tag:el.localName}]
 }).slice(0,48)
}
export function useManualFields(s:StagedLists,group:ReturnType<typeof readManualRows>[number],selected:{name:string;css:string}[]){
 if(!group||!selected.length||selected.length>12||selected.some(x=>!x.name.trim()||!x.css)||new Set(selected.map(x=>x.name.trim())).size!==selected.length)throw Error('请选择1–12个字段，字段名不可为空或重复。')
 const result=ordinaryChoice({...s,choices:[{id:'manual',title:'本地手选',breadcrumb:'',itemCount:group.els.length,listXPath:'',listCss:group.css,fields:selected.map(x=>({name:x.name.trim(),extractType:'ExtractText',relativeCss:x.css,relativeXPath:'',sampleText:''})),paginationKind:'none',paginationXPath:null,paginationCandidates:[],scrollHint:'Static'}]},0)
 if(!result.value)throw Error(result.reason||'字段没有在原始小样的每一行中唯一匹配。')
 // The original DOM is the final check, not the simplified snapshot tree used for display.
 if(result.value.rows.length!==group.els.length)throw Error('简化视图与原文匹配行数不同，未应用。')
 for(let i=0;i<group.els.length;i++)for(const x of selected){const matches=group.els[i]!.querySelectorAll(x.css);if(matches.length!==1||norm(matches[0]!.textContent||'')!==result.value.rows[i]![x.name.trim()])throw Error('简化视图与原始内容不一致，未应用。')}
 return result.value
}
