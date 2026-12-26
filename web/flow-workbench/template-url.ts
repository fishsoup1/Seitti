import type { M3TemplateItem, TemplateRecipe } from './m3-ecosystem'

export class TemplateParamError extends Error {}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function citySlug(raw: unknown): string {
  const city = String(raw ?? '').trim().toLowerCase()
  if (!/^[a-z][a-z0-9-]*$/.test(city)) {
    throw new TemplateParamError('城市参数请填写拼音或英文子域名，例如 beijing、wuhan。')
  }
  return city
}

export function defaultValuesFor(paramHints: M3TemplateItem['paramHints']): Record<string, string> {
  return Object.fromEntries(paramHints.map(p => [p.key, p.defaultValue]))
}

export function renderTemplateUrl(
  recipe: TemplateRecipe,
  values: Record<string, string>,
  page: number
): string {
  const nested = recipe.pagination?.mode === 'url' ? recipe.pagination : undefined
  const firstTemplate = nested?.firstPageUrlTemplate ?? recipe.firstPageUrlTemplate ?? recipe.urlTemplate
  const laterTemplate = nested?.pageUrlTemplate ?? recipe.pageUrlTemplate ?? recipe.urlTemplate
  const template = page === 1 ? firstTemplate : laterTemplate
  const rawStep = nested?.pageStep ?? recipe.pageStep
  const pageStep = rawStep && rawStep > 0 ? rawStep : 1
  const pageIndex = (page - 1) * pageStep
  let out = template
    .replace(/\{\{\s*keyword\s*\}\}/g, () => encodeURIComponent(String(values.keyword ?? '').trim()))
    .replace(/\{\{\s*city\s*\}\}/g, () => citySlug(values.city))
    .replace(/\{\{\s*pageIndex\s*\}\}/g, () => String(pageIndex))
    .replace(/\{\{\s*page\s*\}\}/g, () => String(pageIndex + 1))
    .replace(/\{\{\s*offset\s*\}\}/g, () => String(pageIndex))
  for (const [key, value] of Object.entries(values)) {
    if (['keyword', 'city', 'page', 'pageIndex', 'offset'].includes(key)) continue
    const raw = String(value)
    const rendered = key === 'url' || key === 'targetUrl' || /^https?:\/\//i.test(raw.trim())
      ? raw
      : encodeURIComponent(raw)
    out = out.replace(new RegExp(`\\{\\{\\s*${escapeRegExp(key)}\\s*\\}\\}`, 'g'), () => rendered)
  }
  return out
}
