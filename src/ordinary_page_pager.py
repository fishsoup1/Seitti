"""Exact publisher-authorized edges for finite, explicitly started ordinary pagination. No requests here."""
import re
from ordinary_task_core import check
from ordinary_detail_preview import public_path
SEL=re.compile(r'(?:a|button)\.[A-Za-z_][A-Za-z0-9_-]{0,32}')
def edge(grant,path):
    views=grant.get('publicViews');cfg=views.get(path) if isinstance(views,dict) else None
    check(isinstance(cfg,dict),'next-link-not-granted')
    if 'next' not in cfg:return None
    n=cfg['next'];check(isinstance(n,dict) and set(n)=={'selector','target'} and isinstance(n['selector'],str) and SEL.fullmatch(n['selector']) and public_path(n['target']) and n['target']!=path and n['target'] in grant['paths'] and isinstance(views.get(n['target']),dict),'next-link-not-granted')
    return n
def task_edges(grant,s):
    first=s['paths'][0];sel=s['pagination']['next'];target=s['pagination']['declaredTarget']
    approved=s['pagination'].get('approvedPaths')
    if approved is not None:
        from ordinary_pager_chain import exact_approved_edges
        edges=exact_approved_edges(grant,approved,sel);check(edges is not None,'approved-pager-path-changed');s['_viewEdges']=edges;return
    edges={};at=first
    for _ in range(s['pagination']['maxPages']):
        if at in edges:break
        n=edge(grant,at);edges[at]=n
        if n is None:break
        check(n['selector']==sel,'next-link-not-granted');at=n['target']
    from ordinary_append_task import active,grant_views
    if active(s):grant_views(grant,s,edges)
    check(edges[first] and edges[first]['target']==target,'next-link-not-granted');s['_viewEdges']=edges
