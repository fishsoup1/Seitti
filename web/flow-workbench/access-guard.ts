import { HARD_CONSTANTS } from './octopus-constants'

/* -------------------------------------------------------------------------- */
/* 1. AccessGuard Page Health Diagnostic Scorer (Exact §7.2 Weights & Bounds) */
/*    Compliance boundary: captcha/WAF/login ALWAYS recommend `manual_pause`. */
/* -------------------------------------------------------------------------- */

export type AccessGuardState = 'normal' | 'probably_normal' | 'switch_ip_ua_required'

export type AccessGuardSwitchReason =
  | 'rate_limited'
  | 'geo_or_legal_block'
  | 'captcha_challenge'
  | 'waf_block'
  | 'login_required'
  | 'cookie_wall'
  | 'server_error'
  | 'empty_or_render_failed'
  | 'unknown'

export type AccessGuardSafeAction =
  | 'continue'
  | 'manual_pause'
  | 'retry_with_backoff'
  | 'switch_ua_or_proxy'

export type AccessGuardFeatures = {
  httpStatus?: number
  url?: string
  title?: string
  visibleText?: string
  visibleTextLength?: number
  hasCaptchaDom?: boolean
  hasTurnstileDom?: boolean
  hasWafDom?: boolean
  wafHasChallengeHint?: boolean
  hasMainSelector?: boolean
  buttonCount?: number
  formCount?: number
  iframeCount?: number
  bodyChildCount?: number
  hasLoginForm?: boolean
  hasCookieWall?: boolean
  isEmptySpaRoot?: boolean
  isLoadingOrChallengeTitle?: boolean
  isSparseShell?: boolean
  hasBlockKeywords?: boolean
  keywordIsCaptcha?: boolean
  keywordIsWaf?: boolean
  longParagraphCount?: number
  hasH1?: boolean
  hasTimeOrAuthor?: boolean
  hasPriceFeature?: boolean
  hasImg?: boolean
}

export type AccessGuardResult = {
  traceId: string
  score: number
  rawScore: number
  state: AccessGuardState
  switchReason: AccessGuardSwitchReason
  safeAction: AccessGuardSafeAction
  contributions: Array<{ rule: string; weight: number }>
}

export const ACCESS_GUARD_CAPTCHA_URL_RE =
  /captcha|recaptcha|hcaptcha|turnstile|challenge|verify(?:-code)?|verification|human-verification|bot-check|security-check/i
export const ACCESS_GUARD_SUSPICIOUS_URL_RE =
  /blocked|denied|forbidden|security|robot|traffic|waf|403|429/i
export const ACCESS_GUARD_LOADING_TITLE_RE =
  /just a moment|one moment|please wait|please stand by|loading|checking your browser|attention required|security check|un momento|bitte warten/i
export const ACCESS_GUARD_BLOCK_KEYWORDS_RE =
  /access denied|forbidden|blocked|too many requests|rate limit|captcha|challenge|verify|verification|robot|unusual traffic|waf|访问被拒绝|拒绝访问|禁止访问|请求过多|验证码|安全验证|异常流量|验证您是真人/i
export const ACCESS_GUARD_CAPTCHA_KEYWORD_RE =
  /captcha|challenge|verify|verification|robot|验证码|安全验证|验证您是真人/i

export const FAIL_LOAD_REGEX =
  /proxy|tunnel|err_proxy|err_tunnel|no_supported_proxies|proxy_auth|407|err_connection_timed_out|err_connection_reset|timed out|timeout|connection reset/i
export const FAIL_LOAD_CHROMIUM_CODES = [-101, -111, -112, -113, -118, -130] as const
export const UA_ERROR_REGEX =
  /unsupported browser|browser version|upgrade browser|outdated browser|user agent|\bua\b/i

