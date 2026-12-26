import type {
  ActionNode,
  ExtractDataNode,
  FlowHistory,
  FlowSample,
  LegacyPlan,
  LoopNode,
  SemanticLocatorSpec,
  StoreLike,
  WorkflowDocV2,
} from './dsl-types'
import {ordinaryJsonAddress,projectPublicJson} from './ordinary-json-rule'
export * from './dsl-types'
export * from './dsl-cleaners'

export const flowDraftKey = 'cc-scrapy.flow-v2.draft'
export const LOCAL_DRAFT_URL = 'https://draft.example.invalid/'

const RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype'])
const RESERVED_FIELD_NAMES = new Set(['__proto__', 'constructor', 'prototype', 'root'])
const SUSPICIOUS_KEYS = new Set([
  'cookie',
  'cookies',
  'cookiejar',
  'authorization',
  'proxyauthorization',
  'password',
  'passwd',
  'token',
  'accesstoken',
  'refreshtoken',
  'secret',
  'apikey',
  'accesskey',
  'sessionid',
  'xapikey',
  'sig',
  'signature',
  'auth',
  'credentials',
])

function guard(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

function printable(value: unknown, limit: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= limit &&
    !/[\x00-\x1f\x7f]/.test(value) &&
    value === value.trim()
  )
}

function suspicious(key: string): boolean {
  return SUSPICIOUS_KEYS.has(key.toLowerCase().replace(/[_-]/g, ''))
}

export function checkSafeUrl(value: string): URL {
  guard(
    printable(value, 4096) && /^https?:\/\//.test(value) && !/[\\\s#]/.test(value),
    '请输入有效 HTTP(S) 网址，不含空格、反斜杠或片段。'
  )
  const u = new URL(value)
  guard(
    !u.username &&
      !u.password &&
      ![...u.searchParams.keys()].some(k => suspicious(k)),
    '离线工作流不保存账号或凭据。'
  )
  return u
}

function scanSecrets(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) scanSecrets(item)
    return
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      guard(!RESERVED_NAMES.has(k.toLowerCase()), '包含保留关键字，已拒绝。')
      if (
        (suspicious(k) || ['headers', 'httpHeaders', 'http_headers', 'proxy'].includes(k)) &&
        !(
          v === null ||
          v === undefined ||
          v === '' ||
          (Array.isArray(v) && v.length === 0) ||
          (typeof v === 'object' && Object.keys(v as object).length === 0)
        )
      ) {
        throw new Error('工作流不保存凭据、Cookie、代理或请求头。')
      }
      scanSecrets(v)
    }
  }
}

export type ValidateDocOptions = {
  /** Library drafts may exist before the first field is picked, like an unfinished Octoparse task. */
  allowIncomplete?: boolean
}

