import { useEffect, useState } from 'react'
import { getDeviceSettings, subscribeDeviceSettings } from './settings/device-settings'
import type { TimestampFormat } from './settings/device-settings'

function pad2(n: number): string {
  return String(Math.floor(Math.abs(n))).padStart(2, '0')
}

function toDate(input: number | string | Date): Date | null {
  const d = input instanceof Date ? input : new Date(input)
  return Number.isNaN(d.getTime()) ? null : d
}

function formatClock(d: Date, format: TimestampFormat, seconds: boolean, fractional: boolean): string {
  const secPart = seconds ? `:${pad2(d.getSeconds())}` : ''
  const fracPart = fractional ? `.${String(d.getMilliseconds()).padStart(3, '0')}` : ''
  if (format === '24-hour') {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}${secPart}${fracPart}`
  }
  if (format === '12-hour') {
    const hours = d.getHours() % 12 || 12
    const suffix = d.getHours() < 12 ? 'AM' : 'PM'
    return `${pad2(hours)}:${pad2(d.getMinutes())}${secPart}${fracPart} ${suffix}`
  }
  const opts: Intl.DateTimeFormatOptions = {
    hour: '2-digit',
    minute: '2-digit',
    ...(seconds ? { second: '2-digit' as const } : {}),
    ...(fractional ? { fractionalSecondDigits: 3 as const } : {}),
  }
  return d.toLocaleTimeString([], opts)
}

/** Formats the wall-clock part of a log timestamp using the live device preference. */
export function formatAppClock(
  input: number | string | Date,
  options: { seconds?: boolean; fractional?: boolean; format?: TimestampFormat } = {}
): string {
  const d = toDate(input)
  if (!d) return typeof input === 'string' ? input : '—'
  const format = options.format ?? getDeviceSettings().timestampFormat
  return formatClock(d, format, options.seconds ?? true, options.fractional ?? false)
}

/** Formats date + time for task rows and run records using the live device preference. */
export function formatAppDateTime(input: number | string | Date, overrideFormat?: TimestampFormat): string {
  const d = toDate(input)
  if (!d) return typeof input === 'string' ? input : '—'
  const format = overrideFormat ?? getDeviceSettings().timestampFormat
  if (format === 'locale') return d.toLocaleString()
  const datePart = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  const clock = formatClock(d, format, false, false)
  return `${datePart} ${clock}`
}

/** Re-renders a view when the user switches 时间戳格式 in Settings. */
export function useTimestampFormat(): TimestampFormat {
  const [format, setFormat] = useState<TimestampFormat>(() => getDeviceSettings().timestampFormat)
  useEffect(() => subscribeDeviceSettings(next => setFormat(next.timestampFormat)), [])
  return format
}