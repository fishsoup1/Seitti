import {useEffect, useRef, useState} from "react";
import type {ReactNode} from "react";
import {invoke} from "@tauri-apps/api/core";
import {Laptop, Link2, Monitor, Moon} from "lucide-react";
import {Icon} from "./Icon";
import "./system-tools.css";

type Display = {
  id:string; name:string; link:string; percent:number|null; token:string|null; note:string|null;
};
type Timer = {supply:"ac"|"battery"; seconds:number; token:string};
type Brightness = {token:string; percent:number};
type IdleTimeout = {token:string; supply:Timer["supply"]; minutes:number};
type Change = Brightness & {id:string; source:string|null};
type Adjustable = Display & {token:string; percent:number};
const adjustable=(d:Display):d is Adjustable=>!!d.token&&d.percent!==null;
const message=(e:unknown)=>e instanceof Error?e.message:String(e);

function useIdle(){
  const [rows,setRows]=useState<Timer[]>([]);
  const [busy,setBusy]=useState(true);
  const [status,notify]=useState({error:false,text:""});
  const active=useRef(false);
  async function run(change:IdleTimeout|null=null){
    if(active.current)return;
    active.current=true;
    setBusy(true);
    notify({error:false,text:change?"正在应用…":""});
    try{
      setRows(await invoke<Timer[]>("system_idle",{change}));
      notify({error:false,text:""});
    }catch(e){
      // A write can have taken effect even if readback failed. Never replay it.
      setRows(change ? await invoke<Timer[]>("system_idle",{change:null}).catch(()=>[]) : []);
      notify({error:true,text:message(e)});
    }finally{
      active.current=false;
      setBusy(false);
    }
  }
  async function applyPreset(minutes:number){
    if(active.current)return false;
    active.current=true;
    setBusy(true);
    notify({error:false,text:"正在应用…"});
    try{
      // One-click preset: read once, then walk each supply in order so the
      // next edit uses the fresh plan revision returned by the previous one.
      let current=await invoke<Timer[]>("system_idle",{change:null});
      setRows(current);
      for(const row of [...current]){
        const live=current.find(v=>v.supply===row.supply);
        if(!live||live.seconds===minutes*60)continue;
        current=await invoke<Timer[]>("system_idle",{change:{token:live.token,supply:live.supply,minutes}});
        setRows(current);
      }
      notify({error:false,text:""});
      return true;
    }catch(e){
      // A write can have taken effect even if readback failed. Never replay it.
      setRows(await invoke<Timer[]>("system_idle",{change:null}).catch(()=>[]));
      notify({error:true,text:message(e)});
      return false;
    }finally{
      active.current=false;
      setBusy(false);
    }
  }
  useEffect(()=>{void run()},[]);
  return {rows,busy,status,run,applyPreset};
}

// A page can be reopened before an already-issued device operation finishes.
// Do not race that IPC with a second read, even across React mounts.
let displayLane:Promise<unknown>=Promise.resolve();
function displayCall(change:Brightness|null){
  const result=displayLane.then(()=>invoke<Display[]>("system_displays",{change}));
  displayLane=result.catch(()=>undefined);
  return result;
}