export function validateDocV2(raw: unknown, opts?: ValidateDocOptions): WorkflowDocV2 {
  guard(raw && typeof raw === 'object' && !Array.isArray(raw), '工作流必须是 JSON 对象。')
  scanSecrets(raw)
  const doc = raw as WorkflowDocV2
  guard(doc.version === '2.0', '仅支持 DSL v2 (version: "2.0")。')
  guard(printable(doc.name, 80), '工作流名称需为 1–80 个有效字符。')
  guard(
    doc.enginePolicy === 'auto' ||
      doc.enginePolicy === 'scrapy' ||
      doc.enginePolicy === 'playwright',
    'enginePolicy 仅支持 auto / scrapy / playwright。'
  )
  guard(doc.root?.type === 'navigate', '起始根节点必须为 navigate。')

  const ids = new Set<string>()
  let nodeCount = 0
  let extractCount = 0

  function validateExtras(ext?: { semantic?: SemanticLocatorSpec; frameChain?: string[] }): void {
    if (!ext) return
    if (ext.frameChain !== undefined) {
      guard(
        Array.isArray(ext.frameChain) && ext.frameChain.length >= 1 && ext.frameChain.length <= 4,
        'frameChain 嵌套层级需为 1–4 层。'
      )
      for (const hop of ext.frameChain) {
        guard(printable(hop, 160), 'frameChain 选择器需为 1–160 个有效字符。')
      }
    }
    if (ext.semantic !== undefined) {
      guard(
        ['role', 'label', 'placeholder', 'testId', 'text'].includes(ext.semantic.strategy),
        `不支持的语义定位策略：${String(ext.semantic.strategy)}`
      )
      guard(printable(ext.semantic.value, 120), '语义定位 value 需为 1–120 个有效字符。')
      if (ext.semantic.name !== undefined && ext.semantic.name !== '') {
        guard(printable(ext.semantic.name, 120), '语义定位 name 过长或包含非法字符。')
      }
      if (ext.semantic.hasText !== undefined && ext.semantic.hasText !== '') {
        guard(printable(ext.semantic.hasText, 120), '语义定位 hasText 过长或包含非法字符。')
      }
    }
  }

  function walk(node: ActionNode, depth: number): void {
    guard(depth <= 8, '工作流嵌套深度最多 8 层。')
    guard(++nodeCount <= 80, '工作流节点总数最多 80 个。')
    guard(
      printable(node.id, 64) && /^[a-zA-Z0-9_-]+$/.test(node.id) && !ids.has(node.id),
      `步骤编号无效或重复：${String(node.id)}`
    )
    guard(!RESERVED_NAMES.has(node.id.toLowerCase()), '步骤编号不能为保留字。')
    ids.add(node.id)
    guard(printable(node.name, 60), `步骤名称无效：${node.id}`)

    if (node.type === 'navigate') {
      if (!node.useLoopUrl || node.url) checkSafeUrl(node.url)
      for (const ch of node.children ?? []) walk(ch, depth + 1)
    } else if (node.type === 'loop') {
      guard(
        ['FixedItem', 'FixedItemList', 'VariableItemList', 'URLList', 'TextList', 'ScrollWeb'].includes(
          node.loopType
        ),
        `不支持的循环类型：${String(node.loopType)}`
      )
      validateExtras(node.locator)
      if (
        node.paginationMode !== undefined &&
        node.paginationMode !== 'smart' &&
        node.paginationMode !== 'fixed'
      ) {
        guard(false, `不支持的翻页方式：${String(node.paginationMode)}`)
      }
      if (node.loopType === 'URLList') {
        guard(Array.isArray(node.items), 'URLList 必须提供网址数组。')
        for (const u of node.items) checkSafeUrl(u)
      }
      for (const ch of node.children ?? []) walk(ch, depth + 1)
    } else if (node.type === 'extract_data') {
      extractCount++
      guard(
        Array.isArray(node.fields) &&
          node.fields.length <= 40 &&
          (opts?.allowIncomplete || node.fields.length > 0),
        '每个提取步骤需含 1–40 个字段。'
      )
      const fieldNames = new Set<string>()
      for (const f of node.fields) {
        guard(printable(f.id, 64) && !RESERVED_NAMES.has(f.id.toLowerCase()), '字段 ID 无效。')
        guard(
          f.name.trim().toLowerCase() !== 'root',
          '字段名不可命名为系统保留字段名 Root。'
        )
        guard(
          printable(f.name, 64) &&
            !RESERVED_FIELD_NAMES.has(f.name.toLowerCase()) &&
            !fieldNames.has(f.name),
          `字段名无效或重复：${String(f.name)}`
        )
        validateExtras(f)
        fieldNames.add(f.name)
      }
    } else if (node.type === 'condition') {
      for (const br of node.branches ?? []) {
        validateExtras(br.locator)
        for (const ch of br.children ?? []) walk(ch, depth + 1)
      }
    } else if (node.type === 'extract_api_tap') {
      extractCount++
      guard(printable(node.tapName, 48), 'extract_api_tap 需指定有效的 tapName。')
      guard(
        Array.isArray(node.fields) && node.fields.length > 0 && node.fields.length <= 40,
        'extract_api_tap 需含 1–40 个字段映射。'
      )
      const names = new Set<string>()
      for (const fm of node.fields) {
        guard(
          fm.name.trim().toLowerCase() !== 'root',
          'API嗅探字段名不可命名为系统保留字段名 Root。'
        )
        guard(
          printable(fm.name, 64) &&
            !RESERVED_FIELD_NAMES.has(fm.name.toLowerCase()) &&
            !names.has(fm.name),
          `API嗅探字段名无效或重复：${String(fm.name)}`
        )
        guard(printable(fm.jsonPath, 160), 'jsonPath 需为 1–160 个有效字符。')
        names.add(fm.name)
      }
    } else if (node.type === 'network_tap') {
      guard(printable(node.tapName, 48), 'network_tap 需指定有效的 tapName。')
      guard(printable(node.urlPattern, 200), 'network_tap 需指定有效的 urlPattern。')
    } else if (node.type === 'dismiss_overlay') {
      validateExtras(node.locator)
      if (node.closeSelectors !== undefined) {
        guard(
          Array.isArray(node.closeSelectors) && node.closeSelectors.length <= 8,
          'closeSelectors 最多支持 8 个候选选择器。'
        )
        for (const cs of node.closeSelectors) {
          guard(printable(cs, 160), 'closeSelectors 项需为 1–160 个有效字符。')
        }
      }
    } else if (
      node.type === 'click' ||
      node.type === 'enter_text' ||
      node.type === 'mouse_over' ||
      node.type === 'switch_combo'
    ) {
      validateExtras(node.locator)
    }
  }

  walk(doc.root, 1)
  if (!opts?.allowIncomplete && !extractCount) {
    if(ordinaryJsonAddress(doc.root.url) && doc.root.jsonApi?.enabled)projectPublicJson(doc)
    else guard(false,'工作流至少保留一个提取数据步骤。')
  }
  guard(new TextEncoder().encode(JSON.stringify(doc)).length <= 512 * 1024, '工作流大小超出 512 KiB。')
  return doc
}

