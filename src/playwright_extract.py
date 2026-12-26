# -*- coding: utf-8 -*-
"""Cleaners, triggers, locators, and field extraction helpers for Playwright driver."""

import datetime
from functools import lru_cache
import html as html_lib
import re

_NUM_STRIP_RE = re.compile(r"[^0-9.\-]")


@lru_cache(maxsize=256)
def _compile_re(pattern: str, flags: int):
    return re.compile(pattern, flags)

def _apply_cleaner(raw: str, op: dict) -> str:
    val = str(raw or "")
    kind = op.get("type")
    if kind == "Trim":
        return val.replace("\u00a0", " ").strip()
    if kind == "Replace":
        find = str(op.get("find") or "")
        return val.replace(find, str(op.get("replace") or "")) if find else val
    if kind == "RegReplace":
        pat = str(op.get("pattern") or "")
        if not pat or len(val) > 65536:
            return val
        try:
            flags = re.IGNORECASE if op.get("ignoreCase") else 0
            return _compile_re(pat, flags).sub(str(op.get("replace") or ""), val)
        except re.error:
            return val
    if kind == "RegMatch":
        pat = str(op.get("pattern") or "")
        if not pat or len(val) > 65536:
            return ""
        try:
            flags = re.IGNORECASE if op.get("ignoreCase") else 0
            compiled = _compile_re(pat, flags)
            if op.get("matchAll"):
                items = [
                    m.group(1) if m.groups() else m.group(0)
                    for m in compiled.finditer(val)
                ]
                return str(op.get("joinWith") or ",").join(items)
            m = compiled.search(val)
            if not m:
                return ""
            return m.group(1) if m.groups() else m.group(0)
        except re.error:
            return ""
    if kind == "AddPrefix":
        return str(op.get("prefix") or "") + val
    if kind == "AddSuffix":
        return val + str(op.get("suffix") or "")
    if kind == "HtmlDecode":
        return html_lib.unescape(val)
    if kind in ("FormatDateTime", "FormatTimestamp", "FormatTimeZone"):
        dt = None
        if kind == "FormatTimestamp":
            try:
                num = float(val.strip())
                unit = op.get("unit") or "auto"
                if unit == "ms" or (unit == "auto" and abs(num) >= 1e11):
                    num /= 1000.0
                dt = datetime.datetime.fromtimestamp(num, tz=datetime.timezone.utc)
            except Exception:
                return val
        else:
            s = val.strip()
            if s.endswith("Z"):
                s = s[:-1] + "+00:00"
            try:
                dt = datetime.datetime.fromisoformat(s)
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=datetime.timezone.utc)
            except Exception:
                return val
        if kind == "FormatTimeZone":
            offset_min = int(op.get("offsetMinutes") or 0)
            dt = dt.astimezone(
                datetime.timezone(datetime.timedelta(minutes=offset_min))
            )
        else:
            offset_min = op.get("offsetMinutes")
            if offset_min is not None:
                dt = dt.astimezone(
                    datetime.timezone(datetime.timedelta(minutes=int(offset_min)))
                )
        fmt = str(op.get("format") or "YYYY-MM-DD HH:mm:ss")
        return (
            fmt.replace("YYYY", f"{dt.year:04d}")
            .replace("MM", f"{dt.month:02d}")
            .replace("DD", f"{dt.day:02d}")
            .replace("HH", f"{dt.hour:02d}")
            .replace("mm", f"{dt.minute:02d}")
            .replace("ss", f"{dt.second:02d}")
        )
    return val


def _apply_cleaners(raw: str, cleaners: list) -> str:
    val = str(raw or "")
    for op in cleaners or []:
        val = _apply_cleaner(val, op)
    return val