export function extractAccessGuardFeaturesFromHtml(
  html: string,
  meta: { httpStatus?: number; url?: string } = {}
): AccessGuardFeatures {
  const parser = new DOMParser()
  const doc = parser.parseFromString(html, 'text/html')
  const title = (doc.title || '').trim()
  const body = doc.body
  const visibleText = (body?.textContent || '').replace(/\s+/g, ' ').trim()
  const visibleTextLength = visibleText.length

  const hasCaptchaDom = Boolean(
    doc.querySelector(
      'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .g-recaptcha, .h-captcha, [data-sitekey], [class*="captcha" i], [id*="captcha" i]'
    )
  )
  const hasTurnstileDom = Boolean(
    doc.querySelector('iframe[src*="turnstile"], .cf-turnstile, [data-turnstile], [id*="turnstile" i], [class*="turnstile" i]')
  )
  const wafEl = doc.querySelector(
    '[id*="cf-challenge" i], [class*="cf-challenge" i], [id*="cloudflare" i], [class*="cloudflare" i], [id*="challenge" i], [class*="challenge" i], [id*="blocked" i], [class*="blocked" i], [id*="access-denied" i], [class*="access-denied" i]'
  )
  const hasWafDom = Boolean(wafEl)
  const wafText = `${wafEl?.id || ''} ${wafEl?.className || ''}`.toLowerCase()
  const wafHasChallengeHint = /cloudflare|turnstile|challenge/.test(wafText)

  const hasMainSelector = Boolean(
    doc.querySelector('main, article, [role="main"], #content, .content, #main, .main')
  )
  const buttonCount = doc.querySelectorAll('button, input[type="button"], input[type="submit"]').length
  const formCount = doc.querySelectorAll('form').length
  const iframeCount = doc.querySelectorAll('iframe').length
  const bodyChildCount = body ? body.children.length : 0

  const hasLoginForm = Boolean(
    doc.querySelector('input[type="password"], form[action*="login" i], form[id*="login" i], form[class*="login" i]')
  )
  const hasCookieWall = Boolean(
    doc.querySelector('[id*="cookie-wall" i], [class*="cookie-wall" i], [class*="cookie-consent" i], [id*="cookie-banner" i]')
  )

  const spaRoot = doc.querySelector('#root, #app, #__next, #__nuxt, [data-reactroot]')
  const isEmptySpaRoot = Boolean(
    spaRoot &&
      (spaRoot.textContent || '').trim().length < 80 &&
      spaRoot.children.length <= 2
  )

  const isLoadingOrChallengeTitle = ACCESS_GUARD_LOADING_TITLE_RE.test(title)
  const paragraphs = Array.from(doc.querySelectorAll('p')).map(p => (p.textContent || '').trim())
  const longParagraphCount = paragraphs.filter(t => t.length > 80).length
  const hasH1 = Boolean(doc.querySelector('h1'))
  const hasTimeOrAuthor = Boolean(
    doc.querySelector('time, [class*="author" i], [class*="date" i], [itemprop="datePublished"]') ||
      /\d{4}[-/年]\d{1,2}[-/月]\d{1,2}/.test(visibleText)
  )
  const hasPriceFeature = /[¥$€£]\s*\d+|\d+(?:\.\d{1,2})?\s*元/.test(visibleText)
  const hasImg = Boolean(doc.querySelector('img'))
  const hasBlockKeywords = ACCESS_GUARD_BLOCK_KEYWORDS_RE.test(`${title} ${visibleText}`)
  const keywordIsCaptcha = ACCESS_GUARD_CAPTCHA_KEYWORD_RE.test(`${title} ${visibleText}`)
  const keywordIsWaf = /access denied|forbidden|blocked|waf|访问被拒绝|拒绝访问|禁止访问/.test(
    `${title} ${visibleText}`.toLowerCase()
  )
  const isSparseShell =
    !hasMainSelector && visibleTextLength < 160 && longParagraphCount === 0 && !hasH1 && !hasPriceFeature

  return {
    httpStatus: meta.httpStatus,
    url: meta.url,
    title,
    visibleText,
    visibleTextLength,
    hasCaptchaDom,
    hasTurnstileDom,
    hasWafDom,
    wafHasChallengeHint,
    hasMainSelector,
    buttonCount,
    formCount,
    iframeCount,
    bodyChildCount,
    hasLoginForm,
    hasCookieWall,
    isEmptySpaRoot,
    isLoadingOrChallengeTitle,
    isSparseShell,
    hasBlockKeywords,
    keywordIsCaptcha,
    keywordIsWaf,
    longParagraphCount,
    hasH1,
    hasTimeOrAuthor,
    hasPriceFeature,
    hasImg,
  }
}

