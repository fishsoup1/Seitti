import { checkSafeUrl } from './dsl'

export type BatchParamKind = 'number' | 'letter' | 'date' | 'list'
export type BatchDateFormat = 'YYYY-MM-DD' | 'YYYY/MM/DD' | 'YYYYMMDD'

export type BatchParamSpec = {
  id: string
  name: string
  kind: BatchParamKind
  // number
  startNum: number
  direction: 'inc' | 'dec'
  stepNum: number
  repeatCount: number
  zeroPad: boolean
  // letter
  startChar: string
  endChar: string
  letterCase: 'lower' | 'upper'
  // date
  startDate: string
  endDate: string
  stepDays: number
  dateFormat: BatchDateFormat
  // list
  listText: string
}

export function createDefaultBatchParam(index: number): BatchParamSpec {
  return {
    id: `param_${index}_${Math.random().toString(36).slice(2, 6)}`,
    name: `参数${index}`,
    kind: 'number',
    startNum: 1,
    direction: 'inc',
    stepNum: 1,
    repeatCount: 5,
    zeroPad: false,
    startChar: 'a',
    endChar: 'e',
    letterCase: 'lower',
    startDate: '2026-12-01',
    endDate: '2026-12-05',
    stepDays: 1,
    dateFormat: 'YYYY-MM-DD',
    listText: 'tech\ndesign\nbooks',
  }
}

export function computeNumberEndValue(spec: Pick<BatchParamSpec, 'startNum' | 'direction' | 'stepNum' | 'repeatCount'>): number {
  const step = Math.max(1, Math.trunc(spec.stepNum) || 1)
  const count = Math.max(1, Math.trunc(spec.repeatCount) || 1)
  const delta = (count - 1) * step
  return spec.direction === 'dec' ? spec.startNum - delta : spec.startNum + delta
}

export function computeNumberRepeatCount(startNum: number, direction: 'inc' | 'dec', stepNum: number, endNum: number): number {
  const step = Math.max(1, Math.trunc(stepNum) || 1)
  const diff = direction === 'dec' ? startNum - endNum : endNum - startNum
  if (diff < 0) return 1
  return Math.min(10000, Math.floor(diff / step) + 1)
}

function formatDateByPattern(d: Date, fmt: BatchDateFormat): string {
  const y = String(d.getUTCFullYear())
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  if (fmt === 'YYYY/MM/DD') return `${y}/${m}/${day}`
  if (fmt === 'YYYYMMDD') return `${y}${m}${day}`
  return `${y}-${m}-${day}`
}

export function expandBatchParam(spec: BatchParamSpec, maxValues = 10000): string[] {
  if (spec.kind === 'number') {
    const step = Math.max(1, Math.trunc(spec.stepNum) || 1)
    const count = Math.max(1, Math.trunc(spec.repeatCount) || 1)
    if (count > maxValues) throw new Error(`参数「${spec.name}」生成数量超过上限 ${maxValues}。`)
    const endVal = computeNumberEndValue({ ...spec, stepNum: step, repeatCount: count })
    const padLen = spec.zeroPad
      ? Math.max(String(Math.abs(spec.startNum)).length, String(Math.abs(endVal)).length, 2)
      : 0
    const out: string[] = []
    for (let i = 0; i < count; i++) {
      const val = spec.direction === 'dec' ? spec.startNum - i * step : spec.startNum + i * step
      if (padLen > 0) {
        const sign = val < 0 ? '-' : ''
        out.push(sign + String(Math.abs(val)).padStart(padLen, '0'))
      } else {
        out.push(String(val))
      }
    }
    return out
  }

  if (spec.kind === 'letter') {
    const sRaw = (spec.startChar || 'a').trim().slice(0, 1)
    const eRaw = (spec.endChar || 'e').trim().slice(0, 1)
    const sCode = sRaw.toLowerCase().charCodeAt(0)
    const eCode = eRaw.toLowerCase().charCodeAt(0)
    if (sCode < 97 || sCode > 122 || eCode < 97 || eCode > 122) {
      throw new Error(`参数「${spec.name}」字母范围必须在 A–Z 或 a–z 之间。`)
    }
    const dir = eCode >= sCode ? 1 : -1
    const out: string[] = []
    for (let c = sCode; dir > 0 ? c <= eCode : c >= eCode; c += dir) {
      const ch = String.fromCharCode(c)
      out.push(spec.letterCase === 'upper' ? ch.toUpperCase() : ch)
    }
    return out
  }

  if (spec.kind === 'date') {
    const startMs = Date.parse(`${spec.startDate}T00:00:00Z`)
    const endMs = Date.parse(`${spec.endDate}T00:00:00Z`)
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
      throw new Error(`参数「${spec.name}」起止日期格式无效。`)
    }
    const stepDays = Math.max(1, Math.trunc(spec.stepDays) || 1)
    const dir = endMs >= startMs ? 1 : -1
    const stepMs = stepDays * 86400_000 * dir
    const out: string[] = []
    for (let cur = startMs; dir > 0 ? cur <= endMs : cur >= endMs; cur += stepMs) {
      out.push(formatDateByPattern(new Date(cur), spec.dateFormat))
      if (out.length > maxValues) throw new Error(`参数「${spec.name}」生成数量超过上限 ${maxValues}。`)
    }
    return out
  }

  // list
  const items = spec.listText
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean)
  if (items.length === 0) throw new Error(`参数「${spec.name}」自定义列表至少需要 1 项。`)
  if (items.length > maxValues) throw new Error(`参数「${spec.name}」自定义列表超过上限 ${maxValues}。`)
  return items
}