def _eval_condition(cond: dict, row: dict) -> bool:
    field = str(cond.get("field") or "")
    val = str(row.get(field) or "")
    for op in cond.get("cleaners") or []:
        val = _apply_cleaner(val, op)
    sym = cond.get("op")
    target = str(cond.get("value") or "")
    if sym == "StringEqual":
        return val == target
    if sym == "StringNotEqual":
        return val != target
    if sym == "StringContains":
        return target in val
    if sym == "StringNotContains":
        return target not in val
    if sym == "StringEmpty":
        return val.strip() == ""
    if sym == "StringNotEmpty":
        return val.strip() != ""
    if sym in (
        "IntGreaterThan",
        "IntLessThan",
        "IntGreaterThanOrEqual",
        "IntLessThanOrEqual",
    ):
        try:
            a = float(_NUM_STRIP_RE.sub("", val))
            b = float(target)
        except Exception:
            return False
        if sym == "IntGreaterThan":
            return a > b
        if sym == "IntLessThan":
            return a < b
        if sym == "IntGreaterThanOrEqual":
            return a >= b
        return a <= b
    return False


def _eval_triggers(triggers: list, row: dict) -> tuple[str, int, str]:
    enabled = [t for t in (triggers or []) if t.get("enabled")]
    if len(enabled) > 1:
        severity = {"EndWorkflow": 3, "BreakLoop": 2, "NotSave": 1, "UploadExtractedData": 0}
        enabled.sort(
            key=lambda t: (
                int(t.get("priority") or 0),
                severity.get(t.get("action") or "UploadExtractedData", 0),
            ),
            reverse=True,
        )
    for trg in enabled:
        groups = trg.get("groups") or []
        matched = False
        for grp in groups:
            conds = grp.get("conditions") or []
            if conds and all(_eval_condition(c, row) for c in conds):
                matched = True
                break
        if matched:
            return (
                str(trg.get("action") or "UploadExtractedData"),
                int(trg.get("loopLevel") or 0),
                str(trg.get("name") or ""),
            )
    return ("UploadExtractedData", 0, "")


def _to_pw_selector(kind: str, sel: str) -> str:
    s = (sel or "").strip()
    if not s:
        return ""
    if kind == "xpath":
        return s if s.startswith("xpath=") else f"xpath={s}"
    return f"css={s}"


def _resolve_frame_root(page, cfg: dict):
    chain = list(cfg.get("frameChain") or [])
    if not chain and cfg.get("inIframe") and cfg.get("iframeSelector"):
        chain = [str(cfg.get("iframeSelector"))]
    ctx = page
    for hop in chain[:4]:
        h = str(hop or "").strip()
        if h:
            ctx = ctx.frame_locator(_to_pw_selector("css", h))
    return ctx


def _build_semantic_locator(root, sem: dict):
    if not isinstance(sem, dict):
        return None
    strat = str(sem.get("strategy") or "").strip()
    val = str(sem.get("value") or "").strip()
    if not strat or not val:
        return None
    exact = bool(sem.get("exact", False))
    loc = None
    if strat == "role":
        name = str(sem.get("name") or "").strip() or None
        loc = root.get_by_role(val, name=name, exact=exact)
    elif strat == "label":
        loc = root.get_by_label(val, exact=exact)
    elif strat == "placeholder":
        loc = root.get_by_placeholder(val, exact=exact)
    elif strat == "testId":
        loc = root.get_by_test_id(val)
    elif strat == "text":
        loc = root.get_by_text(val, exact=exact)
    if loc is not None and sem.get("hasText"):
        loc = loc.filter(has_text=str(sem.get("hasText")))
    return loc