export function evaluateAccessGuard(f: AccessGuardFeatures): AccessGuardResult {
  const contributions: Array<{ rule: string; weight: number }> = []
  const add = (rule: string, weight: number) => contributions.push({ rule, weight })

  const status = f.httpStatus ?? 200
  if (status === 403) add('http_403', 60)
  else if (status === 429) add('http_429', 70)
  else if (status === 451) add('http_451', 70)
  else if (status === 401 || status === 407) add('http_401_or_407', 35)
  else if (status === 503) add('http_503', 35)
  else if (status >= 500 && status <= 599) add('other_5xx', 25)

  const url = f.url ?? ''
  const captchaUrl = ACCESS_GUARD_CAPTCHA_URL_RE.test(url)
  const suspiciousUrl = ACCESS_GUARD_SUSPICIOUS_URL_RE.test(url)
  if (captchaUrl) add('captcha_or_verify_url', 35)
  if (suspiciousUrl) add('suspicious_url', 35)

  if (f.hasCaptchaDom) add('captcha_dom_marker', 70)
  if (f.hasTurnstileDom) add('turnstile_dom_marker', 80)
  if (f.hasWafDom) add('waf_dom_marker', 60)

  if (f.hasMainSelector === false) add('missing_main_selector', 35)

  const textLen = f.visibleTextLength ?? f.visibleText?.length ?? 0
  if (textLen < 240) add('visible_text_lt_240', 30)
  if (textLen < 120) add('visible_text_lt_120', 35)

  if (
    textLen < 800 &&
    (f.buttonCount ?? 0) <= 4 &&
    ((f.formCount ?? 0) > 0 || (f.iframeCount ?? 0) > 0)
  ) {
    add('interstitial_like', 25)
  }

  if (f.hasBlockKeywords) add('multilingual_block_keywords', 20)
  if (f.hasLoginForm) add('login_form', 25)
  if (f.hasCookieWall && !f.hasMainSelector) add('cookie_wall_without_main', 25)
  if (f.isEmptySpaRoot) add('empty_spa_root', 50)
  if (f.isLoadingOrChallengeTitle) add('loading_or_challenge_title', 40)
  if (f.bodyChildCount !== undefined && f.bodyChildCount <= 2 && textLen < 400) {
    add('nearly_empty_body', 40)
  }
  if (f.isSparseShell) add('sparse_shell', 45)

  // Negative weights (healthy rich content)
  const isRichContent = (f.longParagraphCount ?? 0) >= 4 || textLen >= 1800
  const isArticleCore = Boolean(f.hasH1 && (f.longParagraphCount ?? 0) >= 2 && f.hasTimeOrAuthor)
  const isProductCore = Boolean(f.hasH1 && f.hasPriceFeature && f.hasImg)
  const hasCoreContent = isRichContent || isArticleCore || isProductCore

  if (f.hasMainSelector && hasCoreContent) add('main_selector_and_content', -25)
  if (textLen >= 800 && hasCoreContent) add('visible_text_ge_800_and_content', -15)
  if (isRichContent) add('rich_content', -15)
  if (isArticleCore) add('article_core', -20)
  if (isProductCore) add('product_core', -20)

  const rawScore = contributions.reduce((acc, c) => acc + c.weight, 0)
  const score = Math.max(0, Math.min(100, rawScore))

  let state: AccessGuardState =
    score >= HARD_CONSTANTS.ACCESS_GUARD.SWITCH_THRESHOLD
      ? 'switch_ip_ua_required'
      : score <= HARD_CONSTANTS.ACCESS_GUARD.NORMAL_THRESHOLD
      ? 'normal'
      : 'probably_normal'

  if (state === 'normal' && (f.isSparseShell || f.isLoadingOrChallengeTitle)) {
    state = 'probably_normal'
  }

  let switchReason: AccessGuardSwitchReason = 'unknown'
  if (status === 429) switchReason = 'rate_limited'
  else if (status === 451) switchReason = 'geo_or_legal_block'
  else if (f.hasCaptchaDom || f.hasTurnstileDom || captchaUrl || f.wafHasChallengeHint) {
    switchReason = 'captcha_challenge'
  } else if (f.hasWafDom || status === 403) {
    switchReason = 'waf_block'
  } else if (f.hasBlockKeywords && f.keywordIsCaptcha) {
    switchReason = 'captcha_challenge'
  } else if (f.hasBlockKeywords && f.keywordIsWaf) {
    switchReason = 'waf_block'
  } else if (f.hasLoginForm) {
    switchReason = 'login_required'
  } else if (f.hasCookieWall && !f.hasMainSelector) {
    switchReason = 'cookie_wall'
  } else if (status >= 500 && status <= 599) {
    switchReason = 'server_error'
  } else if (f.isSparseShell || f.isEmptySpaRoot || f.isLoadingOrChallengeTitle) {
    switchReason = 'empty_or_render_failed'
  }

  // Hard compliance rule: NEVER auto-solve CAPTCHA or bypass WAF/Turnstile/login
  let safeAction: AccessGuardSafeAction = 'continue'
  if (
    switchReason === 'captcha_challenge' ||
    switchReason === 'waf_block' ||
    switchReason === 'login_required'
  ) {
    safeAction = state === 'normal' ? 'continue' : 'manual_pause'
  } else if (state === 'switch_ip_ua_required') {
    safeAction = switchReason === 'server_error' ? 'retry_with_backoff' : 'switch_ua_or_proxy'
  }

  return {
    traceId: `access-guard-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    score,
    rawScore,
    state,
    switchReason,
    safeAction,
    contributions,
  }
}

/* -------------------------------------------------------------------------- */
/* 2. EditPageAccessRecovery State Machine (Per-Host UA=3 / Proxy=3 Limits)   */
/* -------------------------------------------------------------------------- */

export type HostRecoveryRecord = {
  ua: number
  proxy: number
  isBlocked: boolean
  lastReason: string
}

export class EditPageAccessRecovery {
  private hosts = new Map<string, HostRecoveryRecord>()
  private dismissedProxyHosts = new Set<string>()

  getHostState(host: string): HostRecoveryRecord {
    const existing = this.hosts.get(host)
    if (existing) return { ...existing }
    return { ua: 0, proxy: 0, isBlocked: false, lastReason: '' }
  }

  classifyFailLoad(errorText: string, chromiumCode?: number): 'proxy_or_network' | 'ua_unsupported' | 'other' {
    if (
      (chromiumCode !== undefined && (FAIL_LOAD_CHROMIUM_CODES as readonly number[]).includes(chromiumCode)) ||
      FAIL_LOAD_REGEX.test(errorText)
    ) {
      return 'proxy_or_network'
    }
    if (UA_ERROR_REGEX.test(errorText)) {
      return 'ua_unsupported'
    }
    return 'other'
  }

  attemptRecovery(
    host: string,
    kind: 'ua' | 'proxy',
    reason: string
  ): {
    allowed: boolean
    action: 'switch_ua' | 'switch_proxy' | 'manual_pause' | 'blocked'
    hostState: HostRecoveryRecord
    message: string
  } {
    // Hard compliance: challenge / waf / login never silently auto-loops
    if (reason === 'captcha_challenge' || reason === 'waf_block' || reason === 'login_required') {
      const cur = this.getHostState(host)
      return {
        allowed: false,
        action: 'manual_pause',
        hostState: cur,
        message: '检测到登录或安全验证挑战页，已自动暂停并等待人工介入（不执行自动破解或绕过）。',
      }
    }

    const cur = this.hosts.get(host) ?? { ua: 0, proxy: 0, isBlocked: false, lastReason: '' }
    if (cur.isBlocked) {
      return {
        allowed: false,
        action: 'blocked',
        hostState: { ...cur },
        message: `站点 ${host} 恢复尝试已达上限并已锁定，请人工检查网络或代理设置。`,
      }
    }

    const maxLimit =
      kind === 'ua'
        ? HARD_CONSTANTS.ACCESS_GUARD.MAX_UA_SWITCHES_PER_HOST
        : HARD_CONSTANTS.ACCESS_GUARD.MAX_PROXY_SWITCHES_PER_HOST

    if (cur[kind] >= maxLimit) {
      cur.isBlocked = true
      cur.lastReason = reason
      this.hosts.set(host, cur)
      return {
        allowed: false,
        action: 'blocked',
        hostState: { ...cur },
        message: `站点 ${host} 的 ${kind === 'ua' ? 'UA' : '代理'} 切换已达到上限（${maxLimit} 次），已停止自动恢复。`,
      }
    }

    cur[kind] += 1
    cur.lastReason = reason
    if (
      cur.ua >= HARD_CONSTANTS.ACCESS_GUARD.MAX_UA_SWITCHES_PER_HOST &&
      cur.proxy >= HARD_CONSTANTS.ACCESS_GUARD.MAX_PROXY_SWITCHES_PER_HOST
    ) {
      cur.isBlocked = true
    }
    this.hosts.set(host, cur)
    return {
      allowed: true,
      action: kind === 'ua' ? 'switch_ua' : 'switch_proxy',
      hostState: { ...cur },
      message: `正在为 ${host} 执行第 ${cur[kind]}/${maxLimit} 次 ${kind === 'ua' ? 'UA' : '代理'} 恢复切换。`,
    }
  }

  dismissProxyRecommendation(host: string): void {
    this.dismissedProxyHosts.add(host)
  }

  shouldShowProxyRecommendation(host: string): boolean {
    return !this.dismissedProxyHosts.has(host)
  }
}

/* -------------------------------------------------------------------------- */
/* 3. UA Pool Ranker (§7.4 Domain-Specific 0.96 > Chrome 2 > Edge 1 > Major)  */
/* -------------------------------------------------------------------------- */

export type UserAgentCandidate = {
  userAgent: string
  displayName: string
  family: 'chrome' | 'edge' | 'firefox' | 'safari' | 'other'
  platform: 'windows' | 'macos' | 'linux'
  majorVersion: number
  domains?: string[]
}

export type SelectedUserAgent = UserAgentCandidate & {
  reasonCode: 'DOMAIN_MATCH' | 'COMPAT_MAJOR_VERSION' | 'LOCAL_BROWSER_NATIVE'
  confidence: number
}

export const BUILTIN_UA_POOL: readonly UserAgentCandidate[] = [
  {
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36',
    displayName: 'Chrome 147 (Windows)',
    family: 'chrome',
    platform: 'windows',
    majorVersion: 147,
  },
  {
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 Edg/145.0.0.0',
    displayName: 'Edge 145 (Windows)',
    family: 'edge',
    platform: 'windows',
    majorVersion: 145,
  },
  {
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    displayName: 'Chrome 126 (Linux)',
    family: 'chrome',
    platform: 'linux',
    majorVersion: 126,
  },
]

export function selectBestUserAgent(
  host: string,
  candidates: readonly UserAgentCandidate[] = BUILTIN_UA_POOL,
  opts: { platform?: 'windows' | 'macos' | 'linux'; localBrowserMode?: boolean } = {}
): SelectedUserAgent | null {
  if (opts.localBrowserMode) {
    return {
      userAgent: '',
      displayName: '本机真实浏览器（本地模式不覆写 UA）',
      family: 'chrome',
      platform: opts.platform ?? 'windows',
      majorVersion: 0,
      reasonCode: 'LOCAL_BROWSER_NATIVE',
      confidence: 1.0,
    }
  }
  const compatPriority = (fam: UserAgentCandidate['family']) =>
    fam === 'chrome' ? 2 : fam === 'edge' ? 1 : 0
  const seen = new Set<string>()
  const filtered = candidates.filter(c => {
    if (seen.has(c.userAgent)) return false
    seen.add(c.userAgent)
    if (opts.platform && c.platform !== opts.platform && !(c.domains?.includes(host))) return false
    return true
  })
  if (!filtered.length) return null

  const ranked = [...filtered].sort((a, b) => {
    const aDom = a.domains?.some(d => host === d || host.endsWith(`.${d}`)) ? 1 : 0
    const bDom = b.domains?.some(d => host === d || host.endsWith(`.${d}`)) ? 1 : 0
    if (aDom !== bDom) return bDom - aDom
    const aCompat = compatPriority(a.family)
    const bCompat = compatPriority(b.family)
    if (aCompat !== bCompat) return bCompat - aCompat
    return b.majorVersion - a.majorVersion
  })

  const best = ranked[0]!
  const isDomain = Boolean(best.domains?.some(d => host === d || host.endsWith(`.${d}`)))
  return {
    ...best,
    reasonCode: isDomain ? 'DOMAIN_MATCH' : 'COMPAT_MAJOR_VERSION',
    confidence: isDomain ? 0.96 : 0.9,
  }
}

/* -------------------------------------------------------------------------- */
/* 4. Cookie Consent Local Heuristic Detector (CookieConsentAutoAcceptService)*/
/* -------------------------------------------------------------------------- */
const COOKIE_ACCEPT_TEXT_RE = /^(accept all|accept cookies|i agree|agree|got it|allow all|全部接受|接受全部|同意|我知道了|允许全部)$/i

export function detectCookieConsentButton(html: string): { found: boolean; selector?: string; text?: string } {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const candidates = Array.from(doc.querySelectorAll('button, a[role="button"], input[type="button"]'))
  for (const el of candidates) {
    const text = (el.textContent || (el as HTMLInputElement).value || '').trim()
    const id = el.id || ''
    const cls = typeof el.className === 'string' ? el.className : ''
    const inBanner = Boolean(el.closest('[id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i]'))
    if (
      (inBanner && COOKIE_ACCEPT_TEXT_RE.test(text)) ||
      /onetrust-accept|cookie-accept|accept-all-cookies/i.test(`${id} ${cls}`)
    ) {
      const selector = id ? `#${id}` : cls ? `.${cls.split(/\s+/)[0]}` : 'button'
      return { found: true, selector, text }
    }
  }
  return { found: false }
}
