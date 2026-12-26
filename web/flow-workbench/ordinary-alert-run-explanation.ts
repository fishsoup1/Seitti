export type OrdinaryAlertKind = 'run_failed' | 'run_blocked' | 'run_empty'
export type OrdinaryAlertRunInput = { job: string; kind: OrdinaryAlertKind; units: number }
export type OrdinaryAlertFetchUnit = 'page' | 'batch' | 'detail'
export type OrdinaryAlertAutoExport = 'saved' | 'pending' | 'skipped' | 'failed' | 'unconfirmed'
export type OrdinaryAlertRunExplanation = {
  state: 'failed' | 'blocked' | 'completed'
  reasonCode: string | null
  next: number
  pageTotal: number
  fetchUnit: OrdinaryAlertFetchUnit
  rows: number
  autoExport: OrdinaryAlertAutoExport
}

export const ALERT_RUN_MISMATCH_TEXT = '不足以核对这条预警的当前运行记录，原因未知。'
export const ALERT_RUN_SNAPSHOT_TEXT = '以上为点击时读取的当前本机记录快照，不是预警发生时保存的历史原因。'
export const ALERT_RUN_UNKNOWN_REASON_TEXT = '原因未能确认'

const EXPECTED_STATE: Record<OrdinaryAlertKind, OrdinaryAlertRunExplanation['state']> = {
  run_failed: 'failed',
  run_blocked: 'blocked',
  run_empty: 'completed',
}

// Exact reason set that ordinary_task_core.finish maps to state='blocked'.
const BLOCKED_REASONS: ReadonlySet<string> = new Set([
  'authentication', 'permission', 'rate-limit', 'redirect', 'ordinary-state-unconfirmed',
  'publisher-grant-mismatch', 'disallowed-by-publisher', 'interactive-page', 'unapproved-next',
  'json-schema-not-granted', 'page-fields-not-granted', 'next-link-not-granted',
  'approved-pager-path-changed', 'detail-source-changed', 'detail-link-not-granted',
  'view-detail-not-granted', 'detail-not-static', 'frame-not-granted', 'frame-not-static',
  'frame-source-changed', 'view-not-static', 'view-not-granted', 'frame-result-unconfirmed',
  'link-not-granted', 'link-value-unconfirmed', 'meta-value-unconfirmed',
])
const CONTROL_REASONS: ReadonlySet<string> = new Set(['requested-stop', 'requested-pause'])
// Exact production ordinary_local_export.FORMATS keys.
const EXPORT_FORMATS: ReadonlySet<string> = new Set(['Csv', 'Json', 'Jsonl', 'Xlsx', 'Sqlite', 'Xml', 'Html', 'Markdown'])
const EXPORT_DIGEST = /^[0-9a-f]{64}$/
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/

const REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'request-timeout': '请求超时',
  'ordinary-transport-failed': '本机采集传输失败',
  'ordinary-adapter-failed': '本机采集执行异常',
  'ordinary-http-failed': '页面读取失败',
  'scrapy-start-failed': '采集引擎启动失败',
  'scrapy-did-not-finish': '采集引擎未正常结束',
  'ordinary-worker-launch-failed': '无法启动本机执行器',
  'ordinary-process-scope-unavailable': '无法建立独立进程范围',
  'ordinary-project-runtime-unavailable': '本机采集运行环境不可用',
  'field-missing-or-ambiguous': '字段缺失或歧义',
  'field-cleaner-output-limit': '清洗后字段超过长度上限',
  'field-value-too-long': '字段内容超过长度上限',
  'permission': '权限受限',
  'authentication': '认证失败',
  'rate-limit': '触发限流',
  'redirect': '重定向拦截',
  'publisher-grant-mismatch': '发布授权不匹配',
  'disallowed-by-publisher': '发布者禁止抓取',
  'unapproved-next': '未批准的下一页',
  'next-link-not-granted': '下一页链接未授权',
  'page-fields-not-granted': '字段未授权',
  'json-schema-not-granted': 'JSON 结构未授权',
  'json-missing-key': 'JSON 缺少配置的键',
  'json-array-or-size': 'JSON 数组或长度不符合预期',
  'invalid-public-json': '响应不是有效 JSON',
  'unexpected-http-status': '异常 HTTP 状态码',
  'ordinary-state-unconfirmed': '页面状态未确认',
  'interactive-page': '交互页面',
  'publisher-data-limit': '发布方数据超限',
  'publisher-data-not-confirmed': '发布方数据未确认',
  'publisher-rules-unavailable': '无法确认发布方读取规则',
  'publisher-no-retry': '发布方未要求允许的重试',
  'publisher-retry-consumed': '本页允许的重读已用完',
  'invalid-publisher-grant': '发布方授权无效',
  'detail-source-changed': '已审阅详情来源或字段变化',
  'detail-link-not-granted': '详情关系许可已撤销',
  'view-detail-not-granted': '详情声明已不成立',
  'detail-not-static': '详情页不是受支持的静态页',
  'detail-result-unconfirmed': '详情字段回执未通过',
  'approved-pager-path-changed': '已审阅固定路径或发布方声明已变化',
  'frame-not-granted': '未获子文档读取许可',
  'frame-not-static': '父级文档不是受支持的静态页',
  'frame-source-changed': '父级文档或子文档关系已变化',
  'view-not-static': '子文档不是受支持的静态列表',
  'view-not-granted': '子文档未获读取许可',
  'frame-result-unconfirmed': '子文档结果回执未通过',
  'link-not-granted': '链接关系未获许可',
  'link-value-unconfirmed': '链接值回执未通过',
  'meta-value-unconfirmed': '元数据回执未通过',
  'view-ambiguous-table': '列表跨表或含合并单元格',
  'view-field-not-single': '字段缺失、嵌套或命中多处',
  'view-ambiguous-row': '列表存在嵌套命中',
  'no-rows-or-row-limit': '列表为空或匹配超过单页上限',
  'task-data-limit': '已达任务结果容量上限',
  'viewport-timeout': '逐屏读取超时',
  'viewport-container-missing-or-ambiguous': '局部滚动区域不存在或不唯一',
  'viewport-rows-outside-container': '选取的列表包含容器外条目',
  'viewport-outer-changed': '外层页面位置发生变化',
  'out-of-order-page': '页面提交顺序异常',
  'append-time-limit': '追加总时间达到上限',
  'append-row-conflict': '同一公开行编号返回了不同内容',
  'append-row-id-required': '追加列表行缺少稳定编号',
  'append-target-mismatch': '追加目标与原页面不一致',
})

const STATE_LABELS: Readonly<Record<OrdinaryAlertRunExplanation['state'], string>> = Object.freeze({
  failed: '任务执行失败',
  blocked: '发布方要求停止',
  completed: '完成但零条结果',
})

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const hasOwn = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key)

function readAutoExport(value: unknown, state: OrdinaryAlertRunExplanation['state'], rows: number): OrdinaryAlertAutoExport {
  if (value === null || value === undefined) return 'unconfirmed'
  if (state !== 'completed' || !object(value)) return 'unconfirmed'
  const code = value.state
  if (code !== 'saved' && code !== 'pending' && code !== 'skipped' && code !== 'failed') return 'unconfirmed'
  if (typeof value.format !== 'string' || !EXPORT_FORMATS.has(value.format)) return 'unconfirmed'
  const reportedRows = value.rows
  if (code === 'pending') return reportedRows === undefined || (count(reportedRows) && reportedRows === rows) ? 'pending' : 'unconfirmed'
  if (!count(reportedRows) || reportedRows !== rows) return 'unconfirmed'
  if (code === 'skipped') return rows === 0 ? 'skipped' : 'unconfirmed'
  if (code === 'failed') {
    const error = value.error
    return typeof error === 'string' && error.length > 0 && !CONTROL_CHAR.test(error) ? 'failed' : 'unconfirmed'
  }
  const path = value.path
  const bytes = value.bytes
  const digest = value.digest
  if (typeof path !== 'string' || path.length === 0 || path.trim().length === 0 || CONTROL_CHAR.test(path)) return 'unconfirmed'
  if (!count(bytes)) return 'unconfirmed'
  if (typeof digest !== 'string' || !EXPORT_DIGEST.test(digest)) return 'unconfirmed'
  return 'saved'
}