export function classifyRuntime(doc: WorkflowDocV2): { runtime: 'scrapy' | 'playwright'; reasons: string[] } {
  const reasons: string[] = []
  function inspect(node: ActionNode): void {
    if (node.type === 'loop') {
      if (['ScrollWeb', 'FixedItemList', 'TextList'].includes(node.loopType)) {
        reasons.push(`包含动态循环 ${node.loopType}`)
      }
      if (node.locator?.inIframe || (node.locator?.frameChain?.length ?? 0) > 0) {
        reasons.push('循环定位位于 iframe / frameChain 内')
      }
      if (node.locator?.semantic) {
        reasons.push('循环使用了语义化定位策略')
      }
      for (const ch of node.children) inspect(ch)
    } else if (node.type === 'navigate') {
      for (const ch of node.children) inspect(ch)
    } else if (node.type === 'click') {
      if (node.ajaxLoad) reasons.push('点击步骤启用了 AJAX 等待')
      if (node.openInNewTab) reasons.push('点击步骤启用了新标签页打开')
      if (node.locator?.inIframe || (node.locator?.frameChain?.length ?? 0) > 0) {
        reasons.push('点击定位位于 iframe / frameChain 内')
      }
      if (node.locator?.semantic) reasons.push('点击步骤使用了语义化定位策略')
    } else if (node.type === 'dismiss_overlay') {
      reasons.push('包含弹窗遮罩关闭节点 dismiss_overlay')
    } else if (node.type === 'network_tap' || node.type === 'extract_api_tap') {
      reasons.push(`包含浏览器实时接口旁路嗅探节点 ${node.type}`)
    } else if (
      node.type === 'enter_text' ||
      node.type === 'mouse_over' ||
      node.type === 'switch_combo' ||
      node.type === 'condition' ||
      node.type === 'back_page' ||
      node.type === 'manual_pause'
    ) {
      reasons.push(`包含浏览器交互/控制节点 ${node.type}`)
      if (node.type === 'condition') {
        for (const br of node.branches) for (const ch of br.children) inspect(ch)
      }
    } else if (node.type === 'extract_data') {
      if (node.fields.some(f => f.inIframe || (f.frameChain?.length ?? 0) > 0)) {
        reasons.push('字段提取涉及 iframe 上下文')
      }
      if (node.fields.some(f => f.useBackup)) reasons.push('字段启用了 4 级备用定位回退')
      if (node.fields.some(f => !!f.semantic)) reasons.push('字段启用了语义化定位策略')
      if (
        node.fields.some(
          f => f.extractType === 'ExtractCleanMarkdown' || f.extractType === 'ExtractFitMarkdown'
        )
      ) {
        reasons.push('字段启用了净室/Fit Markdown 提纯')
      }
    }
  }
  inspect(doc.root)
  const uniq = [...new Set(reasons)]

  if (doc.enginePolicy === 'scrapy') {
    guard(uniq.length === 0, `已锁定 Scrapy 模式，但存在动态能力：${uniq.join('；')}`)
    return { runtime: 'scrapy', reasons: ['仅含静态导航、列表提取与基础翻页，可直接编译为 Scrapy'] }
  }
  if (doc.enginePolicy === 'playwright') {
    return {
      runtime: 'playwright',
      reasons: uniq.length ? uniq : ['工作流显式指定 Playwright 动态运行时'],
    }
  }
  if (uniq.length === 0) {
    return { runtime: 'scrapy', reasons: ['仅含静态导航、列表提取与基础翻页，可直接编译为 Scrapy'] }
  }
  return { runtime: 'playwright', reasons: uniq }
}

