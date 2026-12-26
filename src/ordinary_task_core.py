"""A separate, opt-in local ordinary task store and publisher contract. No imports from the mixed runner."""
import contextlib, http.client, json, os, re, sqlite3, time, uuid
from pathlib import Path
from urllib.parse import urlsplit
from urllib.robotparser import RobotFileParser

class StopRun(Exception):
    def __init__(self,reason):super().__init__(reason);self.reason=reason

def check(ok,reason):
    if not ok:raise StopRun(reason)

def dumps(x):return json.dumps(x,ensure_ascii=False,separators=(',',':'))
def valid_source(v):return isinstance(v,str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,95}',v) is not None
def check_url_variable(s):
    v=s['sourceVariable'];check(valid_source(s.get('sourceTaskId')) and isinstance(v,dict) and set(v)=={'pattern','values'} and not any(k in s for k in ('format','pagination')),'invalid-url-variable')
    pattern=v['pattern'];values=v['values']
    check(isinstance(pattern,str) and len(pattern)<=128 and re.fullmatch(r'/(?:[A-Za-z0-9_-]+/)*\{[A-Za-z][A-Za-z0-9_]{0,23}\}\.html',pattern) and isinstance(values,list) and 1<=len(values)<=30 and all(isinstance(x,str) and re.fullmatch(r'[-A-Za-z0-9_]{1,48}',x) for x in values) and len(set(values))==len(values),'invalid-url-variable')
    expanded=[re.sub(r'\{[^{}]+\}',x,pattern) for x in values]
    check(all(len(p)<=160 for p in expanded) and expanded==s['paths'],'variable-paths-not-confirmed')

