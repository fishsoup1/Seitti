// Editor-only local HTML review. Never navigates, fetches or submits anything.
export type ScrollPlan={scope:'page'|'element';container:string;motion:'bottom'|'screen';maxSteps:number;intervalMs:number;timeoutMs:number;stopUnchanged:boolean;stopMarker:string}
export const defaultScrollPlan:ScrollPlan={scope:'page',container:'',motion:'bottom',maxSteps:3,intervalMs:300,timeoutMs:8000,stopUnchanged:true,stopMarker:''}
const tok=(s:unknown)=>typeof s==='string'&&/^[.#][A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(s)
export function checkedScrollPlan(p:ScrollPlan):ScrollPlan{
 if(!p||!['page','element'].includes(p.scope)||!['bottom','screen'].includes(p.motion)||typeof p.stopUnchanged!=='boolean')throw Error('滚动范围或方式无效。')
 for(const [n,lo,hi] of [[p.maxSteps,1,50],[p.intervalMs,30,3000],[p.timeoutMs,50,30000]] as const)if(!Number.isInteger(n)||n<lo||n>hi)throw Error('次数须为 1–50，间隔须为 30–3000 ms，总超时须为 50–30000 ms。')
 if(p.scope==='element'&&!tok(p.container))throw Error('局部范围需要一个简单的 #id 或 .类名。')
 if(p.stopMarker!==''&&!tok(p.stopMarker))throw Error('退出标记需为空或简单的 #id、.类名。')
 return {scope:p.scope,container:p.scope==='element'?p.container:'',motion:p.motion,maxSteps:p.maxSteps,intervalMs:p.intervalMs,timeoutMs:p.timeoutMs,stopUnchanged:p.stopUnchanged,stopMarker:p.stopMarker}
}
export type ScrollResult={reason:'limit'|'unchanged'|'marker'|'cancel'|'timeout';steps:number;startTop:number;endTop:number;rows:number}
function pause(ms:number,s:AbortSignal){return new Promise<void>(done=>{if(s.aborted){done();return}const finish=()=>{clearTimeout(t);s.removeEventListener('abort',finish);done()},t=setTimeout(finish,ms);s.addEventListener('abort',finish,{once:true})})}
export async function reviewOrdinaryScroll(doc:Document,raw:ScrollPlan,signal:AbortSignal):Promise<ScrollResult>{
 const p=checkedScrollPlan(raw);if(doc.documentElement.dataset.osInertReview!=='v1')throw Error('只可在隔离的本地样本预览内运行。')
 const matches=p.scope==='element'?doc.querySelectorAll(p.container):null
 if(matches&&matches.length!==1)throw Error('局部容器必须恰好匹配一个元素。')
 const el=(matches?matches[0]:doc.scrollingElement) as HTMLElement|null;if(!el||el.clientHeight<1)throw Error('样本没有可见的滚动区域。')
 const startTop=el.scrollTop,deadline=performance.now()+p.timeoutMs;let steps=0
 const rowCount=()=>el.querySelectorAll('article,li,tr,[data-sample-row]').length
 const finish=(reason:ScrollResult['reason'])=>({reason,steps,startTop,endTop:el.scrollTop,rows:rowCount()})
 const marker=()=>!!(p.stopMarker&&el.querySelector(p.stopMarker));if(signal.aborted)return finish('cancel');if(marker())return finish('marker')
 while(steps<p.maxSteps){
  if(signal.aborted)return finish('cancel');if(performance.now()>=deadline)return finish('timeout')
  const before=rowCount(),h=el.scrollHeight,top=el.scrollTop
  el.scrollTop=p.motion==='bottom'?el.scrollHeight:top+el.clientHeight;steps++
  await pause(Math.max(0,Math.min(p.intervalMs,deadline-performance.now())),signal)
  if(signal.aborted)return finish('cancel');if(performance.now()>=deadline-1)return finish('timeout');if(marker())return finish('marker')
  if(p.stopUnchanged&&rowCount()===before&&el.scrollHeight===h&&el.scrollTop===top)return finish('unchanged')
 }return finish('limit')
}
const allowed=new Set('main section article div p ol ul li h1 h2 h3 h4 table thead tbody tr th td span strong em br'.split(' '))
const ignored=new Set('script style iframe frame object embed img audio video source link meta base form input textarea button select option svg math template noscript'.split(' '))
const structureTags=new Set('header footer aside nav a button img time small b i dl dt dd h5 h6 figure figcaption blockquote code pre mark label'.split(' '))
export function loadInertMarkup(target:Document,html:string,owner:Document,mode:'scroll'|'structure'='scroll'){
 if(mode==='structure'&&target.defaultView)throw Error('结构核对只接受没有浏览窗口的文档。')
 if(html.length>180000)throw Error('本地样本不能超过 180,000 个字符。')
 const t=owner.createElement('template');t.innerHTML=html
 const frag=target.createDocumentFragment();let count=0
 function add(node:Node,where:Node,depth:number){
  if(++count>5000||depth>48)throw Error('样本层级或节点太多。')
  if(node.nodeType===3){where.appendChild(target.createTextNode(node.textContent??''));return}
  if(node.nodeType!==1)return
  const el=node as Element,tag=el.localName.toLowerCase();if((ignored.has(tag)&&!(mode==='structure'&&(tag==='button'||tag==='img')))||el.namespaceURI!=='http://www.w3.org/1999/xhtml')return
  let dest=where
  if(allowed.has(tag)||(mode==='structure'&&structureTags.has(tag))){const fresh=target.createElement(tag);const id=el.getAttribute('id');if(id&&tok('#'+id))fresh.id=id
   for(const c of [...el.classList].slice(0,8))if(tok('.'+c))fresh.classList.add(c)
   if(mode==='structure')for(const k of ['rel','role','aria-label','aria-disabled']){const val=el.getAttribute(k);if(val!==null&&val.length<=100)fresh.setAttribute(k,val)}
   if(el.hasAttribute('data-sample-row'))fresh.dataset.sampleRow='';if(el.hasAttribute('data-scroll-box'))fresh.dataset.scrollBox=''
   where.appendChild(fresh);dest=fresh}
  for(const ch of Array.from(node.childNodes))add(ch,dest,depth+1)
 }
 for(const child of Array.from(t.content.childNodes))add(child,frag,0)
 target.body.replaceChildren(frag);target.documentElement.dataset.osInertReview='v1'
}
