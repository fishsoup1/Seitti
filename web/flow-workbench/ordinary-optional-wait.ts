/** Independent, read-only DOM step host. This module has no network, navigation, input, clicking, script execution or main-runner adapter. */
export type Gate='ready'|'authentication'|'permission'|'rate-limit'|'challenge'|'unknown'|'cancelled'
export function trustedResponseGate(status:number|null,positiveOrdinaryEvidence:boolean,interaction:'none'|'authentication'|'challenge'|'unknown'='unknown'):Gate{
 if(status===429)return 'rate-limit';if(status===401||status===407)return 'authentication';if(status===403)return 'permission'
 if(interaction==='authentication'||interaction==='challenge')return interaction
 if(!positiveOrdinaryEvidence||interaction!=='none'||status===null||!Number.isInteger(status)||status<200||status>=300)return 'unknown'
 return 'ready'
}
export function createReadGate(initial:Gate){let state=initial;return {read:()=>state,observe:(next:Gate)=>{if(state==='ready'&&next!=='ready')state=next}}}
export type WaitSpec={label:string;selector:string;optional:boolean;onTimeout:'stop'|'skip';timeoutMs:number}
type Item={label:string;outcome:'read'|'skipped'|'stopped';message:string}
export type WaitReport={status:'complete'|'stopped';reason:string;events:Item[];values:{label:string;text:string}[]}
const allowed=/^(?:[.#][A-Za-z_][A-Za-z0-9_-]{0,63}|article|section|h[1-6]|p|div|span|li|td|strong|time)$/
function checked(steps:readonly WaitSpec[]){
 if(!steps.length||steps.length>12)throw Error('需要 1–12 个普通只读步骤。')
 const names=new Set<string>();let budget=0
 for(const s of steps){if(!s||typeof s.label!=='string'||!s.label.trim()||s.label.length>48||names.has(s.label)||typeof s.optional!=='boolean'||!allowed.test(s.selector)||!['stop','skip'].includes(s.onTimeout)||!Number.isInteger(s.timeoutMs)||s.timeoutMs<30||s.timeoutMs>10000)throw Error('等待标签、普通单一选择器或时间无效。')
  if(!s.optional&&s.onTimeout==='skip')throw Error('必读步骤不能设置为超时跳过。')
  names.add(s.label);budget+=s.timeoutMs
 }if(budget>30000)throw Error('独立核对的累计等待不能超过 30 秒。')
}
function pause(ms:number,signal:AbortSignal){return new Promise<void>(done=>{let timer:ReturnType<typeof setTimeout>;const end=()=>{clearTimeout(timer);signal.removeEventListener('abort',end);done()};if(signal.aborted){done();return}timer=setTimeout(end,ms);signal.addEventListener('abort',end,{once:true})})}
export async function runReadWait(doc:Document,steps:readonly WaitSpec[],gate:()=>Gate,signal:AbortSignal):Promise<WaitReport>{
 checked(steps)
 const r:WaitReport={status:'complete',reason:'done',events:[],values:[]}
 const stop=(label:string,reason:string)=>{r.status='stopped';r.reason=reason;r.events.push({label,outcome:'stopped',message:reason});return r}
 // A sandboxed, reconstructed local document is mandatory. A page's HTML cannot mint the out-of-band host readiness signal.
 const guard=():Gate=>{if(signal.aborted)return 'cancelled';try{if(doc.documentElement.dataset.osInertReview!=='v1'||!doc.defaultView||doc.defaultView.closed||!doc.defaultView.frameElement?.isConnected||doc.defaultView.frameElement.localName!=='iframe'||doc.defaultView.frameElement.getAttribute('sandbox')!=='allow-same-origin')return 'unknown';const g=gate();return ['ready','authentication','permission','rate-limit','challenge','cancelled'].includes(g)?g:'unknown'}catch{return 'unknown'}}
 for(const s of steps){
  const end=performance.now()+s.timeoutMs;let first=true
  for(;;){
   const g=guard();if(g!=='ready')return stop(s.label,g)
   // After the deadline only the declared timeout policy applies, never a late read.
   if(!first&&performance.now()>=end){if(!s.optional||s.onTimeout!=='skip')return stop(s.label,'element-timeout');const atTimeout=guard();if(atTimeout!=='ready')return stop(s.label,atTimeout);r.events.push({label:s.label,outcome:'skipped',message:'optional-element-timeout'});break}
   first=false;const nodes=doc.querySelectorAll(s.selector)
   if(nodes.length>1)return stop(s.label,'ambiguous')
   if(nodes.length===1){const e=nodes[0]!;if(e.getClientRects().length&&doc.defaultView!.getComputedStyle(e).visibility==='visible'){
    const value=(e.textContent??'').trim().slice(0,256),after=guard();if(after!=='ready')return stop(s.label,after)
    r.values.push({label:s.label,text:value});r.events.push({label:s.label,outcome:'read',message:'unique-visible'});break
   }}
   await pause(Math.max(1,Math.min(30,end-performance.now())),signal)
  }
 }
 return r
}
