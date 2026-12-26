"""One fixed, script-free HTMX declaration: button.class, hx-get=/granted.html, hx-target=#results, hx-swap=beforeend.
No htmx interpreter, expression, user headers, scripts or generic endpoints. Only fixed publisher-declared rows."""
import hashlib,re,time
from ordinary_task_core import check,dumps,plan,job,after_link,commit_page,running,StopRun
BUTTON=re.compile(r'button\.[A-Za-z_][A-Za-z0-9_-]{0,32}')
def active(s):return bool(BUTTON.fullmatch(s.get('pagination',{}).get('next','')))
def valid_append(s):
    check(s.get('pagination',{}).get('declaredTarget') and s['pagination']['maxPages']<=5 and not set(s)&{'rowRules','dedupeFields','viewport','waitBeforeSec','publisherRetry','format'} and 'exit' not in s['pagination'] and not any('scope' in f or 'missingText' in f for f in s['fields']),'invalid-append-plan')
def grant_views(grant,s,paths):
    from ordinary_page_view import ROW,FIELD
    check(ROW.fullmatch(s['list']) and not s['list'].startswith('tr.'),'append-view-not-granted')
    wanted={f['selector'] for f in s['fields']};check(all(FIELD.fullmatch(x) for x in wanted),'append-view-not-granted')
    for path in paths:
        view=grant['publicViews'].get(path);check(isinstance(view,dict) and set(view)<={'list','fields','next'} and view.get('list')==s['list'] and isinstance(view.get('fields'),list) and len(view['fields'])<=6 and all(isinstance(f,dict) and isinstance(f.get('selector'),str) for f in view['fields']) and wanted<={f['selector'] for f in view['fields']},'append-view-not-granted')
    s.setdefault('_appendEnd',time.monotonic()+30)
def deadline(s):
    remaining=s['_appendEnd']-time.monotonic();check(remaining>0,'append-time-limit');return remaining
def headers_ok(keys):check(not any((k.decode('ascii') if isinstance(k,bytes) else k).lower().startswith('hx-') for k in keys),'append-response-not-supported')
def inspect(doc,selector,nxt,list_sel,initial):
    elems=doc.xpath('//*');check(len(elems)<=1600,'append-markup-limit')
    buttons=doc.cssselect(selector);check(len(buttons)==(1 if nxt else 0),'next-link-not-granted')
    btn=buttons[0] if buttons else None
    for e in elems:
        if e is btn:
            check(set(e.attrib)=={'class','type','hx-get','hx-target','hx-swap'} and e.get('class')==selector[7:] and e.get('type')=='button' and e.get('hx-get')==nxt['target'] and e.get('hx-target')=='#results' and e.get('hx-swap')=='beforeend' and not len(e) and 0<len((e.text or '').strip())<=48,'next-link-not-granted')
        else:
            check(e.tag in ('html','head','title','body','main','section','div','ul','ol','li','article','h1','h2','h3','h4','h5','h6','p','span','strong','time') and set(e.attrib)<={'id','class','data-row-id','lang'},'append-markup-not-supported')
    rows=doc.cssselect(list_sel);check(len(rows)<=120,'append-markup-limit')
    owners=doc.xpath('//*[@id="results"]');check(len(owners)==int(initial),'append-target-mismatch')
    if initial:check(all(r.getparent() is owners[0] for r in rows),'append-target-mismatch')
    else:check(all(r.getparent() is not None and r.getparent().tag=='body' for r in rows),'append-target-mismatch')
    ids=[r.get('data-row-id','') for r in rows];check(all(re.fullmatch(r'[a-zA-Z0-9_-]{1,64}',i) for i in ids),'append-row-id-required')
    return ids,(('link',nxt['target']) if nxt else ('end',''))
def inspect_raw(raw,s,path,idx,headers):
    from lxml import html,etree
    deadline(s);headers_ok(headers);check(len(raw)<=98304,'append-markup-limit')
    try:
        parser=html.HTMLParser(no_network=True,huge_tree=False,recover=True);doc=html.document_fromstring(raw.decode('utf-8'),parser=parser)
    except (UnicodeError,etree.Error,ValueError):raise StopRun('append-markup-not-supported')
    check(all(e.type_name=='HTML_UNKNOWN_TAG' and re.fullmatch(r'Tag (?:article|section|main|time) invalid',e.message) for e in parser.error_log),'append-markup-not-supported')
    return inspect(doc,s['pagination']['next'],s['_viewEdges'].get(path),s['list'],idx==0)
def finish_append(c,j,s,idx,path,meta,data):
    deadline(s);running(c,j);ids,nxt=meta;check(len(ids)==len(data)<=s.get('maxRowsPerPage',250),'append-row-limit')
    prev=plan(s,job(c,j));seen=dict(prev.get('appendSeen',{}));out=[]
    for key,row in zip(ids,data):
        signature=hashlib.sha256(dumps(row).encode()).hexdigest()
        if key in seen:check(seen[key]==signature,'append-row-conflict')
        else:seen[key]=signature;out.append(row)
    p=after_link(c,j,s,path,*nxt,rows=data)
    if not out and not p['issue']:p={**p,'paths':p['paths'][:idx+1],'end':'append-no-new' if ids else 'append-empty'}
    p['appendSeen']=seen
    commit_page(c,j,idx,s['_actual'],out,next_plan=p,seen=len(ids))