export function readOrdinaryAlertRunExplanation(raw: unknown, alert: OrdinaryAlertRunInput): OrdinaryAlertRunExplanation | null {
  if (!object(alert) || !/^[0-9a-f]{32}$/.test(alert.job) || !hasOwn(EXPECTED_STATE, alert.kind) || !count(alert.units)) return null
  if (alert.kind === 'run_empty' && alert.units !== 0) return null
  if (!object(raw)) return null
  if (raw.id !== alert.job) return null
  const state = EXPECTED_STATE[alert.kind]
  if (raw.state !== state) return null
  if (!count(raw.rows) || raw.rows !== alert.units) return null
  if (!count(raw.next) || !count(raw.pageTotal) || raw.next > raw.pageTotal) return null
  let fetchUnit: OrdinaryAlertFetchUnit
  if (raw.fetchUnit === undefined) fetchUnit = 'page'
  else if (raw.fetchUnit === 'batch' || raw.fetchUnit === 'detail') fetchUnit = raw.fetchUnit
  else return null
  if (typeof raw.reason !== 'string') return null
  const reason = raw.reason
  let reasonCode: string | null
  if (alert.kind === 'run_empty') {
    if (reason !== 'done') return null
    reasonCode = null
  } else if (reason === 'done' || CONTROL_REASONS.has(reason)) {
    return null
  } else if (BLOCKED_REASONS.has(reason)) {
    if (state !== 'blocked') return null
    reasonCode = reason
  } else if (hasOwn(REASON_LABELS, reason)) {
    if (state !== 'failed') return null
    reasonCode = reason
  } else {
    reasonCode = null
  }
  return {
    state,
    reasonCode,
    next: raw.next,
    pageTotal: raw.pageTotal,
    fetchUnit,
    rows: raw.rows,
    autoExport: readAutoExport(raw.autoExport, state, raw.rows),
  }
}

export function ordinaryAlertRunStateText(value: OrdinaryAlertRunExplanation): string {
  return STATE_LABELS[value.state]
}

export function ordinaryAlertRunReasonText(value: OrdinaryAlertRunExplanation): string {
  return value.reasonCode && hasOwn(REASON_LABELS, value.reasonCode) ? REASON_LABELS[value.reasonCode]! : ALERT_RUN_UNKNOWN_REASON_TEXT
}

export function ordinaryAlertRunUnit(value: OrdinaryAlertRunExplanation): string {
  return value.fetchUnit === 'detail' ? '详情' : value.fetchUnit === 'batch' ? '批' : '页'
}

export function ordinaryAlertRunSubmittedText(value: OrdinaryAlertRunExplanation): string {
  return `已提交 ${value.next} 个${ordinaryAlertRunUnit(value)}（本次计划/当前记录上限 ${value.pageTotal}，不代表目标覆盖或当前失败项）`
}

export function ordinaryAlertRunAutoExportText(value: OrdinaryAlertRunExplanation): string {
  switch (value.autoExport) {
    case 'saved':
      return `本机自动导出记录为已保存（${value.rows} 行，仅为本机记录，不验证文件当前存在或外部送达）`
    case 'pending':
      return '本机自动导出：待确认，尚未确认结果文件已保存'
    case 'skipped':
      return '本机自动导出：按设置未导出（未写入结果文件）'
    case 'failed':
      return '本机自动导出：导出失败（已入库数据不受影响，不代表外部交付）'
    default:
      return '未确认本机自动导出'
  }
}