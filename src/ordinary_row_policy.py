"""Bounded local text-only record triggers, sharing the public Flow DSL ordering/AND-OR semantics.
Relative dates use only the immutable UTC anchor supplied by the ordinary task at its first confirmed start."""
from ordinary_task_core import check
import re
from datetime import datetime,timezone
from decimal import Decimal
OPS_TYPED={prefix+suffix for prefix in ('Int','Date') for suffix in ('GreaterThan','LessThan','GreaterThanOrEqual','LessThanOrEqual')}
_NUM_RE = re.compile(r'[¥￥$€£]?\s*[+-]?(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)(?:\.[0-9]+)?')
_NUM_STRIP_RE = re.compile(r'[¥￥$€£,\s]')
_DATE_RE = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[ T][0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,6})?)?(?:Z|[+-][0-9]{2}:[0-9]{2})?)?')
_OFFSET_RE = re.compile(r'[+-]([0-9]{2}):([0-9]{2})$')
def number(s):
    s=s.strip()
    if len(s)>96 or not _NUM_RE.fullmatch(s):return None
    return Decimal(_NUM_STRIP_RE.sub('',s))
def dateval(s):
    s=s.strip()
    if not _DATE_RE.fullmatch(s):return None
    offset=_OFFSET_RE.search(s)
    if offset and (int(offset[1])>23 or int(offset[2])>59):return None
    try:
        v=datetime.fromisoformat(s.replace('Z','+00:00'));return v if v.tzinfo else v.replace(tzinfo=timezone.utc)
    except ValueError:return None
OPS={'StringEqual','StringNotEqual','StringContains','StringNotContains','StringEmpty','StringNotEmpty'}
SEVERITY={'NotSave':1,'BreakLoop':2,'EndWorkflow':3}
def needs_reference(s):return any(c.get('dateBase') in ('CurrentTime','ZeroPoint') for r in s.get('rowRules',[]) for g in r['groups'] for c in g)
def valid_rules(rules,names,paged):
    check(isinstance(rules,list) and len(rules)<=12,'invalid-row-rules')
    cleaner_budget=0
    for r in rules:
        check(isinstance(r,dict) and set(r)=={'name','priority','action','loopLevel','groups'} and isinstance(r['name'],str) and 0<len(r['name'])<=60 and type(r['priority']) is int and -10000<=r['priority']<=10000 and r['action'] in SEVERITY and type(r['loopLevel']) is int and r['loopLevel'] in (0,1) and (r['loopLevel']==0 or (r['action']=='BreakLoop' and paged)),'unsupported-row-rule')
        check(isinstance(r['groups'],list) and 1<=len(r['groups'])<=8,'invalid-rule-groups')
        for group in r['groups']:
            check(isinstance(group,list) and 1<=len(group)<=8,'invalid-rule-conditions')
            for x in group:
                check(isinstance(x,dict) and {'field','op','value'}<=set(x)<={'field','op','value','cleaners','dateBase'} and isinstance(x['field'],str) and x['field'] in names and x['op'] in OPS|OPS_TYPED and isinstance(x['value'],str) and len(x['value'])<=120 and (('dateBase' not in x and (x['op'] not in OPS_TYPED or (number(x['value']) if x['op'].startswith('Int') else dateval(x['value'])) is not None)) or (x.get('dateBase') in ('CurrentTime','ZeroPoint') and x['op'].startswith('Date') and x['value']=='')),'unsupported-row-condition')
                ops=x.get('cleaners',[]);check(isinstance(ops,list) and len(ops)<=4,'unsupported-comparison-cleaner');cleaner_budget+=len(ops);check(cleaner_budget<=32,'unsupported-comparison-cleaner')
                for t in ops:
                    check(isinstance(t,dict) and ((t.get('type') in ('Trim','HtmlDecode') and set(t)=={'type'}) or (t.get('type')=='Replace' and set(t)=={'type','find','replace'} and isinstance(t['find'],str) and 0<len(t['find'].encode('utf-16-le'))<=256 and isinstance(t['replace'],str) and len(t['replace'])<=len(t['find']))),'unsupported-comparison-cleaner')
def matches(cond,row,reference=None):
    val=row[cond['field']].replace('\u00a0',' ');target=cond['value'];op=cond['op']
    if cond.get('cleaners'):
        from ordinary_value_cleaners import transform
        val=transform(val,cond['cleaners']) # compare a copy, never alter row or its fingerprint
    if op in OPS_TYPED:
        numeric=op.startswith('Int');conv=number if numeric else dateval;a=conv(val)
        if 'dateBase' in cond:
            check(reference is not None,'missing-date-reference');b=reference if cond['dateBase']=='CurrentTime' else reference.replace(hour=0,minute=0,second=0,microsecond=0)
        else:b=conv(target)
        if a is None or b is None:return None
        test=op[3:] if numeric else op[4:]
        return a>b if test=='GreaterThan' else a<b if test=='LessThan' else a>=b if test=='GreaterThanOrEqual' else a<=b
    if op=='StringEqual':return val==target
    if op=='StringNotEqual':return val!=target
    if op=='StringContains':return target in val
    if op=='StringNotContains':return target not in val
    return not val.strip() if op=='StringEmpty' else bool(val.strip())
class Rows:
    def __init__(self,s):
        self.reference=dateval(s['_referenceUtc']) if '_referenceUtc' in s else None
        self.rules=sorted(s.get('rowRules',[]),key=lambda r:(-r['priority'],-SEVERITY[r['action']]));self.data=[];self.visited=[];self.missing_count=0;self.dropped=0;self.uncomparable=0;self.end='';self.trigger=''
    def add(self,row):
        self.visited.append(row);marked=False
        def test(c):
            nonlocal marked
            verdict=matches(c,row,self.reference)
            if verdict is None and not marked:self.uncomparable+=1;marked=True
            return verdict is True
        for rule in self.rules:
            if any(all(test(c) for c in group) for group in rule['groups']):
                a=rule['action'];self.trigger=rule['name']
                if a=='NotSave':self.dropped+=1;return True
                self.end='row-workflow' if a=='EndWorkflow' else 'row-pager' if rule['loopLevel']==1 else 'row-list';return False
        self.data.append(row);return True
