import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Plus, Search } from 'lucide-react'
import { Icon } from '../Icon'
import { ResourceReader } from './ResourceReader'
import { ResourceCatalog, catalogSortOptions } from './ResourceCatalog'
import type { CatalogSort } from './ResourceCatalog'
import { bookmarkCategoryFor, catalogCategories, curatedResources, personalResourceCategories } from './resource-catalog'
import type { CatalogCategory, CuratedResource, PersonalResourceCategory as Category } from './resource-catalog'
import './resources.css'

type Meta = { title: string; category: Category; summary: string; tags: string }
type Entry = Meta & { id: number; kind: 'document' | 'link'; url: string | null; format: string | null }
type Hit = Entry & { snippet: string | null; line: number | null }
type Page = { items: Hit[]; more: boolean }
type ReadResult = { entry: Entry; body: string }
type Form = Meta & { mode: 'import' | 'link' | 'edit'; url: string; id?: number }
type Host = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
type Scope = 'catalog' | 'personal' | 'favorites'
type SavedState = 'loading' | 'ready' | 'error'

const catalogUrls = curatedResources.map(entry => entry.url)
const SCOPE_ORDER: readonly Scope[] = ['catalog', 'personal', 'favorites']
const SCOPE_LABEL: Record<Scope, string> = { catalog: '推荐资料', personal: '我的资料', favorites: '我的收藏' }
// The existing SQLite saved_links lookup accepts at most 100 URLs per call.
const SAVED_LINKS_BATCH = 100
const categoryLabel = (key: Category) => personalResourceCategories.find(v => v.key === key)?.label ?? ''
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export function ResourcesView({ invokeHost, onToast }: { invokeHost?: Host; onToast?: (message: string, error?: boolean) => void }) {
  const [scope, setScope] = useState<Scope>('catalog')
  const [category, setCategory] = useState<Category | ''>('')
  const [catalogCategory, setCatalogCategory] = useState<CatalogCategory | ''>('')
  const [catalogQuery, setCatalogQuery] = useState('')
  const [catalogSort, setCatalogSort] = useState<CatalogSort>('default')
  const [favoriteCategory, setFavoriteCategory] = useState<CatalogCategory | ''>('')
  const [favoriteQuery, setFavoriteQuery] = useState('')
  const [favoriteSort, setFavoriteSort] = useState<CatalogSort>('default')
  const scrollRegion = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const searchInput = useRef<HTMLInputElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const tabRefs = useRef<Partial<Record<Scope, HTMLButtonElement | null>>>({})
  const activeQuery = scope === 'catalog' ? catalogQuery : scope === 'favorites' ? favoriteQuery : query
  const activeCategory = scope === 'catalog' ? catalogCategory : scope === 'favorites' ? favoriteCategory : category
  const activeSort = scope === 'catalog' ? catalogSort : scope === 'favorites' ? favoriteSort : 'default'
  const [page, setPage] = useState<Page>({ items: [], more: false })
  const [loading, setLoading] = useState(true)
  const [offset, setOffset] = useState(0)
  const [revision, setRevision] = useState(0)
  const [selected, setSelected] = useState<{ id: number; line: number | null; match: string } | null>(null)
  const [detail, setDetail] = useState<ReadResult | null>(null)
  const [form, setForm] = useState<Form | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [listError, setListError] = useState('')
  const [confirm, setConfirm] = useState(false)
  const savingRef = useRef(false)
  const [saving, setSaving] = useState<string | null>(null)
  const [savedUrls, setSavedUrls] = useState<ReadonlySet<string>>(() => new Set())
  const [savedState, setSavedState] = useState<SavedState>('loading')
  const [savedError, setSavedError] = useState('')
  const call = <T,>(request: Record<string, unknown>) => {
    if (!invokeHost) return Promise.reject(new Error('请在 Seitti 桌面应用中使用资料库。'))
    return invokeHost('resource_library', { request }) as Promise<T>
  }

  useEffect(() => {
    let current = true
    if (!invokeHost) {
      setSavedUrls(new Set())
      setSavedState('error')
      setSavedError('请在 Seitti 桌面应用中使用资料库。')
      return
    }
    setSavedState('loading')
    setSavedError('')
    const chunks: string[][] = []
    for (let index = 0; index < catalogUrls.length; index += SAVED_LINKS_BATCH) {
      chunks.push(catalogUrls.slice(index, index + SAVED_LINKS_BATCH))
    }
    Promise.all(chunks.map(urls => call<string[]>({ action: 'saved_links', urls }))).then(groups => {
      if (!current) return
      setSavedUrls(new Set(groups.flat()))
      setSavedState('ready')
    }).catch(reason => {
      if (!current) return
      setSavedState('error')
      setSavedError(message(reason))
    })
    return () => { current = false }
  }, [invokeHost, revision])

  useEffect(() => {
    if (scope !== 'personal') return
    let current = true
    setLoading(true)
    setListError('')
    const trimmed = query.trim()
    const timer = setTimeout(() => {
      call<Page>({ action: 'search', query: trimmed, category: category || null, offset }).then(result => {
        if (current) setPage(result)
      }).catch(reason => { if (current) { setPage({ items: [], more: false }); setListError(message(reason)) } })
        .finally(() => { if (current) setLoading(false) })
    }, trimmed ? 150 : 0)
    return () => { current = false; clearTimeout(timer) }
  }, [invokeHost, scope, category, query, offset, revision])

  useEffect(() => {
    let current = true
    setDetail(null)
    setConfirm(false)
    if (selected) call<ReadResult>({ action: 'read', id: selected.id }).then(value => {
      if (current) setDetail(value)
    }).catch(reason => { if (current) { setSelected(null); onToast?.(message(reason), true) } })
    return () => { current = false }
  }, [invokeHost, selected, revision])

  useEffect(() => {
    const el = dialog.current
    if (form && el && !el.open) el.showModal()
    if (!form && el?.open) el.close()
  }, [form])

  // "/" focuses the visible search field only when focus is not in a field or an open dialog.
  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented || event.isComposing) return
      if (dialog.current?.open) return
      const target = event.target && typeof (event.target as HTMLElement).closest === 'function' ? event.target as HTMLElement : null
      if (target?.closest('input, textarea, select, dialog, [role="dialog"], [contenteditable="true"], [role="textbox"]')) return
      const openDialog = Array.from(document.querySelectorAll('dialog[open]')).some(node => {
        const rect = node.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      })
      if (openDialog) return
      const modal = Array.from(document.querySelectorAll('[aria-modal="true"]')).some(node => {
        const rect = node.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      })
      if (modal) return
      const input = searchInput.current
      if (!input) return
      event.preventDefault()
      input.focus()
      input.select?.()
    }
    window.addEventListener('keydown', onShortcut)
    return () => window.removeEventListener('keydown', onShortcut)
  }, [])

  const resetScroll = () => {
    if (scrollRegion.current) scrollRegion.current.scrollTop = 0
  }
  const changeFilter = (nextCategory: Category | '', nextQuery: string) => {
    setSelected(null)
    setLoading(true)
    setPage({ items: [], more: false })
    setOffset(0)
    setCategory(nextCategory)
    setQuery(nextQuery)
    resetScroll()
  }
  const selectScope = (next: Scope) => {
    if (next === scope) return
    setScope(next)
    setSelected(null)
    setConfirm(false)
    setOffset(0)
    setPage({ items: [], more: false })
    if (next === 'personal') setLoading(true)
    resetScroll()
  }
  const updateSearch = (next: string) => {
    if (next === activeQuery) return
    if (scope === 'catalog') { setCatalogQuery(next); resetScroll() }
    else if (scope === 'favorites') { setFavoriteQuery(next); resetScroll() }
    else changeFilter(category, next)
  }
  const clearSearch = () => {
    updateSearch('')
    searchInput.current?.focus()
  }
  const updateCategory = (next: string) => {
    if (scope === 'catalog') { setCatalogCategory(next as CatalogCategory | ''); resetScroll() }
    else if (scope === 'favorites') { setFavoriteCategory(next as CatalogCategory | ''); resetScroll() }
    else if (next !== category) changeFilter(next as Category | '', query)
  }
  const updateSort = (next: string) => {
    if (next !== 'default' && next !== 'rating' && next !== 'name') return
    if (scope === 'catalog') { setCatalogSort(next); resetScroll() }
    else if (scope === 'favorites') { setFavoriteSort(next); resetScroll() }
  }
  const openWeb = (url: string) => {
    if (!invokeHost) {
      onToast?.('请在 Seitti 桌面应用中打开原站。', true)
      return
    }
    void invokeHost('provider_open_external_url', { url }).catch(reason => onToast?.(message(reason), true))
  }
  const saveRecommended = async ({ id, title, url, category, summary, tags }: CuratedResource) => {
    if (savingRef.current) return
    savingRef.current = true
    setSaving(id)
    try {
      const result = await call<{ id: number; duplicate: boolean }>({
        action: 'save_link', title, url, category: bookmarkCategoryFor(category), summary, tags,
      })
      setSavedUrls(current => new Set(current).add(url))
      setRevision(v => v + 1)
      onToast?.(result.duplicate ? '这条链接已在我的资料中。' : '已收藏到我的资料。')
    } catch (reason) { onToast?.(message(reason), true) }
    finally {
      savingRef.current = false
      setSaving(null)
    }
  }
  const add = () => {
    setError('')
    const pickedCatalogCategory = scope === 'catalog' ? catalogCategory : scope === 'favorites' ? favoriteCategory : ''
    const initial = pickedCatalogCategory ? bookmarkCategoryFor(pickedCatalogCategory) : category || 'crawler'
    setForm({ mode: 'import', category: initial, title: '', url: '', tags: '', summary: '' })
  }
  const edit = (item: Entry) => {
    setError('')
    setForm({ ...item, mode: 'edit', url: item.url ?? '' })
  }
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!form || busy) return
    setError('')
    setBusy(true)
    try {
      const { mode, id, category: categoryKey, title, url, summary, tags } = form
      const request = mode === 'import' ? { action: 'import', category: categoryKey }
        : mode === 'link' ? { action: 'save_link', category: categoryKey, title, url, summary, tags }
        : { action: 'update', id, category: categoryKey, title, summary, tags }
      const result = await call<{ id: number; duplicate: boolean } | null>(request)
      if (mode === 'import' && !result) return
      setForm(null)
      setRevision(v => v + 1)
      if (result) {
        setScope('personal')
        changeFilter(result.duplicate ? '' : categoryKey, '')
        setSelected({ id: result.id, line: null, match: '' })
      }
      onToast?.(result?.duplicate ? '这份资料已收藏，已打开原记录。' : mode === 'edit' ? '资料信息已保存。' : '已添加到资料库。')
    } catch (reason) { setError(message(reason)) }
    finally { setBusy(false) }
  }

  const remove = async (id: number) => {
    if (busy) return
    setBusy(true)
    try {
      await call({ action: 'remove', id })
      setSelected(null); setConfirm(false); setOffset(0)
      setRevision(v => v + 1)
      onToast?.('已从资料库移除，不影响原始文件。')
    } catch (reason) { onToast?.(message(reason), true) }
    finally { setBusy(false) }
  }

  const searchLabel = scope === 'catalog' ? '搜索推荐资料' : scope === 'favorites' ? '搜索我的收藏' : '搜索资料与本地文档正文'
  const searchPlaceholder = scope === 'catalog' ? '搜索资料名称、网址或关键词'
    : scope === 'favorites' ? '搜索已收藏的推荐资料' : '搜索标题、标签或本地文档正文'

  return <section className="resource-library" aria-label="资料速查">
    <header className="resource-header">
      <h1 className="sr-only">资料速查</h1>
      <div className="resource-tabbar">
        <div className="resource-titlebar">
          <div className="resource-scope" role="tablist" aria-label="资料范围" onKeyDown={event => {
            const index = SCOPE_ORDER.indexOf(scope)
            let nextIndex = -1
            if (event.key === 'ArrowRight') nextIndex = (index + 1) % SCOPE_ORDER.length
            else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + SCOPE_ORDER.length) % SCOPE_ORDER.length
            else if (event.key === 'Home') nextIndex = 0
            else if (event.key === 'End') nextIndex = SCOPE_ORDER.length - 1
            if (nextIndex < 0) return
            event.preventDefault()
            const next = SCOPE_ORDER[nextIndex]
            if (!next) return
            selectScope(next)
            setTimeout(() => tabRefs.current[next]?.focus(), 0)
          }}>
            {SCOPE_ORDER.map(item => <button key={item} type="button" role="tab" id={'resource-tab-' + item}
              className="resource-tab" aria-selected={scope === item} aria-controls="resource-content"
              tabIndex={scope === item ? 0 : -1}
              ref={node => { tabRefs.current[item] = node }}
              onClick={() => selectScope(item)}>{SCOPE_LABEL[item]}</button>)}
          </div>
        </div>
        <div className="resource-header-actions">
          <button type="button" className="resource-primary resource-add" onClick={add}>
            <Icon icon={Plus} size={20} strokeWidth={2.1} /><span>添加资料</span>
          </button>
        </div>
      </div>
    </header>
    <div className="resource-toolbar" role="search" aria-label="资料搜索">
      <div className="resource-search-field">
        <Icon icon={Search} size={20} />
        <input ref={searchInput} className="resource-search-input" type="search" aria-label={searchLabel}
          aria-keyshortcuts="/" autoComplete="off" spellCheck={false}
          placeholder={searchPlaceholder} value={activeQuery} maxLength={160}
          onChange={event => updateSearch(event.target.value)}
          onKeyDown={event => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
            event.preventDefault()
            event.stopPropagation()
            if (activeQuery) updateSearch('')
            else event.currentTarget.blur()
          }} />
        {activeQuery
          ? <button type="button" className="resource-search-clear" aria-label="清空搜索关键词" title="清空搜索关键词" onClick={clearSearch}>清空</button>
          : <kbd className="resource-search-kbd" title="按 / 聚焦搜索" aria-hidden="true">/</kbd>}
      </div>
      <select className="resource-select resource-category-select" aria-label="全部分类" value={activeCategory}
        onChange={event => updateCategory(event.target.value)}>
        <option value="">全部分类</option>
        {(scope === 'personal' ? personalResourceCategories : catalogCategories).map(item =>
          <option key={item.key} value={item.key}>{item.label}</option>)}
      </select>
      {scope === 'personal'
        ? <select className="resource-select resource-sort" aria-label="排序方式" aria-describedby="resource-sort-note"
            value="default" disabled title="个人资料由本地数据源按最近更新排序；搜索时标题命中优先。仅支持这一种顺序。">
            <option value="default">综合排序</option>
          </select>
        : <select className="resource-select resource-sort" aria-label="排序方式" value={activeSort}
            onChange={event => updateSort(event.target.value)} title="对全部筛选结果排序">
            {catalogSortOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>}
    </div>
    {scope === 'personal' && <span id="resource-sort-note" className="sr-only">个人资料由本地数据源按最近更新排序；搜索时标题命中优先。仅支持综合排序。</span>}
    <div className="resource-scroll" id="resource-content" data-resource-scope={scope} ref={scrollRegion} role="region" aria-label="资料内容" tabIndex={0}>
      {scope === 'catalog' && <ResourceCatalog category={catalogCategory} query={catalogQuery} sort={catalogSort}
        saving={saving} savedUrls={savedUrls} onSave={entry => void saveRecommended(entry)} onOpen={openWeb} />}
      {scope === 'favorites' && (
        savedState === 'loading'
          ? <p className="resource-empty" role="status">正在读取收藏…</p>
          : savedState === 'error'
            ? <div className="resource-empty"><p role="alert">{savedError || '收藏状态读取失败'}</p>
              <button type="button" className="resource-retry" onClick={() => setRevision(v => v + 1)}>重试</button></div>
            : <ResourceCatalog favoritesOnly category={favoriteCategory} query={favoriteQuery} sort={favoriteSort}
              saving={saving} savedUrls={savedUrls} onSave={entry => void saveRecommended(entry)} onOpen={openWeb} />
      )}
      {scope === 'personal' && <div className="resource-columns" data-detail={Boolean(selected)}>
        <div className="resource-list" aria-busy={loading} aria-label="资料列表">
          {listError && <div className="resource-empty"><p role="alert">{listError}</p>
            <button type="button" className="resource-retry" onClick={() => setRevision(v => v + 1)}>重试</button></div>}
          {!listError && !page.items.length && <p className="resource-empty">
            {loading ? '正在读取资料…' : query.trim() ? '没有匹配的资料' : '这里还没有资料'}
          </p>}
          {!listError && page.items.length > 0 && <div className="resource-results">
            {page.items.map(item => <button type="button" className="resource-result" key={item.id}
              title={item.title}
              aria-current={selected?.id === item.id ? 'true' : undefined}
              onClick={() => { setError(''); setSelected({ id: item.id, line: item.line, match: query.trim() }) }}>
              <strong>{item.title}</strong>
              <small>{(item.kind === 'document' ? item.format?.toUpperCase() || '文档' : '网页链接')} · {categoryLabel(item.category)}{item.tags && ' · ' + item.tags}</small>
              {(item.snippet || item.summary) && <span>{item.snippet || item.summary}</span>}
            </button>)}
          </div>}
          {(offset > 0 || page.more) && <div className="resource-pager">
            <button type="button" disabled={offset === 0 || loading} onClick={() => { setOffset(v => Math.max(0, v - 40)); resetScroll() }}>上一页</button>
            <span>第 {offset / 40 + 1} 页</span>
            <button type="button" disabled={!page.more || loading} onClick={() => { setOffset(v => v + 40); resetScroll() }}>下一页</button>
          </div>}
        </div>
        {selected && <article className="resource-detail" aria-label="资料详情">
          {!detail ? <p role="status">正在打开资料…</p> : <>
            <div className="resource-detail-head">
              <div><small>{categoryLabel(detail.entry.category)}</small><h2>{detail.entry.title}</h2></div>
              <div className="resource-actions">
                <button type="button" onClick={() => edit(detail.entry)}>编辑资料信息</button>
                <button type="button" className="resource-danger" onClick={() => setConfirm(true)}>移除</button>
                <button type="button" aria-label="关闭资料详情" onClick={() => setSelected(null)}>关闭</button>
              </div>
            </div>
            {confirm && <div className="resource-remove">
              <span>仅移除库内记录，原始文件不变。</span>
              <button type="button" className="resource-danger" disabled={busy} onClick={() => void remove(detail.entry.id)}>确认移除</button>
              <button type="button" disabled={busy} onClick={() => setConfirm(false)}>取消</button>
            </div>}
            {detail.entry.summary && <p className="resource-summary">{detail.entry.summary}</p>}
            {detail.entry.kind === 'link' && detail.entry.url && <div className="resource-web">
              <p>{detail.entry.url}</p><button type="button" className="resource-primary" onClick={() => openWeb(detail.entry.url!)}>打开原网页 ↗</button>
            </div>}
            {detail.entry.kind === 'document' && <ResourceReader body={detail.body} format={detail.entry.format}
              line={selected.line} match={selected.match} openWeb={openWeb} />}
          </>}
        </article>}
      </div>}
    </div>
    <dialog ref={dialog} className="resource-dialog" onCancel={event => { event.preventDefault(); if (!busy) { setError(''); setForm(null) } }}>
      {form && <form onSubmit={event => void submit(event)}>
        <h2>{form.mode === 'edit' ? '编辑资料信息' : '添加资料'}</h2>
        {form.mode !== 'edit' && <div className="resource-mode-switch" role="group" aria-label="添加方式">
          <button type="button" disabled={busy} aria-pressed={form.mode === 'import'} onClick={() => setForm({ ...form, mode: 'import' })}>导入本地文档</button>
          <button type="button" disabled={busy} aria-pressed={form.mode === 'link'} onClick={() => setForm({ ...form, mode: 'link' })}>保存网页链接</button>
        </div>}
        <fieldset disabled={busy}>
          <label className="resource-field"><span>分类</span><select value={form.category} onChange={event => setForm({ ...form, category: event.target.value as Category })}>
            {personalResourceCategories.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
          </select></label>
          {form.mode === 'import' ? <p>支持 Markdown 和 TXT，每个文件最多 1 MiB。导入副本仅保存在本机。</p> : <>
            <label className="resource-field"><span>标题</span><input required value={form.title} maxLength={160} onChange={e => setForm({ ...form, title: e.target.value })} /></label>
            {form.mode === 'link' && <label className="resource-field"><span>网址</span><input required type="url" value={form.url} maxLength={4096}
              placeholder="https://" onChange={e => setForm({ ...form, url: e.target.value })} /></label>}
            <label className="resource-field"><span>标签</span><input value={form.tags} maxLength={200} onChange={e => setForm({ ...form, tags: e.target.value })} /></label>
            <label className="resource-field"><span>摘要</span><textarea rows={3} value={form.summary} maxLength={500} onChange={e => setForm({ ...form, summary: e.target.value })} /></label>
          </>}
        </fieldset>
        {error && <p className="resource-error" role="alert">{error}</p>}
        <div className="resource-actions">
          <button type="button" disabled={busy} onClick={() => { setError(''); setForm(null) }}>取消</button>
          <button type="submit" disabled={busy} className="resource-primary">{busy ? '处理中…' : form.mode === 'import' ? '选择文件' : '保存'}</button>
        </div>
      </form>}
    </dialog>
  </section>
}