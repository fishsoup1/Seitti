import type {ExportPreference} from './ordinary-auto-export'
import { useState } from 'react'
import {isManualChoice,manualUnavailable,type ManualChoice} from './ordinary-engine-choice'
import { OrdinaryTaskPanel } from './OrdinaryTaskPanel'
import {publicJsonIntent} from './ordinary-json-rule'
import { ordinaryAddress } from './ordinary-task-projection'
import type { WorkflowDocV2 } from './dsl-types'

export type StartCollectConfig = {
  env: 'local'
  browserMode: 'automatic' | 'manual'
  manualExecutor: ManualChoice
}

export type StartCollectModalProps = {
  onOrdinaryData?: (id:string)=>void
  requireOrdinaryOwner?:boolean
  ordinaryHistory?:boolean
  ordinarySourceTaskId?:string
  ordinarySettings?: ExportPreference
  ordinaryDoc?: WorkflowDocV2
  ordinaryUrls?: readonly string[]
  ordinaryHost?: (cmd:string,args?:Record<string,unknown>)=>Promise<unknown>
  taskName: string
  isAlreadyRunning: boolean
  onOpenTaskSettings: () => void
  onCancel: () => void
  onStart: (config: StartCollectConfig) => void
}

const docKey=(d:WorkflowDocV2)=>d.root.url+'\n'+d.name
export function StartCollectModal({
  taskName,
  ordinaryDoc, ordinaryUrls, ordinaryHost, onOrdinaryData, ordinarySettings, ordinarySourceTaskId,ordinaryHistory,requireOrdinaryOwner,
  isAlreadyRunning,
  onOpenTaskSettings,
  onCancel,
  onStart,
}: StartCollectModalProps) {
  const [browserMode, setBrowserMode] = useState<'automatic' | 'manual'>('automatic')
  const [manualExecutor, setManualExecutor] = useState<ManualChoice>('playwright')
  const [notice, setNotice] = useState('')

  function handleConfirmStart(): void {
    if (isAlreadyRunning) {
      setNotice('当前任务已在本地运行中，不可重复并发启动，请前往运行器查看。')
      return
    }
    if(browserMode==='manual'){setNotice(manualUnavailable);return}
    setNotice('')
    onStart({
      env: 'local',
      browserMode,
      manualExecutor,
    })
  }

  if(requireOrdinaryOwner && !ordinarySourceTaskId && ordinaryDoc && (ordinaryAddress(ordinaryDoc.root.url)||publicJsonIntent(ordinaryDoc)))return <div className="fw2-modal-backdrop" role="dialog" aria-label="启动采集对话框"><section className="fw2-modal-card"><p role="alert">无法确认这项草稿所属的任务。请从任务中心打开对应记录，未启动采集。</p><button type="button" onClick={onCancel}>关闭</button></section></div>
  if(ordinaryDoc && (ordinaryAddress(ordinaryDoc.root.url)||publicJsonIntent(ordinaryDoc))) return <OrdinaryTaskPanel key={ordinarySourceTaskId??docKey(ordinaryDoc)} initialHistory={ordinaryHistory} sourceTaskId={ordinarySourceTaskId} settings={ordinarySettings} doc={ordinaryDoc} urls={ordinaryUrls||[]} host={ordinaryHost} onClose={onCancel} onSettings={onOpenTaskSettings} onData={onOrdinaryData}/>

  return (
    <div className="fw2-modal-backdrop" role="dialog" aria-modal="true" aria-label="启动采集对话框">
      <div className="fw2-modal-card">
        <div className="fw2-pane-head">
          <strong>{taskName}</strong>
          <button type="button" aria-label="关闭启动对话框" onClick={onCancel}>
            ×
          </button>
        </div>
        <div className="fw2-pane-body">
          {notice && (
            <div className="fw2-issue" data-level="warning">
              {notice}
            </div>
          )}

          <div className="fw2-form-row">
            <strong>本地运行环境</strong>
            <div className="fw2-smart-card">
              <strong>本机确定性采集引擎</strong>
              <small>
                在本地直接运行 Scrapy / Playwright 双核引擎，结果流式写入本机 SQLite 数据中心，遇验证挑战自动暂停交由人工接管。
              </small>
            </div>
          </div>

          <div className="fw2-form-row">
            <strong>*执行引擎模式</strong>
            <div className="fw2-start-option">
              <label className="fw2-check">
                <input
                  type="radio"
                  name="startBrowserMode"
                  checked={browserMode === 'automatic'}
                  onChange={() => setBrowserMode('automatic')}
                />
                <span>自动选择</span>
                <span className="fw2-badge" data-tone="ok">
                  系统智能推荐
                </span>
              </label>
              <small className="fw2-start-hint">
                默认使用可视化浏览器执行，实时显示网页翻页与数据提取画面；关闭加速模式设置后可切到 Scrapy 静态高速通道。
              </small>
            </div>
            <div className="fw2-start-option">
              <label className="fw2-check">
                <input
                  type="radio"
                  name="startBrowserMode"
                  checked={browserMode === 'manual'}
                  onChange={() => setBrowserMode('manual')}
                />
                <span>手动选择</span>
              </label>
              <select
                className="fw2-start-executor"
                aria-label="手动选择浏览器执行器"
                value={manualExecutor}
                onChange={e => {if(isManualChoice(e.target.value))setManualExecutor(e.target.value)}}
                disabled={browserMode !== 'manual'}
              >
                <option value="embedded">内置浏览器抓取</option>
                <option value="playwright">独立 Playwright 浏览器</option>
                <option value="scrapy">Scrapy 静态加速模式</option>
              </select>
            </div>
          </div>

          <div className="fw2-modal-footer">
            <button type="button" onClick={onOpenTaskSettings}>
              设置采集配置
            </button>
            <div className="fw2-inline">
              <button type="button" onClick={onCancel}>
                取消
              </button>
              <button type="button" className="fw2-primary" onClick={handleConfirmStart}>
                立即启动
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
