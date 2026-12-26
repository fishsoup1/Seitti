"""One explicit, publisher-authorized same-machine list -> detail sample. Stateless, no link traversal."""
import re
from urllib.parse import urlsplit
from ordinary_task_core import StopRun,check,authorize,owner_get

PATH=re.compile(r'/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+\.html')
ATOM=re.compile(r'(?:h[1-6]|p|strong|span|time)(?:[.#][A-Za-z_][A-Za-z0-9_-]{0,32}|\[(?:id|class)="[A-Za-z_][A-Za-z0-9_-]{0,32}"\])')
def public_path(x):return isinstance(x,str) and len(x)<=160 and bool(PATH.fullmatch(x))
def detail_grant(g,s):
    parent,target=s['paths'];links=g.get('publicDetailLinks');targets=links.get(parent) if isinstance(links,dict) else None
    check(isinstance(targets,list) and 1<=len(targets)<=64 and all(public_path(x) for x in targets) and len(targets)==len(set(targets)) and target in targets,'detail-link-not-granted')
    m=g.get('publicPageText');fields=m.get(target) if isinstance(m,dict) else None
    check(isinstance(fields,list) and 1<=len(fields)<=64 and all(isinstance(x,str) for x in fields) and all(f['selector'] in fields for f in s['fields']),'page-fields-not-granted')
def preview(v):
    check(isinstance(v,dict) and set(v)=={'origin','sourcePath','targetPath','siteId','fields'},'invalid-detail-sample')
    o=v['origin'];check(isinstance(o,str) and re.fullmatch(r'http://127\.0\.0\.1:[0-9]{5}',o) and 49152<=int(o.rsplit(':',1)[1])<=65535,'only-owned-high-loopback-origin')
    site=v['siteId'];check(isinstance(site,str) and re.fullmatch(r'[A-Za-z0-9_-]{3,64}',site),'invalid-detail-publisher')
    parent,target=v['sourcePath'],v['targetPath'];check(public_path(parent) and public_path(target) and parent!=target,'invalid-detail-path')
    fields=v['fields'];check(isinstance(fields,list) and 1<=len(fields)<=6,'invalid-detail-fields')
    for f in fields:
        check(isinstance(f,dict) and set(f)=={'name','selector'},'invalid-detail-fields');n,sel=f['name'],f['selector']
        check(isinstance(n,str) and 1<=len(n)<=48 and n==n.strip() and n not in ('__proto__','prototype','constructor') and not re.search(r'[\x00-\x1f\x7f]',n) and isinstance(sel,str) and (sel=='title' or ATOM.fullmatch(sel)) and not re.search(r'password|credential|cookie|sessionid|token|secret|验证码|密码|密钥',n+' '+sel,re.I),'invalid-detail-fields')
    check(len({f['name'] for f in fields})==len(fields),'invalid-detail-fields')
    s={'origin':o,'siteId':site,'timeoutMs':3000,'paths':[parent,target],'fields':fields,'detailFrom':parent}
    authorize(s)
    raw=owner_get(s,target,'text/html',98304,document=True)
    # The parser consumes an in-memory string. It never opens a URL, executes scripts, or requests subresources.
    from lxml import html,etree
    try:root=html.document_fromstring(raw,parser=html.HTMLParser(no_network=True,huge_tree=False,recover=False))
    except (etree.Error,ValueError):raise StopRun('invalid-static-detail')
    check(not root.xpath('//form|//iframe|//frame|//script|//object|//embed|//meta[@http-equiv]|//base'),'detail-not-static')
    result={}
    for f in fields:
        sel=f['selector'];nodes=root.xpath('/html/head/title') if sel=='title' else root.cssselect(sel)
        check(len(nodes)==1 and all(isinstance(ch,etree._Comment) for ch in nodes[0]),'detail-field-not-single-plain-text')
        n=''.join(nodes[0].itertext()).strip();check(len(n)<=1024,'detail-field-size-limit');result[f['name']]=n
    return {'columns':[f['name'] for f in fields],'values':result}
