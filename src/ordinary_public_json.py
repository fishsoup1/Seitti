"""Explicitly publisher-declared scalar fields of an owned static JSON document. No JSONP, expressions, headers or scripts."""
import json,re
from decimal import Decimal
from ordinary_task_core import check,StopRun
bad=re.compile(r'password|credential|cookie|session|token|secret|authori[sz]ation|api.?key|private.?key|验证码|密码|密钥|凭据',re.I)
def public_path(p):
    if not isinstance(p,str) or len(p)>200:return False
    path,sep,query=p.partition('?')
    if not (re.fullmatch(r'/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.json',path) or re.fullmatch(r'/api/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+',path)):return False
    if not sep:return True
    names=set();parts=query.split('&')
    if not 1<=len(parts)<=3:return False
    for part in parts:
        m=re.fullmatch(r'(page|limit|offset)=(0|[1-9][0-9]{0,3})',part)
        if not m:return False
        k,n=m[1],int(m[2])
        if k in names or not (0 if k=='offset' else 1)<=n<={'offset':5000,'page':1000,'limit':250}[k]:return False
        names.add(k)
    return True
def pointer(p,empty=False):
    if p=='' and empty:return []
    check(isinstance(p,str) and len(p)<=180 and p.startswith('/'),'invalid-json-pointer')
    bits=p[1:].split('/');check(1<=len(bits)<=6 and all(re.fullmatch(r'[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff-]{0,47}',k) and k.lower() not in ('constructor','prototype','__proto__') and not bad.search(k) for k in bits),'invalid-json-pointer');return bits
def valid_json(s):
    check(set(s)<={'alerts','sourceTaskId','autoExport','format','name','origin','siteId','paths','engine','list','fields','timeoutMs','maxRowsPerPage','authorized','dedupeFields'} and s['engine'] in ('auto','scrapy'),'json-static-engine-only')
    pointer(s['list'],True);fs=s['fields'];check(isinstance(fs,list) and 1<=len(fs)<=12,'invalid-json-fields')
    for f in fs:
        check(isinstance(f,dict) and set(f)=={'name','selector'} and isinstance(f['name'],str) and 1<=len(f['name'])<=48 and f['name']==f['name'].strip() and not bad.search(f['name']) and f['name'].lower() not in ('constructor','prototype','__proto__'),'invalid-json-fields');pointer(f['selector'])
    check(len({f['name'] for f in fs})==len(fs)==len({f['selector'] for f in fs}),'invalid-json-fields')
    if 'dedupeFields' in s:
        keys=s['dedupeFields'];check(isinstance(keys,list) and 1<=len(keys)<=len(fs) and all(isinstance(k,str) and k in {f['name'] for f in fs} for k in keys) and len(set(keys))==len(keys),'invalid-dedup-fields')
def check_grant(g,s):
    m=g.get('publicJson');check(isinstance(m,dict),'json-schema-not-granted')
    for path in s['paths']:
        a=m.get(path);check(isinstance(a,dict) and set(a)=={'items','fields'} and a['items']==s['list'] and isinstance(a['fields'],list) and 1<=len(a['fields'])<=64 and all(isinstance(f,str) for f in a['fields']) and all(f['selector'] in a['fields'] for f in s['fields']),'json-schema-not-granted')
def member(obj,bits):
    for key in bits:
        check(isinstance(obj,dict) and key in obj,'json-missing-key');obj=obj[key]
    return obj
def pairs(values):
    d={};check(len(values)<=4096,'json-object-too-wide')
    for k,v in values:check(k not in d,'json-duplicate-key');d[k]=v
    return d
def collect_json(body,s):
    from ordinary_row_policy import Rows
    def invalid(_):raise StopRun('invalid-public-json')
    try:data=json.loads(body.decode('utf-8-sig'),object_pairs_hook=pairs,parse_float=Decimal,parse_constant=invalid)
    except (ValueError,UnicodeError,RecursionError):raise StopRun('invalid-public-json')
    rows=member(data,pointer(s['list'],True));check(isinstance(rows,list) and len(rows)<=250,'json-array-or-size');out=Rows(s);fields=[(f['name'],pointer(f['selector'])) for f in s['fields']]
    for item in rows[:s.get('maxRowsPerPage',250)]:
        check(isinstance(item,dict),'json-item-not-object');row={}
        for name,path in fields:
            v=member(item,path);check(v is None or type(v) in (str,bool,int,Decimal),'json-field-not-scalar')
            v='' if v is None else ('true' if v else 'false') if type(v) is bool else str(v)
            check(len(v)<=4096,'json-field-size');row[name]=v
        out.add(row)
    return out
