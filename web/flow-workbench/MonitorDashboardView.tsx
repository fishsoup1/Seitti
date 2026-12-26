import { memo, useEffect, useState, type ReactNode } from 'react'
import { ChevronLeft, RefreshCw, Server } from 'lucide-react'
import { Icon } from '../Icon'
import type { FlowTaskLibrary } from './task-library'
import type { TaskLiveRunInfo } from './TaskLibraryView'
import { OrdinaryTaskMonitor } from './OrdinaryTaskMonitor'
import './monitor-telemetry.css'

export type MonitorDashboardViewProps = {
  library?: FlowTaskLibrary
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  liveRun?: TaskLiveRunInfo
  onStopActiveRun?: () => void
  onOpenRunner?: () => void
  onOpenResult?: (id:string)=>void
  onBack?: () => void
}

type Range = '1h' | '24h' | '7d'
type HostSample = { at: number; idle?: bigint; total?: bigint; cpu: number | null; used: number | null; totalMb: number | null }
type Day = { day: string; captured: number; failed: number }
const SAMPLE_MS=5000
const MAX_SAMPLES=17280 // At most one day of in-memory samples, never invented or persisted.
const RANGES: Record<Range,number>={'1h':3600000,'24h':86400000,'7d':604800000}
const RANGE_LABEL: Record<Range,string>={'1h':'近 1 小时','24h':'近 24 小时','7d':'近 7 天'}
const format=(n:number)=>new Intl.NumberFormat('zh-CN',{maximumFractionDigits:1}).format(n)
const gb=(mb:number)=>format(mb/1024)
const clock=(at:number,seconds=false)=>new Date(at).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',...(seconds?{second:'2-digit'} as const:{}),hour12:false})
const object=(v:unknown):Record<string,unknown>|null=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:null
const finite=(v:unknown):number|null=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null
function parseSample(value:unknown, previous?:HostSample):HostSample|null {
  const obj=object(value); if (!obj || obj.ok!==true) return null
  const at=finite(obj.sampledAtMs); if(at===null||at===0||at>8.64e15) return null
  const c=object(obj.cpu), m=object(obj.memory)
  let idle:bigint|undefined,total:bigint|undefined
  try { if(typeof c?.idleTicks==='string'&&typeof c.totalTicks==='string'){idle=BigInt(c.idleTicks);total=BigInt(c.totalTicks);if(idle<0n||total<idle){idle=undefined;total=undefined}} }catch{idle=undefined;total=undefined}
  let cpu:number|null=null
  if(idle!==undefined&&total!==undefined&&previous?.idle!==undefined&&previous.total!==undefined&&at>previous.at){
    const di=idle-previous.idle,dt=total-previous.total
    if(dt>0n&&di>=0n&&di<=dt)cpu=Number((dt-di)*1000n/dt)/10
  }
  const totalMb=finite(m?.totalMb),available=finite(m?.availableMb)
  const used=totalMb!==null&&totalMb>0&&available!==null&&available<=totalMb?totalMb-available:null
  return {at,idle,total,cpu,used,totalMb:used!==null?totalMb:null}
}
function parseHistory(value:unknown):Day[]|null {
  const obj=object(value);if(obj?.ok!==true||!Array.isArray(obj.series))return null
  const rows:Day[]=[]
  for(const item of obj.series){const row=object(item), captured=finite(row?.rowsCaptured),failed=finite(row?.runsFailed)
    if(typeof row?.day==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(row.day)&&captured!==null&&failed!==null)rows.push({day:row.day,captured,failed})
    else return null}
  return rows.sort((a,b)=>a.day.localeCompare(b.day))
}
function emptyDays(days:number,observed:Day[]):Day[]{
  const map=new Map(observed.map(d=>[d.day,d]))
  const base=new Date();const today=Date.UTC(base.getUTCFullYear(),base.getUTCMonth(),base.getUTCDate())
  return Array.from({length:days},(_,i)=>{const day=new Date(today-(days-i-1)*86400000).toISOString().slice(0,10);return map.get(day)??{day,captured:0,failed:0}})
}
function Card({title,description,value,unit,children,left,right}:{title:string;description:string;value:string;unit?:string;children:ReactNode;left?:ReactNode;right?:ReactNode}){
  return <section className="fw2-tm-card" aria-label={title}>
    <header className="fw2-tm-card-head"><div><h3>{title}</h3><p>{description}</p></div><div className="fw2-tm-value"><strong>{value}</strong>{unit&&<span>{unit}</span>}</div></header>
    <div className="fw2-tm-plot">{children}</div>
    <footer className="fw2-tm-foot"><span>{left}</span><span>{right}</span></footer>
  </section>
}
function Empty({children}:{children:ReactNode}){return <div className="fw2-tm-empty">{children}</div>}
const CW=620,CH=145,L=45,R=12,T=10,B=27,PW=CW-L-R,PH=CH-T-B
function sparse<T>(values:T[]):T[]{if(values.length<=250)return values;const idx=new Set(Array.from({length:250},(_,i)=>Math.round(i*(values.length-1)/249)));return values.filter((_,i)=>idx.has(i))}
function LineChart({points,maximum,unit,tone,label}:{points:{at:number;value:number|null}[];maximum:number;unit:string;tone:'blue'|'green';label:string}){
  if(!points.some(p=>p.value!==null))return <Empty>等待有效采样</Empty>
  const ps=sparse(points),first=ps[0]!.at,last=ps[ps.length-1]!.at
  const x=(at:number)=>L+(last>first?(at-first)/(last-first)*PW:PW/2)
  const y=(v:number)=>T+PH-Math.min(Math.max(v,0),maximum)/maximum*PH
  const chunks:typeof ps[]=[];let curr:typeof ps=[]
  for(const p of ps){if(p.value===null){if(curr.length)chunks.push(curr);curr=[]}else{if(curr.length&&p.at-curr[curr.length-1]!.at>Math.max(15000,(last-first)/220)){chunks.push(curr);curr=[]}curr.push(p)}}if(curr.length)chunks.push(curr)
  const ticks=Array.from({length:5},(_,i)=>maximum*i/4)
  const seconds=last-first<120000; const unique=new Map<string,number>(); for(const t of [first,first+(last-first)/2,last])unique.set(clock(t,seconds),t); const times=[...unique.values()]
  return <svg className={'fw2-tm-chart fw2-tm-tone-'+tone} viewBox={'0 0 '+CW+' '+CH} role="img" aria-label={label} preserveAspectRatio="none">
    {ticks.map(t=><g key={t}><line className="fw2-tm-gridline" x1={L} x2={CW-R} y1={y(t)} y2={y(t)}/><text className="fw2-tm-axis" x={L-7} y={y(t)+4} textAnchor="end">{format(t)}{unit}</text></g>)}
    {chunks.map((c,i)=>{const coords=c.map(p=>x(p.at)+','+y(p.value!)).join(' ');return <g key={i}>
      {c.length>1?<><polygon className="fw2-tm-area" points={x(c[0]!.at)+','+(T+PH)+' '+coords+' '+x(c[c.length-1]!.at)+','+(T+PH)}/><polyline className="fw2-tm-line" points={coords}/></>:<circle className="fw2-tm-dot-point" cx={x(c[0]!.at)} cy={y(c[0]!.value!)} r="3"/>}
      {c.map(p=><circle key={p.at} className="fw2-tm-hit" cx={x(p.at)} cy={y(p.value!)} r="5"><title>{clock(p.at)+' · '+format(p.value!)+unit}</title></circle>)}</g>})}
    {times.map(t=><text key={t} className="fw2-tm-axis" x={x(t)} y={CH-8} textAnchor={t===first?'start':t===last?'end':'middle'}>{clock(t,seconds)}</text>)}
  </svg>
}
function HistoryChart({data}:{data:Day[]}){
  const max=Math.max(1,...data.map(d=>d.captured)),step=PW/Math.max(data.length,1),nice=Math.max(1,Math.ceil(max/5)*5)
  return <svg className="fw2-tm-chart fw2-tm-tone-blue" viewBox={'0 0 '+CW+' '+CH} role="img" aria-label="近7天每日采集数据量" preserveAspectRatio="none">
    {[0,nice/2,nice].map(v=>{const y=T+PH-v/nice*PH;return <g key={v}><line className="fw2-tm-gridline" x1={L} x2={CW-R} y1={y} y2={y}/><text className="fw2-tm-axis" x={L-7} y={y+4} textAnchor="end">{format(v)}</text></g>})}
    {data.map((d,i)=>{const x=L+(i+.5)*step,h=d.captured/nice*PH,bw=Math.min(38,step*.55);return <g key={d.day}>{h>0&&<rect className="fw2-tm-histbar" x={x-bw/2} y={T+PH-h} width={bw} height={h} rx="3"><title>{d.day+' · '+format(d.captured)+' 条'}</title></rect>}<text className="fw2-tm-axis" x={x} y={CH-8} textAnchor="middle">{d.day.slice(5)}</text></g>})}
    {data.every(d=>!d.captured)&&<text className="fw2-tm-axis" x={L+PW/2} y={T+PH/2} textAnchor="middle">暂无采集记录</text>}
  </svg>
}

