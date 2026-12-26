"""Inert value transforms for ordinary projected text fields. No page calls or executable user content."""
from html import unescape
from ordinary_task_core import check
def validate(ops):
    check(isinstance(ops,list) and len(ops)<=20,'invalid-field-cleaners')
    args={'Trim':set(),'HtmlDecode':set(),'Replace':{'find','replace'},'AddPrefix':{'prefix'},'AddSuffix':{'suffix'}}
    for op in ops:
        check(isinstance(op,dict) and isinstance(op.get('type'),str) and op['type'] in args and set(op)-{'type'}<=args[op['type']] and all(isinstance(val,str) and len(val)<=256 for key,val in op.items() if key!='type'),'invalid-field-cleaners')

def transform(value,ops):
    for op in ops:
        k=op['type']
        if k=='Trim':value=value.replace('\u00a0',' ').strip()
        elif k=='HtmlDecode':value=unescape(value)
        elif k=='AddPrefix':value=op.get('prefix','')+value
        elif k=='AddSuffix':value+=op.get('suffix','')
        elif k=='Replace':
            find=op.get('find','');replacement=op.get('replace','')
            if find:
                n=value.count(find);check(len(value)+n*(len(replacement)-len(find))<=4096,'field-cleaner-output-limit');value=value.replace(find,replacement)
        check(len(value)<=4096,'field-cleaner-output-limit')
    return value
