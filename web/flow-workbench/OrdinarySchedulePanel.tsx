import {retainStatus,pollWhileVisible} from './ordinary-task-overview'
import {useEffect,useRef,useState} from 'react'
import {reviewedSchedule,cleanerDisplay} from './ordinary-schedule-receipt'
import './ordinary-schedule-panel.css'
type Engine='scrapy'|'playwright'
type Plan={owner:string;generation:number;enabled:boolean;minutes:number;nextDue:number;expires:number;reason:string}
type Event={owner:string;generation:number;slot:number;state:string;runId:string;reason:string}
type State={owner:string;open:boolean;ready:boolean;problem:string;plan:Plan|null;events:Event[]}
type Review=NonNullable<ReturnType<typeof reviewedSchedule>>
export type OrdinaryScheduleProps={taskId:string;invokeHost:(cmd:string,args?:Record<string,unknown>)=>Promise<unknown>;onResult?:(runId:string)=>void}
const integer=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0
const timestamp=(v:unknown):v is number=>integer(v)&&Number.isFinite(new Date(v).getTime())
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)
const runId=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{32}$/.exec(v)?.[0]===v
const allowed=new Set(['claimed','prepared','dispatched','stop-requested','needs-review','completed','stopped','failed','blocked','missed','expired','conflict','cancelled','abandoned'])
function readStatus(raw:unknown,owner:string):State|null{
 if(!obj(raw)||raw.owner!==owner||typeof raw.open!=='boolean'||typeof raw.ready!=='boolean'||typeof raw.problem!=='string'||raw.problem.length>180||!Array.isArray(raw.events)||raw.events.length>12)return null
 let plan:Plan|null=null
 if(raw.plan!==null){const p=raw.plan;if(!obj(p)||p.owner!==owner||!integer(p.generation)||typeof p.enabled!=='boolean'||!integer(p.minutes)||p.minutes>10080||!timestamp(p.nextDue)||!timestamp(p.expires)||typeof p.reason!=='string'||p.reason.length>180)return null;plan={owner,generation:p.generation,enabled:p.enabled,minutes:p.minutes,nextDue:p.nextDue,expires:p.expires,reason:p.reason}}
 const events:Event[]=[]
 for(const e of raw.events){if(!obj(e)||e.owner!==owner||!integer(e.generation)||!timestamp(e.slot)||typeof e.state!=='string'||!allowed.has(e.state)||typeof e.reason!=='string'||e.reason.length>200||!(e.runId===''||runId(e.runId)))return null;events.push({owner,generation:e.generation,slot:e.slot,state:e.state,runId:e.runId,reason:e.reason})}
 return {owner,open:raw.open,ready:raw.ready,problem:raw.problem,plan,events}
}
const display:Record<string,string>={'claimed':'已领取本次时间槽','prepared':'准备运行','dispatched':'定时运行中','stop-requested':'已请求停止','needs-review':'上次运行待确认','completed':'已完成','stopped':'已停止','failed':'执行失败','blocked':'发布方拒绝或授权无效','missed':'已错过，不补跑','expired':'许可已过期','conflict':'同任务正在运行或暂停，本次未启动','cancelled':'已取消','abandoned':'中断后不重放','saved-review-changed':'已保存任务或设置变化，旧批准失效','approved-pager-path-changed':'已审阅固定路径的发布方声明变化，已停止后续计划并保留已提交结果','next-link-not-granted':'本页下一页链接与批准路径不一致，已停止后续计划','unapproved-next':'后继页面已不在许可范围，已停止后续计划','publisher-grant-mismatch':'发布方许可变化，未读取目标','disallowed-by-publisher':'发布方拒绝读取','approval-expired':'批准时限已到','user-disabled':'已停用实际派发','app-window-closed':'工作台已关闭','owner-active-or-paused':'同一任务已有运行或暂停','restart-no-catch-up':'重新显示或启动后不补跑','outside-due-window':'错过本次槽','auto-export-saved':'本次结果文件已保存','auto-export-skipped':'0 条结果，按设置不导出','auto-export-failed':'采集数据已保存，但结果文件导出失败，后续计划已暂停','auto-export-unconfirmed':'采集数据已保存，但结果文件状态未确认，后续计划已暂停'}
function explain(e:unknown){const msg=String(e);if(msg.includes('scheduled-wait-before-navigation-invalid'))return '执行前等待须为 1 至 600 的整数秒；不启用请删除该属性。';if(msg.includes('scheduled-wait-after-navigation-invalid'))return '执行后等待须为 1 至 600 的整数秒；不启用请删除该属性。';if(msg.includes('scheduled-wait-not-supported'))return '实际定时中的执行前或执行后等待仅支持固定本机普通静态 HTML 的普通文字列表或已锁定固定分页，不能与链接、元数据、变量、重试、JSON 或其他提取扩展混用。';if(msg.includes('scheduled-pager-not-supported'))return '仅支持已保存、明确审阅的固定普通下一页路径（2–30页）；未锁定的翻页、整页字段或其他动作不能定时。';if(msg.includes('scheduled-settings-not-supported'))return '请先保存启用的间隔计划。';if(msg.includes('scheduled-json-static-engine-only'))return '固定本机公开 JSON 仅可使用 Scrapy 静态 HTTP，请切换后重新审阅。';if(msg.includes('scheduled-json-review-invalid'))return '仅支持同一发布方固定本机 .json 地址与明确公开字段路径，不支持查询、动态脚本或其他执行步骤。';if(msg.includes('scheduled-local-alert-invalid'))return '仅支持任务设置内的工作台本地预警，外部通知及重复事件不受支持。';if(msg.includes('scheduled-auto-export-invalid'))return '请在自动导出设置中保存支持的本地格式、有效文件名和重名时改名策略；不会覆盖或追加文件。';if(msg.includes('scheduled-interval'))return '间隔需短于批准有效期（一期最长24小时）。';if(msg.includes('scheduled-review-changed'))return '任务已经更改，必须重新审阅。';if(msg.includes('scheduled-workflow')||msg.includes('scheduled-source')||msg.includes('scheduled-list')||msg.includes('scheduled-fields'))return '当前任务不属于固定来源、单层本机普通文字列表或固定公开 JSON，不能开启实际定时。';return '本机计划未收到有效回执，请核对后重试。'}
function date(t:number){const d=new Date(t);return <time dateTime={d.toISOString()}>{d.toLocaleString('zh-CN',{hour12:false})}</time>}
export function OrdinarySchedulePanel({taskId,invokeHost,onResult,savedEnabled,savedMinutes,dirty}:{taskId:string;invokeHost:OrdinaryScheduleProps['invokeHost'];onResult?:OrdinaryScheduleProps['onResult'];savedEnabled:boolean;savedMinutes:number;dirty:boolean}){
 const [status,set]=useState<State|null>(null),[site,setSite]=useState(''),[engine,setEngine]=useState<Engine>('scrapy'),[hours,setHours]=useState(24)
 const [review,stage]=useState<{value:Review;expires:number;estimated:number}|null>(null),[agree,check]=useState(false),[msg,say]=useState(''),[busy,wait]=useState(false)
 const alive=useRef(true),seq=useRef(0),action=useRef(false),poll=useRef(false),statusSeq=useRef(0)
 const call=(op:string,payload:Record<string,unknown>)=>invokeHost('ordinary_schedule_action',{op,payload})
 async function refresh(force=false){if(poll.current&&!force)return;const id=++statusSeq.current;poll.current=true;try{const s=readStatus(await call('status',{owner:taskId}),taskId);if(!s)throw Error('invalid receipt');if(alive.current&&id===statusSeq.current)set(retainStatus(s))}catch{if(alive.current&&id===statusSeq.current)set(null)}finally{if(id===statusSeq.current)poll.current=false}}
 useEffect(()=>{alive.current=true;const stopPolling=pollWhileVisible(refresh,1200);return()=>{alive.current=false;seq.current++;statusSeq.current++;poll.current=false;stopPolling()}},[taskId,invokeHost])
 function reset(){seq.current++;stage(null);check(false);say('')}
 useEffect(()=>{reset()},[savedEnabled,savedMinutes,dirty])
 const siteValid=/^[A-Za-z0-9_-]{3,64}$/.exec(site)?.[0]===site,canReview=savedEnabled&&!dirty&&siteValid&&savedMinutes<hours*60&&savedMinutes>0&&savedMinutes<1440
 async function requestReview(){if(action.current||!canReview)return;reset();const n=++seq.current;action.current=true;wait(true)
  try{const value=reviewedSchedule(await call('review',{owner:taskId,siteId:site,engine}),taskId,site,engine);if(!value||value.minutes!==savedMinutes)throw Error('scheduled-review-changed');const now=Date.now();if(alive.current&&n===seq.current)stage({value,expires:now+hours*3600000,estimated:now+value.minutes*60000})}
  catch(e){if(alive.current&&n===seq.current)say(explain(e))}finally{action.current=false;if(alive.current)wait(false)}
 }
 async function arm(){if(action.current||!review||!agree||dirty)return;const snapshot=review;action.current=true;wait(true);say('')
  try{const q:unknown=await call('arm',{owner:taskId,siteId:site,engine,revision:snapshot.value.revision,expires:snapshot.expires,confirmed:true})
   if(!obj(q)||q.owner!==taskId||!integer(q.generation)||!timestamp(q.nextDue)||q.expires!==snapshot.expires||q.nextDue>=snapshot.expires)throw Error('arm receipt')
   if(alive.current){stage(null);check(false);say('已确认启用；以调度服务实际计划时刻为准。');await refresh(true)}
  }catch(e){if(alive.current)say(explain(e))}finally{action.current=false;if(alive.current)wait(false)}
 }
 async function disable(){if(action.current)return;action.current=true;wait(true);say('')
  try{const r=await call('disable',{owner:taskId,confirmed:true});if(!obj(r)||r.disabled!==true)throw Error('disable receipt');if(alive.current){stage(null);check(false);say('已停用后续计划。已派发的运行可单独停止。');await refresh(true)}}catch(e){if(alive.current)say(explain(e))}finally{action.current=false;if(alive.current)wait(false)}
 }
 async function stop(run:string){if(action.current||!runId(run))return;action.current=true;wait(true);say('')
  try{const v=await call('stop',{owner:taskId,runId:run,confirmed:true});if(!obj(v)||!obj(v.run)||v.run.id!==run)throw Error('stop receipt');if(alive.current){say(v.stopped===true&&v.run.state==='stopped'?'已停止这个定时运行。':v.notLaunched===true?'此运行未启动。':'尚未确认停止，请查看实际运行状态。');await refresh(true)}}
  catch(e){if(alive.current)say(explain(e))}finally{action.current=false;if(alive.current)wait(false)}
 }
 const active=status?.events.find(e=>e.runId&&['dispatched','stop-requested','needs-review'].includes(e.state)),plan=status?.plan,last=status?.events[0]
 return <section className="fw2-cand fw2-ordinary-schedule-panel" aria-label="普通本机实际定时">
 <strong>实际定时执行</strong><p>仅本机工作台打开且未关闭到托盘时运行；错过不补跑。重新打开需在仍有效的明确批准范围内。</p>
 <p role="status">{!status?'计划状态未确认':plan?.enabled?(status.open&&status.ready?'已启用':'已启用，服务暂未派发'):'未启用实际定时'}{plan?.enabled&&<> · 下次 {date(plan.nextDue)} · 批准至 {date(plan.expires)}</>}</p>
 {plan?.reason&&<small>{display[plan.reason]??'计划已暂停，需要核对。'}</small>}
 {status?.problem&&<p role="alert">本机调度服务不可用，未自动启动任务。</p>}
 {last&&<div><span>最近计划：{date(last.slot)} · {display[last.state]}</span>{last.reason&&display[last.reason]&&<small> · {display[last.reason]}</small>}{last.runId&&onResult&&['completed','stopped','blocked','failed'].includes(last.state)&&<button type="button" onClick={()=>onResult(last.runId)}>查看本次结果</button>}</div>}
 {active&&<button type="button" disabled={busy} onClick={()=>void stop(active.runId)}>停止本次定时运行</button>}
 {plan?.enabled?<button type="button" disabled={busy} onClick={()=>void disable()}>停用实际定时</button>:<>
 {!savedEnabled||dirty?<small>先保存已启用的间隔配置，再单独批准实际定时。</small>:<>
 <label>发布方编号<input aria-label="定时发布方编号" value={site} disabled={busy} onChange={e=>{setSite(e.target.value);reset()}}/></label>
 <label>实际执行引擎<select aria-label="定时执行引擎" value={engine} disabled={busy} onChange={e=>{setEngine(e.target.value as Engine);reset()}}><option value="scrapy">Scrapy 静态 HTTP</option><option value="playwright">标准 Playwright</option></select></label>
 <label>批准有效期<select aria-label="定时批准有效期" value={hours} disabled={busy} onChange={e=>{setHours(Number(e.target.value));reset()}}>{[1,4,12,24].map(n=><option key={n} value={n}>{n} 小时</option>)}</select></label>
 {savedMinutes>=hours*60&&<small>实际定时间隔必须短于批准有效期（最长 24 小时）。</small>}
 <button type="button" disabled={busy||!canReview||!status?.open} onClick={()=>void requestReview()}>审阅实际定时计划</button>
 {review&&<div className="fw2-ordinary-schedule-review" aria-label="待批准的实际定时"><p>{review.value.spec.name} · 每 {review.value.minutes} 分钟 · {review.value.spec.engine}</p><p>确认后约 {date(review.estimated)} 首次运行；批准至 {date(review.expires)}</p><small>已固定发布方：{review.value.spec.siteId}</small>{review.value.spec.pagination&&<small>仅按已锁定的普通下一页定位 {review.value.spec.pagination.next}，最多 {review.value.spec.pagination.maxPages} 页。源或许可变化时停止，不跟随新路径。</small>}{review.value.spec.waitBeforeSec!==undefined&&<small>执行前等待 {review.value.spec.waitBeforeSec} 秒：每个固定种子网页请求前等待；若为锁定固定分页，仅首入口等待一次，后续已批准普通翻页不重复等待；等待结束后先重新核验当前发布方 manifest、robots 与原已审阅声明，任一变化即停止，不请求目标页、不提交本页；等待期间可暂停或停止，尚未提交的页面不会入库；仅本次审阅并确认后按此值生效。</small>}{review.value.spec.waitAfterSec!==undefined&&<small>执行后等待 {review.value.spec.waitAfterSec} 秒：每个固定种子网页解析成功后、提交本页前等待；若为锁定固定分页，仅首入口等待一次，后续已批准普通翻页不重复等待；等待期间可暂停或停止，尚未提交的页面不会入库；仅本次审阅并确认后按此值生效。</small>}<ul aria-label="实际定时批准的全部路径">{(review.value.spec.pagination?.approvedPaths??review.value.spec.paths).map(p=><li key={p}>{review.value.spec.origin+p}</li>)}</ul>
 {review.value.spec.html&&<div aria-label="本次普通文字字段"><strong>{review.value.spec.html.fields.some(f=>f.extract)?'固定普通字段':'固定普通文字字段'} · {review.value.spec.html.list}</strong><ul>{review.value.spec.html.fields.map(f=><li key={f.name}>{f.name} · {f.extract==='href'?'公开链接路径 · '+f.selector+'（仅文本，不访问目标）':f.extract==='page-url'?'已批准当前页网址':f.extract==='page-title'?'发布方明确公开标题':f.extract==='run-time'?'本次实际启动UTC时间':f.extract==='fixed'?'固定字面值 '+JSON.stringify(f.literal).replaceAll(' ','\\u0020')+'（空格以\\u0020显示）':(f.scope==='page'?'整页':'行内')+' · '+f.selector}{f.cleaners.length>0&&<small> · {f.cleaners.map(cleanerDisplay).join('；')}</small>}{f.missing!==undefined&&<small> · 缺项：{f.missing}</small>}</li>)}</ul><small>整页字段需发布方对每个固定地址声明许可；所有字段按已保存版本执行。{review.value.spec.html.fields.some(f=>f.extract)?'新增普通字段仅限已审阅的这一固定来源。':''}</small></div>}
 {review.value.spec.json&&<div aria-label="本次公开 JSON 字段"><strong>固定公开 JSON · Scrapy 静态 HTTP</strong><p>数组位置：{review.value.spec.json.items||'顶层数组'}</p><ul>{review.value.spec.json.fields.map(f=><li key={f.name}>{f.name} · {f.selector}</li>)}</ul><small>以发布方对这些地址和字段的实际声明为准；不允许查询、动态表达式或跟随其中的链接。</small></div>}
 {review.value.spec.autoExport?<div aria-label="本次自动导出批准"><strong>采集成功后自动导出 {review.value.spec.autoExport.format}</strong><p>文件名：运行编号_{review.value.spec.autoExport.template}（每次独立新文件）</p><small>工作台本机结果目录；不会覆盖或追加已有文件。{review.value.spec.autoExport.empty?'0 条也生成文件。':'0 条不生成文件。'}导出失败会保留采集数据并暂停后续实际定时。</small></div>:<small>本计划不会自动导出文件。</small>}
 {review.value.spec.alerts?.length?<div aria-label="本次本地预警批准"><strong>工作台本地预警</strong><ul>{review.value.spec.alerts.map(a=><li key={a}>{({run_failed:'任务执行失败',run_blocked:'发布方要求停止',run_empty:'完成但零条结果'})[a]}</li>)}</ul><small>仅在监控大屏的普通任务预警记录查看，不发送外部通知或系统横幅。</small></div>:<small>本计划不产生本地预警通知。</small>}
 <label><input type="checkbox" aria-label="确认授权这些固定本机来源" checked={agree} disabled={busy} onChange={e=>check(e.target.checked)}/>我确认有权在批准期限内定时读取这些固定本机来源{review.value.spec.autoExport?'，并按已审阅配置自动保存本次结果文件':''}{review.value.spec.alerts?.length?'，仅按已审阅事件记录本地预警':''}。</label>
 <button type="button" disabled={busy||!agree||dirty} onClick={()=>void arm()}>确认启用实际定时</button><button type="button" disabled={busy} onClick={reset}>取消审阅</button></div>}
 </>}
 </>}
 <output aria-live="polite">{msg}</output></section>
}