type DemoSignal = {leased:number; pending:number; requested:number; recommended:number|null; p50Ms:number|null;p95Ms:number|null;waitSamples:number;rawRows:number;keptRows:number;failures:number;breakdown:{label:string;count:number}[];runStatus:string}
function parseDemo(value:unknown):{state:'disabled'|'no_run'|'observed';signal?:DemoSignal}|null {
  const obj=object(value)
  if(obj?.ok!==true||obj.scope!=='local_parallel_demo')return null
  if(obj.state==='disabled'||obj.state==='no_run')return {state:obj.state}
  if(obj.state!=='observed'||typeof obj.runStatus!=='string')return null
  const required=['leased','pending','requested','waitSamples','rawRows','keptRows','failures'] as const
  if(required.some(k=>finite(obj[k])===null)||!Array.isArray(obj.breakdown))return null
  const breakdown:{label:string;count:number}[]=[]
  for(const item of obj.breakdown){const row=object(item);const count=finite(row?.count);if(typeof row?.label!=='string'||count===null)return null;breakdown.push({label:row.label,count})}
  if((obj.keptRows as number)>(obj.rawRows as number))return null
  return {state:'observed',signal:{leased:obj.leased as number,pending:obj.pending as number,requested:obj.requested as number,
    recommended:finite(obj.recommended),p50Ms:finite(obj.p50Ms),p95Ms:finite(obj.p95Ms),waitSamples:obj.waitSamples as number,
    rawRows:obj.rawRows as number,keptRows:obj.keptRows as number,failures:obj.failures as number,breakdown,runStatus:obj.runStatus}}
}
function MetricBars({items,label}:{items:{name:string;value:number;unit:string}[];label:string}){
  if(!items.length)return <Empty>暂无可用记录</Empty>
  const max=Math.max(1,...items.map(i=>i.value)),height=CH/Math.max(3,items.length+1)
  return <svg className="fw2-tm-chart fw2-tm-tone-blue" viewBox={'0 0 '+CW+' '+CH} role="img" aria-label={label} preserveAspectRatio="none">
    {items.map((i,index)=>{const y=height*(index+.5);return <g key={i.name}><text className="fw2-tm-axis" x={2} y={y+13}>{i.name}</text><rect className="fw2-tm-gridline" x={105} y={y} width={PW-104} height={18} rx={4}/><rect className="fw2-tm-histbar" x={105} y={y} width={(PW-104)*i.value/max} height={18} rx={4}/><text className="fw2-tm-axis" x={CW-4} y={y+13} textAnchor="end">{format(i.value)+i.unit}</text></g>})}
  </svg>
}

