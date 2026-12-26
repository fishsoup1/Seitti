import {decode} from 'he'
import {ordinaryTyped,compareOrdinaryTyped} from './ordinary-typed-values'
import type {
  CleanerOp,
  CleanerType,
  ExtractType,
  TriggerAction,
  TriggerCondition,
  TriggerRule,
} from './dsl-types'

export const EXTRACT_TYPE_LABELS: ReadonlyArray<{ type: ExtractType; label: string }> = [
  { type: 'ExtractText', label: '元素文本' },
  { type: 'ExtractHref', label: '链接地址 (href)' },
  { type: 'ExtractSrc', label: '图片/媒体源 (src)' },
  { type: 'ExtractValue', label: '输入框值 (value)' },
  { type: 'ExtractTextAreaValue', label: '文本框值 (textarea)' },
  { type: 'ExtractHtml', label: '内部 HTML' },
  { type: 'ExtractOuterHtml', label: '完整 HTML (outerHTML)' },
  { type: 'ExtractMultiLineMerge', label: '多元素文本合并' },
  { type: 'ExtractMediaLinks', label: '媒体/附件链接集合' },
  { type: 'ExtractDownloadFile', label: '下载文件目标链接' },
  { type: 'ExtractImageLink', label: '图片链接' },
  { type: 'ExtractVideoLink', label: '视频链接' },
  { type: 'ExtractAudioLink', label: '音频链接' },
  { type: 'ExtractDocumentLink', label: '文档链接' },
  { type: 'ExtractReviewCount', label: '评分/评论人数' },
  { type: 'ExtractCustomizeField', label: '自定义属性' },
  { type: 'ExtractPageURL', label: '当前页面网址' },
  { type: 'ExtractPageTitle', label: '当前页面标题' },
  { type: 'ExtractPageDescription', label: '页面描述 (meta description)' },
  { type: 'ExtractPageKeywords', label: '页面关键词 (meta keywords)' },
  { type: 'ExtractPageSource', label: '页面源码 (HTML)' },
  { type: 'ExtractCleanMarkdown', label: '净室 Markdown' },
  { type: 'ExtractFitMarkdown', label: 'Fit Markdown（去噪）' },
  { type: 'GenerateFixedValue', label: '固定值字段' },
  { type: 'GenerateCurrentDateTime', label: '当前采集时间' },
]

export const CLEANER_LABELS: ReadonlyArray<{ type: CleanerType; label: string }> = [
  { type: 'Trim', label: '去除空格' },
  { type: 'Replace', label: '固定替换' },
  { type: 'RegReplace', label: '正则替换' },
  { type: 'RegMatch', label: '正则匹配' },
  { type: 'AddPrefix', label: '添加前缀' },
  { type: 'AddSuffix', label: '添加后缀' },
  { type: 'FormatDateTime', label: '时间格式化' },
  { type: 'FormatTimestamp', label: '时间戳转换' },
  { type: 'FormatTimeZone', label: '时区时间转换' },
  { type: 'HtmlDecode', label: 'HTML解码' },
]

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatDateWithOffset(msUtc: number, fmt: string, offsetMinutes: number): string {
  const shifted = new Date(msUtc + offsetMinutes * 60000)
  const yyyy = String(shifted.getUTCFullYear()).padStart(4, '0')
  const mm = pad2(shifted.getUTCMonth() + 1)
  const dd = pad2(shifted.getUTCDate())
  const hh = pad2(shifted.getUTCHours())
  const mi = pad2(shifted.getUTCMinutes())
  const ss = pad2(shifted.getUTCSeconds())
  return fmt
    .replaceAll('YYYY', yyyy)
    .replaceAll('MM', mm)
    .replaceAll('DD', dd)
    .replaceAll('HH', hh)
    .replaceAll('mm', mi)
    .replaceAll('ss', ss)
}

function parseFlexibleDateMs(raw: string): number {
  const s = raw.trim()
  if (!s) return NaN
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?$/.test(s)
    ? s.replace(/\s+/, 'T') + 'Z'
    : /^\d{4}-\d{2}-\d{2}$/.test(s)
      ? s + 'T00:00:00Z'
      : s
  return Date.parse(normalized)
}

