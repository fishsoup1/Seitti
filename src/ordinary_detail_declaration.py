import re
_ERR = "view-detail-not-granted"
_TOKEN = r"[A-Za-z_][A-Za-z0-9_-]{0,32}"
_PATH = re.compile(r"/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.html")
_SEL = re.compile(rf"a\.{_TOKEN}")
_FIELD = re.compile(rf"(?:title|(?:h[1-6]|p|span|strong|time)[.#]{_TOKEN})")
_SENS = re.compile(
    r"password|passwd|credential|username|account|cookie|session|token|secret|"
    r"authori[sz]ation|api[-_. ]?key|private[-_. ]?key|密码|账号|帐号|账户|密钥|凭据|口令|验证码", re.I)
_RESERVED = frozenset((
    "__proto__ constructor prototype __definegetter__ __definesetter__ __lookupgetter__ "
    "__lookupsetter__ hasownproperty isprototypeof propertyisenumerable tolocalestring tostring "
    "valueof eval arguments await break case catch class const continue debugger default delete "
    "do else enum export extends false finally for function if implements import in instanceof "
    "interface let new null package private protected public return static super switch this "
    "throw true try typeof var void while with yield"
).split())

def _path_ok(value):
    return type(value) is str and len(value) <= 160 and _PATH.fullmatch(value) is not None

def declared_detail(grant, parent, raw):
    fail = ValueError(_ERR)
    if type(grant) is not dict or type(raw) is not dict or set(raw) != {"name", "selector"}:
        raise fail
    name, selector = raw["name"], raw["selector"]
    if type(name) is not str or not 1 <= len(name) <= 40 or name != name.strip():
        raise fail
    if any(not ((c.isascii() and (c.isalnum() or c in "_ .-")) or "\u3400" <= c <= "\u9fff") for c in name):
        raise fail
    if _SENS.search(name) or name.casefold() in _RESERVED:
        raise fail
    if type(selector) is not str or _SEL.fullmatch(selector) is None or _SENS.search(selector):
        raise fail
    paths = grant.get("paths")
    if not _path_ok(parent) or type(paths) is not list or any(type(p) is not str for p in paths):
        raise fail
    if parent not in paths:
        raise fail
    path_set, links = set(paths), grant.get("publicDetailLinks")
    if type(links) is not dict or parent not in links:
        raise fail
    targets = links[parent]
    if type(targets) is not list or not 1 <= len(targets) <= 64:
        raise fail
    if any(not _path_ok(t) or t == parent or t not in path_set for t in targets):
        raise fail
    if len(set(targets)) != len(targets):
        raise fail
    texts = grant.get("publicPageText")
    if type(texts) is not dict:
        raise fail
    target_fields = {}
    for target in targets:
        if target not in texts:
            raise fail
        fields = texts[target]
        if type(fields) is not list or not 1 <= len(fields) <= 64:
            raise fail
        if any(type(s) is not str for s in fields) or len(set(fields)) != len(fields):
            raise fail
        permitted = []
        for field in fields:
            if _SENS.search(field):
                raise fail
            if len(permitted) < 6 and _FIELD.fullmatch(field) is not None:
                permitted.append(field)
        if not permitted:
            raise fail
        target_fields[target] = tuple(permitted)
    return {"name": name, "selector": selector, "targetFields": target_fields}