function useDisplays(){
  const [view,setView]=useState({rows:[] as Display[],busy:true,reading:true,status:{error:false,text:""}});
  const state=useRef({
    alive:false,reading:false,rows:[] as Display[], inflight:null as Change|null,
    pending:new Map<string,Change>(),settled:new Map<string,string>(),
    lastStart:-Infinity,timer:undefined as number|undefined
  }).current;

  function publish(error=""){
    if(!state.alive)return;
    const rows=state.rows.map(row=>{
      const draft=state.pending.get(row.id)??(state.inflight?.id===row.id?state.inflight:null);
      return draft?{...row,percent:draft.percent}:row;
    });
    const failed=Array.from(state.settled.values()).filter(Boolean);
    const text=error||(failed.length&&state.settled.size>1?
      (state.settled.size-failed.length)+" 台已应用，"+failed.length+" 台未能确认。请刷新核对。":failed[0]||"");
    const busy=state.reading||!!state.inflight||state.pending.size>0;
    setView({rows,busy,reading:state.reading,status:{error:!!text,text}});
  }

  async function refresh(){
    if(!state.alive||state.inflight||state.pending.size||state.reading)return;
    state.reading=true;
    state.settled.clear();
    publish();
    let failure="";
    try{state.rows=await displayCall(null)}
    catch(e){state.rows=[];failure=message(e)}
    state.reading=false;
    publish(failure);
  }

  // One outstanding hardware request. Replace only a target's unsent value,
  // keep other screens in FIFO order, and rate-limit fast drivers without
  // waiting for the drag to finish. Pointer/key release flushes the tail.
  async function drain(flush=false){
    if(!state.alive||state.reading||state.inflight)return;
    const next=state.pending.values().next().value;
    if(!next||flush){
      window.clearTimeout(state.timer);
      state.timer=undefined;
    }
    if(!next||state.timer!==undefined)return;
    const delay=85-(performance.now()-state.lastStart);
    if(!flush&&delay>0){
      state.timer=window.setTimeout(()=>{state.timer=undefined;void drain()},delay);
      return;
    }
    const {id,token,percent}=next;
    state.pending.delete(id);
    state.inflight=next;
    state.lastStart=performance.now();
    let failure="";
    try{
      state.rows=await displayCall({token,percent});
      if(!state.rows.some(d=>d.id===id&&adjustable(d)))failure="显示器已断开，请刷新核对。";
    }catch(e){
      if(!state.alive)return;
      failure=message(e);
      state.rows=await displayCall(null).catch(()=>[]);
    }
    if(!state.alive)return;
    state.inflight=null;
    state.settled.set(id,failure);
    // Never rebind a change to an unrelated or externally modified device.
    // Only a successful write to this same revision can advance its token.
    for(const [key,queued] of state.pending){
      const current=state.rows.find(d=>d.id===key);
      if(key===id&&failure){
        state.pending.delete(key);
      }else if(!current||!adjustable(current)||queued.token!==(key===id?token:current.token)){
        state.pending.delete(key);
        state.settled.set(key,"设备或亮度已改变，请重新调节。");
      }else if(current.percent===queued.percent){
        state.pending.delete(key);
      }else{
        queued.token=current.token;
      }
    }
    publish();
    void drain();
  }

  function set(source:string|null,percent:number,instant=false){
    if(!state.alive||state.reading||!Number.isInteger(percent)||percent<0||percent>100)return;
    if(!state.inflight&&!state.pending.size)state.settled.clear();
    for(const d of state.rows){
      if(!adjustable(d)||(source!==null&&d.id!==source))continue;
      const target=state.inflight?.id===d.id?state.inflight.percent:d.percent;
      if(percent===target)state.pending.delete(d.id);
      else state.pending.set(d.id,{id:d.id,token:d.token,percent,source});
    }
    publish();
    void drain(instant);
  }

  function cancel(source:string|null){
    // Already-issued changes are not undone. Other sliders keep their targets.
    for(const [id,change] of state.pending)if(change.source===source)state.pending.delete(id);
    publish();
    void drain();
  }
  useEffect(()=>{
    state.alive=true;
    void refresh();
    return ()=>{
      state.alive=false;
      window.clearTimeout(state.timer);
      state.pending.clear();
    };
  },[]);
  return {...view,refresh,set,cancel,finish:()=>void drain(true)};
}

type Screens=ReturnType<typeof useDisplays>;
function BrightnessValue({name,percent,screens,source}:{
  name:string;percent:number;screens:Screens;source:string|null;
}){
  const [draft,setDraft]=useState<string|null>(null);
  return <input className="sys-value" type="number" min="0" max="100" step="1"
    inputMode="numeric" aria-label={name+"亮度数值"} value={draft??String(percent)}
    disabled={screens.reading}
    onChange={e=>{
      const raw=e.currentTarget.value;
      const n=Number(raw);
      if(raw.trim()===""||!Number.isFinite(n)){setDraft(raw);return;}
      setDraft(null);
      screens.set(source,Math.max(0,Math.min(100,Math.round(n))),true);
    }}
    onBlur={()=>setDraft(null)}
    onKeyDown={e=>{if(e.key==="Enter")e.currentTarget.blur()}}/>;
}
function BrightnessSlider({name,percent,screens,source}:{
  name:string;percent:number;screens:Screens;source:string|null;
}){
  return <div className="sys-slider">
    <div className="sys-range">
      <progress className="sys-progress" max="100" value={percent} aria-hidden="true"/>
      <input type="range" min="0" max="100" step="1" aria-label={name+"亮度"}
        disabled={screens.reading} value={percent}
        onChange={e=>screens.set(source,e.currentTarget.valueAsNumber)}
        onPointerUp={screens.finish} onKeyUp={screens.finish}
        onPointerCancel={()=>screens.cancel(source)}/>
    </div>
    <BrightnessValue name={name} percent={percent} screens={screens} source={source}/>
  </div>;
}
function DisplayControls({screens,linked}:{screens:Screens;linked:boolean}){
  const available=screens.rows.filter(adjustable);
  const first=available[0];
  const grouped=linked&&available.length>1&&first;
  const mixed=!!grouped&&available.some(row=>row.percent!==first.percent);
  return <>
    {grouped&&<div className="sys-monitor" data-group>
      <div className="sys-monitor-name">
        <Icon icon={Monitor} size={18}/>
        <strong>全部显示器</strong>
        {mixed&&<span className="sys-mixed">亮度不同</span>}
      </div>
      <BrightnessSlider name="全部显示器" percent={first.percent} screens={screens} source={null}/>
    </div>}
    {!grouped&&screens.rows.map(d=><div key={d.id} className="sys-monitor" data-display>
      <div className="sys-monitor-name">
        <Icon icon={d.link==="WMI"?Laptop:Monitor} size={18}/>
        <strong>{d.name.replace(/ · Generic PnP Monitor$/i,"")}</strong>
      </div>
      {d.note&&<p className="sys-note">{d.note}</p>}
      {adjustable(d)&&<BrightnessSlider name={d.name+"的"} percent={d.percent} screens={screens} source={d.id}/>}
    </div>)}
  </>;
}

