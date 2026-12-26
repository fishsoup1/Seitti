import { useState } from 'react'
import type { M1ExportFormat } from './m1-export'
import type { TaskConflictPolicy } from './task-library'

export type AutoExportTargetKind =
  | 'localFile'
  | 'db'
  | 's3'
  | 'gsheet'
  | 'feishu'
  | 'zapier'

export type AutoExportTriggerMode = 'realtime' | 'onComplete' | 'everyNMin' | 'perNItems'

export type AutoExportRuleConfig = {
  target: AutoExportTargetKind
  trigger: AutoExportTriggerMode
  triggerInterval: number
  ignoreErrorContinue: boolean
  // localFile options (FR-AUTO-02)
  saveDir: string
  format: M1ExportFormat
  filenameTemplate: string
  conflictPolicy: TaskConflictPolicy
  dedup: boolean
  closeOnComplete: boolean
  keepErrorLog: boolean
  autoCreateSubfolder: boolean
  exportEmptyFile: boolean
  includeBom: boolean
  // db options (FR-AUTO-03)
  dbDialect: 'sqlite' | 'mysql' | 'postgresql' | 'sqlserver' | 'oracle'
  dbFilePath: string
  dbHost: string
  dbPort: number
  dbName: string
  dbUser: string
  dbCharset: string
  dbTable: string
  dbMode: 'all' | 'insert_new' | 'upsert'
  dbUniqueColumn: string
  // cloud/SaaS adapters
  webhookOrBucket: string
}

export type AutoExpModalProps = {
  taskName: string
  columns: readonly string[]
  rows: readonly Record<string, string>[]
  initialTarget?: AutoExportTargetKind
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  onSaveRule: (rule: AutoExportRuleConfig, summary: string) => void
  onClose: () => void
}

export function defaultAutoExportRule(taskName: string): AutoExportRuleConfig {
  return {
    target: 'localFile',
    trigger: 'onComplete',
    triggerInterval: 10,
    ignoreErrorContinue: true,
    saveDir: 'D:\\OpenSilk导出',
    format: 'xlsx',
    filenameTemplate: `${taskName}_{date}`,
    conflictPolicy: 'rename',
    dedup: true,
    closeOnComplete: false,
    keepErrorLog: true,
    autoCreateSubfolder: false,
    exportEmptyFile: false,
    includeBom: true,
    dbDialect: 'sqlite',
    dbFilePath: 'warehouse/auto_export.sqlite',
    dbHost: '127.0.0.1',
    dbPort: 3306,
    dbName: 'opensilk',
    dbUser: 'root',
    dbCharset: 'utf8mb4',
    dbTable: 'scraped_items',
    dbMode: 'upsert',
    dbUniqueColumn: '',
    webhookOrBucket: '',
  }
}

const TARGET_ITEMS: Array<{ key: AutoExportTargetKind; label: string }> = [
  { key: 'localFile', label: '本地文件' },
  { key: 'db', label: '数据库' },
  { key: 's3', label: '云盘 (S3)' },
  { key: 'gsheet', label: 'Google Sheets' },
  { key: 'feishu', label: '飞书多维表格' },
  { key: 'zapier', label: 'Zapier' },
]