def valid(spec):
    if isinstance(spec,dict) and spec.get('format')=='declared-frame':
        check('waitAfterSec' not in spec,'invalid-wait-after-navigation')
        from ordinary_frame_job_shape import validate_frame_job
        try:return validate_frame_job(spec)
        except ValueError:raise StopRun('invalid-declared-frame-job')
    if isinstance(spec,dict) and spec.get('format')=='declared-detail':
        check('waitAfterSec' not in spec,'invalid-wait-after-navigation')
        from ordinary_detail_job_shape import validate_detail_job
        try:return validate_detail_job(spec)
        except ValueError:raise StopRun('invalid-declared-detail-job')
    exact={'name','origin','siteId','paths','engine','list','fields','timeoutMs','authorized'}
    check(isinstance(spec,dict) and exact<=set(spec)<=exact|{'sourceVariable','alerts','sourceTaskId','autoExport','format','maxRowsPerPage','pagination','rowRules','dedupeFields','waitBeforeSec','waitAfterSec','viewport','publisherRetry'} and spec['authorized'] is True,'explicit-authorization-required')
    if 'alerts' in spec:
        v=spec['alerts'];check(isinstance(v,list) and 1<=len(v)<=3 and all(isinstance(x,str) and x in ('run_failed','run_blocked','run_empty') for x in v) and len(set(v))==len(v),'invalid-local-alerts')
    if 'sourceTaskId' in spec:check(valid_source(spec['sourceTaskId']),'invalid-source-task-id')
    o=spec['origin'];check(isinstance(o,str) and re.fullmatch(r'http://127\.0\.0\.1:[1-9][0-9]{4}',o) and 49152<=urlsplit(o).port<=65535,'only-owned-high-loopback-origin')
    check(isinstance(spec['name'],str) and 1<=len(spec['name'].strip())<=80 and isinstance(spec['siteId'],str) and re.fullmatch(r'[A-Za-z0-9_-]{3,64}',spec['siteId']),'invalid-task-or-publisher')
    json_mode=spec.get('format')=='public-json';check('format' not in spec or json_mode,'unknown-data-format')
    if json_mode:check('waitAfterSec' not in spec,'invalid-wait-after-navigation')
    if json_mode:
        from ordinary_public_json import public_path
        allowed_path=public_path
    else:allowed_path=lambda x:isinstance(x,str) and len(x)<=160 and bool(re.fullmatch(r'/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+\.html',x))
    paths=spec['paths'];check(isinstance(paths,list) and 1<=len(paths)<=30 and all(allowed_path(x) for x in paths) and len(set(paths))==len(paths),'invalid-or-duplicate-path')
    check(spec['engine'] in ('auto','scrapy','playwright') and type(spec['timeoutMs']) is int and 300<=spec['timeoutMs']<=(120000 if os.name=='nt' and os.environ.get('OPENSILK_ORDINARY_MANAGED_WINDOWS')=='1' else 15000),'invalid-engine-or-timeout')
    check(type(spec.get('maxRowsPerPage',250)) is int and 1<=spec.get('maxRowsPerPage',250)<=250,'invalid-row-limit')
    if 'publisherRetry' in spec:check(spec['publisherRetry'] is True and not json_mode,'invalid-publisher-retry')
    if 'autoExport' in spec:
        from ordinary_local_export import validate
        validate(spec['autoExport'])
    if 'sourceVariable' in spec:check_url_variable(spec)
    if json_mode:
        from ordinary_public_json import valid_json
        valid_json(spec);return spec
    atom=r'(?:(?:a|article|main|nav|section|ul|ol|li|table|tbody|tr|td|p|div|span|h[1-6]|strong|time)(?:[.#][A-Za-z_][A-Za-z0-9_-]{0,32}|\[(?:id|class)="[A-Za-z_][A-Za-z0-9_-]{0,32}"\])?|[.#][A-Za-z_][A-Za-z0-9_-]{0,32})'
    def css(x):return isinstance(x,str) and len(x)<=120 and re.fullmatch(atom+r'(?:(?: +> +| +)'+atom+r'){0,3}',x) is not None
    if 'pagination' in spec:
        pg=spec['pagination'];check(len(paths)==1 and isinstance(pg,dict) and {'next','maxPages'}<=set(pg)<={'next','maxPages','exit','declaredTarget','approvedPaths'} and (css(pg['next']) or pg['next']=='a[rel~="next"]' or isinstance(pg['next'],str) and re.fullmatch(r'button\.[A-Za-z_][A-Za-z0-9_-]{0,32}',pg['next'])) and type(pg['maxPages']) is int and 2<=pg['maxPages']<=30,'invalid-pagination')
    if 'declaredTarget' in spec.get('pagination',{}):
        from ordinary_page_pager import SEL,public_path
        pg=spec['pagination'];check(public_path(pg['declaredTarget']) and pg['declaredTarget']!=paths[0] and SEL.fullmatch(pg['next']),'invalid-declared-target')
    if 'approvedPaths' in spec.get('pagination',{}):
        from ordinary_pager_chain import valid_approved_paths
        pg=spec['pagination'];check(valid_approved_paths(pg['approvedPaths'],paths[0],pg.get('declaredTarget'),pg['maxPages'],pg['next']),'invalid-approved-pager-paths')
    check(css(spec['list']),'invalid-row-selector');fields=spec['fields'];check(isinstance(fields,list) and 1<=len(fields)<=12,'invalid-fields')
    for f in fields:
        if isinstance(f,dict) and f.get('extract') in ('page-url','page-title','fixed','run-time'):
            from ordinary_meta_fields import validate_meta_field
            try:validate_meta_field(f)
            except ValueError:raise StopRun('invalid-ordinary-meta-field')
            continue
        check(isinstance(f,dict) and {'name','selector'}<=set(f)<={'name','selector','cleaners','scope','missingText','extract'} and isinstance(f['name'],str) and 1<=len(f['name'].strip())<=48 and css(f['selector']) and not re.search(r'password|credential|cookie|sessionid|token|secret|验证码|密码|密钥',f['name']+' '+f['selector'],re.I),'public-text-fields-only')
        if 'extract' in f:check(f['extract']=='href' and re.fullmatch(r'a\.[A-Za-z_][A-Za-z0-9_-]{0,32}',f['selector']) and not any(k in f for k in ('scope','missingText','cleaners')),'invalid-public-link-field')
        if 'missingText' in f:check('scope' not in f and f['missingText'] in ('未提供','—'),'invalid-field-missing-text')
        if 'scope' in f:check(f['scope']=='page' and 'viewport' not in spec and 'pagination' not in spec and re.fullmatch(r'(?:h[1-6]|p|span|strong|time)(?:[.#][A-Za-z_][A-Za-z0-9_-]{0,32}|\[(?:id|class)="[A-Za-z_][A-Za-z0-9_-]{0,32}"\])',f['selector']),'invalid-public-page-field')
        if 'cleaners' in f:
            from ordinary_value_cleaners import validate
            validate(f['cleaners'])
    meta_fields=[f for f in fields if f.get('extract') in ('page-url','page-title','fixed','run-time')]
    if meta_fields:check(len(paths)==1 and not any(k in spec for k in ('format','pagination','viewport','sourceVariable','publisherRetry')),'invalid-ordinary-meta-field')
    link_fields=[f for f in fields if f.get('extract')=='href']
    if link_fields:
        check(len(link_fields)==1 and len(paths)==1 and not any(k in spec for k in ('format','pagination','viewport','sourceVariable','publisherRetry')) and re.fullmatch(r'(?:article|section|div|li|tr)\.[A-Za-z_][A-Za-z0-9_-]{0,32}',spec['list']),'invalid-public-link-field')
    if 'waitAfterSec' in spec:
        w=spec['waitAfterSec'];pg=spec.get('pagination')
        locked_pager=isinstance(pg,dict) and 'declaredTarget' in pg and 'approvedPaths' in pg and re.fullmatch(r'a\.[A-Za-z_][A-Za-z0-9_-]{0,32}',pg.get('next','')) is not None
        check(type(w) is int and 1<=w<=600 and ('pagination' not in spec or locked_pager) and not any(k in spec for k in ('viewport','sourceVariable','publisherRetry')) and not meta_fields and not link_fields,'invalid-wait-after-navigation')
    check(any('missingText' not in f for f in fields),'all-fields-optional')
    optional_names={f['name'] for f in fields if 'missingText' in f}
    check(len({i['name'] for i in fields})==len(fields) and all(i['name'] not in ('__proto__','prototype','constructor') for i in fields),'duplicate-or-reserved-field')
    if 'viewport' in spec:
        from ordinary_viewport import valid_view
        valid_view(spec['viewport']);check(spec['engine'] in ('auto','playwright'),'viewport-needs-browser')
    if 'waitBeforeSec' in spec:check(type(spec['waitBeforeSec']) is int and 1<=spec['waitBeforeSec']<=600,'invalid-navigation-wait')
    if 'dedupeFields' in spec:
        keys=spec['dedupeFields'];names={f['name'] for f in fields};check(isinstance(keys,list) and 1<=len(keys)<=len(names) and all(isinstance(k,str) and k in names for k in keys) and len(set(keys))==len(keys) and not set(keys)&optional_names,'invalid-dedup-fields')
    if 'rowRules' in spec:
        from ordinary_row_policy import valid_rules
        valid_rules(spec['rowRules'],{f['name'] for f in fields},'pagination' in spec)
    if 'exit' in spec.get('pagination',{}):
        ex=spec['pagination']['exit'];names={f['name'] for f in fields}
        check(isinstance(ex,dict) and set(ex)=={'field','op','value'} and isinstance(ex['field'],str) and ex['field'] in names and ex['field'] not in optional_names and ex['op'] in ('eq','contains','empty') and isinstance(ex['value'],str) and len(ex['value'])<=120 and (ex['value']=='' if ex['op']=='empty' else ex['value']!=''),'invalid-pagination-exit')
    from ordinary_append_task import active,valid_append
    if active(spec):valid_append(spec)
    return spec

