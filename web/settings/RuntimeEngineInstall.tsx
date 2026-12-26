import { describeRuntimeError } from './runtime-environments'
import type { ManagedEngine, RuntimeEngineStatus } from './runtime-environments'

export type RuntimeEngineInstallProps = {
  engine: ManagedEngine
  status: RuntimeEngineStatus | null
  statusError: string | null
  installError: string | null
  installing: boolean
  onInstall: (engine: ManagedEngine) => void
}

const ENGINE_COPY: Readonly<Record<ManagedEngine, { title: string; label: string; size: string }>> = {
  camoucat: {
    title: 'Camoucat 指纹引擎',
    label: 'Camoucat',
    size: '约 1.26 GB',
  },
  firefox: {
    title: 'Playwright Firefox 引擎',
    label: 'Firefox',
    size: '约 120 MB',
  },
}

export function RuntimeEngineInstall({
  engine,
  status,
  statusError,
  installError,
  installing,
  onInstall,
}: RuntimeEngineInstallProps) {
  const copy = ENGINE_COPY[engine]
  const entry = status?.[engine] ?? null
  const installed = entry?.installed === true
  const versionLabel = engine === 'camoucat' && status?.camoucat_version ? `版本 ${status.camoucat_version}` : null
  const pythonAvailable = status?.python_available !== false

  return (
    <fieldset className="rtx-field rtx-fieldset">
      <legend className="rtx-label">{copy.title}</legend>
      <div className="rtx-source-row">
        <p className="rtx-hint">
          {installed
            ? `已安装${versionLabel ? `（${versionLabel}）` : ''}：`
            : `尚未安装。首次使用需要下载${copy.size}的引擎包。`}
        </p>
        {!installed && (
          <button
            type="button"
            className="rtx-btn rtx-btn-sm"
            onClick={() => onInstall(engine)}
            disabled={installing || !pythonAvailable}
          >
            {installing ? '正在下载安装…' : `安装 ${copy.label} 引擎`}
          </button>
        )}
      </div>
      {installed && entry?.executable && <code className="rtx-path">{entry.executable}</code>}
      {statusError && (
        <p className="rtx-hint" role="status">
          引擎状态读取失败：{statusError}
        </p>
      )}
      {!pythonAvailable && (
        <p className="rtx-form-error" role="alert">
          未找到可用的 Python/Playwright 解释器，无法安装或启动托管引擎。
        </p>
      )}
      {installError && (
        <p className="rtx-form-error" role="alert">
          {installError}
        </p>
      )}
      {entry && !installed && entry.detail && !installError && (
        <p className="rtx-hint">{describeRuntimeError({ code: 'browser_not_found', message: entry.detail })}</p>
      )}
    </fieldset>
  )
}