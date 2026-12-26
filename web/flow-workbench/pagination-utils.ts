const COUNT_FORMATTER = new Intl.NumberFormat('en-US')

export function formatCount(n: number): string {
  return COUNT_FORMATTER.format(Math.max(0, Math.round(Number.isFinite(n) ? n : 0)))
}

export function pageWindow(current: number, total: number): number[] {
  if (total <= 5) return Array.from({ length: total }, (_, i) => i + 1)
  let start = Math.max(1, current - 2)
  const end = Math.min(total, start + 4)
  start = Math.max(1, end - 4)
  return Array.from({ length: end - start + 1 }, (_, i) => start + i)
}
