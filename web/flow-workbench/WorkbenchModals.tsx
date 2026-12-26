import { memo } from 'react'
import type { WorkflowDocV2 } from './dsl'
import { attachDetailSubflowToWorkflow } from './smart-xpath'
import type { AsyncRunSnapshot, RunHistoryRecord } from './async-runner'
import type { FlowTaskLibrary, FlowTaskSettings } from './task-library'
import type { OrdinaryRulePreviousSnapshot } from './ordinary-rule-restore'
import { isOrdinaryRule } from './ordinary-rule-receipt'
import { StartCollectModal } from './StartCollectModal'
import type { StartCollectConfig } from './StartCollectModal'
import {ordinaryAddress} from './ordinary-task-projection'
import {publicJsonIntent} from './ordinary-json-rule'
import { TaskSettingsModal } from './TaskSettingsModal'
import type { TaskSettingsTabKey } from './TaskSettingsModal'
import { ExportDialogModal } from './ExportDialogModal'
import { AutoExpModal } from './AutoExpModal'
import type { AutoExportTargetKind, AutoExportRuleConfig } from './AutoExpModal'
import { LoginCaptchaTipBanner, PreLoginCookieModal } from './EcosystemModals'
import type { M3EcosystemState } from './m3-ecosystem'
import type { SubView } from './index'

export type WorkbenchModalsProps = {
  doc: WorkflowDocV2
  taskLib: FlowTaskLibrary
  subView: SubView
  runnerSnap: AsyncRunSnapshot | null
  runHistory: RunHistoryRecord[]
  exportSourceRows: Record<string, string>[]
  allExportCols: string[]
  m3State: M3EcosystemState
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  nextLevelModalFields: string[] | null
  showStartModal: boolean
  settingsModalTaskId: string | null
  settingsModalTab: TaskSettingsTabKey
  showExportModal: boolean
  exportTargetRunId?: string
  activeTaskName?: string
  onOrdinaryData?:(id:string)=>void
  ordinaryHistory?:boolean
  ownedLaunchTaskId?:string
  activeRunDoc?: WorkflowDocV2|null
  activeRunUrls?: readonly string[]
  preLoginCurrentUrl?: string
  showAutoExpModal: boolean
  autoExpInitialTarget: AutoExportTargetKind
  showPreLoginModal: boolean
  dismissedCaptchaTip: boolean
  onCloseNextLevel: () => void
  onSelectPickModeForNextLevel: () => void
  onCommitDoc: (nextDoc: WorkflowDocV2, msg: string) => void
  onOpenTaskSettingsFromStart: () => void
  onCancelStartModal: () => void
  onConfirmStartRun: (config: StartCollectConfig) => void
  onSaveTaskSettings: (taskId: string, taskName: string, nextSettings: FlowTaskSettings, stillHere?:()=>boolean, baseline?:FlowTaskSettings) => void|Promise<void>
  onOrdinaryRuleRestored?: (taskId: string, doc: WorkflowDocV2, previous: OrdinaryRulePreviousSnapshot) => void
  onCloseTaskSettings: () => void
  onOpenAutoExportFromExport: () => void
  onExportCompleted: (info: {
    format: string
    fields: string[]
    fileCount: number
    savedPath: string
    folderPath: string
    runId?: string
    lot?: string
  }) => void
  onCloseExportModal: () => void
  onSaveAutoExportRule: (rule: AutoExportRuleConfig, summary: string) => void
  onCloseAutoExpModal: () => void
  onSaveSiteCookie: (domain: string, cookies: { name: string; value: string }[]) => void
  onDeleteSiteCookie: (cid: string) => void
  onClosePreLoginModal: () => void
  onOpenRunnerFromTip: () => void
  onDismissCaptchaTip: () => void
}