export function applyCleaner(raw: string, op: CleanerOp): string {
  const val = String(raw ?? '')
  switch (op.type) {
    case 'Trim':
      return val.replace(/\u00a0/g, ' ').trim()
    case 'Replace': {
      const find = op.find ?? ''
      return find ? val.split(find).join(op.replace ?? '') : val
    }
    case 'RegReplace': {
      const pat = op.pattern ?? ''
      if (!pat || val.length > 65536) return val
      try {
        const re = new RegExp(pat, op.ignoreCase ? 'gi' : 'g')
        return val.replace(re, op.replace ?? '')
      } catch {
        return val
      }
    }
    case 'RegMatch': {
      const pat = op.pattern ?? ''
      if (!pat || val.length > 65536) return ''
      try {
        if (op.matchAll) {
          const re = new RegExp(pat, op.ignoreCase ? 'gi' : 'g')
          const hits = [...val.matchAll(re)].map(m => m[1] ?? m[0])
          return hits.join(op.joinWith ?? ',')
        }
        const re = new RegExp(pat, op.ignoreCase ? 'i' : '')
        const m = val.match(re)
        if (!m) return ''
        return m[1] ?? m[0] ?? ''
      } catch {
        return ''
      }
    }
    case 'AddPrefix':
      return (op.prefix ?? '') + val
    case 'AddSuffix':
      return val + (op.suffix ?? '')
    case 'FormatDateTime': {
      const ms = parseFlexibleDateMs(val)
      if (!Number.isFinite(ms)) return val
      return formatDateWithOffset(ms, op.format || 'YYYY-MM-DD HH:mm:ss', op.offsetMinutes ?? 0)
    }
    case 'FormatTimestamp': {
      const trimmed = val.trim()
      if (!/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return val
      const num = Number(trimmed)
      if (!Number.isFinite(num)) return val
      const unit = op.unit ?? 'auto'
      const ms = unit === 's' ? num * 1000 : unit === 'ms' ? num : Math.abs(num) >= 1e11 ? num : num * 1000
      if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return val
      return formatDateWithOffset(ms, op.format || 'YYYY-MM-DD HH:mm:ss', op.offsetMinutes ?? 0)
    }
    case 'FormatTimeZone': {
      const trimmed = val.trim()
      let ms = NaN
      if (/^[+-]?\d{10,13}$/.test(trimmed)) {
        const num = Number(trimmed)
        ms = Math.abs(num) >= 1e11 ? num : num * 1000
      } else {
        ms = parseFlexibleDateMs(trimmed)
      }
      if (!Number.isFinite(ms)) return val
      return formatDateWithOffset(ms, op.format || 'YYYY-MM-DD HH:mm:ss', op.offsetMinutes ?? 480)
    }
    case 'HtmlDecode':
      return decode(val)
  }
}

export function applyCleaners(raw: string, cleaners: readonly CleanerOp[]): string {
  let out = String(raw ?? '')
  for (const op of cleaners) {
    out = applyCleaner(out, op)
  }
  return out
}

const ACTION_SEVERITY: Record<TriggerAction, number> = {
  EndWorkflow: 3,
  BreakLoop: 2,
  NotSave: 1,
  UploadExtractedData: 0,
}

function evalSingleCondition(
  cond: TriggerCondition,
  row: Record<string, string>,
  refNow: Date, strictOrdinary=false
): boolean {
  let val = String(row[cond.field] ?? '').replace(/\u00a0/g, ' ')
  if (cond.cleaners?.length) {
    val = applyCleaners(val, cond.cleaners)
  }
  const target = cond.value ?? ''
  if(strictOrdinary&&ordinaryTyped(cond.op)){
    const relative=cond.op.startsWith('Date')&&(cond.dateTimeType==='CurrentTime'||cond.dateTimeType==='ZeroPoint')
    const t=relative?(cond.dateTimeType==='ZeroPoint'?refNow.toISOString().slice(0,10):refNow.toISOString()):target
    return compareOrdinaryTyped(cond.op,val,t)===true
  }
  switch (cond.op) {
    case 'StringEqual':
      return val === target
    case 'StringNotEqual':
      return val !== target
    case 'StringContains':
      return val.includes(target)
    case 'StringNotContains':
      return !val.includes(target)
    case 'StringEmpty':
      return val.trim() === ''
    case 'StringNotEmpty':
      return val.trim() !== ''
    case 'IntGreaterThan':
    case 'IntLessThan':
    case 'IntGreaterThanOrEqual':
    case 'IntLessThanOrEqual': {
      const cleaned = val.replace(/[^0-9.-]/g, '')
      if (!cleaned) return false
      const a = Number(cleaned)
      const b = Number(target)
      if (!Number.isFinite(a) || !Number.isFinite(b)) return false
      if (cond.op === 'IntGreaterThan') return a > b
      if (cond.op === 'IntLessThan') return a < b
      if (cond.op === 'IntGreaterThanOrEqual') return a >= b
      return a <= b
    }
    case 'DateGreaterThan':
    case 'DateLessThan':
    case 'DateGreaterThanOrEqual':
    case 'DateLessThanOrEqual': {
      const a = parseFlexibleDateMs(val)
      let b = NaN
      if (cond.dateTimeType === 'CurrentTime') b = refNow.getTime()
      else if (cond.dateTimeType === 'ZeroPoint') {
        const z = new Date(refNow)
        z.setUTCHours(0, 0, 0, 0)
        b = z.getTime()
      } else {
        b = parseFlexibleDateMs(target)
      }
      if (!Number.isFinite(a) || !Number.isFinite(b)) return false
      if (cond.op === 'DateGreaterThan') return a > b
      if (cond.op === 'DateLessThan') return a < b
      if (cond.op === 'DateGreaterThanOrEqual') return a >= b
      return a <= b
    }
  }
}

export function evaluateTriggers(
  rules: readonly TriggerRule[],
  row: Record<string, string>,
  refNow = new Date(), strictOrdinary=false
): { action: TriggerAction; loopLevel: number; triggerName: string } {
  const active = rules
    .filter(r => r.enabled)
    .slice()
    .sort((a, b) => b.priority - a.priority || ACTION_SEVERITY[b.action] - ACTION_SEVERITY[a.action])

  for (const rule of active) {
    const matched = rule.groups.some(
      g => g.conditions.length > 0 && g.conditions.every(c => evalSingleCondition(c, row, refNow,strictOrdinary))
    )
    if (matched) {
      return { action: rule.action, loopLevel: rule.loopLevel, triggerName: rule.name }
    }
  }
  return { action: 'UploadExtractedData', loopLevel: 0, triggerName: '' }
}
