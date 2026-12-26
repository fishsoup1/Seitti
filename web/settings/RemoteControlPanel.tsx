import { useCallback, useEffect, useRef, useState } from 'react'
import { Badge, Button } from '../primitives'
import { SettingSwitch, SettingsRow } from './SettingsPrimitives'

type InvokeHost = (command: string, args?: Record<string, unknown>) => Promise<unknown>

type PairedDeviceView = {
  id: string
  name: string
  createdAt: string
}

type RemoteStatus = {
  enabled: boolean
  running: boolean
  port: number
  boundPort: number | null
  urls: string[]
  pairing: { code: string; expiresInSec: number; expiresAtMs: number } | null
  pairedDevices: PairedDeviceView[]
}

export type RemoteControlPanelProps = {
  invokeHost: InvokeHost
  onToast?: (message: string, error?: boolean) => void
}

function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text)
  return Promise.reject(new Error('当前环境不支持自动复制'))
}

export function RemoteControlPanel({ invokeHost, onToast }: RemoteControlPanelProps) {
  const [status, setStatus] = useState<RemoteStatus | null>(null)
  const [portDraft, setPortDraft] = useState('18765')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const invokeRef = useRef(invokeHost)
  invokeRef.current = invokeHost
  const requestSeq = useRef(0)

  const refresh = useCallback(async () => {
    const seq = ++requestSeq.current
    try {
      const next = (await invokeRef.current('flow_v2_remote_control', {
        action: 'status',
        payload: {},
      })) as RemoteStatus
      if (seq === requestSeq.current && next && typeof next.enabled === 'boolean') {
        setStatus(next)
        setPortDraft(String(next.port))
        setError(null)
      }
    } catch (err) {
      if (seq === requestSeq.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    }
  }, [])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), 3000)
    return () => {
      window.clearInterval(timer)
      requestSeq.current += 1
    }
  }, [refresh])

  useEffect(() => {
    if (!status?.pairing) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [status?.pairing])

  const notify = useCallback(
    (message: string, isError = false) => {
      onToast?.(message, isError)
    },
    [onToast]
  )

  const run = async (key: string, command: string, payload: Record<string, unknown>, okMessage: string) => {
    if (busy) return
    setBusy(key)
    setError(null)
    try {
      await invokeRef.current('flow_v2_remote_control', { action: command, payload })
      notify(okMessage)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      notify(msg, true)
    } finally {
      await refresh()
      setBusy(null)
    }
  }

  const toggleEnabled = (next: boolean) => {
    void run('toggle', 'configure', { enabled: next }, next ? '手机局域网控制已开启' : '手机局域网控制已关闭')
  }

  const savePort = () => {
    const port = Number(portDraft)
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      setError('端口请输入 1024 到 65535 之间的整数')
      return
    }
    void run('port', 'configure', { port }, '端口已保存')
  }

  const primaryUrl = status?.running ? (status.urls?.[0] || '') : ''
  const pairSeconds = status?.pairing
    ? Math.max(0, Math.ceil((status.pairing.expiresAtMs - now) / 1000))
    : 0

  return (
    <div className="t3s-section rc-section" role="region" aria-label="手机远程控制">
      <div className="t3s-section-head">
        <div className="t3s-section-titles">
          <h2>手机远程控制</h2>
        </div>
        <Badge tone={status?.running ? 'ok' : 'neutral'} dot>
          {status?.running ? '局域网服务运行中' : '未开启'}
        </Badge>
      </div>
      <div className="t3s-group">
        <SettingsRow
          id="setting-remote-enabled"
          title="允许手机控制这台电脑"
          status="默认关闭。开启后仅限同一 Wi-Fi 下的已配对手机访问；可随时关闭。"
          control={
            <SettingSwitch
              checked={Boolean(status?.enabled && status?.running)}
              label="允许手机控制这台电脑"
              disabled={busy !== null}
              onToggle={toggleEnabled}
            />
          }
        />

        <SettingsRow
          id="setting-remote-port"
          title="局域网监听端口"
          status={primaryUrl
            ? `手机可访问：${primaryUrl}`
            : status?.running
              ? '修改端口后会平滑重启监听服务，不会中断正在运行的采集任务。'
              : '开启手机控制后显示局域网访问地址；修改端口不会中断正在运行的采集任务。'}
          control={
            <div className="rc-inline">
              <input
                className="t3s-select rc-port-input"
                type="number"
                min={1024}
                max={65535}
                aria-label="局域网监听端口"
                value={portDraft}
                disabled={busy !== null}
                onChange={e => setPortDraft(e.target.value)}
              />
              <Button size="sm" variant="secondary" disabled={busy !== null} onClick={savePort}>
                保存端口
              </Button>
            </div>
          }
        />

        {status?.running ? (
          <SettingsRow
            id="setting-remote-pair"
            title="配对新手机"
            status="生成 8 位一次性配对码，5 分钟内有效。手机与电脑连同一个 Wi-Fi，用手机浏览器打开访问地址即可输入。"
            control={
              <div className="rc-inline">
                {primaryUrl ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      void copyText(primaryUrl)
                        .then(() => notify('已复制手机访问地址'))
                        .catch(() => notify('自动复制失败，请手动选中地址复制', true))
                    }}
                  >
                    复制地址
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy !== null}
                  onClick={() => void run('pair', 'pair_code', {}, '配对码已生成，请告诉手机操作者')}
                >
                  {status.pairing ? '重新生成配对码' : '生成配对码'}
                </Button>
              </div>
            }
          >
            {status.pairing ? (
              <div className="rc-pair-card">
                <div className="rc-pair-code" aria-label="当前配对码">{status.pairing.code}</div>
                <div className="rc-muted">有效期剩余约 {pairSeconds} 秒 · 只能配对一台手机</div>
                {primaryUrl ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      const link = `${primaryUrl}/?code=${encodeURIComponent(status.pairing?.code || '')}`
                      void copyText(link)
                        .then(() => notify('已复制带配对码的链接，可直接发送到手机'))
                        .catch(() => notify('自动复制失败，请手动发送配对码', true))
                    }}
                  >
                    复制一键配对链接
                  </Button>
                ) : null}
              </div>
            ) : null}
          </SettingsRow>
        ) : null}

        {status && status.pairedDevices.length > 0 ? (
          <SettingsRow
            id="setting-remote-devices"
            title={`已配对设备（${status.pairedDevices.length}）`}
            status="吊销后该手机立即失去访问权限，不影响其他已配对手机。"
          >
            <div className="rc-device-list">
              {status.pairedDevices.map(device => (
                <div key={device.id} className="rc-device-item">
                  <div>
                    <div>{device.name}</div>
                    <div className="rc-muted">配对时间：{device.createdAt}</div>
                  </div>
                  <Button
                    size="xs"
                    variant="danger"
                    disabled={busy !== null}
                    onClick={() => {
                      if (window.confirm(`确定吊销「${device.name}」的远程控制权限吗？`)) {
                        void run('revoke', 'revoke_device', { deviceId: device.id }, `已吊销 ${device.name} 的权限`)
                      }
                    }}
                  >
                    吊销
                  </Button>
                </div>
              ))}
            </div>
          </SettingsRow>
        ) : null}

        {error ? <div className="rc-error" role="alert">{error}</div> : null}
        <div className="rc-muted rc-note">
          安全提示：首次开启时如弹出 Windows 防火墙提示，请仅允许“专用网络”。局域网使用 HTTP 传输，仅建议在可信家庭或办公 Wi-Fi 下开启；异地外网控制不在当前版本开放。
        </div>
      </div>
    </div>
  )
}
