import { useMemo } from 'react'
import {
  buildDatabaseExportSql,
  buildSuiteExportData,
  renderTextExportPreview,
  resolveExportFilename,
} from './async-runner'
import type { ExportFormatV2 } from './async-runner'
import { EXPORT_FORMAT_LIST, errMsg } from './editor-actions'

export type ExportScheduleViewProps = {
  taskName: string
  exportSourceRows: Record<string, string>[]
  allExportCols: string[]
  selectedExportCols: string[]
  exportFormat: ExportFormatV2
  exportDedup: boolean
  excludedCols: string[]
  columnAliases: Record<string, string>
  filenameTemplate: string
  conflictPolicy: 'rename' | 'overwrite' | 'append'
  exportEmptyFile: boolean
  dbDialect: 'sqlite' | 'mysql' | 'postgres'
  dbUniqueCol: string
  ingestTable: string
  scheduleMin: number
  scheduleArmed: boolean
  onSetExportFormat: (fmt: ExportFormatV2) => void
  onSetExportDedup: (v: boolean) => void
  onToggleExcludedCol: (col: string, included: boolean) => void
  onSetColumnAlias: (col: string, alias: string) => void
  onSetFilenameTemplate: (tpl: string) => void
  onSetConflictPolicy: (pol: 'rename' | 'overwrite' | 'append') => void
  onSetExportEmptyFile: (v: boolean) => void
  onSetDbDialect: (d: 'sqlite' | 'mysql' | 'postgres') => void
  onSetDbUniqueCol: (col: string) => void
  onSetIngestTable: (tbl: string) => void
  onSetScheduleMin: (min: number) => void
  onToggleScheduleArmed: () => void
  onExecuteNativeExport: () => void
  onOpenStandardExportModal: () => void
  onExecuteSqliteIngest: () => void
}