def guard_status(status):
    if status in (401,407):raise StopRun('authentication')
    if status==403:raise StopRun('permission')
    if status==429:raise StopRun('rate-limit')
    if 300<=status<400:raise StopRun('redirect')
    check(status==200,'unexpected-http-status')

def seconds_left(deadline):
    left=deadline-time.monotonic()
    check(left>0,'request-timeout')
    return left

def owner_get(spec,path,media,maxbytes=65536,*,document=False):
    end=time.monotonic()+spec['timeoutMs']/1000
    if '_appendEnd' in spec:end=min(end,spec['_appendEnd'],time.monotonic()+5)
    conn=http.client.HTTPConnection('127.0.0.1',urlsplit(spec['origin']).port,timeout=seconds_left(end))
    try:
        conn.request('GET',path,headers={'User-Agent':'OpenSilkOrdinary/1','Accept':media});sock=conn.sock;sock.settimeout(seconds_left(end));res=conn.getresponse();guard_status(res.status)
        check(res.getheader('Content-Type','').split(';')[0].strip()==media and not res.getheader('Set-Cookie'),'publisher-data-not-confirmed')
        if document:
            confirm_page(spec,res.status,lambda k:res.getheader(k,''));check(res.getheader('Content-Encoding','identity').lower()=='identity' and not res.getheader('Transfer-Encoding') and int(res.getheader('Content-Length'))<=maxbytes,'publisher-data-limit')
        parts=[];n=0
        while True:
            if res.isclosed():break
            sock.settimeout(seconds_left(end));part=res.read1(min(8192,maxbytes+1-n))
            if not part:break
            n+=len(part);check(n<=maxbytes,'publisher-data-limit');parts.append(part)
        seconds_left(end)
        if document:check(n==int(res.getheader('Content-Length')),'incomplete-detail')
        return b''.join(parts).decode('utf-8')
    finally:conn.close()

def authorize(s):
    try:grant=json.loads(owner_get(s,'/.well-known/opensilk-readonly.json','application/json'))
    except (ValueError,UnicodeError):raise StopRun('invalid-publisher-grant')
    check(isinstance(grant,dict) and set(grant)-{'publicJson','publicPageText','publicDetailLinks','publicViews','publicFrames'}=={'version','origin','siteId','paths'} and type(grant['version']) is int and grant['version']==1 and grant['origin']==s['origin'] and grant['siteId']==s['siteId'] and isinstance(grant['paths'],list) and all(p in grant['paths'] for p in s['paths']),'publisher-grant-mismatch')
    if s.get('_frameList') is True or '_frameProof' in s:
        from ordinary_frame_declaration import declared_frames
        parent=s['paths'][0] if s.get('_frameList') is True else s['_frameProof']['parent']
        try:frames=declared_frames(grant,parent)
        except ValueError:raise StopRun('frame-not-granted')
        if s.get('_frameList') is True:s['_frameDeclared']=frames
        else:check(s['_frameProof']['frame'] in frames and s['_frameProof']['frame']['target']==s['paths'][0],'frame-source-changed')
    if s.get('format')=='public-json':
        from ordinary_public_json import check_grant
        check_grant(grant,s)
    if 'declaredTarget' in s.get('pagination',{}):
        from ordinary_page_pager import task_edges
        task_edges(grant,s)
    if s.get('viewOnly') is True:
        from ordinary_page_view import view_grant
        view_grant(grant,s)
    if 'detailFrom' in s:
        from ordinary_detail_preview import detail_grant
        detail_grant(grant,s)
    absolute={f['selector'] for f in s['fields'] if f.get('scope')=='page' or f.get('extract')=='page-title'}
    if absolute:
        m=grant.get('publicPageText');check(isinstance(m,dict),'page-fields-not-granted')
        for path in s['paths']:
            fields=m.get(path);check(isinstance(fields,list) and 1<=len(fields)<=64 and all(isinstance(v,str) for v in fields) and absolute<=set(fields),'page-fields-not-granted')
    # Require both the conservative baseline and Scrapy's established robots evaluator to allow each page.
    # A declared edge must never be followed when the publisher has a more specific disallow.
    text=owner_get(s,'/robots.txt','text/plain');base_rules=RobotFileParser();base_rules.parse(text.splitlines())
    try:
        from protego import Protego
        specific=Protego.parse(text)
    except (ImportError,ValueError):raise StopRun('publisher-rules-unavailable')
    class Rules:
        def can_fetch(self,agent,url):return base_rules.can_fetch(agent,url) and specific.can_fetch(url,agent)
    rules=Rules();check(all(rules.can_fetch('OpenSilkOrdinary',s['origin']+p) for p in s['paths']),'disallowed-by-publisher')
    if '_frameProof' in s:check(rules.can_fetch('OpenSilkOrdinary',s['origin']+s['_frameProof']['parent']),'frame-not-granted')

    link_fields=[f for f in s['fields'] if f.get('extract')=='href']
    if link_fields:
        from ordinary_link_values import link_plan
        try:lp=link_plan(grant,s['paths'][0],s['list'],link_fields[0]['selector'])
        except ValueError:raise StopRun('link-not-granted')
        check(all(rules.can_fetch('OpenSilkOrdinary',s['origin']+p) for p in lp['targets']),'link-not-granted')
        s['_linkPlan']=lp
    return {'allowed':frozenset(p for p in grant['paths'] if isinstance(p,str)),'rules':rules}

