"""Bounded real viewport reads on a publisher-granted, script-disabled static document.
All browser expressions are application constants. User input is validated data, never code."""
import re,time
from ordinary_task_core import check,running
def valid_view(v):
    check(isinstance(v,dict) and set(v)-{'container'}=={'motion','maxSteps','intervalMs','timeoutMs','stopUnchanged','stopMarker'} and ('container' not in v or isinstance(v['container'],str) and re.fullmatch(r'[.#][A-Za-z_][A-Za-z0-9_-]{0,32}',v['container'])) and v['motion'] in ('screen','bottom') and type(v['maxSteps']) is int and 1<=v['maxSteps']<=50 and type(v['intervalMs']) is int and 30<=v['intervalMs']<=3000 and type(v['timeoutMs']) is int and 300<=v['timeoutMs']<=30000 and type(v['stopUnchanged']) is bool and isinstance(v['stopMarker'],str) and (not v['stopMarker'] or re.fullmatch(r'[.#][A-Za-z_][A-Za-z0-9_-]{0,32}',v['stopMarker'])),'invalid-viewport-plan')
METRICS="() => {const e=document.scrollingElement||document.documentElement;return [e.scrollTop,e.clientHeight,e.scrollHeight]}"
VISIBLE="""els=>els.map((el,i)=>{const b=el.getBoundingClientRect(),s=getComputedStyle(el);return b.width>0&&b.height>0&&b.bottom>0&&b.top<innerHeight&&b.right>0&&b.left<innerWidth&&s.visibility!=='hidden'&&s.display!=='none'?i:-1}).filter(i=>i>=0)"""
MOVE="mode=>{const e=document.scrollingElement||document.documentElement;e.scrollTop=mode==='bottom'?e.scrollHeight:e.scrollTop+e.clientHeight}"
# Only the application-owned expression runs. Selectors below are simple #id/.class values validated on both sides.
SCOPED_METRICS="e=>[e.scrollTop,e.clientHeight,e.scrollHeight]"
SCOPED_MOVE="(e,mode)=>{e.scrollTop=mode==='bottom'?e.scrollHeight:e.scrollTop+e.clientHeight}"
# The safe document drops publisher styles. Restore only two independently validated dimensions,
# never a stylesheet, style text, URL, arbitrary property or script. Fail closed on any other declaration.
SCOPED_RESTORE=r"""e=>{const props={};for(const part of (e.getAttribute('style')||'').split(';')){const text=part.trim();if(!text)continue;
 const m=/^(height|overflow-y|overflow)\s*:\s*([a-z0-9]+)$/i.exec(text);if(!m||props[m[1].toLowerCase()])return false;props[m[1].toLowerCase()]=m[2].toLowerCase()}
 if(Object.keys(props).length!==2||!/^\d{2,3}px$/.test(props.height||'')||!['auto','scroll'].includes(props['overflow-y']||props.overflow))return false;
 const n=parseInt(props.height);if(n<48||n>640)return false;e.style.height=n+'px';e.style.overflowY='auto';return true}"""
SCOPED_ALLOWED="""e=>{const s=getComputedStyle(e),b=e.getBoundingClientRect();return /^(main|section|article|div|ul|ol|tbody|table)$/.test(e.localName)&&['auto','scroll'].includes(s.overflowY)&&s.visibility!=='hidden'&&e.clientHeight>0&&e.clientWidth>0&&b.bottom>0&&b.top<innerHeight&&b.right>0&&b.left<innerWidth}"""
SCOPED_VISIBLE="""(els,key)=>{const scope=document.querySelector(key);return els.map((e,i)=>{
 if(!scope||!scope.contains(e))return -1;
 const b=e.getBoundingClientRect();let x=Math.max(0,b.left),y=Math.max(0,b.top),r=Math.min(innerWidth,b.right),d=Math.min(innerHeight,b.bottom);
 for(let a=e;a&&r>x&&d>y;a=a.parentElement){const s=getComputedStyle(a);if(s.visibility==='hidden'||s.display==='none'||s.opacity==='0')return -1;
  if(a===e)continue;const aRect=a.getBoundingClientRect(),l=aRect.left+a.clientLeft,t=aRect.top+a.clientTop;
  if(['hidden','clip','auto','scroll'].includes(s.overflowX)){x=Math.max(x,l);r=Math.min(r,l+a.clientWidth)}
  if(['hidden','clip','auto','scroll'].includes(s.overflowY)){y=Math.max(y,t);d=Math.min(d,t+a.clientHeight)}}
 return r>x&&d>y?i:-1}).filter(i=>i>=0)}"""
def read_viewport(c,j,page,locator,s,idx,read_one):
    v=s['viewport'];valid_view(v);deadline=time.monotonic()+v['timeoutMs']/1000;seen=set();steps=0;settled=[];cap=s.get('maxRowsPerPage',250)
    def guard():running(c,j);check(time.monotonic()<deadline,'viewport-timeout')
    key=v.get('container');scoped=page.locator(key) if key else None
    if scoped is not None:
        check(scoped.count()==1,'viewport-container-missing-or-ambiguous')
        if not scoped.evaluate(SCOPED_ALLOWED):
            check(scoped.evaluate(SCOPED_RESTORE) and scoped.evaluate(SCOPED_ALLOWED),'viewport-container-unavailable')
        check(locator.evaluate_all("(rows,key)=>{const e=document.querySelector(key);return rows.every(r=>e!==r&&e.contains(r))}",key),'viewport-rows-outside-container')
    def metrics():return scoped.evaluate(SCOPED_METRICS) if scoped is not None else page.evaluate(METRICS)
    def visible(items):return items.evaluate_all(SCOPED_VISIBLE,key) if scoped is not None else items.evaluate_all(VISIBLE)
    outer_before=page.evaluate(METRICS)[0] if key else None
    start,height,_=metrics();check(height>0,'viewport-no-visible-rows')
    def capture():
        for i in visible(locator):
            guard()
            if i in seen:continue
            seen.add(i);page.set_default_timeout(max(1,round((deadline-time.monotonic())*1000)))
            if not read_one(i):return 'row-rule'
            if len(seen)>=cap:return 'row-limit'
        if v['stopMarker'] and visible(page.locator(v['stopMarker'])):return 'marker'
        return ''
    why=capture()
    while not why and steps<v['maxSteps']:
        guard();before=metrics();amount=len(seen)
        if scoped is None:page.evaluate(MOVE,v['motion'])
        else:scoped.evaluate(SCOPED_MOVE,v['motion'])
        steps+=1
        began=time.monotonic();until=began+v['intervalMs']/1000
        while time.monotonic()<until:
            guard();time.sleep(min(.055,max(0,until-time.monotonic())))
        guard();settled.append(round((time.monotonic()-began)*1000));why=capture();after=metrics()
        if not why and v['stopUnchanged'] and before==after and len(seen)==amount:why='unchanged'
    guard();check(bool(seen),'viewport-no-visible-rows')
    if key:check(page.evaluate(METRICS)[0]==outer_before,'viewport-outer-changed')
    return {**({'container':key,'outerTop':round(outer_before)} if key else {}),'page':idx+1,'start':round(start),'end':round(metrics()[0]),'height':round(height),'steps':steps,'seen':len(seen),'reason':why or 'limit','shortestWaitMs':min(settled) if settled else 0}