_FINGERPRINT_REL_JS = """
(rootNode, arg) => {
  const { fp, extractType, attrName, threshold } = arg;
  const scope = rootNode && rootNode.nodeType === 1 ? rootNode : document.body;
  if (!scope || !fp) return null;
  const inlineSet = new Set(['span','strong','b','em','i','small','div','p','dd']);
  const headSet = new Set(['h1','h2','h3','h4','h5','h6']);
  const skipSet = new Set(['script','style','noscript','nav','footer']);
  const safeAttrs = ['itemprop','role','data-testid','data-test-id','data-qa','data-field','rel','type'];
  const transientRe = /^(?:active|selected|hover|focus|open|disabled|first|last|even|odd|current|loading|skeleton|hidden|visible)$/i;
  const hashRe = /^(?:css-[a-z0-9]{4,}|sc-[a-zA-Z0-9_-]{4,}|jsx-\\d{4,}|svelte-[a-z0-9]{4,}|go\\d{5,}|jss\\d+|astro-[a-z0-9]{5,}|tw-[a-z0-9_-]+|_[a-zA-Z0-9]{5,}|[0-9a-f]{6,})$/i;
  const moduleRe = /(?:__[a-zA-Z0-9]{5,}|_[a-f0-9]{5,})(?:_\\d+)?$/i;
  const tailwindLayout = /^(?:flex|inline-flex|grid|inline-grid|block|inline-block|contents|flow-root|relative|absolute|fixed|sticky|static|truncate|antialiased|italic|underline|uppercase|lowercase|capitalize|sr-only|container)$/;
  const tailwindSpacing = /^-?(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y|w|h|min-w|max-w|min-h|max-h|size|top|right|bottom|left|inset|z|order|col-span|row-span|col-(?:xs|sm|md|lg|xl|xxl))-(?:\\d+|auto|full|screen|px|min|max|fit)$/i;
  const tailwindStyle = /^(?:text|bg|border|ring|shadow|rounded|font|leading|tracking|opacity|items|justify|content|self|place|overflow|cursor|select|transition|duration|ease)-(?:xs|sm|base|lg|xl|\\d+xl|none|tight|normal|wide|light|medium|semibold|bold|extrabold|left|center|right|start|end|between|around|evenly|stretch|auto|hidden|scroll|pointer|all|colors|\\d{2,3}|white|black|transparent|current|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\\d{2,3})$/;
  const bizRe = /\\d{4,}|[0-9a-f]{8,}|[A-Z]{2,}-\\d+|https?:\\/\\/|\\/[^\\s'"]+\\/|@|[¥$€£]/i;
  const isBadClass = t => {
    const s = String(t || '').trim();
    if (!s || s.length > 44) return true;
    if (/[:[\\]\\/!]/.test(s)) return true;
    if (transientRe.test(s)) return true;
    if (hashRe.test(s) || moduleRe.test(s)) return true;
    return tailwindLayout.test(s) || tailwindSpacing.test(s) || tailwindStyle.test(s);
  };
  const classify = raw => {
    const s = String(raw || '').replace(/\\s+/g, ' ').trim();
    if (!s) return 'empty';
    if (/[¥$€£]|(?:RMB|USD|CNY)\\s*\\d/i.test(s)) return 'currency';
    if (/^\\d{4}[-/年]\\d{1,2}/.test(s)) return 'date';
    if (/^https?:\\/\\//i.test(s)) return 'url_like';
    if (/^[+-]?\\d+(?:[.,]\\d+)?%?$/.test(s)) return 'numeric';
    if (s.length <= 12) return 'short_label';
    if (s.length <= 80) return 'title_phrase';
    return 'long_body';
  };
  const relDepth = c => { let d = 0, cur = c; while (cur && cur !== scope && d < 16) { d++; cur = cur.parentElement; } return d; };
  const scoreOf = c => {
    const cTag = c.localName;
    if (fp.hasSrc && cTag !== 'img' && !c.hasAttribute('src')) return 0;
    if (!fp.hasSrc && cTag === 'img') return 0;
    let tagScore = 0;
    if (cTag === fp.tag) tagScore = 1;
    else if (inlineSet.has(cTag) && inlineSet.has(fp.tag)) tagScore = 0.65;
    else if (headSet.has(cTag) && headSet.has(fp.tag)) tagScore = 0.75;
    else return 0;
    const candHref = c.hasAttribute('href');
    const candSrc = c.hasAttribute('src');
    if (Boolean(fp.hasHref) !== candHref) return 0;
    const hrefScore = Boolean(fp.hasHref) === candHref ? 1 : 0;
    const srcScore = Boolean(fp.hasSrc) === candSrc ? 1 : 0;
    const candPat = classify(c.textContent || '');
    let patScore = 0;
    if (!fp.textPattern || candPat === fp.textPattern) patScore = 1;
    else if ((fp.textPattern === 'short_label' && candPat === 'title_phrase') || (fp.textPattern === 'title_phrase' && candPat === 'short_label')) patScore = 0.4;
    const parent = c.parentElement;
    const pMatch = fp.parentTag && parent && parent.localName === fp.parentTag ? 1 : 0;
    const gpMatch = fp.grandParentTag && parent && parent.parentElement && parent.parentElement.localName === fp.grandParentTag ? 1 : 0;
    const candDepth = relDepth(c);
    const depthSim = typeof fp.depth === 'number' ? Math.max(0, 1 - Math.abs(candDepth - fp.depth) / 4) : 0.7;
    const siblings = parent ? Array.from(parent.children) : [];
    const candIdx = Math.max(0, siblings.indexOf(c));
    const idxSim = typeof fp.childIndex === 'number' ? Math.max(0, 1 - Math.abs(candIdx - fp.childIndex) / 4) : 0.7;
    let sibOverlap = 0.5;
    if (Array.isArray(fp.siblingTags) && fp.siblingTags.length > 0 && siblings.length > 0) {
      const refSet = new Set(fp.siblingTags);
      const hit = siblings.slice(0, 8).filter(s => refSet.has(s.localName)).length;
      sibOverlap = hit / Math.max(fp.siblingTags.length, Math.min(8, siblings.length));
    }
    let attrClassBonus = 0;
    const fpAttrEntries = Object.entries(fp.stableAttrs || {});
    if (fpAttrEntries.length > 0) {
      const matched = fpAttrEntries.filter(([k, v]) => c.getAttribute(k) === v).length;
      attrClassBonus = (matched / fpAttrEntries.length) * 0.15;
    }
    if (attrClassBonus === 0) {
      const cCls = new Set(Array.from(c.classList).filter(x => !isBadClass(x)));
      const fpCls = fp.stableClasses || [];
      if (fpCls.length > 0 && cCls.size > 0) {
        const overlap = fpCls.filter(x => cCls.has(x)).length;
        if (overlap > 0) attrClassBonus = (overlap / fpCls.length) * 0.15;
      }
      if (attrClassBonus === 0 && c.children.length <= 1) attrClassBonus = 0.07;
    }
    const base = tagScore * 0.22 + hrefScore * 0.1 + srcScore * 0.04 + patScore * 0.14 + pMatch * 0.08 + gpMatch * 0.05 + depthSim * 0.07 + idxSim * 0.08 + sibOverlap * 0.07 + attrClassBonus;
    let hasCtx = false, ctx = 0;
    if (parent && fp.parentAttrs && Object.keys(fp.parentAttrs).length > 0) {
      hasCtx = true;
      const entries = Object.entries(fp.parentAttrs);
      const matched = entries.filter(([k, v]) => (parent.getAttribute(k) || '') === v).length;
      ctx += (matched / entries.length) * 0.4;
    }
    if (parent && fp.parentTextPattern) {
      hasCtx = true;
      if (classify(parent.textContent || '') === fp.parentTextPattern) ctx += 0.3;
    }
    if (parent && Array.isArray(fp.ancestors) && fp.ancestors.length > 0) {
      hasCtx = true;
      const refChain = fp.ancestors.slice(0, 6);
      const candChain = [];
      let cur = parent;
      while (cur && candChain.length < 6 && cur.localName !== 'body' && cur.localName !== 'html') { candChain.push(cur.localName); cur = cur.parentElement; }
      let hits = 0;
      for (let i = 0; i < refChain.length; i++) if (candChain[i] === refChain[i]) hits++;
      ctx += (hits / Math.max(refChain.length, candChain.length, 1)) * 0.3;
    }
    const total = hasCtx ? base * 0.88 + Math.min(1, ctx) * 0.12 : base;
    return Math.round(Math.min(1, total) * 1000) / 1000;
  };
  let best = null, bestScore = 0, tied = 0, scanned = 0;
  for (const c of scope.querySelectorAll('*')) {
    scanned++;
    if (scanned > 5000) break;
    if (skipSet.has(c.localName)) continue;
    const s = scoreOf(c);
    if (s > bestScore + 1e-9) { best = c; bestScore = s; tied = 1; }
    else if (best && Math.abs(s - bestScore) <= 1e-9 && s > 0) tied++;
  }
  if (!best || bestScore < (threshold || 0.66)) return null;
  const xpathOf = (el, stop) => {
    const parts = [];
    let cur = el, guard = 0;
    while (cur && cur !== stop && cur.nodeType === 1 && cur.localName !== 'body' && cur.localName !== 'html' && guard < 24) {
      let idx = 1, sib = cur.previousElementSibling;
      while (sib) { if (sib.localName === cur.localName) idx++; sib = sib.previousElementSibling; }
      parts.unshift(cur.localName + '[' + idx + ']');
      cur = cur.parentElement; guard++;
    }
    return (stop ? './' : '//') + (parts.join('/') || '.');
  };
  const pick = n => {
    if (!n) return '';
    const h = (location.protocol.startsWith('http') && n.href) ? n.href : (n.getAttribute('href') || '');
    const s = (location.protocol.startsWith('http') && n.src) ? n.src : (n.getAttribute('src') || n.getAttribute('data-src') || '');
    return h || s || '';
  };
  let value = '';
  if (extractType === 'ExtractHref') value = best.getAttribute('href') || '';
  else if (extractType === 'ExtractSrc') value = best.getAttribute('src') || '';
  else if (extractType === 'ExtractValue' || extractType === 'ExtractTextAreaValue') value = best.value || best.getAttribute('value') || '';
  else if (['ExtractDownloadFile','ExtractImageLink','ExtractVideoLink','ExtractAudioLink','ExtractDocumentLink'].includes(extractType)) {
    value = pick(best) || pick(best.querySelector('a[href], img[src], video[src], audio[src], source[src]'));
  } else if (extractType === 'ExtractReviewCount') {
    const m = String(best.innerText || best.textContent || '').match(/(\\d[\\d,]*)/);
    value = m ? m[1].replace(/,/g, '') : '';
  } else if (extractType === 'ExtractHtml') value = best.innerHTML || '';
  else if (extractType === 'ExtractOuterHtml') value = best.outerHTML || '';
  else if (extractType === 'ExtractCustomizeField' && attrName) value = best.getAttribute(attrName) || '';
  else value = best.innerText || best.textContent || '';
  return { value: String(value || ''), score: bestScore, tied: tied, absXPath: xpathOf(best, null), relXPath: xpathOf(best, scope) };
}
"""


