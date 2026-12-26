import { Check } from 'lucide-react'
import { Icon } from '../Icon'
import {
  BUILT_IN_THEMES,
  CODE_FONT_OPTIONS,
  DEFAULT_DEVICE_SETTINGS,
  SANS_FONT_OPTIONS,
  UI_DENSITY_OPTIONS,
  type AppearanceMode,
  type CodeFontPreset,
  type DeviceSettings,
  type SansFontPreset,
  type UiDensity,
} from './device-settings'
import { SettingResetButton, SettingSwitch, SettingsRow, SettingsSection } from './SettingsPrimitives'

export type AppearanceSettingsPanelProps = {
  settings: DeviceSettings
  onChange: (patch: Partial<DeviceSettings>, toastMsg?: string) => void
}

const APPEARANCE_MODES: ReadonlyArray<{ id: AppearanceMode; label: string }> = [
  { id: 'system', label: '跟随系统' },
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
]

const UI_FONT_SIZES = [12, 13, 14, 15, 16] as const
const CODE_FONT_SIZES = [11, 12, 13, 14, 15, 16] as const

export function AppearanceSettingsPanel({ settings, onChange }: AppearanceSettingsPanelProps) {
  return (
    <div className="t3s-stack" aria-label="外观设置">
      <SettingsSection id="sec-theme" title="主题与色彩">
        <SettingsRow
          id="setting-appearance-mode"
          title="外观模式"
          resetAction={
            settings.appearanceMode !== DEFAULT_DEVICE_SETTINGS.appearanceMode ? (
              <SettingResetButton
                ariaLabel="恢复默认外观模式"
                onClick={() => onChange({ appearanceMode: DEFAULT_DEVICE_SETTINGS.appearanceMode })}
              />
            ) : null
          }
          control={
            <div className="t3s-segmented" role="group" aria-label="外观模式">
              {APPEARANCE_MODES.map(mode => (
                <button
                  key={mode.id}
                  type="button"
                  aria-pressed={settings.appearanceMode === mode.id}
                  onClick={() => onChange({ appearanceMode: mode.id })}
                >
                  {mode.label}
                </button>
              ))}
            </div>
          }
        />

        <SettingsRow
          id="setting-theme-library"
          title="主题库"
          resetAction={
            settings.themeId !== DEFAULT_DEVICE_SETTINGS.themeId ? (
              <SettingResetButton
                ariaLabel="恢复默认主题"
                onClick={() => onChange({ themeId: DEFAULT_DEVICE_SETTINGS.themeId })}
              />
            ) : null
          }
        >
          <div className="t3s-theme-grid" role="group" aria-label="内置主题">
            {BUILT_IN_THEMES.map(theme => {
              const active = settings.themeId === theme.id
              return (
                <button
                  key={theme.id}
                  type="button"
                  className="t3s-theme-card"
                  data-theme-card={theme.id}
                  aria-pressed={active}
                  onClick={() => onChange({ themeId: theme.id }, `已切换至「${theme.label}」`)}
                >
                  <span className="t3s-theme-orbs" aria-hidden="true">
                    <span className="t3s-theme-orb" data-orb-theme={theme.id} data-orb-mode="light" />
                    <span className="t3s-theme-orb" data-orb-theme={theme.id} data-orb-mode="dark" />
                  </span>
                  <span className="t3s-theme-meta">
                    <strong className="t3s-theme-name">{theme.label}</strong>
                  </span>
                  {active && (
                    <span className="t3s-theme-check" aria-hidden="true">
                      <Icon icon={Check} />
                    </span>
                  )}
                </button>
              )
            })}
          </div>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection id="sec-interface" title="界面">
        <SettingsRow
          id="setting-contrast"
          title="界面对比度"
          resetAction={
            settings.appearanceContrast !== DEFAULT_DEVICE_SETTINGS.appearanceContrast ? (
              <SettingResetButton
                ariaLabel="恢复默认对比度"
                onClick={() =>
                  onChange({ appearanceContrast: DEFAULT_DEVICE_SETTINGS.appearanceContrast })
                }
              />
            ) : null
          }
          control={
            <div className="t3s-slider-wrap">
              <output className="t3s-slider-output" htmlFor="t3sContrastSlider">
                {settings.appearanceContrast}%
              </output>
              <input
                id="t3sContrastSlider"
                className="t3s-slider"
                type="range"
                aria-label="界面对比度"
                min={90}
                max={120}
                step={5}
                value={settings.appearanceContrast}
                onChange={e => onChange({ appearanceContrast: Number(e.target.value) })}
              />
            </div>
          }
        />

        <SettingsRow
          id="setting-density"
          title="界面密度"
          resetAction={
            settings.uiDensity !== DEFAULT_DEVICE_SETTINGS.uiDensity ? (
              <SettingResetButton
                ariaLabel="恢复默认界面密度"
                onClick={() => onChange({ uiDensity: DEFAULT_DEVICE_SETTINGS.uiDensity })}
              />
            ) : null
          }
          control={
            <select
              className="t3s-select"
              aria-label="界面密度"
              value={settings.uiDensity}
              onChange={e => onChange({ uiDensity: e.target.value as UiDensity })}
            >
              {UI_DENSITY_OPTIONS.map(opt => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          }
        />

        <SettingsRow
          id="setting-animation"
          title="面板动画时长"
          resetAction={
            settings.panelAnimationDurationMs !== DEFAULT_DEVICE_SETTINGS.panelAnimationDurationMs ? (
              <SettingResetButton
                ariaLabel="恢复默认动画时长"
                onClick={() =>
                  onChange({
                    panelAnimationDurationMs: DEFAULT_DEVICE_SETTINGS.panelAnimationDurationMs,
                  })
                }
              />
            ) : null
          }
          control={
            <div className="t3s-slider-wrap">
              <output className="t3s-slider-output" htmlFor="t3sAnimSlider">
                {settings.panelAnimationDurationMs} ms
              </output>
              <input
                id="t3sAnimSlider"
                className="t3s-slider"
                type="range"
                aria-label="面板动画时长"
                min={0}
                max={300}
                step={50}
                value={settings.panelAnimationDurationMs}
                onChange={e => onChange({ panelAnimationDurationMs: Number(e.target.value) })}
              />
            </div>
          }
        />

        <SettingsRow
          id="setting-word-wrap"
          title="代码与文本自动换行"
          resetAction={
            settings.wordWrap !== DEFAULT_DEVICE_SETTINGS.wordWrap ? (
              <SettingResetButton
                ariaLabel="恢复默认换行设置"
                onClick={() => onChange({ wordWrap: DEFAULT_DEVICE_SETTINGS.wordWrap })}
              />
            ) : null
          }
          control={
            <SettingSwitch
              checked={settings.wordWrap}
              label="代码与文本自动换行"
              onToggle={checked => onChange({ wordWrap: checked })}
            />
          }
        />
      </SettingsSection>

      <SettingsSection id="sec-typography" title="排版">
        <SettingsRow
          id="setting-ui-font"
          title="界面字体"
          resetAction={
            settings.fontFamilySans !== DEFAULT_DEVICE_SETTINGS.fontFamilySans ||
            settings.fontSizeInterface !== DEFAULT_DEVICE_SETTINGS.fontSizeInterface ? (
              <SettingResetButton
                ariaLabel="恢复默认界面字体"
                onClick={() =>
                  onChange({
                    fontFamilySans: DEFAULT_DEVICE_SETTINGS.fontFamilySans,
                    fontSizeInterface: DEFAULT_DEVICE_SETTINGS.fontSizeInterface,
                  })
                }
              />
            ) : null
          }
          control={
            <div className="t3s-font-controls">
              <select
                className="t3s-select"
                aria-label="界面字体"
                value={settings.fontFamilySans}
                onChange={e => onChange({ fontFamilySans: e.target.value as SansFontPreset })}
              >
                {SANS_FONT_OPTIONS.map(opt => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <select
                className="t3s-select t3s-select-size"
                aria-label="界面字号"
                value={String(settings.fontSizeInterface)}
                onChange={e => onChange({ fontSizeInterface: Number(e.target.value) })}
              >
                {UI_FONT_SIZES.map(sz => (
                  <option key={sz} value={String(sz)}>
                    {sz} px
                  </option>
                ))}
              </select>
            </div>
          }
        />

        <SettingsRow
          id="setting-code-font"
          title="代码与等宽字体"
          resetAction={
            settings.fontFamilyCode !== DEFAULT_DEVICE_SETTINGS.fontFamilyCode ||
            settings.fontSizeCode !== DEFAULT_DEVICE_SETTINGS.fontSizeCode ? (
              <SettingResetButton
                ariaLabel="恢复默认代码字体"
                onClick={() =>
                  onChange({
                    fontFamilyCode: DEFAULT_DEVICE_SETTINGS.fontFamilyCode,
                    fontSizeCode: DEFAULT_DEVICE_SETTINGS.fontSizeCode,
                  })
                }
              />
            ) : null
          }
          control={
            <div className="t3s-font-controls">
              <select
                className="t3s-select"
                aria-label="代码字体"
                value={settings.fontFamilyCode}
                onChange={e => onChange({ fontFamilyCode: e.target.value as CodeFontPreset })}
              >
                {CODE_FONT_OPTIONS.map(opt => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <select
                className="t3s-select t3s-select-size"
                aria-label="代码字号"
                value={String(settings.fontSizeCode)}
                onChange={e => onChange({ fontSizeCode: Number(e.target.value) })}
              >
                {CODE_FONT_SIZES.map(sz => (
                  <option key={sz} value={String(sz)}>
                    {sz} px
                  </option>
                ))}
              </select>
            </div>
          }
        />
      </SettingsSection>
    </div>
  )
}