export function flattenNodes(root: ActionNode): ActionNode[] {
  const list: ActionNode[] = [root]
  if (root.type === 'navigate' || root.type === 'loop') {
    for (const ch of root.children) list.push(...flattenNodes(ch))
  } else if (root.type === 'condition') {
    for (const br of root.branches) for (const ch of br.children) list.push(...flattenNodes(ch))
  }
  return list
}

export function findNode(root: ActionNode, id: string): ActionNode | undefined {
  return flattenNodes(root).find(n => n.id === id)
}

export function compileToLegacyPlan(doc: WorkflowDocV2): LegacyPlan {
  validateDocV2(doc)
  const route = classifyRuntime(doc)
  guard(route.runtime === 'scrapy', `需使用 Playwright 运行：${route.reasons.join('；')}`)

  const lists = flattenNodes(doc.root).filter((n): n is LoopNode => n.type === 'loop' && n.loopType === 'VariableItemList')
  guard(lists.length === 1, '经典静态编辑器仅支持单列表循环工作流。')
  const listNode = lists[0]!
  guard(listNode.locator?.kind === 'css', '经典静态编辑器回填要求列表使用 CSS 选择器。')
  const ext = listNode.children.find((c): c is ExtractDataNode => c.type === 'extract_data')
  guard(ext, '列表循环内未找到提取数据节点。')

  const pager = flattenNodes(doc.root).find(
    (n): n is LoopNode => n.type === 'loop' && n.loopType === 'FixedItem'
  )
  const fields = ext.fields.map(f => {
    guard(f.selectorKind === 'css', '经典静态编辑器回填要求字段使用 CSS 选择器。')
    const extract =
      f.extractType === 'ExtractHtml' || f.extractType === 'ExtractOuterHtml'
        ? ('html' as const)
        : f.extractType === 'ExtractHref' || f.extractType === 'ExtractSrc' || f.extractType === 'ExtractCustomizeField'
          ? ('attribute' as const)
          : ('text' as const)
    const attribute =
      f.extractType === 'ExtractHref'
        ? 'href'
        : f.extractType === 'ExtractSrc'
          ? 'src'
          : f.extractType === 'ExtractCustomizeField'
            ? f.attributeName || 'data-value'
            : undefined
    return {
      name: f.name,
      selector: f.useRelative ? f.relativeSelector || ':scope' : f.absSelector || ':scope',
      selectorType: 'css' as const,
      extract,
      ...(extract === 'attribute' ? { attribute } : {}),
      ...(f.multiple ? { multiple: true, joinWith: f.joinWith ?? ', ' } : {}),
    }
  })

  const paging =
    pager && pager.locator?.kind === 'css' && pager.locator.value
      ? [
          {
            type: 'paginate' as const,
            id: pager.id,
            selector: pager.locator.value,
            selectorType: 'css' as const,
            maxPages: Math.max(1, pager.maxIterations ?? 2),
            startPage: 1,
          },
        ]
      : []

  return {
    version: '1.0',
    name: doc.name,
    startUrl: doc.root.url,
    nodes: [
      { type: 'navigate' as const, id: doc.root.id, url: doc.root.url },
      {
        type: 'extract' as const,
        id: listNode.id,
        itemSelector: listNode.locator.value,
        selectorType: 'css' as const,
        fields,
      },
      ...paging,
    ],
  }
}