def _read_locator(loc, extract_type: str, attr_name: str = "") -> str:
    if loc.count() == 0:
        raise LookupError("not found")
    first = loc.first
    if extract_type == "ExtractHref":
        raw = str(first.evaluate("el => (location.protocol.startsWith('http') && el.href) ? el.href : (el.getAttribute('href') || '')") or "")
        return "" if re.match(r"^\s*(javascript|data|vbscript):", raw, re.I) else raw
    if extract_type == "ExtractSrc":
        raw = str(first.evaluate("el => (location.protocol.startsWith('http') && el.src) ? el.src : (el.getAttribute('src') || '')") or "")
        return "" if re.match(r"^\s*(javascript|data|vbscript):", raw, re.I) else raw
    if extract_type in ("ExtractValue", "ExtractTextAreaValue"):
        try:
            return str(first.input_value() or "")
        except Exception:
            return str(first.inner_text() or "")
    if extract_type in (
        "ExtractDownloadFile",
        "ExtractImageLink",
        "ExtractVideoLink",
        "ExtractAudioLink",
        "ExtractDocumentLink",
    ):
        raw = str(
            first.evaluate(
                """el => {
                  const pick = n => {
                    if (!n) return '';
                    const h = (location.protocol.startsWith('http') && n.href) ? n.href : (n.getAttribute('href') || '');
                    const s = (location.protocol.startsWith('http') && n.src) ? n.src : (n.getAttribute('src') || n.getAttribute('data-src') || '');
                    return h || s || '';
                  };
                  const direct = pick(el);
                  if (direct) return direct;
                  const inner = el.querySelector('a[href], img[src], video[src], audio[src], source[src]');
                  return pick(inner);
                }"""
            )
            or ""
        )
        return "" if re.match(r"^\s*(javascript|data|vbscript):", raw, re.I) else raw
    if extract_type == "ExtractReviewCount":
        raw_txt = str(first.inner_text() or "").strip()
        m = re.search(r"(\d[\d,]*)", raw_txt)
        return m.group(1).replace(",", "") if m else raw_txt
    if extract_type == "ExtractHtml":
        return str(first.inner_html() or "")
    if extract_type == "ExtractOuterHtml":
        return str(first.evaluate("el => el.outerHTML") or "")
    if extract_type in ("ExtractCleanMarkdown", "ExtractFitMarkdown"):
        fit = extract_type == "ExtractFitMarkdown"
        md_js = """
        (el, fit) => {
          const clone = el.cloneNode(true);
          for (const b of clone.querySelectorAll('script,style,noscript,nav,footer,aside,svg')) b.remove();
          if (fit) {
            for (const d of Array.from(clone.querySelectorAll('div,section,ul'))) {
              const t = (d.textContent || '').replace(/\\s+/g,' ').trim();
              if (t.length > 0 && t.length < 240) {
                const links = Array.from(d.querySelectorAll('a'));
                const ac = links.reduce((s,a)=>s+((a.textContent||'').trim().length),0);
                if (links.length >= 3 && ac / t.length > 0.62) d.remove();
              }
            }
          }
          const lines = [];
          for (const n of clone.querySelectorAll('h1,h2,h3,h4,p,li,pre')) {
            const tx = (n.textContent || '').replace(/\\s+/g,' ').trim();
            if (!tx) continue;
            if (/^h[1-4]$/i.test(n.localName)) lines.push('#'.repeat(Number(n.localName[1])) + ' ' + tx);
            else if (n.localName === 'li') lines.push('- ' + tx);
            else if (n.localName === 'pre') lines.push('```\\n' + n.textContent.trim() + '\\n```');
            else lines.push(tx);
          }
          return lines.length ? lines.join('\\n\\n') : (clone.textContent || '').replace(/\\s+/g,' ').trim();
        }
        """
        return str(first.evaluate(md_js, fit) or "")
    if extract_type == "ExtractMultiLineMerge":
        parts = loc.evaluate_all("els => els.slice(0, 40).map(e => String(e.innerText || '').trim()).filter(Boolean)")
        return "\n".join(str(p) for p in (parts or []))
    if extract_type == "ExtractMediaLinks":
        urls = first.evaluate("""el => {
            const out = new Set();
            const add = u => {
              const s = String(u || '').trim();
              if (s && !/^\\s*(javascript|data|vbscript):/i.test(s)) out.add(s);
            };
            add(el.getAttribute('src'));
            add(el.getAttribute('href'));
            for (const m of el.querySelectorAll('img[src],video[src],audio[src],source[src],a[href]')) {
              add(m.getAttribute('src'));
              add(m.getAttribute('href'));
            }
            return Array.from(out).join(', ');
        }""")
        return str(urls or "")
    if extract_type == "ExtractCustomizeField" and attr_name:
        return str(first.get_attribute(attr_name) or "")
    return str(first.inner_text() or "")


