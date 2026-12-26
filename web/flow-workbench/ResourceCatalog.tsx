import { memo, useMemo } from 'react'
import { ArrowUpRight, Bookmark, FileText, Play, Star } from 'lucide-react'
import { Icon } from '../Icon'
import { curatedResources, catalogCategories, filterCuratedResources } from './resource-catalog'
import type { CatalogCategory, CuratedResource } from './resource-catalog'
import { projectMarks } from './resource-marks'
import { OpenSilkGuideResult, isOpenSilkGuideQuery } from './OpenSilkGuideResult'

export type CatalogSort = 'default' | 'rating' | 'name'

export const catalogSortOptions: readonly { value: CatalogSort; label: string }[] = [
  { value: 'default', label: '综合排序' },
  { value: 'rating', label: '评分从高到低' },
  { value: 'name', label: '名称 A–Z' },
]

// Reference layout: only the unfiltered default catalog opens with this curated first nine.
const FEATURED_IDS = ['scrapy', 'playwright', 'requests', 'drissionpage', 'crawlee', 'httpx', 'scrapy-redis', 'selenium', 'aiohttp'] as const
const FEATURED_INDEX = new Map<string, number>(FEATURED_IDS.map((id, index) => [id, index]))
const CATEGORY_LABELS = new Map<string, string>(catalogCategories.map(item => [item.key, item.label]))
const PRIMARY_TAG_BY_ID: Readonly<Record<string, string>> = {
  scrapy: 'Python',
  playwright: 'Python',
  requests: 'HTTP',
  drissionpage: 'Chromium',
  crawlee: 'JavaScript',
  httpx: '异步',
  'scrapy-redis': '分布式',
  selenium: 'WebDriver',
  aiohttp: 'asyncio',
  httpie: 'HTTP/2',
}
// Display-only short copy for the featured nine cards; original summaries stay intact for title, accessibility, search and saving.
const FEATURED_SHORT_SUMMARY: Readonly<Record<string, string>> = {
  scrapy: '抓取列表与详情页，自动跟进分页。',
  playwright: '等待页面元素，观察浏览器网络请求。',
  requests: '发送 HTTP 请求，管理会话与 Cookie。',
  drissionpage: '定位元素，切换标签页并读取渲染页面。',
  crawlee: '用请求队列组织网址，解析并保存结果。',
  httpx: '发送同步/异步请求，配置连接池与超时。',
  'scrapy-redis': '用 Redis 共享请求队列与分布式续爬。',
  selenium: '用 WebDriver 定位元素并处理交互。',
  aiohttp: '用 asyncio 管理异步请求与连接池超时。',
}
const HOSTNAME_BY_ID = new Map(curatedResources.map(item => [item.id, new URL(item.url).hostname]))
const CURATED_INDEX = new Map(curatedResources.map((item, index) => [item.id, index]))
const curatedIndex = (item: CuratedResource) => CURATED_INDEX.get(item.id) ?? Number.MAX_SAFE_INTEGER

function withFeaturedLead(items: readonly CuratedResource[]): CuratedResource[] {
  const featured: CuratedResource[] = []
  const rest: CuratedResource[] = []
  for (const item of items) {
    if (FEATURED_INDEX.has(item.id)) featured.push(item)
    else rest.push(item)
  }
  featured.sort((a, b) => FEATURED_INDEX.get(a.id)! - FEATURED_INDEX.get(b.id)!)
  return [...featured, ...rest]
}

// Sorting always runs over the complete filtered set (never a single rendered page).
export function sortCuratedResources(items: readonly CuratedResource[], sort: CatalogSort): CuratedResource[] {
  if (sort === 'rating') {
    return [...items].sort((a, b) => b.rating - a.rating || curatedIndex(a) - curatedIndex(b))
  }
  if (sort === 'name') {
    return [...items].sort((a, b) =>
      a.title.localeCompare(b.title, 'zh-CN', { sensitivity: 'base', numeric: true }) ||
      curatedIndex(a) - curatedIndex(b))
  }
  return [...items]
}

function splitTags(tags: string): string[] {
  return tags.split('·').map(tag => tag.trim()).filter(Boolean)
}

const ResourceMark = memo(function ResourceMark({ item }: { item: CuratedResource }) {
  const mark = projectMarks[item.id]
  const title = mark.kind === 'official' ? '项目官方标志' : mark.kind === 'pair' ? '官方标志组合（仅用于识别）' : 'Seitti 原创识别图标（非官方标志）'
  return <span className="resource-mark" aria-hidden="true" data-kind={mark.kind} data-project-mark={item.id}
    data-panel={mark.kind === 'official' ? mark.panel : undefined}
    data-fit={mark.kind === 'official' ? mark.fit : undefined}
    title={title}>
    {mark.kind === 'official' && <>
      <img className={'resource-brand-mark' + (mark.dark ? ' resource-brand-light' : '')} src={mark.light} alt="" loading="lazy" decoding="async" />
      {mark.dark && <img className="resource-brand-mark resource-brand-dark" src={mark.dark} alt="" loading="lazy" decoding="async" />}
    </>}
    {mark.kind === 'pair' && mark.marks.map(src => <img key={src} className="resource-brand-mark" src={src} alt="" loading="lazy" decoding="async" />)}
    {mark.kind === 'original' && <svg className="resource-original-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round"><path d={mark.path} /></svg>}
  </span>
})

const ResourceRating = memo(function ResourceRating({ rating }: { rating: number }) {
  const label = `编辑评分 ${rating.toFixed(1)} / 5`
  return <span className="resource-rating" role="img" aria-label={label} title={label}>
    <Icon icon={Star} size={19} strokeWidth={1.6} fill="currentColor" />
    <span className="resource-rating-value" aria-hidden="true">{rating.toFixed(1)}</span>
  </span>
})

