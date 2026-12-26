"""Explicit separate ordinary static frame metadata and selected child preview.
The general static view still rejects all iframe elements. No browser loads frames."""
import re
from ordinary_task_core import StopRun,check,authorize,owner_get
from ordinary_detail_preview import public_path
from ordinary_frame_declaration import frame_receipt
_sensitive=re.compile(r'credential|password|passwd|username|session|token|secret|account|authori[sz]ation|cookie|api[-_. ]?key|private[-_. ]?key|密码|账号|帐号|账户|密钥|凭据|口令|验证码',re.I)
def _path(p):return public_path(p) and not _sensitive.search(p)
def _base(v):
    check(isinstance(v,dict) and set(v)=={'origin','path','siteId'},'invalid-frame-request')
    origin,path,site=v['origin'],v['path'],v['siteId']
    check(isinstance(origin,str) and re.fullmatch(r'http://127\.0\.0\.1:[0-9]{5}',origin) and 49152<=int(origin.rsplit(':',1)[1])<=65535 and _path(path) and isinstance(site,str) and re.fullmatch(r'[A-Za-z0-9_-]{3,64}',site),'invalid-frame-request')
    return origin,path,site
def list_frames(v):
    origin,path,site=_base(v)
    s={'origin':origin,'siteId':site,'timeoutMs':2500,'paths':[path],'fields':[],'_frameList':True}
    authority=authorize(s)
    declared=s['_frameDeclared']
    check(all(f['target'] in authority['allowed'] and authority['rules'].can_fetch('OpenSilkOrdinary',origin+f['target']) for f in declared),'frame-not-granted')
    raw=owner_get(s,path,'text/html',98304,document=True)
    try:return frame_receipt(path,declared,raw.encode('utf-8'))
    except ValueError:raise StopRun('frame-not-static')
def preview(v):
    check(isinstance(v,dict) and set(v)=={'origin','path','siteId','revision','selector','target'},'invalid-frame-request')
    revision,selector,target=v['revision'],v['selector'],v['target']
    check(isinstance(revision,str) and re.fullmatch(r'[a-f0-9]{64}',revision) and _path(target) and isinstance(selector,str) and re.fullmatch(r'iframe[.#][A-Za-z_][A-Za-z0-9_-]{0,32}',selector) and not _sensitive.search(selector),'invalid-frame-request')
    base={k:v[k] for k in ('origin','path','siteId')};current=list_frames(base)
    check(current['revision']==revision,'frame-source-changed')
    exact=[f for f in current['frames'] if f['selector']==selector and f['target']==target];check(len(exact)==1,'frame-source-changed')
    from ordinary_page_view import view
    child=view({'origin':v['origin'],'path':target,'siteId':v['siteId']},frame_proof={'parent':v['path'],'frame':exact[0]})
    return {'parentPath':v['path'],'revision':revision,'frame':exact[0],'view':{k:child[k] for k in ('path','list','fields','rows')}}
