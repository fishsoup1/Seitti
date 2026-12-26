type Host=(cmd:string,args:Record<string,unknown>)=>Promise<unknown>
type Card={id:string;name:string;group:string}
const idPattern=/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/
function isCard(v:unknown):v is Card{const x=v as Card;return !!x&&typeof x.id==='string'&&idPattern.test(x.id)&&typeof x.name==='string'&&!!x.name.trim()&&typeof x.group==='string'}
const call=(host:Host,payload:Record<string,string|string[]>)=>host('flow_v2_m1_store',{op:'task_catalog_lookup',payload})
// Only metadata is searched. Search, re-validation and focus must never load a page or start a job.
export function createTaskFinder(host:Host,focus:(id:string)=>void,changed:()=>void){
 let revision=0,timer:ReturnType<typeof setTimeout>|undefined
 type Row={id:string;kind:'task';label:string;detail:string;keys:string;ico:string;open:()=>Promise<boolean>}
 let rows:Row[]=[],problem=''
 function reset(){revision++;clearTimeout(timer);rows=[];problem=''}
 function search(input:string,scope:string,retained:readonly string[]=[]){const saved=[...new Set(retained.filter(s=>s.startsWith('task:')).map(s=>s.slice(5)).filter(s=>idPattern.test(s)))].slice(0,28);reset();const r=revision;let term=input.normalize('NFKC').trim().slice(0,160);if(scope!=='all'&&scope!=='task'||/^[/ >]/.test(term))return;if(term.startsWith('@'))term=term.slice(1).trim();const onlySaved=!term&&scope==='all'&&!input.normalize('NFKC').trim().startsWith('@');if(onlySaved&&!saved.length)return;
 timer=setTimeout(async()=>{try{const reply=await call(host,onlySaved?{ids:saved}:{query:term}) as {tasks:Card[]};if(r!==revision)return
 if(!Array.isArray(reply.tasks)||reply.tasks.length>60||reply.tasks.some(x=>!isCard(x))||new Set(reply.tasks.map(x=>x.id)).size!==reply.tasks.length)throw Error('任务搜索回执无效。')
 rows=reply.tasks.map(({id,name,group})=>({id:'task:'+id,kind:'task',label:name,detail:group+' · '+id,keys:id+' '+group,ico:'file',open:async()=>{const found=await call(host,{id}) as {task?:Card};if(!isCard(found?.task)||found.task.id!==id)throw Error('这项任务已移走或不存在，请重新搜索。');focus(id);return true}}))
 }catch{if(r!==revision)return;rows=[];problem='本地任务库未能返回搜索结果。'}changed()},120)}
 return {search,reset,rows:()=>rows,error:()=>problem}
}
