"""One opt-in re-read of the same authorized local GET, only when that publisher explicitly asks."""
import time
from ordinary_task_core import StopRun,authorize,check,dumps,job,permitted,plan,running
class ReopenPage(Exception):pass
def request_wait(c,j,s,path,status,headers):
    if status!=503 or not s.get('publisherRetry'):return
    wait=headers('retry-after')
    check(headers('x-opensilk-ordinary')==s['siteId'] and isinstance(wait,str) and wait in ('1','2','3','4','5') and not any(headers(k) for k in ('set-cookie','location','www-authenticate','proxy-authenticate')),'publisher-no-retry')
    with c:
        c.execute('BEGIN IMMEDIATE');running(c,j);state=plan(s,job(c,j));book=state.setdefault('publisherRechecks',{})
        check(path not in book,'publisher-retry-consumed');book[path]={'state':'waiting','after':time.time()+int(wait)}
        c.execute("UPDATE os_ordinary_job SET page_plan=?,reason='waiting-for-publisher' WHERE id=?",(dumps(state),j))
    raise ReopenPage()
def before_read(c,j,s,path):
    if not s.get('publisherRetry'):return
    item=plan(s,job(c,j)).get('publisherRechecks',{}).get(path)
    if item is None:return
    check(isinstance(item,dict) and set(item)=={'state','after'} and type(item['after']) in (int,float) and item['state'] in ('waiting','issued') and 0<item['after']<=time.time()+6,'invalid-publisher-retry-checkpoint')
    check(item['state']=='waiting','publisher-retry-consumed')
    end=time.monotonic()+max(0,item['after']-time.time())
    while (left:=end-time.monotonic())>0:running(c,j);time.sleep(min(.075,left))
    running(c,j);s['_grant']=authorize(s);permitted(s,path)
    with c:
        c.execute('BEGIN IMMEDIATE');running(c,j);p=plan(s,job(c,j));r=p.get('publisherRechecks',{}).get(path)
        check(r==item,'publisher-retry-consumed');r['state']='issued';c.execute("UPDATE os_ordinary_job SET page_plan=?,reason='' WHERE id=?",(dumps(p),j))
