import re
_DENY = re.compile(r"credential|password|passwd|username|session|token|secret|account|cookie|authori[sz]ation|api[-_]?key|private[-_]?key", re.I)
_PATH = re.compile(r"/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.html")
_CLASS = re.compile(r"[A-Za-z_][A-Za-z0-9_-]*")
_EDGE_KEYS = {"selector", "target"}

def _path_ok(path) -> bool:
    return (type(path) is str and len(path) <= 160
            and _PATH.fullmatch(path) is not None and _DENY.search(path) is None)

def _selector_ok(selector) -> bool:
    cls = selector[2:] if type(selector) is str and selector.startswith("a.") else ""
    return (1 <= len(cls) <= 33 and _CLASS.fullmatch(cls) is not None
            and _DENY.search(selector) is None)

def valid_approved_paths(paths, source, first_target, cap, selector) -> bool:
    if type(paths) is not list or type(cap) is not int or not 2 <= cap <= 30:
        return False
    if len(paths) != cap or not _selector_ok(selector):
        return False
    if not all(_path_ok(p) for p in paths) or len(set(paths)) != cap:
        return False
    return paths[0] == source and paths[1] == first_target

def declared_chain(grant, source, selector) -> list[str]:
    if type(grant) is not dict or not _selector_ok(selector):
        return []
    paths, views = grant.get("paths"), grant.get("publicViews")
    if type(paths) is not list or type(views) is not dict:
        return []
    allowed = {p for p in paths if _path_ok(p)}
    if not _path_ok(source) or source not in allowed or type(views.get(source)) is not dict:
        return []
    chain, seen = [source], {source}
    while len(chain) < 30:
        edge = views[chain[-1]].get("next")
        if type(edge) is not dict or set(edge) != _EDGE_KEYS or edge["selector"] != selector:
            break
        target = edge["target"]
        if (not _path_ok(target) or target not in allowed or target in seen
                or type(views.get(target)) is not dict):
            break
        chain.append(target)
        seen.add(target)
    return chain

def exact_approved_edges(grant, approved, selector) -> dict | None:
    if type(approved) is not list or len(approved)<2:
        return None
    if not valid_approved_paths(approved, approved[0], approved[1], len(approved), selector):
        return None
    chain = declared_chain(grant, approved[0], selector)
    if chain[:len(approved)] != approved:
        return None
    last = len(approved) - 1
    return {p: None if i == last else {"selector": selector, "target": approved[i + 1]}
            for i, p in enumerate(approved)}
