import { useState } from 'react'
import type { M3SiteCookieRecord } from './m3-ecosystem'

/* 1. PreLoginWindow / SetLoginCookieWindow (local isolated site session cookies) */
export type PreLoginCookieModalProps = {
  currentUrl: string
  taskId: string
  siteCookies: M3SiteCookieRecord[]
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  onSaveCookie: (domain: string, cookies: Array<{ name: string; value: string }>) => void
  onDeleteCookie: (id: string) => void
  onSessionCaptured?: (rec: M3SiteCookieRecord) => void
  onClose: () => void
}

export function PreLoginCookieModal({
  currentUrl,
  taskId,
  siteCookies,
  invokeHost,
  onSaveCookie,
  onDeleteCookie,
  onSessionCaptured,
  onClose,
}: PreLoginCookieModalProps) {
  let defaultDomain = '127.0.0.1'
  try {
    defaultDomain = new URL(currentUrl).hostname || '127.0.0.1'
  } catch {
    defaultDomain = '127.0.0.1'
  }

  const [domain, setDomain] = useState(defaultDomain)
  const [loginUrl, setLoginUrl] = useState(currentUrl || `https://${defaultDomain}/`)
  const [cookieName, setCookieName] = useState('session_id')
  const [cookieVal, setCookieVal] = useState('local_prelogin_ok')
  const [capturing, setCapturing] = useState(false)
  const [notice, setNotice] = useState('')

  async function handleCaptureRealBrowser() {
    if (!invokeHost) {
      setNotice('真实浏览器预登录捕获需在桌面端宿主下使用，可先手动填写 Cookie 保存。')
      return
    }
    const target = loginUrl.trim()
    if (!/^https?:\/\//i.test(target)) {
      setNotice('请填写有效的 HTTP(S) 登录网址')
      return
    }
    setCapturing(true)
    setNotice('正在打开可见浏览器，请在浏览器内完成登录后直接关闭窗口即可自动捕获 storage_state 会话…')
    try {
      const res = (await invokeHost('flow_v2_capture_site_session', {
        url: target,
        taskId,
        options: { headless: false, waitSec: 180 },
      })) as {
        id?: string
        domain?: string
        cookieCount?: number
        cookies?: Array<{ name: string; domain?: string }>
        savedAt?: string
      }
      const capturedDomain = res.domain || defaultDomain
      const capturedCookies = (res.cookies ?? []).map(c => ({ name: c.name, value: '' }))
      onSessionCaptured?.({
        id: res.id || `sess_${Date.now()}`,
        domain: capturedDomain,
        taskId,
        cookies: capturedCookies,
        savedAt: res.savedAt || new Date().toISOString().replace('T', ' ').slice(0, 19),
      })
      setNotice(`已从真实浏览器捕获域名「${capturedDomain}」的持久化登录态（共 ${res.cookieCount ?? 0} 个 Cookie，后续 Scrapy / Playwright 真跑自动复用）`)
    } catch (e) {
      setNotice(`捕获登录态失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setCapturing(false)
    }
  }

  function handleSave() {
    if (!domain.trim() || !cookieName.trim()) {
      setNotice('请填写有效的域名与 Cookie 名称')
      return
    }
    onSaveCookie(domain.trim(), [{ name: cookieName.trim(), value: cookieVal.trim() }])
    setNotice(`已保存域名「${domain.trim()}」的预登录 Cookie 至任务隔离会话（persist:task-${taskId || 'default'}）`)
  }

  return (
    <div className="fw2-modal-backdrop" role="dialog" aria-modal="true" aria-label="预登录与网站Cookie管理">
      <div className="fw2-modal-card">
        <div className="fw2-pane-head">
          <strong>预登录 · 保存网站 Cookie（任务隔离会话）</strong>
          <button type="button" aria-label="关闭预登录窗口" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="fw2-pane-body">
          <small>
            每个任务使用独立会话分区（persist:task-{taskId || 'active'}），仅在本地存储中留存 Cookie 键值对，绝不外传。
          </small>
          {notice && (
            <div className="fw2-issue" data-level="info">
              {notice}
            </div>
          )}
          <div className="fw2-form-row">
            <span>真实浏览器预登录捕获（Playwright storage_state）</span>
            <div className="fw2-inline">
              <input
                type="text"
                aria-label="预登录网址"
                value={loginUrl}
                onChange={e => setLoginUrl(e.target.value)}
              />
              <button
                type="button"
                className="fw2-primary"
                disabled={capturing}
                onClick={() => void handleCaptureRealBrowser()}
              >
                {capturing ? '等待浏览器登录…' : '🌐 打开浏览器登录并捕获会话'}
              </button>
            </div>
          </div>
          <div className="fw2-m3-grid-3">
            <label className="fw2-form-row">
              <span>目标域名</span>
              <input
                type="text"
                aria-label="预登录目标域名"
                value={domain}
                onChange={e => setDomain(e.target.value)}
              />
            </label>
            <label className="fw2-form-row">
              <span>Cookie 名称</span>
              <input
                type="text"
                aria-label="Cookie名称"
                value={cookieName}
                onChange={e => setCookieName(e.target.value)}
              />
            </label>
            <label className="fw2-form-row">
              <span>Cookie 值</span>
              <input
                type="text"
                aria-label="Cookie值"
                value={cookieVal}
                onChange={e => setCookieVal(e.target.value)}
              />
            </label>
          </div>
          <div className="fw2-inline">
            <button type="button" className="fw2-primary" onClick={handleSave}>
              保存登录态 Cookie
            </button>
          </div>

          <div className="fw2-smart-card">
            <strong>已保存的站点 Cookie（{siteCookies.length}）</strong>
            {siteCookies.length === 0 ? (
              <small>暂无已保存的网站 Cookie。</small>
            ) : (
              <ul className="fw2-m3-list">
                {siteCookies.map(ck => (
                  <li key={ck.id} className="fw2-cand-head">
                    <span>
                      {ck.domain} · {ck.cookies.map(c => `${c.name}=***`).join('; ')}（{ck.savedAt}）
                    </span>
                    <button type="button" onClick={() => onDeleteCookie(ck.id)}>
                      删除
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/* 2. Manual Intervention Banner (paused_needs_human, strictly manual confirmation) */
export function LoginCaptchaTipBanner({
  message,
  onOpenRunner,
  onDismiss,
}: {
  message: string
  onOpenRunner: () => void
  onDismiss: () => void
}) {
  return (
    <div className="fw2-m3-captcha-tip" role="status" aria-label="登录与验证码人工提醒浮窗">
      <div>
        <strong>人工介入提醒</strong>
        <small>{message}</small>
      </div>
      <div className="fw2-inline">
        <button type="button" className="fw2-primary" onClick={onOpenRunner}>
          前往确认
        </button>
        <button type="button" onClick={onDismiss}>
          忽略
        </button>
      </div>
    </div>
  )
}