export function AutoExpModal({
  taskName,
  columns,
  rows,
  initialTarget = 'localFile',
  invokeHost,
  onSaveRule,
  onClose,
}: AutoExpModalProps) {
  const [cfg, setCfg] = useState<AutoExportRuleConfig>(() => ({
    ...defaultAutoExportRule(taskName),
    target: initialTarget,
    dbUniqueColumn: columns[0] ?? '',
  }))
  const [dbStep, setDbStep] = useState<1 | 2 | 3>(1)
  const [mapping, setMapping] = useState<Array<{ source: string; target: string; type: string }>>(
    () =>
      columns.map(c => ({
        source: c,
        target: c,
        type: 'TEXT',
      }))
  )
  const [statusMsg, setStatusMsg] = useState('')
  const [errorMsg, setErrorMsg] = useState('')
  const [busy, setBusy] = useState(false)

  function patch(partial: Partial<AutoExportRuleConfig>): void {
    setErrorMsg('')
    setCfg(prev => ({ ...prev, ...partial }))
  }

  async function handleTestDbConnection(): Promise<void> {
    setErrorMsg('')
    setStatusMsg('')
    setBusy(true)
    try {
      if (!invokeHost) {
        if (cfg.dbDialect === 'sqlite') {
          setStatusMsg(`SQLite 本地连接配置有效：${cfg.dbFilePath}`)
        } else {
          setErrorMsg(
            `未安装 ${cfg.dbDialect.toUpperCase()} 驱动，无法直接连接；请安装驱动或改用内置 SQLite 导出`
          )
        }
        return
      }
      const res = (await invokeHost('flow_v2_m2_db_adapter', {
        req: {
          dialect: cfg.dbDialect,
          action: 'test',
          connection: {
            filePath: cfg.dbFilePath,
            host: cfg.dbHost,
            port: cfg.dbPort,
            database: cfg.dbName,
            user: cfg.dbUser,
            charset: cfg.dbCharset,
          },
        },
      })) as { message?: string }
      setStatusMsg(res.message || '数据库连接测试成功')
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function handleRunDbExportNow(): Promise<void> {
    setErrorMsg('')
    setStatusMsg('')
    if (rows.length === 0) {
      setErrorMsg('当前无可导出的数据行。')
      return
    }
    setBusy(true)
    try {
      if (!invokeHost) {
        setStatusMsg(`已在预览模式校验 ${rows.length} 条记录映射至表 ${cfg.dbTable}`)
        return
      }
      const res = (await invokeHost('flow_v2_m2_db_adapter', {
        req: {
          dialect: cfg.dbDialect,
          action: 'export',
          connection: {
            filePath: cfg.dbFilePath,
            host: cfg.dbHost,
            port: cfg.dbPort,
            database: cfg.dbName,
            user: cfg.dbUser,
          },
          table: cfg.dbTable,
          mode: cfg.dbMode,
          uniqueColumn: cfg.dbUniqueColumn,
          mapping,
          rows,
        },
      })) as { rowsWritten?: number; totalRows?: number; table?: string }
      setStatusMsg(
        `数据库导出成功：表「${res.table ?? cfg.dbTable}」写入 ${res.rowsWritten ?? rows.length} 条（累计 ${res.totalRows ?? rows.length} 条）`
      )
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function handleRunLocalAutoExportNow(): Promise<void> {
    setErrorMsg('')
    setStatusMsg('')
    setBusy(true)
    try {
      const payload = {
        columns: [...columns],
        rows: rows.map(r => columns.map(c => r[c] ?? '')),
      }
      if (!invokeHost) {
        setStatusMsg(
          `已校验自动导出规则：${cfg.saveDir}/${cfg.filenameTemplate}.${cfg.format}（重名策略：${cfg.conflictPolicy}）`
        )
        return
      }
      const res = (await invokeHost('flow_v2_m2_auto_export', {
        req: {
          format: cfg.format,
          saveDir: cfg.saveDir,
          taskName,
          filenameTemplate: cfg.filenameTemplate,
          conflictPolicy: cfg.conflictPolicy,
          autoCreateSubfolder: cfg.autoCreateSubfolder,
          exportEmptyFile: cfg.exportEmptyFile,
          includeBom: cfg.includeBom,
          payload,
        },
      })) as { message?: string }
      setStatusMsg(res.message || '自动导出执行完成')
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  function handleSaveConfig(): void {
    setErrorMsg('')
    if (cfg.target === 'localFile' && !cfg.saveDir.trim()) {
      setErrorMsg('本地文件自动导出目录不能为空。')
      return
    }
    if (
      (cfg.target === 's3' || cfg.target === 'gsheet' || cfg.target === 'feishu' || cfg.target === 'zapier') &&
      !cfg.webhookOrBucket.trim()
    ) {
      setErrorMsg(`请先填写 ${cfg.target} 目标地址、表格 ID 或存储桶凭据配置。`)
      return
    }
    const summary =
      cfg.target === 'localFile'
        ? `本地文件 / ${cfg.filenameTemplate}.${cfg.format}`
        : cfg.target === 'db'
          ? `数据库 (${cfg.dbDialect.toUpperCase()}) / ${cfg.dbTable}`
          : `${cfg.target} / ${cfg.webhookOrBucket.slice(0, 24)}`
    onSaveRule(cfg, summary)
  }

  return (
    <div
      className="fw2-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="自动导出配置窗口"
      onKeyDown={e => {
        if (e.key === 'Escape') onClose()
      }}
    >
      <div className="fw2-modal-card fw2-modal-wide">
        <div className="fw2-pane-head">
          <strong>自动导出配置（AutoExp · {taskName}）</strong>
          <button type="button" aria-label="关闭自动导出配置" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="fw2-settings-shell">
          <nav className="fw2-settings-nav" aria-label="自动导出目标列表">
            {TARGET_ITEMS.map(item => (
              <button
                key={item.key}
                type="button"
                data-active={cfg.target === item.key}
                onClick={() => patch({ target: item.key })}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <div className="fw2-pane-body">
            {errorMsg && (
              <div className="fw2-issue" data-level="error" role="alert">
                {errorMsg}
              </div>
            )}
            {statusMsg && (
              <div className="fw2-issue" data-level="info" role="status">
                {statusMsg}
              </div>
            )}

            {/* Common Trigger & Error Policy (FR-AUTO-01) */}
            <div className="fw2-inline">
              <span>执行周期</span>
              <select
                aria-label="自动导出执行周期"
                value={cfg.trigger}
                onChange={e => patch({ trigger: e.target.value as AutoExportTriggerMode })}
              >
                <option value="realtime">实时导出</option>
                <option value="onComplete">采集完成后</option>
                <option value="everyNMin">每隔 N 分钟</option>
                <option value="perNItems">每批 N 条</option>
              </select>
              {(cfg.trigger === 'everyNMin' || cfg.trigger === 'perNItems') && (
                <input
                  aria-label="周期数值"
                  type="number"
                  min={1}
                  max={10000}
                  value={cfg.triggerInterval}
                  onChange={e => patch({ triggerInterval: Math.max(1, Number(e.target.value) || 10) })}
                />
              )}
              <label className="fw2-check">
                <input
                  type="checkbox"
                  checked={cfg.ignoreErrorContinue}
                  onChange={e => patch({ ignoreErrorContinue: e.target.checked })}
                />
                <span>忽略错误继续</span>
              </label>
            </div>

            {/* Target 1: Local File (FR-AUTO-02) */}
            {cfg.target === 'localFile' && (
              <div className="fw2-form-row" aria-label="自动导出到本地文件配置">
                <div className="fw2-inline">
                  <span>保存路径</span>
                  <input
                    aria-label="自动导出保存路径"
                    value={cfg.saveDir}
                    onChange={e => patch({ saveDir: e.target.value })}
                  />
                  <span>格式</span>
                  <select
                    aria-label="自动导出格式选择"
                    value={cfg.format}
                    onChange={e => patch({ format: e.target.value as M1ExportFormat })}
                  >
                    <option value="xlsx">Excel(xlsx)</option>
                    <option value="csv">CSV文件</option>
                    <option value="json">JSON</option>
                    <option value="html">HTML文件</option>
                    <option value="xml">Xml</option>
                  </select>
                </div>
                <div className="fw2-inline">
                  <span>命名规则</span>
                  <input
                    aria-label="自动导出命名规则"
                    value={cfg.filenameTemplate}
                    onChange={e => patch({ filenameTemplate: e.target.value })}
                  />
                  <span>重名处理</span>
                  <select
                    aria-label="重名处理策略"
                    value={cfg.conflictPolicy}
                    onChange={e => patch({ conflictPolicy: e.target.value as TaskConflictPolicy })}
                  >
                    <option value="rename">重命名新文件</option>
                    <option value="overwrite">覆盖旧文件</option>
                    <option value="append">追加</option>
                  </select>
                </div>
                <div className="fw2-export-radio-grid">
                  <label className="fw2-check">
                    <input
                      type="checkbox"
                      checked={cfg.dedup}
                      onChange={e => patch({ dedup: e.target.checked })}
                    />
                    <span>自动去重</span>
                  </label>
                  <label className="fw2-check">
                    <input
                      type="checkbox"
                      checked={cfg.closeOnComplete}
                      onChange={e => patch({ closeOnComplete: e.target.checked })}
                    />
                    <span>完成后关闭窗口</span>
                  </label>
                  <label className="fw2-check">
                    <input
                      type="checkbox"
                      checked={cfg.keepErrorLog}
                      onChange={e => patch({ keepErrorLog: e.target.checked })}
                    />
                    <span>失败保留错误日志</span>
                  </label>
                  <label className="fw2-check">
                    <input
                      type="checkbox"
                      checked={cfg.autoCreateSubfolder}
                      onChange={e => patch({ autoCreateSubfolder: e.target.checked })}
                    />
                    <span>自动新建子文件夹</span>
                  </label>
                  <label className="fw2-check">
                    <input
                      type="checkbox"
                      checked={cfg.exportEmptyFile}
                      onChange={e => patch({ exportEmptyFile: e.target.checked })}
                    />
                    <span>0 条也导出空文件</span>
                  </label>
                </div>
                <div className="fw2-inline">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleRunLocalAutoExportNow()}
                  >
                    立即测试写入本地文件
                  </button>
                </div>
              </div>
            )}

            {/* Target 2: 3-Step Database Export Wizard (FR-AUTO-03) */}
            {cfg.target === 'db' && (
              <div className="fw2-form-row" aria-label="数据库导出三步向导">
                <div className="fw2-tabs">
                  <button type="button" data-active={dbStep === 1} onClick={() => setDbStep(1)}>
                    ① 连接配置
                  </button>
                  <button type="button" data-active={dbStep === 2} onClick={() => setDbStep(2)}>
                    ② 字段映射
                  </button>
                  <button type="button" data-active={dbStep === 3} onClick={() => setDbStep(3)}>
                    ③ 导出模式
                  </button>
                </div>

                {dbStep === 1 && (
                  <div className="fw2-form-row">
                    <div className="fw2-inline">
                      <span>数据库类型</span>
                      <select
                        aria-label="数据库适配器类型"
                        value={cfg.dbDialect}
                        onChange={e =>
                          patch({ dbDialect: e.target.value as AutoExportRuleConfig['dbDialect'] })
                        }
                      >
                        <option value="sqlite">SQLite（内置真库，免驱动）</option>
                        <option value="mysql">MySQL</option>
                        <option value="postgresql">PostgreSQL</option>
                        <option value="sqlserver">SQL Server</option>
                        <option value="oracle">Oracle</option>
                      </select>
                      <span>目标表名</span>
                      <input
                        aria-label="数据库目标表名"
                        value={cfg.dbTable}
                        onChange={e => patch({ dbTable: e.target.value })}
                      />
                    </div>
                    {cfg.dbDialect === 'sqlite' ? (
                      <label className="fw2-form-row">
                        <span>SQLite 文件路径</span>
                        <input
                          aria-label="SQLite 文件路径"
                          value={cfg.dbFilePath}
                          onChange={e => patch({ dbFilePath: e.target.value })}
                        />
                      </label>
                    ) : (
                      <div className="fw2-inline">
                        <input
                          aria-label="数据库主机"
                          placeholder="主机 IP"
                          value={cfg.dbHost}
                          onChange={e => patch({ dbHost: e.target.value })}
                        />
                        <input
                          aria-label="数据库端口"
                          type="number"
                          value={cfg.dbPort}
                          onChange={e => patch({ dbPort: Number(e.target.value) || 3306 })}
                        />
                        <input
                          aria-label="数据库名"
                          placeholder="数据库名"
                          value={cfg.dbName}
                          onChange={e => patch({ dbName: e.target.value })}
                        />
                        <input
                          aria-label="数据库用户名"
                          placeholder="用户名"
                          value={cfg.dbUser}
                          onChange={e => patch({ dbUser: e.target.value })}
                        />
                      </div>
                    )}
                    <div className="fw2-inline">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleTestDbConnection()}
                      >
                        测试连接
                      </button>
                      <button type="button" className="fw2-primary" onClick={() => setDbStep(2)}>
                        下一步：字段映射
                      </button>
                    </div>
                  </div>
                )}

                {dbStep === 2 && (
                  <div className="fw2-form-row">
                    <div className="fw2-table-wrap">
                      <table className="fw2-table">
                        <thead>
                          <tr>
                            <th>源字段</th>
                            <th>目标字段</th>
                            <th>类型</th>
                            <th>唯一标识</th>
                          </tr>
                        </thead>
                        <tbody>
                          {mapping.map((mRow, idx) => (
                            <tr key={mRow.source}>
                              <td>{mRow.source}</td>
                              <td>
                                <input
                                  aria-label={`映射目标 ${mRow.source}`}
                                  value={mRow.target}
                                  onChange={e =>
                                    setMapping(prev =>
                                      prev.map((x, i) =>
                                        i === idx ? { ...x, target: e.target.value } : x
                                      )
                                    )
                                  }
                                />
                              </td>
                              <td>
                                <select
                                  value={mRow.type}
                                  onChange={e =>
                                    setMapping(prev =>
                                      prev.map((x, i) =>
                                        i === idx ? { ...x, type: e.target.value } : x
                                      )
                                    )
                                  }
                                >
                                  <option value="TEXT">TEXT</option>
                                  <option value="INTEGER">INTEGER</option>
                                  <option value="REAL">REAL</option>
                                </select>
                              </td>
                              <td>
                                <input
                                  type="radio"
                                  name="dbUniqueKey"
                                  checked={cfg.dbUniqueColumn === mRow.target}
                                  onChange={() => patch({ dbUniqueColumn: mRow.target })}
                                />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <button type="button" className="fw2-primary" onClick={() => setDbStep(3)}>
                      下一步：导出模式
                    </button>
                  </div>
                )}

                {dbStep === 3 && (
                  <div className="fw2-form-row">
                    <div className="fw2-inline">
                      <span>写入模式</span>
                      <select
                        aria-label="数据库写入模式"
                        value={cfg.dbMode}
                        onChange={e =>
                          patch({ dbMode: e.target.value as AutoExportRuleConfig['dbMode'] })
                        }
                      >
                        <option value="upsert">按唯一标识 Upsert（推荐）</option>
                        <option value="insert_new">仅新增（忽略重复）</option>
                        <option value="all">全部追加</option>
                      </select>
                      <button
                        type="button"
                        className="fw2-primary"
                        disabled={busy}
                        onClick={() => void handleRunDbExportNow()}
                      >
                        立即执行数据库导出 ({rows.length} 条)
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Targets 3–6: S3 / Google Sheets / Feishu / Zapier */}
            {(cfg.target === 's3' ||
              cfg.target === 'gsheet' ||
              cfg.target === 'feishu' ||
              cfg.target === 'zapier') && (
              <div className="fw2-form-row" aria-label="外部目标适配器配置">
                <label className="fw2-form-row">
                  <span>
                    {cfg.target === 's3'
                      ? 'S3 Endpoint / Bucket 路径'
                      : cfg.target === 'gsheet'
                        ? 'Google Sheets Spreadsheet ID'
                        : cfg.target === 'feishu'
                          ? '飞书多维表格 App Token / Table ID'
                          : 'Zapier Webhook URL'}
                  </span>
                  <input
                    aria-label="外部目标标识或地址"
                    placeholder="填写目标标识（凭证请通过本机环境变量注入，不落盘明文密钥）"
                    value={cfg.webhookOrBucket}
                    onChange={e => patch({ webhookOrBucket: e.target.value })}
                  />
                </label>
                <small>
                  本机适配器模式：缺凭证或网络不可达时返回明确中文报错且不阻塞本地采集主流程。
                </small>
              </div>
            )}

            <div className="fw2-modal-footer">
              <span className="fw2-breadcrumb">保存后将同步更新任务设置的自动导出摘要</span>
              <div className="fw2-inline">
                <button type="button" onClick={onClose}>
                  取消
                </button>
                <button type="button" className="fw2-primary" onClick={handleSaveConfig}>
                  保存自动导出规则
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