export const PARAM_KIND_LABEL: Record<BatchParamKind, string> = {
  number: '数字变更',
  letter: '字母变更',
  date: '时间变更',
  list: '自定义列表',
}

export function describeBatchParam(spec: BatchParamSpec): string {
  if (spec.kind === 'number') {
    const endVal = computeNumberEndValue(spec)
    const dirLabel = spec.direction === 'dec' ? '递减' : '递增'
    return `${spec.startNum} → ${endVal}（${dirLabel} ${spec.stepNum}${spec.zeroPad ? ' · 补零' : ''}）`
  }
  if (spec.kind === 'letter') {
    const s = spec.letterCase === 'upper' ? spec.startChar.toUpperCase() : spec.startChar.toLowerCase()
    const e = spec.letterCase === 'upper' ? spec.endChar.toUpperCase() : spec.endChar.toLowerCase()
    return `${s} → ${e}`
  }
  if (spec.kind === 'date') {
    return `${spec.startDate} → ${spec.endDate}（${spec.dateFormat}）`
  }
  const count = spec.listText.split(/\r?\n/).map(s => s.trim()).filter(Boolean).length
  return `共 ${count} 项自定义值`
}

export function generateParameterizedUrls(
  template: string,
  params: readonly BatchParamSpec[],
  maxUrls = 10000
): string[] {
  const tpl = template.trim()
  if (!tpl) throw new Error('请输入网址格式。')

  const tokens=/\[\[([^\[\]\r\n]*)\]\]/g
  for(const hit of tpl.matchAll(tokens))if(!params.some(p=>p.name===hit[1]))throw Error('网址含未定义的参数：'+(hit[1]||'（空）'))
  if(/\[\[|\]\]/.test(tpl.replace(tokens,'')))throw Error('网址中的参数括号不完整。')
  const activeParams = params.filter(p => tpl.includes(`[[${p.name}]]`))
  if (activeParams.length === 0) {
    return [checkSafeUrl(tpl).href]
  }

  const expanded = activeParams.map(p => ({
    token: `[[${p.name}]]`,
    values: expandBatchParam(p, maxUrls),
  }))

  let totalEst = 1
  for (const item of expanded) {
    totalEst *= item.values.length
    if (totalEst > maxUrls) {
      throw new Error(`参数组合预计生成 ${totalEst.toLocaleString()} 条网址，超过单次上限 ${maxUrls.toLocaleString()} 条。`)
    }
  }

  let acc: string[] = [tpl]
  for (const item of expanded) {
    const next: string[] = []
    for (const base of acc) {
      for (const val of item.values) {
        next.push(base.split(item.token).join(val))
      }
    }
    acc = next
  }

  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of acc) {
    const href = checkSafeUrl(raw).href
    if (!seen.has(href)) {
      seen.add(href)
      out.push(href)
    }
  }
  return out
}