export function loadFlowDraft(store: StoreLike, initial: WorkflowDocV2, key = flowDraftKey): FlowHistory {
  const raw = store.getItem(key)
  const doc = raw === null ? structuredClone(initial) : validateDocV2(JSON.parse(raw), { allowIncomplete: true })
  return { doc, past: [], store, key, raw }
}

export function saveFlowDraft(
  history: FlowHistory,
  nextDoc: WorkflowDocV2,
  past = [...history.past.slice(-39), history.doc]
): FlowHistory {
  // Drafts may legitimately lack an extract step (blank new task); the diagnostics
  // panel and run preflight already surface that as an error instead of a save toast.
  const checked = validateDocV2(nextDoc, { allowIncomplete: true })
  const nextRaw = JSON.stringify(checked)
  if (nextRaw === JSON.stringify(history.doc)) return history
  guard(history.store.getItem(history.key) === history.raw, '其他窗口已更新草稿，请刷新后再保存。')
  history.store.setItem(history.key, nextRaw)
  return { ...history, doc: checked, past, raw: nextRaw }
}

export function undoFlow(history: FlowHistory): FlowHistory {
  const prev = history.past.at(-1)
  if (!prev) return history
  return saveFlowDraft(history, prev, history.past.slice(0, -1))
}

export function mapNodeTree(
  node: ActionNode,
  targetId: string,
  updater: (n: ActionNode) => ActionNode
): ActionNode {
  const current = node.id === targetId ? updater(node) : node
  if (current.type === 'navigate' || current.type === 'loop') {
    return { ...current, children: current.children.map(ch => mapNodeTree(ch, targetId, updater)) }
  }
  if (current.type === 'condition') {
    return {
      ...current,
      branches: current.branches.map(br => ({
        ...br,
        children: br.children.map(ch => mapNodeTree(ch, targetId, updater)),
      })),
    }
  }
  return current
}

export function insertNodeInContainer(
  node: ActionNode,
  containerId: string,
  child: ActionNode
): ActionNode {
  if (node.id === containerId) {
    if (node.type === 'navigate' || node.type === 'loop') {
      return { ...node, children: [...node.children, child] }
    }
    if (node.type === 'condition' && node.branches[0]) {
      const first = node.branches[0]
      return {
        ...node,
        branches: [{ ...first, children: [...first.children, child] }, ...node.branches.slice(1)],
      }
    }
  }
  if (node.type === 'navigate' || node.type === 'loop') {
    return { ...node, children: node.children.map(ch => insertNodeInContainer(ch, containerId, child)) }
  }
  if (node.type === 'condition') {
    return {
      ...node,
      branches: node.branches.map(br => ({
        ...br,
        children: br.children.map(ch => insertNodeInContainer(ch, containerId, child)),
      })),
    }
  }
  return node
}

export function removeNodeById(node: ActionNode, targetId: string): ActionNode {
  if (node.type === 'navigate' || node.type === 'loop') {
    return {
      ...node,
      children: node.children.filter(c => c.id !== targetId).map(c => removeNodeById(c, targetId)),
    }
  }
  if (node.type === 'condition') {
    return {
      ...node,
      branches: node.branches.map(br => ({
        ...br,
        children: br.children.filter(c => c.id !== targetId).map(c => removeNodeById(c, targetId)),
      })),
    }
  }
  return node
}