export function ExportScheduleView({
  taskName,
  exportSourceRows,
  allExportCols,
  selectedExportCols,
  exportFormat,
  exportDedup,
  excludedCols,
  columnAliases,
  filenameTemplate,
  conflictPolicy,
  exportEmptyFile,
  dbDialect,
  dbUniqueCol,
  ingestTable,
  scheduleMin,
  scheduleArmed,
  onSetExportFormat,
  onSetExportDedup,
  onToggleExcludedCol,
  onSetColumnAlias,
  onSetFilenameTemplate,
  onSetConflictPolicy,
  onSetExportEmptyFile,
  onSetDbDialect,
  onSetDbUniqueCol,
  onSetIngestTable,
  onSetScheduleMin,
  onToggleScheduleArmed,
  onExecuteNativeExport,
  onOpenStandardExportModal,
  onExecuteSqliteIngest,
}: ExportScheduleViewProps) {
  const exportPreviewText = useMemo(() => {
    try {
      const data = buildSuiteExportData(exportSourceRows, selectedExportCols, exportDedup, {
        columnAliases,
        allowEmpty: exportEmptyFile,
      })
      return renderTextExportPreview(exportFormat, data)
    } catch (e) {
      return `无法生成导出预览：${errMsg(e)}`
    }
  }, [exportSourceRows, selectedExportCols, exportDedup, exportFormat, columnAliases, exportEmptyFile])

  const resolvedFilename = useMemo(
    () => resolveExportFilename(filenameTemplate, { taskName, format: exportFormat }),
    [filenameTemplate, taskName, exportFormat]
  )

  const dbSqlPreview = useMemo(() => {
    try {
      const data = buildSuiteExportData(exportSourceRows, selectedExportCols, exportDedup, {
        columnAliases,
        allowEmpty: exportEmptyFile,
      })
      const sql = buildDatabaseExportSql(dbDialect, ingestTable, data, dbUniqueCol || undefined)
      return `${sql.ddl}\n\n${sql.statement}\n-- 参数行数：${sql.params.length}`
    } catch (e) {
      return `-- ${errMsg(e)}`
    }
  }, [exportSourceRows, selectedExportCols, exportDedup, columnAliases, exportEmptyFile, dbDialect, ingestTable, dbUniqueCol])

  return (
    <div className="fw2-subview fw2-export-schedule-view" aria-label="导出向导与定时调度">
      <div className="fw2-split">
        <section className="fw2-pane">
          <div className="fw2-pane-head">
            <strong>全格式导出配置（6 种本地格式）</strong>
          </div>
          <div className="fw2-pane-body">
            <div className="fw2-inline">
              {EXPORT_FORMAT_LIST.map(item => (
                <button
                  key={item.format}
                  type="button"
                  data-active={exportFormat === item.format}
                  onClick={() => onSetExportFormat(item.format)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <label className="fw2-check">
              <input
                type="checkbox"
                checked={exportDedup}
                onChange={e => onSetExportDedup(e.target.checked)}
              />
              <span>导出前去重相同行</span>
            </label>
            <div className="fw2-form-row">
              <span>选择导出字段（已选 {selectedExportCols.length}/{allExportCols.length}）</span>
              <div className="fw2-inline">
                {allExportCols.map(col => (
                  <label key={col} className="fw2-check">
                    <input
                      type="checkbox"
                      checked={!excludedCols.includes(col)}
                      onChange={e => onToggleExcludedCol(col, e.target.checked)}
                    />
                    <span>{col}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="fw2-form-row">
              <span>自定义导出列名（留空使用原字段名）</span>
              <div className="fw2-alias-grid">
                {selectedExportCols.map(col => (
                  <input
                    key={col}
                    aria-label={`导出列名 ${col}`}
                    placeholder={`${col} → 别名`}
                    value={columnAliases[col] ?? ''}
                    onChange={e => onSetColumnAlias(col, e.target.value)}
                  />
                ))}
              </div>
            </div>
            <div className="fw2-inline">
              <label className="fw2-inline">
                <span>文件名规则</span>
                <input
                  aria-label="导出文件名模板"
                  value={filenameTemplate}
                  onChange={e => onSetFilenameTemplate(e.target.value)}
                />
              </label>
              <select
                aria-label="重名文件处理策略"
                value={conflictPolicy}
                onChange={e => onSetConflictPolicy(e.target.value as 'rename' | 'overwrite' | 'append')}
              >
                <option value="rename">重名时自动重命名</option>
                <option value="overwrite">覆盖旧文件</option>
                <option value="append">在旧文件末尾追加</option>
              </select>
              <label className="fw2-check">
                <input
                  type="checkbox"
                  checked={exportEmptyFile}
                  onChange={e => onSetExportEmptyFile(e.target.checked)}
                />
                <span>0 条也导出空表头</span>
              </label>
            </div>
            <div className="fw2-breadcrumb">目标文件名预览：{resolvedFilename}</div>
            <div className="fw2-inline">
              <button type="button" className="fw2-primary" onClick={onExecuteNativeExport}>
                导出到本机文件 ({exportFormat})
              </button>
              <button type="button" onClick={onOpenStandardExportModal}>
                打开 5 格式标准导出窗口 (XLSX/CSV/JSON/HTML/XML)
              </button>
            </div>

            <hr />
            <strong>数据库入库向导（SQLite 实跑 + MySQL / PostgreSQL 适配器）</strong>
            <div className="fw2-inline">
              <select
                aria-label="数据库方言"
                value={dbDialect}
                onChange={e => onSetDbDialect(e.target.value as 'sqlite' | 'mysql' | 'postgres')}
              >
                <option value="sqlite">SQLite（内置本地库）</option>
                <option value="mysql">MySQL（参数化 SQL 适配器）</option>
                <option value="postgres">PostgreSQL（参数化 SQL 适配器）</option>
              </select>
              <label className="fw2-inline">
                <span>目标表名</span>
                <input
                  aria-label="SQLite 目标表名"
                  value={ingestTable}
                  onChange={e => onSetIngestTable(e.target.value)}
                />
              </label>
              <select
                aria-label="唯一标识列"
                value={dbUniqueCol}
                onChange={e => onSetDbUniqueCol(e.target.value)}
              >
                <option value="">不设唯一键（纯追加）</option>
                {selectedExportCols.map(c => (
                  <option key={c} value={c}>
                    按「{c}」幂等 Upsert
                  </option>
                ))}
              </select>
              <button type="button" className="fw2-primary" onClick={onExecuteSqliteIngest}>
                入库至 SQLite 数据仓
              </button>
            </div>
            <small>自动按去重键计算 SHA-256 幂等更新，支持新字段自动扩列并记录 _ingest_runs 审计台账。</small>
            <pre className="fw2-dsl-box">{dbSqlPreview}</pre>

            <hr />
            <strong>本机窗口级定时调度</strong>
            <div className="fw2-inline">
              <label className="fw2-inline">
                <span>每隔（分钟）</span>
                <input
                  type="number"
                  min={1}
                  max={10080}
                  value={scheduleMin}
                  onChange={e => onSetScheduleMin(Number(e.target.value))}
                />
              </label>
              <button type="button" data-active={scheduleArmed} onClick={onToggleScheduleArmed}>
                {scheduleArmed ? '停止定时' : '开启本机定时'}
              </button>
            </div>
            <small>仅在当前工作台窗口打开期间执行，关窗即停，重叠触发自动跳过不排队。</small>
          </div>
        </section>

        <section className="fw2-pane">
          <div className="fw2-pane-head">
            <strong>实时导出内容预览（{exportSourceRows.length} 行输入）</strong>
          </div>
          <div className="fw2-pane-body">
            <pre className="fw2-dsl-box">{exportPreviewText}</pre>
          </div>
        </section>
      </div>
    </div>
  )
}