function withCpuDelta(sample:HostSample, previous?:HostSample):HostSample {
  if(sample.idle===undefined||sample.total===undefined||previous?.idle===undefined||previous.total===undefined||sample.at<=previous.at)return sample
  const di=sample.idle-previous.idle,dt=sample.total-previous.total
  if(dt<=0n||di<0n||di>dt)return sample
  return {...sample,cpu:Number((dt-di)*1000n/dt)/10}
}
export const MonitorDashboardView = memo(function MonitorDashboardView({invokeHost,onBack,onOpenResult}:MonitorDashboardViewProps){
  const [range,setRange]=useState<Range>('1h')
  const [samples,setSamples]=useState<HostSample[]>([])
  const [history,setHistory]=useState<Day[]|null>(null)
  const [hostStatus,setHostStatus]=useState<'loading'|'ok'|'unavailable'>('loading')
  const [historyStatus,setHistoryStatus]=useState<'loading'|'ok'|'unavailable'>('loading')
  const [refresh,setRefresh]=useState(0)
  const [demo,setDemo]=useState<DemoSignal|null>(null)
  const [demoStatus,setDemoStatus]=useState<'loading'|'disabled'|'no_run'|'observed'|'unavailable'>('loading')
  useEffect(()=>{
    let alive=true,timer:number|undefined
    if(!invokeHost){setHostStatus('unavailable');return}
    const schedule=(ms=SAMPLE_MS)=>{if(alive&&timer===undefined)timer=window.setTimeout(()=>{timer=undefined;void poll()},ms)}
    const poll=async()=>{
      if(typeof document!=='undefined'&&document.visibilityState==='hidden'){schedule();return}
      try{const raw=await invokeHost('flow_v2_scheduler',{action:'monitor_host_sample',payload:{}})
        if(!alive)return
        const parsed=parseSample(raw);if(!parsed||(parsed.idle===undefined&&parsed.used===null)){setHostStatus('unavailable')}else{
          setHostStatus('ok');setSamples(prev=>{const last=prev.at(-1);if(last&&parsed.at<=last.at)return prev; return [...prev.slice(-(MAX_SAMPLES-1)),withCpuDelta(parsed,last)]})
        }
      }catch{if(alive)setHostStatus('unavailable')}
      schedule()
    }
    const onVis=()=>{if(document.visibilityState!=='hidden'){if(timer!==undefined){window.clearTimeout(timer);timer=undefined}void poll()}}
    const hasVisEvents=typeof document!=='undefined'&&typeof document.addEventListener==='function'
    if(hasVisEvents)document.addEventListener('visibilitychange',onVis)
    void poll();return()=>{alive=false;if(timer!==undefined)window.clearTimeout(timer);if(hasVisEvents)document.removeEventListener('visibilitychange',onVis)}
  },[invokeHost,refresh])
  useEffect(()=>{
    let alive=true,timer:number|undefined
    if(!invokeHost){setHistoryStatus('unavailable');return}
    const schedule=()=>{if(alive&&timer===undefined)timer=window.setTimeout(()=>{timer=undefined;void poll()},30000)}
    const poll=async()=>{
      if(typeof document!=='undefined'&&document.visibilityState==='hidden'){schedule();return}
      try{const raw=await invokeHost('flow_v2_scheduler',{action:'monitor_history',payload:{days:7}})
        if(!alive)return
        const parsed=parseHistory(raw);if(parsed){setHistory(parsed);setHistoryStatus('ok')}else setHistoryStatus('unavailable')
      }catch{if(alive)setHistoryStatus('unavailable')}
      schedule()
    }
    const onVis=()=>{if(document.visibilityState!=='hidden'){if(timer!==undefined){window.clearTimeout(timer);timer=undefined}void poll()}}
    const hasVisEvents=typeof document!=='undefined'&&typeof document.addEventListener==='function'
    if(hasVisEvents)document.addEventListener('visibilitychange',onVis)
    void poll();return()=>{alive=false;if(timer!==undefined)window.clearTimeout(timer);if(hasVisEvents)document.removeEventListener('visibilitychange',onVis)}
  },[invokeHost,refresh])
  useEffect(()=>{
    let alive=true,timer:number|undefined
    if(!invokeHost){setDemoStatus('unavailable');return}
    const schedule=()=>{if(alive&&timer===undefined)timer=window.setTimeout(()=>{timer=undefined;void poll()},SAMPLE_MS)}
    const poll=async()=>{
      if(typeof document!=='undefined'&&document.visibilityState==='hidden'){schedule();return}
      try {const raw=await invokeHost('flow_v2_scheduler',{action:'monitor_parallel_sample',payload:{}})
        if(!alive)return;const parsed=parseDemo(raw)
        if(parsed){setDemo(parsed.signal??null);setDemoStatus(parsed.state)}else{setDemo(null);setDemoStatus('unavailable')}
      }catch{if(alive){setDemo(null);setDemoStatus('unavailable')}}
      schedule()
    }
    const onVis=()=>{if(document.visibilityState!=='hidden'){if(timer!==undefined){window.clearTimeout(timer);timer=undefined}void poll()}}
    const hasVisEvents=typeof document!=='undefined'&&typeof document.addEventListener==='function'
    if(hasVisEvents)document.addEventListener('visibilitychange',onVis)
    void poll();return()=>{alive=false;if(timer!==undefined)window.clearTimeout(timer);if(hasVisEvents)document.removeEventListener('visibilitychange',onVis)}
  },[invokeHost,refresh])
  const demoEmpty=demoStatus==='disabled'?'本地并行试验未开启':demoStatus==='no_run'?'本地并行试验暂无运行':demoStatus==='loading'?'正在读取试验遥测':'试验遥测不可用'
  const demoScope='仅本地并行试验 · 最新运行账本'
  const recent=samples.filter(s=>s.at>=Date.now()-RANGES[range]),last=recent.at(-1)
  const cpus=recent.flatMap(p=>p.cpu===null?[]:[p.cpu])
  const cpAvg=cpus.length?format(cpus.reduce((a,v)=>a+v,0)/cpus.length)+'%':'—'
  const cpPeak=cpus.length?format(Math.max(...cpus))+'%':'—'
  const mems=recent.flatMap(p=>p.used===null?[]:[p.used])
  const validMem=last?.used!==null&&last?.used!==undefined&&last.totalMb!==null
  const captured=history?.reduce((n,d)=>n+d.captured,0)
  const failed=history?.reduce((n,d)=>n+d.failed,0)
  const status=hostStatus==='ok'?'本地采样':hostStatus==='loading'?'正在采样':'采样不可用'
  const historical=historyStatus==='unavailable'?(history?'上次读取结果':'记录不可用'):'近 7 天 · UTC 日'
  return <div className="fw2-subview fw2-mon fw2-md fw2-tm" aria-label="监控大屏"><div className="fw2-tm-shell">
    <header className="fw2-tm-head"><div><h2>监控大屏</h2><p>本机资源、执行调度与数据采集诊断</p></div><div className="fw2-tm-controls">
      <div className="fw2-md-range" role="group" aria-label="资源统计时间范围">{(Object.keys(RANGES) as Range[]).map(r=><button key={r} type="button" aria-pressed={range===r} onClick={()=>setRange(r)}>{RANGE_LABEL[r]}</button>)}</div>
      <button type="button" className="fw2-mon-btn" onClick={()=>setRefresh(r=>r+1)}><Icon icon={RefreshCw} size={15}/>刷新</button>
      {onBack&&<button type="button" className="fw2-mon-btn" onClick={onBack}><Icon icon={ChevronLeft} size={15}/>返回</button>}
    </div></header>
    <section className="fw2-tm-context" aria-label="本机运行环境"><div className="fw2-tm-context-main"><Icon icon={Server} size={22}/><div><strong>本机运行环境</strong><span>资源与采集引擎</span></div><span className="fw2-tm-status" data-status={hostStatus}>{status}</span></div>
      <dl><div><dt>采样间隔</dt><dd>5 秒</dd></div><div><dt>实际样本</dt><dd>{recent.length?clock(recent[0]!.at,true)+'–'+clock(recent[recent.length-1]!.at,true):'—'}</dd></div><div><dt>数据来源</dt><dd>本地遥测</dd></div></dl></section>
    <div className="fw2-tm-grid">
      <Card title="CPU 使用率" description="全系统 CPU 使用率 · 当前窗口采样" value={last?.cpu!==null&&last?.cpu!==undefined?format(last.cpu):'—'} unit="%" left={'平均 '+cpAvg} right={'峰值 '+cpPeak}>
        <LineChart points={recent.map(p=>({at:p.at,value:p.cpu}))} maximum={100} unit="%" tone="blue" label="CPU使用率历史样本"/>
      </Card>
      <Card title="内存占用" description="已用物理内存 · 当前窗口采样" value={validMem?gb(last!.used!):'—'} unit={validMem?'/ '+gb(last!.totalMb!)+' GB':'GB'} left={'当前可用 '+(validMem?gb(last!.totalMb!-last!.used!)+' GB':'—')} right={'峰值 '+(mems.length?gb(Math.max(...mems))+' GB':'—')}>
        <LineChart points={recent.map(p=>({at:p.at,value:p.used===null?null:p.used/1024}))} maximum={last?.totalMb?Math.max(1,last.totalMb/1024):1} unit="G" tone="green" label="物理内存占用历史样本"/>
      </Card>
      <Card title="并行执行容量" description={demoScope} value={demo?format(demo.leased):'—'} unit="路 · 已领取" left={demo?'待领取 '+demo.pending:'普通任务见下方独立统计'} right={demo?'内存建议 '+(demo.recommended??'—')+' 路 · 仅试验':'仅试验，不计普通任务'}>
        {demo?<MetricBars label="试验账本并行槽位" items={[{name:'已领取',value:demo.leased,unit:' 路'},{name:'申请',value:demo.requested,unit:' 路'},...(demo.recommended===null?[]:[{name:'内存建议',value:demo.recommended,unit:' 路'}]) ]}/>:<Empty>{demoEmpty}</Empty>}
      </Card>
      <Card title="队列等待时长" description="本地并行试验 · 创建至首次领取" value={demo?.p95Ms!=null?format(demo.p95Ms/1000):'—'} unit="秒 · P95" left={'P50 '+(demo?.p50Ms!=null?format(demo.p50Ms/1000)+' 秒':'—')} right={demo?'首次领取样本 '+demo.waitSamples:'仅试验，不计普通任务'}>
        {demo&&demo.p50Ms!==null&&demo.p95Ms!==null?<MetricBars label="首领等待时长分位数" items={[{name:'P50',value:demo.p50Ms/1000,unit:' 秒'},{name:'P95',value:demo.p95Ms/1000,unit:' 秒'}]}/>:<Empty>{demo?'尚无首次领取记录':demoEmpty}</Empty>}
      </Card>
      <Card title="采集数据量" description="按日汇总的原运行库采集条数" value={captured===undefined?'—':format(captured)} unit="条" left={historical} right={demo?'试验去重后 '+format(demo.keptRows)+'/'+format(demo.rawRows)+' 条':'仅历史指标，与普通任务分列'}>
        {history?<HistoryChart data={emptyDays(7,history)}/>:<Empty>{historyStatus==='loading'?'正在读取历史记录':'暂无历史指标'}</Empty>}
      </Card>
      <Card title="异常原因分布" description="按错误类型聚合 · 诊断事件" value={failed===undefined?'—':format(failed)} unit="次 · 已记录失败" left={historical} right={demo?'试验失败 '+demo.failures+' 次，另计':'仅历史指标，与普通任务分列'}>
        {failed===undefined?<Empty>暂无异常诊断记录</Empty>:failed===0?<Empty>所选历史周期未记录失败</Empty>:<div className="fw2-tm-breakdown"><span>原因未分类</span><div className="fw2-tm-track"><span className="fw2-tm-fullbar"/></div><b>{format(failed)} 次</b><span>100%</span></div>}
        {demo&&demo.breakdown.length>0&&<div className="fw2-tm-demo-detail">试验分类：{demo.breakdown.map(e=>e.label+' '+e.count).join(' · ')}</div>}
      </Card>
    </div>
    <OrdinaryTaskMonitor invokeHost={invokeHost} refresh={refresh} onOpenResult={onOpenResult}/>
    <p className="fw2-tm-note">资源曲线仅展示当前监控窗口采集到的真实样本，最多保留 24 小时；历史采集统计使用最近 7 天实际记录。并行槽位、等待和分类仅来自受控本地试验最新运行，不代表普通任务；普通任务统计独立成区，来自本机普通任务库，与试验及历史指标不混算。</p>
  </div></div>
})