export function cloneNodeWithFreshIds(node: ActionNode, prefix = 'copy'): ActionNode {
  let seq = 0
  const stamp = Date.now().toString(36).slice(-4)
  const freshId = (base: string): string => {
    seq++
    const safe = base.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'step'
    return `${safe}_${prefix}_${stamp}_${seq}`
  }
  const walk = (cur: ActionNode): ActionNode => {
    const id = freshId(cur.id)
    if (cur.type === 'navigate' || cur.type === 'loop') {
      return {
        ...structuredClone(cur),
        id,
        children: cur.children.map(walk),
      }
    }
    if (cur.type === 'condition') {
      return {
        ...structuredClone(cur),
        id,
        branches: cur.branches.map(br => ({
          ...structuredClone(br),
          id: freshId(br.id),
          children: br.children.map(walk),
        })),
      }
    }
    if (cur.type === 'extract_data') {
      return {
        ...structuredClone(cur),
        id,
        fields: cur.fields.map(f => ({ ...structuredClone(f), id: freshId(f.id) })),
        triggers: cur.triggers.map(t => ({ ...structuredClone(t), id: freshId(t.id) })),
      }
    }
    return { ...structuredClone(cur), id }
  }
  return walk(node)
}

export function moveSiblingById(node: ActionNode, targetId: string, dir: -1 | 1): ActionNode {
  if (node.type === 'navigate' || node.type === 'loop') {
    const idx = node.children.findIndex(c => c.id === targetId)
    if (idx !== -1) {
      const dest = idx + dir
      if (dest >= 0 && dest < node.children.length) {
        const next = node.children.slice()
        const a = next[idx]!
        const b = next[dest]!
        next[idx] = b
        next[dest] = a
        return { ...node, children: next }
      }
      return node
    }
    return { ...node, children: node.children.map(c => moveSiblingById(c, targetId, dir)) }
  }
  if (node.type === 'condition') {
    return {
      ...node,
      branches: node.branches.map(br => {
        const idx = br.children.findIndex(c => c.id === targetId)
        if (idx !== -1) {
          const dest = idx + dir
          if (dest >= 0 && dest < br.children.length) {
            const next = br.children.slice()
            const a = next[idx]!
            const b = next[dest]!
            next[idx] = b
            next[dest] = a
            return { ...br, children: next }
          }
          return br
        }
        return { ...br, children: br.children.map(c => moveSiblingById(c, targetId, dir)) }
      }),
    }
  }
  return node
}

export const defaultFlowSamples: FlowSample[] = [
  {
    url: 'https://catalog.example.invalid/page-1.html',
    html: `<main>
  <h1>书店目录 · 第 1 页</h1>
  <ul class="book-grid">
    <li class="book-card">
      <span class="cat">计算机科学</span>
      <h3 class="title"><a href="https://catalog.example.invalid/book/1">  深入理解分布式系统 &amp; 架构  </a></h3>
      <span class="price">¥ 89.00 元</span>
      <span class="rating">4.9</span>
    </li>
    <li class="book-card">
      <span class="cat">计算机科学</span>
      <h3 class="title"><a href="https://catalog.example.invalid/book/2">Rust 异步运行时实战</a></h3>
      <span class="price">¥ 76.50 元</span>
      <span class="rating">4.8</span>
    </li>
    <li class="book-card">
      <span class="cat">人机交互</span>
      <h3 class="title"><a href="https://catalog.example.invalid/book/3">桌面工作台界面设计</a></h3>
      <span class="price">¥ 32.00 元</span>
      <span class="rating">4.6</span>
    </li>
    <li class="book-card">
      <span class="cat">数据工程</span>
      <h3 class="title"><a href="https://catalog.example.invalid/book/4">SQLite 检查点工程</a></h3>
      <span class="price">¥ 58.00 元</span>
      <span class="rating">4.8</span>
    </li>
  </ul>
  <nav class="pager"><a class="next" href="https://catalog.example.invalid/page-2.html">下一页</a></nav>
</main>`,
  },
  {
    url: 'https://catalog.example.invalid/page-2.html',
    html: `<main>
  <h1>书店目录 · 第 2 页</h1>
  <ul class="book-grid">
    <li class="book-card">
      <span class="cat">编译原理</span>
      <h3 class="title"><a href="https://catalog.example.invalid/book/5">XPath 3.1 查询优化</a></h3>
      <span class="price">¥ 92.00 元</span>
      <span class="rating">4.9</span>
    </li>
    <li class="book-card">
      <span class="cat">数据工程</span>
      <h3 class="title"><a href="https://catalog.example.invalid/book/6">Playwright 与混合采集</a></h3>
      <span class="price">¥ 64.00 元</span>
      <span class="rating">4.7</span>
    </li>
  </ul>
</main>`,
  },
]