def confirm_page(spec,status,header):
    guard_status(status);check(header('x-opensilk-ordinary')==spec['siteId'] and header('content-type').split(';')[0].strip()==('application/json' if spec.get('format')=='public-json' else 'text/html') and not header('set-cookie'),'ordinary-state-unconfirmed')
    length=header('content-length');check(length.isdigit() and 0<int(length)<=262144,'missing-or-excessive-length')

SCHEMA="""
CREATE TABLE IF NOT EXISTS os_ordinary_version(n INTEGER PRIMARY KEY CHECK(n=1));INSERT OR IGNORE INTO os_ordinary_version VALUES (1);
CREATE TABLE IF NOT EXISTS os_ordinary_job(id TEXT PRIMARY KEY,spec TEXT NOT NULL,state TEXT NOT NULL,actual TEXT NOT NULL DEFAULT '',proof TEXT NOT NULL DEFAULT '',next INTEGER NOT NULL DEFAULT 0,request TEXT NOT NULL DEFAULT '',reason TEXT NOT NULL DEFAULT '',updated REAL NOT NULL);
CREATE INDEX IF NOT EXISTS os_ordinary_job_updated ON os_ordinary_job(updated DESC,id);
CREATE TABLE IF NOT EXISTS os_ordinary_page(job TEXT NOT NULL REFERENCES os_ordinary_job(id),idx INTEGER NOT NULL,engine TEXT NOT NULL,row_count INTEGER NOT NULL,PRIMARY KEY(job,idx));
CREATE TABLE IF NOT EXISTS os_ordinary_row(job TEXT NOT NULL,idx INTEGER NOT NULL,seq INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(job,idx,seq),FOREIGN KEY(job,idx) REFERENCES os_ordinary_page(job,idx));
"""
def db(path):
    p=Path(path);con=sqlite3.connect(p,timeout=4);con.row_factory=sqlite3.Row;tables={r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    base={'os_ordinary_version','os_ordinary_job','os_ordinary_page','os_ordinary_row'}
    if tables and not (base<=tables<=base|{'os_ordinary_alert','os_ordinary_key'}):con.close();raise StopRun('not-an-ordinary-task-database')
    con.execute('PRAGMA foreign_keys=ON')
    con.execute('PRAGMA synchronous=NORMAL')
    if not tables:con.execute('PRAGMA journal_mode=WAL');con.executescript(SCHEMA)
    # Additive migration, preserving every existing fixed-task record and checkpoint.
    job_cols={r[1] for r in con.execute('PRAGMA table_info(os_ordinary_job)')}
    if 'reference_utc' not in job_cols:
        with con:
            con.execute('BEGIN IMMEDIATE')
            if 'reference_utc' not in {r[1] for r in con.execute('PRAGMA table_info(os_ordinary_job)')}:con.execute("ALTER TABLE os_ordinary_job ADD COLUMN reference_utc TEXT NOT NULL DEFAULT ''")
    if 'page_plan' not in job_cols:
        with con:
            con.execute('BEGIN IMMEDIATE')
            if 'page_plan' not in {r[1] for r in con.execute('PRAGMA table_info(os_ordinary_job)')}:con.execute("ALTER TABLE os_ordinary_job ADD COLUMN page_plan TEXT NOT NULL DEFAULT ''")
    if 'source_task_id' not in job_cols:
        with con:
            con.execute('BEGIN IMMEDIATE')
            if 'source_task_id' not in {r[1] for r in con.execute('PRAGMA table_info(os_ordinary_job)')}:con.execute("ALTER TABLE os_ordinary_job ADD COLUMN source_task_id TEXT NOT NULL DEFAULT ''")
            con.execute('CREATE INDEX IF NOT EXISTS os_ordinary_source_history ON os_ordinary_job(source_task_id)')
    con.execute('CREATE INDEX IF NOT EXISTS os_ordinary_job_updated ON os_ordinary_job(updated DESC,id)')
    if 'os_ordinary_key' not in tables:
        with con:con.execute('CREATE TABLE IF NOT EXISTS os_ordinary_key(job TEXT NOT NULL REFERENCES os_ordinary_job(id),key_json TEXT NOT NULL,row_json TEXT NOT NULL,PRIMARY KEY(job,key_json,row_json)) WITHOUT ROWID')
    if 'os_ordinary_alert' not in tables:
        with con:
            con.execute("CREATE TABLE IF NOT EXISTS os_ordinary_alert(seq INTEGER PRIMARY KEY,job TEXT NOT NULL UNIQUE REFERENCES os_ordinary_job(id),kind TEXT NOT NULL CHECK(kind IN ('run_failed','run_blocked','run_empty')),units INTEGER NOT NULL,created REAL NOT NULL,seen INTEGER NOT NULL DEFAULT 0 CHECK(seen IN (0,1)))")
    return con
def create(c,s,replayed_from=None):
    valid(s);j=uuid.uuid4().hex
    if replayed_from is not None:
        check(s.get('format')=='declared-detail' and isinstance(replayed_from,str) and re.fullmatch(r'[a-f0-9]{32}',replayed_from) and replayed_from!=j,'detail-replay-not-available')
        progress=dumps({'paths':s['paths'],'end':'','issue':'','replayedFrom':replayed_from})
        with c:c.execute('INSERT INTO os_ordinary_job(id,spec,state,updated,source_task_id,page_plan) VALUES (?,?,?,?,?,?)',(j,dumps(s),'draft',time.time(),s['sourceTaskId'],progress))
    else:
        with c:c.execute('INSERT INTO os_ordinary_job(id,spec,state,updated,source_task_id) VALUES (?,?,?,?,?)',(j,dumps(s),'draft',time.time(),s.get('sourceTaskId','')))
    return j
def job(c,j):
    r=c.execute('SELECT * FROM os_ordinary_job WHERE id=?',(j,)).fetchone();check(r is not None,'no-such-task');return dict(r)
def plan(s,r):
    return json.loads(r['page_plan']) if r.get('page_plan') else {'paths':s['paths'][:],'end':'','issue':''}
def page_total(s,r):
    p=plan(s,r);return len(p['paths']) if 'pagination' not in s or p['end'] or p['issue'] else s['pagination']['maxPages']
def next_target(c,j,s):
    r=job(c,j);i=_running_index(r);p=plan(s,r)
    if p['issue']:raise StopRun(p['issue'])
    if i==len(p['paths']):return None
    check(i<len(p['paths']),'invalid-page-plan');path=p['paths'][i]
    approved=s.get('pagination',{}).get('approvedPaths')
    if approved is not None:check(i<len(approved) and approved[i]==path,'approved-pager-path-changed')
    if i and 'sourceVariable' in s and s.get('_variableCheckedAt')!=i:
        s['_grant']=authorize(s);s['_variableCheckedAt']=i;running(c,j)
    if i and '_viewEdges' in s:
        # Reconfirm the local publisher and its robots policy immediately before a later, explicitly bounded page.
        if s.get('_edgeCheckedAt')!=i:s['_grant']=authorize(s);s['_edgeCheckedAt']=i
        check((s['_viewEdges'].get(p['paths'][i-1]) or {}).get('target')==path,'next-link-not-granted')
    permitted(s,path);return i,path
def wait_navigation(c,j,s,idx,path):
    # Each listed seed is an Open-page action. Following a pagination anchor is a separate action.
    secs=s.get('waitBeforeSec',0)
    if not secs or ('pagination' in s and idx>0):return
    running(c,j)
    from copy import deepcopy
    link_before=(True,deepcopy(s['_linkPlan'])) if '_linkPlan' in s else (False,None)
    edges_before=(True,deepcopy(s['_viewEdges'])) if '_viewEdges' in s else (False,None)
    with c:c.execute("UPDATE os_ordinary_job SET reason='waiting-before-navigation',updated=? WHERE id=? AND state='running'",(time.time(),j))
    end=time.monotonic()+secs
    try:
        while True:
            running(c,j);remaining=end-time.monotonic()
            if remaining<=0:break
            time.sleep(min(.12,remaining))
    finally:
        with c:c.execute("UPDATE os_ordinary_job SET reason='',updated=? WHERE id=? AND state='running' AND reason='waiting-before-navigation'",(time.time(),j))
    # The wait must not turn stale authorization into permission to GET the same planned target.
    r=job(c,j);i=_running_index(r);p=plan(s,r)
    check(not p['issue'],p.get('issue') or 'invalid-page-plan')
    check(i==idx and i<len(p['paths']) and p['paths'][i]==path,'invalid-page-plan')
    approved=s.get('pagination',{}).get('approvedPaths')
    if approved is not None:check(i<len(approved) and approved[i]==path,'approved-pager-path-changed')
    running(c,j)
    s['_grant']=authorize(s)
    check(((True,s['_linkPlan']) if '_linkPlan' in s else (False,None))==link_before,'link-not-granted')
    check(((True,s['_viewEdges']) if '_viewEdges' in s else (False,None))==edges_before,'approved-pager-path-changed' if approved is not None else 'next-link-not-granted')
    permitted(s,path)
    if approved is not None:
        for approved_path in approved:permitted(s,approved_path)
    running(c,j)
def wait_after_navigation(c,j,s,idx):
    # Each successful fixed seed waits once after its original checks and before commit.
    # A locked fixed pager waits only at its first entry; later approved pages never wait again.
    secs=s.get('waitAfterSec',0)
    if not secs:return
    check(type(secs) is int and 1<=secs<=600,'invalid-wait-after-navigation')
    if 'pagination' in s and idx:return
    running(c,j)
    with c:c.execute("UPDATE os_ordinary_job SET reason='waiting-after-navigation',updated=? WHERE id=? AND state='running'",(time.time(),j))
    end=time.monotonic()+secs
    try:
        while True:
            running(c,j);remaining=end-time.monotonic()
            if remaining<=0:break
            time.sleep(min(.12,remaining))
    finally:
        with c:c.execute("UPDATE os_ordinary_job SET reason='',updated=? WHERE id=? AND state='running' AND reason='waiting-after-navigation'",(time.time(),j))
def permitted(s,path):
    check(path in s['_grant']['allowed'] and s['_grant']['rules'].can_fetch('OpenSilkOrdinary',s['origin']+path),'unapproved-next')
def after_link(c,j,s,path,kind,href='',rows=()):
    if 'pagination' not in s:return None
    p=plan(s,job(c,j));page_paths=list(p['paths']);end='';issue=''
    ex=s['pagination'].get('exit')
    def matches(row):
        if not ex:return False
        val=row[ex['field']]
        return val==ex['value'] if ex['op']=='eq' else ex['value'] in val if ex['op']=='contains' else not val.strip()
    if ex and any(matches(r) for r in rows):end='field-condition'
    elif len(page_paths)>=s['pagination']['maxPages']:end='page-limit'
    elif '_viewEdges' in s and (path not in s['_viewEdges'] or (kind=='link' and href!=(s['_viewEdges'][path] or {}).get('target')) or (kind=='end' and s['_viewEdges'][path] is not None)):issue='next-link-not-granted'
    elif kind=='end':end='last-page'
    elif kind!='link':issue=kind
    else:
        from urllib.parse import urljoin
        try:
            check(isinstance(href,str) and 0<len(href)<=256 and not any(x in href for x in ('?','#','%',chr(92),'@')) and not any(ch.isspace() or ord(ch)<32 for ch in href),'unapproved-next')
            raw=href[len(s['origin']):] if href.startswith(s['origin']+'/') else href
            check(re.fullmatch(r'/?(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+[.]html',raw) is not None,'unapproved-next')
            target=urlsplit(urljoin(s['origin']+path,href));check(target.scheme+'://'+target.netloc==s['origin'],'unapproved-next')
            approved=s['pagination'].get('approvedPaths')
            if approved is not None:check(len(page_paths)<len(approved) and approved[len(page_paths)]==target.path,'approved-pager-path-changed')
            permitted(s,target.path);check(target.path not in page_paths,'pagination-cycle');page_paths.append(target.path)
        except (ValueError,StopRun) as e:issue=e.reason if isinstance(e,StopRun) else 'unapproved-next'
    return {'paths':page_paths,'end':end,'issue':issue}
def finish_rows(c,j,s,idx,path,reducer,read_next,viewport=None):
    old=plan(s,job(c,j))
    if reducer.end in ('row-workflow','row-pager'):
        p={**old,'paths':old['paths'][:idx+1],'end':reducer.end,'issue':''}
    else:p=after_link(c,j,s,path,*read_next(),rows=reducer.visited)
    if reducer.rules:
        p=p or dict(old);stats=old.get('rowEffects',{})
        p['rowEffects']={'uncomparable':stats.get('uncomparable',0)+reducer.uncomparable,'dropped':stats.get('dropped',0)+reducer.dropped,'endedLists':stats.get('endedLists',0)+int(reducer.end=='row-list'),'last':reducer.trigger or stats.get('last','')}
    if 'publisherRechecks' in old:
        p=p or dict(old);p['publisherRechecks']=old['publisherRechecks']
    if reducer.missing_count or 'missingFieldCount' in old:
        p=p or dict(old);p['missingFieldCount']=old.get('missingFieldCount',0)+reducer.missing_count
    if viewport is not None:
        p=p or dict(old);p['viewportReports']=[*old.get('viewportReports',[]),viewport]
    if p is None or not p.get('issue'):wait_after_navigation(c,j,s,idx)
    commit_page(c,j,idx,engine=s['_actual'],data=reducer.data,next_plan=p,seen=len(reducer.visited))
def dedup_report(s,r):
    return {'fields':s.get('dedupeFields',[]),**plan(s,r).get('dedupStats',{'duplicates':0,'conflicts':0,'empty':0})}
def detail_item_states(s,completed,state):
    out=[]
    for i,item in enumerate(s['detailBatch']['items']):
        label='completed' if i<completed else 'current' if i==completed and state=='running' else 'pending' if state in ('draft','paused','running') else 'incomplete' if i==completed else 'not-read'
        out.append({'rowIndex':item['rowIndex'],'target':item['target'],'state':label})
    return out

def _format_status(r,row_count):
    r['sourceTaskId']=r.pop('source_task_id','');r['comparisonReferenceUtc']=r.pop('reference_utc','') or None
    s=json.loads(r.pop('spec'))
    p=plan(s,r)
    n=len(p['paths']) if 'pagination' not in s or p['end'] or p['issue'] else s['pagination']['maxPages']
    r['paginationEnd']=p['end']
    if s.get('pagination',{}).get('next','').startswith('button.'):r['fetchUnit']='batch'
    if s.get('format')=='declared-detail':
        r['fetchUnit']='detail';r['detailItems']=detail_item_states(s,r['next'],r['state'])
        if 'replayedFrom' in p:r['replayedFrom']=p['replayedFrom']
    if s.get('format')=='declared-frame':r['usesDeclaredFrame']=True
    if 'sourceVariable' in s:r['usesUrlVariable']=True
    if 'approvedPaths' in s.get('pagination',{}):r['usesApprovedPager']=True
    r['missingFieldCount']=p.get('missingFieldCount',0)
    r['rowEffects']=p.get('rowEffects',{'dropped':0,'endedLists':0,'last':''})
    r['autoExport']=(p.get('autoExport') or {'state':'pending','format':s['autoExport']['format']}) if 'autoExport' in s and r['state']=='completed' else None
    r['dedup']={'fields':s.get('dedupeFields',[]),**p.get('dedupStats',{'duplicates':0,'conflicts':0,'empty':0})}
    r['viewportReports']=p.get('viewportReports',[])
    r.pop('page_plan',None)
    r['proof']=json.loads(r['proof']) if r['proof'] else None
    r.update(name=s['name'],waitBeforeSec=s.get('waitBeforeSec',0),waitAfterSec=s.get('waitAfterSec',0),requestedEngine=s['engine'],pageTotal=n,rows=row_count)
    return r
def _row_counts(c,ids):
    if not ids:return {}
    marks=','.join('?' for _ in ids)
    return {r[0]:r[1] for r in c.execute(f'SELECT job,count(*) FROM os_ordinary_row WHERE job IN ({marks}) GROUP BY job',ids)}
def status(c,j):
    r=job(c,j);return _format_status(r,c.execute('SELECT count(*) FROM os_ordinary_row WHERE job=?',(j,)).fetchone()[0])
def history(c):
    rows=[dict(r) for r in c.execute('SELECT * FROM os_ordinary_job ORDER BY updated DESC,id LIMIT 50')]
    counts=_row_counts(c,[r['id'] for r in rows])
    return [_format_status(r,counts.get(r['id'],0)) for r in rows]
def task_history(c,q):
    check(isinstance(q,dict) and set(q)=={'task','through','before'} and valid_source(q['task']),'invalid-task-history')
    task=q['task'];through=q['through'];before=q['before']
    check((through is None or type(through) is int and 0<=through<=9007199254740991) and (before is None or type(before) is int and through is not None and 0<before<=through),'invalid-task-history')
    c.execute('BEGIN')
    try:
        head=c.execute('SELECT coalesce(max(rowid),0) FROM os_ordinary_job WHERE source_task_id=?',(task,)).fetchone()[0] if through is None else through
        seq=[dict(r) for r in c.execute('SELECT rowid AS _rowid,* FROM os_ordinary_job WHERE source_task_id=? AND rowid<=? AND rowid<? ORDER BY rowid DESC LIMIT 21',(task,head,before if before is not None else head+1))]
        page=seq[:20]
        counts=_row_counts(c,[r['id'] for r in page])
        arr=[_format_status({k:v for k,v in r.items() if k!='_rowid'},counts.get(r['id'],0)) for r in page]
        return {'jobs':arr,'through':head,'before':seq[19]['_rowid'] if len(seq)>20 else None}
    finally:c.rollback()
def result_page(c,j,q):
    check(isinstance(q,dict) and set(q)=={'offset','limit','through'} and type(q['offset']) is int and 0<=q['offset']<=7500 and type(q['limit']) is int and 1<=q['limit']<=250 and (q['through'] is None or type(q['through']) is int and 0<=q['through']<=7500),'invalid-page-query')
    # A single read transaction binds count, metadata, and row slice to one committed view.
    c.execute('BEGIN')
    try:
        r=job(c,j);spec=json.loads(r['spec']);total=c.execute('SELECT count(*) FROM os_ordinary_row WHERE job=?',(j,)).fetchone()[0]
        through=total if q['through'] is None else q['through'];offset=q['offset']
        check(offset<=through<=total,'snapshot-range-invalid');limit=min(q['limit'],through-offset)
        buf=[];size=0
        for (raw,) in c.execute('SELECT data FROM os_ordinary_row WHERE job=? ORDER BY idx,seq LIMIT ? OFFSET ?',(j,limit,offset)):
            length=len(raw.encode('utf8'))
            if buf and size+length>524288:break
            buf.append(json.loads(raw));size+=length
        return {'id':j,'sourceTaskId':r.get('source_task_id',''),'name':spec['name'],'columns':[f['name'] for f in spec['fields']],'dedup':dedup_report(spec,r),'rows':buf,'through':through,'total':total,'offset':offset,'next':offset+len(buf),'state':r['state'],'pagesDone':r['next'],'pageTotal':page_total(spec,r),**({'fetchUnit':'batch'} if spec.get('pagination',{}).get('next','').startswith('button.') else {}),**({'fetchUnit':'detail','detailItems':detail_item_states(spec,r['next'],r['state']),'reason':r['reason'],**({'replayedFrom':plan(spec,r)['replayedFrom']} if 'replayedFrom' in plan(spec,r) else {})} if spec.get('format')=='declared-detail' else {})}
    finally:c.rollback()
def sample(c,j):
    job(c,j);return [json.loads(x[0]) for x in c.execute('SELECT data FROM os_ordinary_row WHERE job=? ORDER BY idx,seq LIMIT 10',(j,))]
def rows(c,j):
    job(c,j);return [json.loads(x[0]) for x in c.execute('SELECT data FROM os_ordinary_row WHERE job=? ORDER BY idx,seq',(j,))]
def control(c,j,what):
    check(what in ('pause','stop'),'invalid-control')
    with c:
        n=c.execute("UPDATE os_ordinary_job SET request=CASE WHEN request='stop' THEN request ELSE ? END,updated=? WHERE id=? AND state='running'",(what,time.time(),j)).rowcount
        if not n and what=='stop':n=c.execute("UPDATE os_ordinary_job SET state='stopped',request='',reason='requested-stop',updated=? WHERE id=? AND state='paused'",(time.time(),j)).rowcount
        check(n==1,'not-running')
def _running_index(r):
    check(r is not None,'no-such-task')
    check(r['state']=='running','not-running')
    if r['request']:raise StopRun('requested-'+r['request'])
    return r['next']
def running(c,j):
    return _running_index(c.execute('SELECT state,request,next FROM os_ordinary_job WHERE id=?',(j,)).fetchone())
def record_adapter(c,j,proof):
    # Only call inside a genuinely open spider or after successful launch of the real browser.
    with c:c.execute("UPDATE os_ordinary_job SET actual=?,proof=?,updated=? WHERE id=? AND state='running'",(proof['engine'],dumps(proof),time.time(),j))
def finish(c,j,reason):
    with c:
        c.execute('BEGIN IMMEDIATE');r=job(c,j)
        if reason=='done' and r['request']:reason='requested-'+r['request']
        # Security/ordinary-state failures take priority over a simultaneous user pause.
        state={'requested-stop':'stopped','requested-pause':'paused','done':'completed'}.get(reason,'blocked' if reason in ('authentication','permission','rate-limit','redirect','ordinary-state-unconfirmed','publisher-grant-mismatch','disallowed-by-publisher','interactive-page','unapproved-next','json-schema-not-granted','page-fields-not-granted','next-link-not-granted','approved-pager-path-changed','detail-source-changed','detail-link-not-granted','view-detail-not-granted','detail-not-static','frame-not-granted','frame-not-static','frame-source-changed','view-not-static','view-not-granted','frame-result-unconfirmed','link-not-granted','link-value-unconfirmed','meta-value-unconfirmed') else 'failed')
        now=time.time();c.execute("UPDATE os_ordinary_job SET state=?,request='',reason=?,updated=? WHERE id=?",(state,reason,now,j))
        options=json.loads(r['spec']).get('alerts',[])
        if options and state in ('failed','blocked','completed'):
            units=c.execute('SELECT count(*) FROM os_ordinary_row WHERE job=?',(j,)).fetchone()[0];kind={'failed':'run_failed','blocked':'run_blocked','completed':'run_empty'}.get(state)
            if kind in options and (state!='completed' or units==0):c.execute('INSERT INTO os_ordinary_alert(job,kind,units,created) VALUES(?,?,?,?) ON CONFLICT(job) DO NOTHING',(j,kind,units,now))
# SQLite 3.43+ can read a TEXT byte count without loading overflow pages.
_JOB_BYTES = ('SELECT coalesce(sum(octet_length(data)),0) FROM os_ordinary_row WHERE job=?'
              if sqlite3.sqlite_version_info >= (3,43,0) else
              'SELECT coalesce(sum(length(CAST(data AS BLOB))),0) FROM os_ordinary_row WHERE job=?')

def commit_page(c,j,idx,engine,data,next_plan=None,seen=None):
    check(0<len(data)<=250 or (not data and type(seen) is int and (1<=seen<=250 or (seen==0 and (json.loads(job(c,j)['spec']).get('format') in ('public-json','declared-frame') or next_plan is not None and 'appendSeen' in next_plan)))),'no-rows-or-row-limit')
    c.execute('BEGIN IMMEDIATE')
    try:
        r=job(c,j)
        check(_running_index(r)==idx,'out-of-order-page')
        s=json.loads(r['spec']);keys=s.get('dedupeFields',[]);encoded=[]
        if keys:
            previous=plan(s,r);next_plan=dict(next_plan if next_plan is not None else previous)
            stats={**{'duplicates':0,'conflicts':0,'empty':0},**previous.get('dedupStats',{})}
        for row in data:
            # Preserve original row values, field order and first occurrence; no updates to past data.
            if keys:
                keyvals=[row.get(k,'') for k in keys]
                if any(not v.strip() for v in keyvals):stats['empty']+=1
                else:
                    key=dumps(keyvals);signature=dumps([row[f['name']] for f in s['fields']])
                    new=c.execute('INSERT OR IGNORE INTO os_ordinary_key VALUES (?,?,?)',(j,key,signature)).rowcount
                    if not new:stats['duplicates']+=1;continue
                    # With the new signature inserted, a second match means a conflicting value.
                    if c.execute('SELECT 1 FROM os_ordinary_key WHERE job=? AND key_json=? LIMIT 1 OFFSET 1',(j,key)).fetchone():
                        stats['conflicts']+=1
            encoded.append((j,idx,len(encoded),dumps(row)))
        if keys:next_plan['dedupStats']=stats
        size=c.execute(_JOB_BYTES,(j,)).fetchone()[0]
        check(size+sum(len(x[3].encode('utf8')) for x in encoded)<=8388608,'task-data-limit')
        c.execute('INSERT INTO os_ordinary_page VALUES (?,?,?,?)',(j,idx,engine,len(encoded)))
        c.executemany('INSERT INTO os_ordinary_row VALUES (?,?,?,?)',encoded)
        if next_plan is not None:c.execute('UPDATE os_ordinary_job SET page_plan=? WHERE id=?',(dumps(next_plan),j))
        c.execute('UPDATE os_ordinary_job SET next=next+1,actual=?,updated=? WHERE id=?',(engine,time.time(),j));c.commit()
        # The verified current page is retained, but a disallowed/ambiguous next cannot be fetched or resumed past.
        if next_plan and next_plan['issue']:raise StopRun(next_plan['issue'])
    except BaseException:c.rollback();raise
@contextlib.contextmanager
def exclusive(dbpath,j):
    import os
    check(re.fullmatch('[0-9a-f]{32}',j) is not None,'invalid-task-id')
    file=Path(str(Path(dbpath).absolute())+'.'+j+'.lock')
    with open(file,'a+b') as lock:
        lock.seek(0,2)
        if not lock.tell():lock.write(b'0');lock.flush()
        lock.seek(0)
        try:
            if os.name=='nt':
                import msvcrt
                msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
            else:
                import fcntl
                fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except OSError:raise StopRun('already-running')
        try:yield
        finally:
            lock.seek(0)
            if os.name=='nt':msvcrt.locking(lock.fileno(),msvcrt.LK_UNLCK,1)
            else:fcntl.flock(lock,fcntl.LOCK_UN)