export const WorkbenchModals = memo(function WorkbenchModals({
  doc,
  taskLib,
  subView,
  runnerSnap,
  runHistory,
  exportSourceRows,
  allExportCols,
  m3State,
  invokeHost,
  nextLevelModalFields,
  showStartModal,
  settingsModalTaskId,
  settingsModalTab,
  showExportModal,
  exportTargetRunId,
  activeTaskName, activeRunDoc, activeRunUrls, onOrdinaryData,ordinaryHistory,ownedLaunchTaskId,
  preLoginCurrentUrl,
  showAutoExpModal,
  autoExpInitialTarget,
  showPreLoginModal,
  dismissedCaptchaTip,
  onCloseNextLevel,
  onSelectPickModeForNextLevel,
  onCommitDoc,
  onOpenTaskSettingsFromStart,
  onCancelStartModal,
  onConfirmStartRun,
  onSaveTaskSettings,
  onOrdinaryRuleRestored,
  onCloseTaskSettings,
  onOpenAutoExportFromExport,
  onExportCompleted,
  onCloseExportModal,
  onSaveAutoExportRule,
  onCloseAutoExpModal,
  onSaveSiteCookie,
  onDeleteSiteCookie,
  onClosePreLoginModal,
  onOpenRunnerFromTip,
  onDismissCaptchaTip,
}: WorkbenchModalsProps) {
  const settingsTargetTask = settingsModalTaskId
    ? taskLib.tasks.find(t => t.id === settingsModalTaskId)
    : undefined

  const exportTargetRun = exportTargetRunId
    ? runHistory.find(r => r.id === exportTargetRunId)
    : runHistory[0]
  const rowsForExport = exportTargetRun ? exportTargetRun.rows : exportSourceRows
  const colsForExport =
    exportTargetRun && exportTargetRun.columns.length ? exportTargetRun.columns : allExportCols

  return (
    <>
      {nextLevelModalFields && (
        <div
          className="fw2-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="请选择下一级网页链接"
        >
          <div className="fw2-modal-card">
            <div className="fw2-pane-head">
              <strong>请选择下一级网页链接</strong>
              <button type="button" onClick={onCloseNextLevel}>
                ×
              </button>
            </div>
            <div className="fw2-pane-body">
              <div className="fw2-form-row">
                <strong>从采集字段中选择</strong>
                <div className="fw2-inline">
                  {nextLevelModalFields.map(fieldName => (
                    <button
                      key={fieldName}
                      type="button"
                      onClick={() => {
                        const withDetail = attachDetailSubflowToWorkflow(doc, fieldName)
                        onCommitDoc(
                          withDetail,
                          `已为「${fieldName}」生成二级详情页子流程（打开详情页 → 提取详情页数据）`
                        )
                        onCloseNextLevel()
                      }}
                    >
                      [{fieldName}]
                    </button>
                  ))}
                </div>
              </div>
              <div className="fw2-modal-footer">
                <button type="button" onClick={onSelectPickModeForNextLevel}>
                  从网页选择
                </button>
                <button type="button" onClick={onCloseNextLevel}>
                  取消
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showStartModal && activeRunDoc===null && <div className="fw2-modal-backdrop" role="dialog" aria-label="启动采集对话框"><div className="fw2-modal-card"><p role="alert">待启动任务已不存在，没有启动其他任务。</p><button type="button" onClick={onCancelStartModal}>关闭</button></div></div>}
      {showStartModal && activeRunDoc!==null && (
        <StartCollectModal
          taskName={activeTaskName ?? doc.name}
          requireOrdinaryOwner={true} ordinaryHistory={ordinaryHistory} ordinarySourceTaskId={ownedLaunchTaskId??taskLib.tasks.find(t=>t.doc===(activeRunDoc??doc))?.id} ordinarySettings={taskLib.tasks.find(t=>t.doc===(activeRunDoc??doc))?.settings} ordinaryDoc={activeRunDoc ?? doc} ordinaryUrls={activeRunUrls} ordinaryHost={invokeHost} onOrdinaryData={onOrdinaryData}
          isAlreadyRunning={runnerSnap?.status === 'running'}
          onOpenTaskSettings={onOpenTaskSettingsFromStart}
          onCancel={onCancelStartModal}
          onStart={onConfirmStartRun}
        />
      )}

      {settingsTargetTask && (
        <TaskSettingsModal key={settingsTargetTask.id}
          ordinaryNotices={!!ordinaryAddress(settingsTargetTask.doc.root.url)||publicJsonIntent(settingsTargetTask.doc)}
          ordinarySchedule={invokeHost&&ordinaryAddress(settingsTargetTask.doc.root.url)&&isOrdinaryRule(settingsTargetTask.doc)?{taskId:settingsTargetTask.id,invokeHost,onResult:onOrdinaryData}:undefined}
          ordinaryRuleRestore={
            !!ordinaryAddress(settingsTargetTask.doc.root.url)||publicJsonIntent(settingsTargetTask.doc)
              ? {
                  taskId: settingsTargetTask.id,
                  offlineDraft: !isOrdinaryRule(settingsTargetTask.doc),
                  invokeHost,
                  onRestored: onOrdinaryRuleRestored,
                }
              : undefined
          }
          taskName={settingsTargetTask.name}
          settings={settingsTargetTask.settings}
          initialTab={settingsModalTab}
          onSave={(nextSettings,stillHere,baseline) =>
            onSaveTaskSettings(settingsTargetTask.id, settingsTargetTask.name, nextSettings,stillHere,baseline)
          }
          onClose={onCloseTaskSettings}
        />
      )}

      {showExportModal && (
        <ExportDialogModal
          taskName={activeTaskName ?? doc.name}
          allFields={colsForExport}
          rows={rowsForExport}
          runId={exportTargetRun?.id}
          lot={exportTargetRun?.lot}
          invokeHost={invokeHost}
          onOpenAutoExportConfig={onOpenAutoExportFromExport}
          onExportCompleted={onExportCompleted}
          onClose={onCloseExportModal}
        />
      )}

      {showAutoExpModal && (
        <AutoExpModal
          taskName={doc.name}
          columns={allExportCols}
          rows={exportSourceRows}
          initialTarget={autoExpInitialTarget}
          invokeHost={invokeHost}
          onSaveRule={onSaveAutoExportRule}
          onClose={onCloseAutoExpModal}
        />
      )}

      {showPreLoginModal && (
        <PreLoginCookieModal
          currentUrl={preLoginCurrentUrl ?? doc.root.url}
          taskId={taskLib.activeTaskId ?? doc.root.id}
          siteCookies={m3State.siteCookies}
          invokeHost={invokeHost}
          onSaveCookie={onSaveSiteCookie}
          onDeleteCookie={onDeleteSiteCookie}
          onClose={onClosePreLoginModal}
        />
      )}

      {runnerSnap?.status === 'paused' && subView !== 'runner' && !dismissedCaptchaTip && (
        <LoginCaptchaTipBanner
          message={runnerSnap.pauseReason || '检测到需要人工确认登录或验证，请切回运行器继续操作'}
          onOpenRunner={onOpenRunnerFromTip}
          onDismiss={onDismissCaptchaTip}
        />
      )}
    </>
  )
})