_COMPLEX_MULTI_EXTRACT_TYPES = frozenset({
    "ExtractCleanMarkdown",
    "ExtractFitMarkdown",
    "ExtractMediaLinks",
    "ExtractMultiLineMerge",
    "ExtractDownloadFile",
    "ExtractImageLink",
    "ExtractVideoLink",
    "ExtractAudioLink",
    "ExtractDocumentLink",
})


def _read_multi_locator(loc, extract_type: str, attr_name: str, join_with: str) -> str:
    if extract_type not in _COMPLEX_MULTI_EXTRACT_TYPES:
        vals = loc.evaluate_all(
            """(els, cfg) => {
              const et = cfg.et;
              const attr = cfg.attr;
              const safeUrl = raw => /^\\s*(javascript|data|vbscript):/i.test(raw) ? '' : raw;
              const isHttp = location.protocol.startsWith('http');
              const out = [];
              const limit = Math.min(els.length, 200);
              for (let i = 0; i < limit; i++) {
                const el = els[i];
                let v = '';
                if (et === 'ExtractHtml') v = el.innerHTML || '';
                else if (et === 'ExtractOuterHtml') v = el.outerHTML || '';
                else if (et === 'ExtractHref') v = safeUrl(String((isHttp && el.href) ? el.href : (el.getAttribute('href') || '')));
                else if (et === 'ExtractSrc') v = safeUrl(String((isHttp && el.src) ? el.src : (el.getAttribute('src') || '')));
                else if (et === 'ExtractValue' || et === 'ExtractTextAreaValue') {
                  const tag = el.tagName;
                  v = ('value' in el && (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')) ? String(el.value ?? '') : String(el.innerText || '');
                } else if (et === 'ExtractReviewCount') {
                  const raw = String(el.innerText || '').trim();
                  const m = raw.match(/(\\d[\\d,]*)/);
                  v = m ? m[1].replace(/,/g, '') : raw;
                } else if (et === 'ExtractCustomizeField' && attr) {
                  v = String(el.getAttribute(attr) || '');
                } else {
                  v = String(el.innerText || '');
                }
                v = v.trim();
                if (v) out.push(v);
              }
              return out;
            }""",
            {"et": extract_type, "attr": attr_name},
        )
        return join_with.join(str(v) for v in (vals or []))
    parts = []
    for idx in range(min(loc.count(), 200)):
        val = str(_read_locator(loc.nth(idx), extract_type, attr_name) or "").strip()
        if val:
            parts.append(val)
    return join_with.join(parts)