const ResourceCard = memo(function ResourceCard({ item, saved, busy, savingAny, onSave, onOpen }: {
  item: CuratedResource
  saved: boolean
  busy: boolean
  savingAny: boolean
  onSave: (entry: CuratedResource) => void
  onOpen: (url: string) => void
}) {
  const bookmarkLabel = saved ? '已收藏到我的资料' : busy ? '正在收藏' : '收藏到我的资料'
  const hostname = HOSTNAME_BY_ID.get(item.id) ?? new URL(item.url).hostname
  const tags = useMemo(() => splitTags(item.tags), [item.tags])
  const preferredTag = PRIMARY_TAG_BY_ID[item.id]
  const primaryTag = preferredTag && tags.includes(preferredTag) ? preferredTag : tags[0]
  const categoryLabel = CATEGORY_LABELS.get(item.category) ?? item.category
  const displaySummary = FEATURED_SHORT_SUMMARY[item.id] ?? item.summary
  return <article className="resource-card" data-saved={saved}>
    <div className="resource-card-head">
      <ResourceMark item={item} />
      <div className="resource-card-identity">
        <h3 title={item.title}>{item.title}</h3>
        <div className="resource-card-domain">
          <button type="button" className="resource-site-link" aria-label={'访问原站：' + item.title}
            title={item.url} onClick={() => onOpen(item.url)}>
            <span className="resource-domain" title={hostname}>{hostname}</span>
            <Icon icon={ArrowUpRight} size={18} strokeWidth={1.8} />
          </button>
        </div>
      </div>
      <button type="button" className="resource-bookmark" data-saved={saved}
        aria-label={bookmarkLabel + '：' + item.title} title={bookmarkLabel}
        aria-disabled={saved || savingAny} aria-busy={busy}
        onClick={() => { if (!saved && !savingAny) onSave(item) }}>
        <Icon icon={Bookmark} size={20} strokeWidth={1.7} />
      </button>
    </div>
    <p className="resource-card-summary" title={item.summary} aria-label={item.summary}>{displaySummary}</p>
    {item.editions?.length ? <div className="resource-editions" aria-label={item.title + '历届比赛'}>
      <span className="resource-editions-label">历届比赛</span>
      {item.editions.map(edition => <button key={edition.label} type="button" className="resource-edition"
        title={edition.url} onClick={() => onOpen(edition.url)}>{edition.label}</button>)}
    </div> : null}
    {item.guides?.length ? <div className="resource-guides" aria-label={item.title + '答案解析'}>
      <span className="resource-guides-label">答案解析</span>
      {item.guides.map(guide => <button key={guide.url} type="button" className="resource-guide"
        data-kind={guide.kind} title={guide.url} onClick={() => onOpen(guide.url)}>
        <Icon icon={guide.kind === 'video' ? Play : FileText} size={12} />
        {guide.label}
      </button>)}
    </div> : null}
    <div className="resource-card-footer">
      <div className="resource-card-tags" title={item.tags || undefined} aria-label={item.tags ? `真实标签：${item.tags}` : undefined}>
        <span className="resource-tag resource-tag-category">{categoryLabel}</span>
        {primaryTag && <span className="resource-tag">{primaryTag}</span>}
      </div>
      <ResourceRating rating={item.rating} />
    </div>
  </article>
})

export function ResourceCatalog({ category, query, saving, savedUrls, onSave, onOpen,
  sort = 'default', favoritesOnly = false }: {
  category: CatalogCategory | ''
  query: string
  saving: string | null
  savedUrls: ReadonlySet<string>
  onSave: (entry: CuratedResource) => void
  onOpen: (url: string) => void
  sort?: CatalogSort
  favoritesOnly?: boolean
}) {
  const showGuide = !favoritesOnly && category === '' && isOpenSilkGuideQuery(query)
  const items = useMemo(() => {
    if (showGuide) return []
    const filtered = filterCuratedResources(category, query)
    const scoped = favoritesOnly ? filtered.filter(item => savedUrls.has(item.url)) : filtered
    const useFeaturedLead = !favoritesOnly && sort === 'default' && category === '' && !query.trim()
    return sortCuratedResources(useFeaturedLead ? withFeaturedLead(scoped) : scoped, sort)
  }, [category, query, favoritesOnly, savedUrls, sort, showGuide])
  if (showGuide) return <OpenSilkGuideResult key={query.trim()} />
  if (!items.length) {
    const totalSaved = favoritesOnly ? curatedResources.filter(item => savedUrls.has(item.url)).length : 0
    const empty = favoritesOnly
      ? (totalSaved === 0 && !category && !query.trim() ? '还没有收藏的推荐资料' : '没有匹配的收藏资料')
      : '没有匹配的推荐资料'
    return <p className="resource-empty">{empty}</p>
  }
  const savingAny = saving !== null
  return <div className="resource-catalog" aria-label={favoritesOnly ? '我的收藏' : '推荐资料'}>
    <div className="resource-card-grid">
      {items.map(item => (
        <ResourceCard
          key={item.id}
          item={item}
          saved={savedUrls.has(item.url)}
          busy={saving === item.id}
          savingAny={savingAny}
          onSave={onSave}
          onOpen={onOpen}
        />
      ))}
    </div>
    <p className="resource-catalog-credit">项目标志仅用于识别原站；scrapy-playwright 使用 Scrapy 与 Playwright 官方标志组合识别；其余为对应项目的 Seitti 原创识别图标，并非官方标志。所列项目与 Seitti 无隶属或背书关系。MDN 与 Firefox 标志归 Mozilla 所有。</p>
  </div>
}