/*!
 * Adapted from yetone/magpie (https://github.com/yetone/magpie).
 * Upstream: internal/gui/assets/{panelcompact.js,app.js,app.css}.
 * Actual port revision unknown. Upstream code retains the MIT license.

MIT License

Copyright (c) 2026 yetone

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
// Subscription allowance cards ported from Magpie's quota panel.
// Source: yetone/magpie internal/gui/assets/{panelcompact.js,app.js,app.css}
// (quotaNoShare, quotaFill, quotaText, quotaCount, winName, quotaWindows,
// balanceRow/balanceShown/balanceMeter/balanceText, resetClock/untilText,
// resetText/resetTip, elapsedMark/markerMark, planName/planTerm).
// The renderer follows the allowance-card layout of Magpie's quota panel
// (yetone/magpie internal/gui/assets/{panelcompact.js,app.js,app.css}) and
// reads the quota objects produced by OpenSilk's own local provider probes.

const countFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const PLAN_NAMES = {
  self_serve_business_prolite: 'Business',
  self_serve_business_usage_based: 'Business',
  free_workspace: 'Free',
  ent26: 'Enterprise',
  prolite: 'Pro 100',
  promax: 'Pro 500',
  edu_plus: 'Edu Plus',
  edu_pro: 'Edu Pro',
  plus: 'Plus',
  pro: 'Pro',
  team: 'Team',
};
const WIN_WORDS = {
  '5 hours': '5 小时',
  '5 hour': '5 小时',
  '7 days': '7 天',
  '7 day': '7 天',
  '1 day': '1 天',
  daily: '每日',
  weekly: '每周',
  monthly: '每月',
  'this week': '本周',
  'this month': '本月',
  today: '今日',
};
const PROVIDER_LABELS = {
  codex: 'Codex',
  zcode: 'ZCode',
  doubao: '豆包',
  clinepass: 'ClinePass',
  claude: 'Claude',
  gemini: 'Gemini',
};

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function to100(v) {
  return Math.max(0, Math.min(100, v));
}

function quotaNoShare(w) {
  return !!w.text || w.used == null || w.balance != null || !!w.notReadSince;
}

function quotaFill(w) {
  if (w.used == null || w.notReadSince) return 0;
  const used = Math.round(to100(w.used));
  return used;
}

function winWord(name) {
  const raw = String(name ?? '');
  const sep = raw.indexOf(' · ');
  if (sep > 0) {
    const head = raw.slice(0, sep);
    const translated = WIN_WORDS[head] ?? WIN_WORDS[head.toLowerCase()];
    if (translated) return translated + raw.slice(sep);
  }
  return WIN_WORDS[raw] ?? WIN_WORDS[raw.toLowerCase()] ?? raw;
}

function winName(w) {
  return w.group ? w.name : winWord(w.name);
}

function quotaCount(w) {
  if (!(w.limit > 0)) return w.display || '';
  const amount = Math.max(0, w.amount || 0);
  const unit = w.unit ? ' ' + w.unit : '';
  return (countFormat.format(amount) + ' / ' + countFormat.format(w.limit) + unit).trim();
}

function quotaText(w) {
  if (w.unlimited) return '不限量';
  if (w.balance != null && w.balanceText) return w.balanceText;
  if (w.balance != null) {
    const shown = w.shown || (countFormat.format(w.balance) + ' ' + (w.unit || '')).trim();
    return shown + ' 剩余';
  }
  if (w.text && w.used >= 100) return '使用中';
  if (w.notReadSince) return `已于 ${resetClock(new Date(w.notReadSince))} 重置，尚未重新读取`;
  if (quotaNoShare(w)) return w.display || (w.text ? '' : '未提供额度');
  const used = to100(w.used);
  const pct = (Number.isInteger(used) ? used : used.toFixed(1)) + '% 已用';
  const count = quotaCount(w);
  return count ? count + ' · ' + pct : pct;
}

function quotaElapsed(w, now = Date.now()) {
  const s = Date.parse(w.startsAt);
  const e = Date.parse(w.resetsAt);
  return w.unlimited || quotaNoShare(w) || w.historyMissing || !(e > s && now >= s && now < e)
    ? null
    : (100 * (now - s)) / (e - s);
}

function elapsedTip(w, g = quotaElapsed(w)) {
  return g == null ? '' : `窗口时间已过 ${Math.round(g)}%`;
}

function elapsedMark(track, w) {
  const g = quotaElapsed(w);
  if (g == null) return;
  track.classList.add('elapsed');
  const tick = el('span', 'q-elapsed');
  tick.style.setProperty('--e', g);
  track.appendChild(tick);
}

function quotaMarker(w) {
  if (w.marker == null || !Number.isFinite(+w.marker) || w.unlimited || w.notReadSince || w.historyMissing) return null;
  return Math.max(0, Math.min(100, +w.marker));
}

function markerMark(track, w) {
  const g = quotaMarker(w);
  if (g == null) return;
  track.classList.add('marked');
  const mark = el('span', 'q-marker');
  mark.style.setProperty('--m', g);
  track.appendChild(mark);
}

function quotaGauge(w) {
  return quotaNoShare(w) && quotaMarker(w) != null;
}

function resetClock(at, now = new Date()) {
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) return '';
  const time = at.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.round((day(at) - day(now)) / 864e5);
  if (days <= 0) return time;
  if (days === 1) return `明天 ${time}`;
  if (days <= 6 - ((now.getDay() + 6) % 7)) {
    return at.toLocaleDateString('zh-CN', { weekday: 'short' }) + ' ' + time;
  }
  return at.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) + ' ' + time;
}

function untilText(at) {
  if (at <= Date.now()) return '重置时间已过';
  const mins = Math.max(1, Math.round((at - Date.now()) / 60000));
  if (mins < 60) return `${mins} 分钟后`;
  const h = Math.round(mins / 60);
  if (h < 48) return `${h} 小时后`;
  return `${Math.round(h / 24)} 天后`;
}

function resetText(at, when = at <= Date.now() ? at.toLocaleString('zh-CN') : resetClock(at)) {
  return at <= Date.now() ? `重置时间已过（${when}）` : `${when} 重置`;
}

function resetTip(at) {
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) return '';
  return resetText(at, at.toLocaleString('zh-CN'));
}

function noResetText(w) {
  if (w.resetsAt || !(w.period > 0) || w.unlimited || quotaNoShare(w)) return '';
  return w.used > 0 ? '重置时间未知' : '尚未开始';
}

function runsOutText(w, when = resetClock) {
  const at = w.runsOutAt ? new Date(w.runsOutAt) : null;
  if (!at || !(at > Date.now()) || !(w.runsOut > 0)) return '';
  const amount = countFormat.format(w.runsOut) + (w.unit ? ' ' + w.unit : '');
  return `${amount} 将于 ${when(at)} 过期`;
}

function planName(p) {
  if (!p) return '';
  if (PLAN_NAMES[p]) return PLAN_NAMES[p];
  if (/^enterprise_cbp_/.test(p)) return 'Enterprise';
  return p;
}

function planTerm(q) {
  if (!q.until) return '';
  const at = new Date(q.until);
  if (Number.isNaN(at.getTime())) return '';
  const date = at.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
  if (q.renew === 'auto') return `续费至 ${date}`;
  if (q.renew === 'off') return `到期 ${date}`;
  return `至 ${date}`;
}

function balanceShown(q) {
  if (q.balanceParts?.length) return q.balanceParts;
  if (!q.balanceSplit?.length) return null;
  return [{ text: q.balance }, ...q.balanceSplit.map((p) => (p.expires ? { ...p, ...expiresIn(p.expires) } : { ...p }))];
}

function expiresIn(ends) {
  const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const n = Math.round((day(new Date(new Date(ends) - 1)) - day(new Date())) / 864e5);
  return {
    days: n,
    soon: n <= 7,
    label: n <= 0 ? '今日到期' : n === 1 ? '明日到期' : `${n} 天后到期`,
  };
}

function balanceMeter(percent) {
  const used = to100(percent);
  const track = el('div', 'quota-track' + (used >= 90 ? ' full' : ''));
  const fill = el('i');
  fill.style.width = used + '%';
  track.append(fill);
  return track;
}

function balanceText(p) {
  return p.text;
}

function balanceRow(sub, why, when = true) {
  const parts = balanceShown(sub);
  const box = el('div', 'quota-balance' + (parts?.length ? ' parts' : ''));
  if (why) box.title = why;
  if (!parts?.length) box.append(el('span', '', '余额'), el('b', '', sub.balance));
  for (const [i, p] of (parts || []).entries()) {
    const row = el('div', 'bal-part' + (i ? '' : ' lead') + (p.soon ? ' soon' : ''));
    row.append(el('span', '', p.label || (i ? '' : '余额')), el('b', '', balanceText(p)));
    if (p.error) row.title = p.error;
    if (p.percent != null) row.append(balanceMeter(p.percent));
    box.append(row);
  }
  if (when && sub.readAt) {
    const read = new Date(sub.readAt);
    if (!Number.isNaN(read.getTime())) {
      box.append(el('div', 'quota-read', `更新于 ${read.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`));
    }
  }
  return box;
}

function quotaWindowRow(sub, w) {
  const quota = el('div', 'quota');
  const labels = el('div', 'quota-labels');
  const n = el('span', 'quota-n');
  const text = w.historyMissing ? '本周期暂无读数' : quotaText(w);
  const parts = text ? text.split(' · ') : [];
  let last = parts.length - 1;
  while (last > 0 && !parts[last]) last--;
  for (let i = 0; i <= last; i++) {
    if (i) n.append(' ');
    n.append(el('span', '', i < last ? parts[i] + ' ·' : parts[i]));
  }
  if (text) n.title = text;
  labels.append(el('span', 'quota-name', winName(w)));
  if (text) labels.append(n);
  quota.append(labels);

  if (!w.unlimited && (!quotaNoShare(w) || quotaGauge(w))) {
    const track = el('div', 'quota-track');
    const fill = el('i');
    fill.style.width = w.historyMissing || quotaGauge(w) ? '0%' : `${quotaFill(w)}%`;
    if (w.historyMissing) track.style.visibility = 'hidden';
    track.append(fill);
    quota.append(track);
    elapsedMark(track, w);
    markerMark(track, w);
  }

  let r = null;
  if (w.resetsAt) {
    const at = new Date(w.resetsAt);
    if (!Number.isNaN(at.getTime())) {
      r = el('div', 'quota-reset');
      r.append(el('span', '', resetText(at) + (at > Date.now() ? ' ·' : '')));
      if (at > Date.now()) {
        r.append(' ', el('span', '', untilText(at)));
      }
      quota.append(r);
      quota.title = resetTip(at);
    }
  } else if (noResetText(w)) {
    r = el('div', 'quota-reset', noResetText(w));
    quota.append(r);
  }

  const out = runsOutText(w);
  if (out) {
    if (!r) {
      r = el('div', 'quota-reset');
      quota.append(r);
    } else {
      r.append(' · ');
    }
    const at = new Date(w.runsOutAt);
    const lapse = 'quota-lapse' + (at - Date.now() < 7 * 864e5 ? ' soon' : '');
    r.append(el('span', lapse, out + ' ·'), ' ', el('span', lapse, untilText(at)));
    quota.title = [quota.title, runsOutText(w, (t) => t.toLocaleString('zh-CN'))].filter(Boolean).join('\n');
  }

  const et = elapsedTip(w);
  if (et) quota.title = [quota.title, et].filter(Boolean).join('\n');
  return quota;
}

function quotaWindows(sub) {
  if (sub.balance && !sub.windows?.length) {
    return balanceRow(sub, '', true);
  }
  const windows = el('div', 'quota-windows');
  // `aside` windows are auxiliary event cards (e.g. reset cards); Magpie's
  // routing view drops them too, and they only add rows with no share.
  for (const w of (sub.windows || []).filter((w) => !w.aside)) windows.append(quotaWindowRow(sub, w));
  return windows;
}

function panelQuotaCard(q) {
  const card = el('div', 'pq-card');
  const who = el('span', 'pq-who');
  const account = el('span', 'pq-user', q.alias || q.user || q.name || providerLabel(q.provider));
  account.title = [q.user, q.alias && q.user ? q.alias : ''].filter(Boolean).join(' · ');
  who.append(account);
  const planParts = [planName(q.plan), planTerm(q)].filter(Boolean);
  if (planParts.length) who.append(el('span', 'pq-plan', planParts.join(' · ')));
  card.append(who);
  card.title = [q.name, q.alias, q.user, planName(q.plan), q.until ? planTerm(q) : ''].filter(Boolean).join(' · ');

  if (q.balance && !q.windows?.length) {
    card.append(balanceRow(q, '', false));
    return card;
  }
  card.append(quotaWindows(q));
  if (q.balance) card.append(balanceRow(q, '', false));
  if (q.readAt) {
    const read = new Date(q.readAt);
    if (!Number.isNaN(read.getTime())) {
      const note = el('span', 'pq-sub pq-asof pc-wide', `更新于 ${read.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`);
      card.append(note);
    }
  }
  return card;
}

function providerLabel(provider) {
  return PROVIDER_LABELS[provider] || provider || '套餐';
}

function connectedAccounts(payload) {
  return (payload?.data || []).filter((q) => q && !q.error);
}

export function hasQuotaPayload(payload) {
  return connectedAccounts(payload).length > 0;
}

export function buildQuotaPanel(payload) {
  const root = el('div', 'panel-quota');
  const groups = new Map();
  for (const q of connectedAccounts(payload)) {
    const key = q.provider || q.name || 'other';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(q);
  }
  for (const [provider, accounts] of groups) {
    const group = el('div', 'pq-group');
    const head = el('div', 'pq-gh');
    head.append(el('span', 'pq-gn', providerLabel(provider)), el('span', 'pq-rh'));
    group.append(head);
    const cards = el('div', 'pq-cards');
    for (const q of accounts) cards.append(panelQuotaCard(q));
    group.append(cards);
    root.append(group);
  }
  return root;
}