// Windows 11 Settings > Power & battery > Screen and sleep > Turn off my screen. Timeouts are stored in
// seconds. A nonstandard value remains visible but is never auto-converted.
const presets=[1,2,3,5,10,15,20,25,30,45,60,120,180,240,300,0];
function duration(seconds:number){
  if(!seconds)return "从不";
  const h=Math.floor(seconds/3600),m=Math.floor(seconds/60)%60,s=seconds%60;
  return [h?h+" 小时":"",m?m+" 分钟":"",s?s+" 秒":""].filter(Boolean).join(" ");
}
function IdleRow({row,busy,apply}:{row:Timer;busy:boolean;apply:(v:IdleTimeout)=>void}){
  const {supply,seconds,token}=row;
  const name=supply==="ac"?"接通电源":"使用电池";
  const current=seconds/60;
  const custom=!presets.includes(current);
  const [choice,setChoice]=useState<number|null>(custom?null:current);
  return <div className="t3s-row sys-idle" data-supply={supply}>
    <div className="sys-label">
      <strong>{name}</strong>
      {custom&&<p>当前：{duration(seconds)}</p>}
    </div>
    <select className="t3s-select" disabled={busy} defaultValue={current} aria-label={name+"的关屏时长"}
      ref={el=>{if(el&&choice===null)el.selectedIndex=-1}}
      onChange={e=>setChoice(e.currentTarget.selectedIndex<0?null:Number(e.currentTarget.value))}>
      {presets.map(n=><option key={n} value={n}>{duration(60*n)}</option>)}
    </select>
    <button type="button" className="primary" disabled={busy||choice===null||choice===current}
      aria-label={"应用"+name+"关屏设置"}
      onClick={()=>choice!==null&&apply({token,supply,minutes:choice})}>应用</button>
  </div>
}

function Heading({title,refresh,busy,children}:{
  title:string;refresh:()=>void;busy:boolean;children?:ReactNode;
}){
  return <div className="t3s-section-head">
    <div className="t3s-section-titles">
      <h2>{title}</h2>
    </div>
    <div className="t3s-section-action">
      {children}
      <button className="quiet" type="button" disabled={busy} onClick={refresh} aria-label={"刷新"+title}>刷新</button>
    </div>
  </div>
}
function Status({error,text}:{error:boolean;text:string}){
  return <p role="status" className={error?"sys-status sys-error":"sys-status"}>{text}</p>
}

export function SystemTools(){
  const screens=useDisplays();
  const idle=useIdle();
  const [linked,setLinked]=useState(false);
  const multiple=screens.rows.filter(adjustable).length>1;
  function quickAdjust(){
    screens.set(null,0,true);
    void idle.applyPreset(1);
  }
  return <div className="t3s-stack sys-content">
    <section id="setting-device-brightness" tabIndex={-1} className="t3s-section" aria-label="显示器亮度" aria-busy={screens.busy}>
      <Heading
        title="显示器亮度"
        busy={screens.busy}
        refresh={()=>void screens.refresh()}
      >
        {multiple&&<button type="button" className="glyph sys-link-toggle" aria-pressed={linked}
          aria-label="全部显示器联动调节" title={linked?"取消联动":"全部显示器联动调节"}
          onClick={()=>setLinked(v=>!v)}><Icon icon={Link2} size={14}/></button>}
        <button type="button" className="primary sys-quick" disabled={screens.busy||idle.busy}
          aria-label="一键调节：亮度最低并设置 1 分钟后关闭屏幕"
          title="亮度最低，1 分钟后关闭屏幕"
          onClick={quickAdjust}><Icon icon={Moon} size={13}/>一键调节</button>
      </Heading>
      <div className="t3s-group">
        <DisplayControls screens={screens} linked={linked&&multiple}/>
        {!screens.rows.length&&!screens.busy&&!screens.status.error&&<p className="sys-note">未检测到可用显示器。请检查连接后刷新。</p>}
        <Status {...screens.status}/>
      </div>
    </section>
    <section id="setting-device-screen-off" tabIndex={-1} className="t3s-section" aria-label="在此时间后关闭我的屏幕" aria-busy={idle.busy}>
      <Heading
        title="在此时间后关闭我的屏幕"
        busy={idle.busy}
        refresh={()=>idle.run()}
      />
      <div className="t3s-group">
        {idle.rows.map(row=><IdleRow key={row.token} row={row} busy={idle.busy} apply={idle.run}/>)}
        <Status {...idle.status}/>
      </div>
    </section>
  </div>
}
