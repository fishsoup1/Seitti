import { useEffect, useState } from 'react'
import { SettingsBadge, SettingsRow, SettingsSection } from './SettingsPrimitives'

export type AboutSettingsPanelProps = {
  version: string
  licenseText: string
}

type ResolvedAppearance = 'light' | 'dark'

function readResolvedAppearance(): ResolvedAppearance {
  return typeof document !== 'undefined' && document.documentElement.dataset.resolvedAppearance === 'light'
    ? 'light'
    : 'dark'
}

function useResolvedAppearance(): ResolvedAppearance {
  const [appearance, setAppearance] = useState<ResolvedAppearance>(readResolvedAppearance)
  useEffect(() => {
    const root = document.documentElement
    const sync = () => setAppearance(readResolvedAppearance())
    sync()
    const Observer = document.defaultView?.MutationObserver
    if (!Observer) return
    const observer = new Observer(sync)
    observer.observe(root, { attributes: true, attributeFilter: ['data-resolved-appearance'] })
    return () => observer.disconnect()
  }, [])
  return appearance
}

export function AboutSettingsPanel({ version, licenseText }: AboutSettingsPanelProps) {
  const appearance = useResolvedAppearance()
  const markSrc = appearance === 'light' ? './seitti-mark-black.svg' : './seitti-mark-white.svg'
  return (
    <div className="t3s-stack" aria-label="关于 Seitti">
      <SettingsSection id="sec-about-app" title="应用">
        <SettingsRow
          id="setting-about-version"
          title={
            <span className="t3s-about-title">
              <img className="t3s-about-mark" src={markSrc} alt="Seitti 蜘蛛徽标" width={456} height={456} />
              <span>Seitti</span>
            </span>
          }
          control={<SettingsBadge>v{version}</SettingsBadge>}
        />
      </SettingsSection>

      <SettingsSection id="sec-about-legal" title="开源与许可">
        <SettingsRow id="setting-about-licenses" title="第三方开源声明">
          <details className="t3s-license-details">
            <summary>展开开源许可全文</summary>
            <pre className="t3s-license-pre">{licenseText || '未读取到许可文本。'}</pre>
          </details>
        </SettingsRow>
      </SettingsSection>
    </div>
  )
}