export const defaultFlowDoc: WorkflowDocV2 = {
  version: '2.0',
  name: '图书目录采集 v2',
  enginePolicy: 'auto',
  settings: {
    timeoutSec: 15,
    disableImages: true,
    dedupFields: [],
  },
  root: {
    id: 'step_nav_1',
    type: 'navigate',
    name: '打开网页',
    url: 'https://catalog.example.invalid/page-1.html',
    timeoutSec: 15,
    blockPopup: true,
    children: [
      {
        id: 'step_loop_page',
        type: 'loop',
        name: '循环翻页',
        loopType: 'FixedItem',
        maxIterations: 5,
        locator: { kind: 'css', value: 'nav.pager a.next' },
        children: [
          {
            id: 'step_loop_items',
            type: 'loop',
            name: '循环列表',
            loopType: 'VariableItemList',
            maxIterations: 50,
            dedupOnScroll: true,
            locator: { kind: 'css', value: 'ul.book-grid > li.book-card' },
            children: [
              {
                id: 'step_extract_1',
                type: 'extract_data',
                name: '提取列表数据',
                useLoopItem: true,
                fields: [
                  {
                    id: 'f_title',
                    name: '书名',
                    extractType: 'ExtractText',
                    selectorKind: 'css',
                    useRelative: true,
                    relativeSelector: 'h3.title a',
                    absSelector: 'ul.book-grid > li.book-card h3.title a',
                    cleaners: [{ type: 'Trim' }, { type: 'HtmlDecode' }],
                  },
                  {
                    id: 'f_price',
                    name: '价格',
                    extractType: 'ExtractText',
                    selectorKind: 'css',
                    useRelative: true,
                    relativeSelector: 'span.price',
                    absSelector: 'ul.book-grid > li.book-card span.price',
                    cleaners: [{ type: 'Trim' }],
                  },
                  {
                    id: 'f_category',
                    name: '分类',
                    extractType: 'ExtractText',
                    selectorKind: 'css',
                    useRelative: true,
                    relativeSelector: 'span.cat',
                    absSelector: 'ul.book-grid > li.book-card span.cat',
                    cleaners: [{ type: 'Trim' }],
                  },
                  {
                    id: 'f_href',
                    name: '详情链接',
                    extractType: 'ExtractHref',
                    selectorKind: 'css',
                    useRelative: true,
                    relativeSelector: 'h3.title a',
                    absSelector: 'ul.book-grid > li.book-card h3.title a',
                    cleaners: [],
                  },
                ],
                triggers: [
                  {
                    id: 'trg_low_price',
                    name: '过滤低价折本',
                    enabled: false,
                    priority: 10,
                    action: 'NotSave',
                    loopLevel: 0,
                    groups: [
                      {
                        conditions: [
                          {
                            field: '价格',
                            op: 'IntLessThan',
                            value: '40',
                            cleaners: [{ type: 'RegMatch', pattern: '[0-9]+\\.?[0-9]*' }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
          {
            id: 'step_click_next',
            type: 'click',
            name: '点击翻页',
            useLoopItem: true,
            locator: { kind: 'css', value: 'nav.pager a.next' },
            ajaxLoad: false,
          },
        ],
      },
    ],
  },
}

/** Fresh custom task: only 打开网页, no demo fields or pagination inherited from another task. */
export function blankWorkflowDoc(name: string, url: string): WorkflowDocV2 {
  return {
    version: '2.0',
    name: name.trim().slice(0, 80) || '未命名任务',
    enginePolicy: 'auto',
    settings: {
      timeoutSec: 15,
      disableImages: false,
      dedupFields: [],
    },
    root: {
      id: 'step_nav_1',
      type: 'navigate',
      name: '打开网页',
      url: checkSafeUrl(url).href,
      timeoutSec: 15,
      blockPopup: true,
      children: [],
    },
  }
}