def _resolve_field(page, scope_loc, field: dict, heal_sink: list | None = None) -> str:
    et = str(field.get("extractType") or "ExtractText")
    attr_name = str(field.get("attributeName") or field.get("attrName") or "")
    multiple = bool(field.get("multiple"))
    join_with = str(field.get("joinWith") if field.get("joinWith") is not None else ", ")
    def read_field(loc):
        if multiple:
            return _read_multi_locator(loc, et, attr_name, join_with)
        return _read_locator(loc, et, attr_name)
    if et == "ExtractPageURL":
        return page.url
    if et == "ExtractPageTitle":
        return page.title()
    if et == "ExtractPageDescription":
        return str(page.evaluate("() => (document.querySelector('meta[name=\"description\"]') || {}).content || ''") or "")
    if et == "ExtractPageKeywords":
        return str(page.evaluate("() => (document.querySelector('meta[name=\"keywords\"]') || {}).content || ''") or "")
    if et == "ExtractPageSource":
        return str(page.content() or "")
    if et == "GenerateFixedValue":
        return str(field.get("fixedValue") or "")
    if et == "GenerateCurrentDateTime":
        return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    kind = str(field.get("selectorKind") or (field.get("locator") or {}).get("kind") or "css")
    frame_root = _resolve_frame_root(page, field)
    eff_scope = scope_loc if (frame_root is page and scope_loc is not None) else None

    candidates = []
    if field.get("useRelative") and eff_scope is not None and field.get("relativeSelector"):
        candidates.append((eff_scope, str(field.get("relativeSelector"))))
    if not field.get("useRelative") and field.get("absSelector"):
        candidates.append((frame_root, str(field.get("absSelector"))))
    if not candidates and isinstance(field.get("locator"), dict) and field["locator"].get("value"):
        loc_val = str(field["locator"]["value"])
        candidates.append((eff_scope if eff_scope is not None else frame_root, loc_val))
    if field.get("useBackup"):
        if field.get("useBackupRelative") and eff_scope is not None and field.get("backupRelativeSelector"):
            candidates.append((eff_scope, str(field.get("backupRelativeSelector"))))
        if not field.get("useBackupRelative") and field.get("backupAbsSelector"):
            candidates.append((frame_root, str(field.get("backupAbsSelector"))))

    for root, sel in candidates:
        pw_sel = _to_pw_selector(kind, sel)
        if not pw_sel:
            continue
        try:
            loc = root.locator(pw_sel)
            val = read_field(loc)
            if val != "":
                return val
        except Exception:
            continue

    # Tier 3: Semantic Landmark Locator
    if field.get("semantic"):
        try:
            sem_root = eff_scope if (field.get("useRelative") and eff_scope is not None) else frame_root
            sem_loc = _build_semantic_locator(sem_root, field.get("semantic") or {})
            if sem_loc is not None:
                val = read_field(sem_loc)
                if val != "":
                    return val
        except Exception:
            pass

    # Tier 5: Adaptive ElementFingerprint Relocation
    if field.get("fingerprint") and field.get("adaptiveHeal", True) is not False:
        try:
            arg = {
                "fp": field.get("fingerprint"),
                "extractType": et,
                "attrName": attr_name,
                "threshold": 0.66,
            }
            healed = None
            if field.get("useRelative") and eff_scope is not None:
                healed = eff_scope.evaluate(_FINGERPRINT_REL_JS, arg)
            else:
                healed = frame_root.locator("body").evaluate(_FINGERPRINT_REL_JS, arg)
            if isinstance(healed, dict):
                healed_val = str(healed.get("value") or "")
                if healed_val != "":
                    if heal_sink is not None:
                        old_sel = (
                            str(field.get("relativeSelector") or "")
                            if field.get("useRelative")
                            else str(field.get("absSelector") or (field.get("locator") or {}).get("value") or "")
                        )
                        heal_sink.append(
                            {
                                "fieldName": str(field.get("name") or field.get("displayName") or field.get("id") or "未命名字段"),
                                "fieldId": str(field.get("id") or ""),
                                "oldSelector": old_sel,
                                "suggestedAbsXPath": str(healed.get("absXPath") or ""),
                                "suggestedRelXPath": str(healed.get("relXPath") or ""),
                                "score": float(healed.get("score") or 0),
                                "tied": int(healed.get("tied") or 1),
                                "engine": "playwright",
                            }
                        )
                    return healed_val
            elif healed:
                return str(healed)
        except Exception:
            pass

    raise LookupError("element not found")


def _query_json_path(root, raw_expr: str):
    expr = str(raw_expr or "").strip()
    if expr.startswith("$."):
        expr = expr[2:]
    elif expr == "$":
        expr = ""
    if not expr:
        return root
    tokens = [t.strip() for t in expr.replace("[*]", ".[]").split(".") if t.strip()]

    def step(cur, idx: int):
        if idx >= len(tokens) or cur is None:
            return cur
        tok = tokens[idx]
        if tok == "[]":
            if not isinstance(cur, list):
                return []
            return [step(item, idx + 1) for item in cur]
        if isinstance(cur, list):
            return [v for v in (step(item, idx) for item in cur) if v is not None]
        if isinstance(cur, dict):
            return step(cur.get(tok), idx + 1)
        return None

    return step(root, 0)
