import type {
  ActionNode,
  ElementLocator,
  ExtractDataNode,
  LoopNode,
  WorkflowDocV2,
} from './dsl-types'

export type DiagnosticSeverity = 'error' | 'warning' | 'info'
export type DiagnosticStepKey = 'open' | 'page' | 'list' | 'extract' | 'click'

export type FlowDiagnostic = {
  id: string
  severity: DiagnosticSeverity
  code: string
  title: string
  detail: string
  nodeId?: string
  stepKey?: DiagnosticStepKey
}

export type DiagnoseOptions = {
  /** 当前点选器地址栏中的 URL（可能尚未写回 doc.root.url）。 */
  url?: string
  /** 点选器里尚未应用到 workingDoc 的翻页设置。 */
  pagination?: {
    enabled: boolean
    selector: string
    mode: 'smart' | 'fixed'
    maxPages: number
  }
}

const NO_SELECTOR_EXTRACT_TYPES = new Set([
  'GenerateFixedValue',
  'GenerateCurrentDateTime',
  'ExtractPageURL',
  'ExtractPageTitle',
  'ExtractPageDescription',
  'ExtractPageKeywords',
])

function hasLocator(locator: ElementLocator | undefined): boolean {
  if (!locator) return false
  return Boolean(locator.value?.trim() || locator.semantic?.value?.trim())
}

function isPagerLoop(node: ActionNode): node is LoopNode {
  return node.type === 'loop' && (node.id === 'step_loop_page' || node.loopType === 'FixedItem')
}

function stepKeyForNode(node: ActionNode, rootId: string): DiagnosticStepKey | undefined {
  if (node.type === 'extract_data' || node.type === 'extract_api_tap') return 'extract'
  if (node.type === 'click') return 'click'
  if (node.type === 'loop') return isPagerLoop(node) ? 'page' : 'list'
  if (node.type === 'navigate' || node.id === rootId) return 'open'
  return undefined
}

function severityRank(s: DiagnosticSeverity): number {
  return s === 'error' ? 0 : s === 'warning' ? 1 : 2
}

/**
 * 运行前静态预检：在真正启动采集前找出会导致空跑、漏采或静默跳过的配置缺口。
 * 只读 doc，不修改任何状态；返回项按 error -> warning -> info 排序。
 */
export function diagnoseWorkflowDoc(doc: WorkflowDocV2, opts: DiagnoseOptions = {}): FlowDiagnostic[] {
  const issues: FlowDiagnostic[] = []
  const root = doc?.root
  const rootId = root?.id ?? ''
  let seq = 0
  const add = (
    severity: DiagnosticSeverity,
    code: string,
    title: string,
    detail: string,
    node?: ActionNode
  ): void => {
    seq += 1
    issues.push({
      id: `diag_${seq}_${code}`,
      severity,
      code,
      title,
      detail,
      nodeId: node?.id,
      stepKey: node ? stepKeyForNode(node, rootId) : undefined,
    })
  }

  if (!root || root.type !== 'navigate') {
    add('error', 'missing-entry', '缺少起始网页', '流程根节点必须是「打开网页」步骤。')
    return issues
  }

  const entryUrl = (opts.url ?? root.url ?? '').trim()
  if (!entryUrl) {
    add('error', 'entry-url-empty', '缺少入口网址', '起始「打开网页」步骤没有填写目标网址。', root)
  } else if (!/^https?:\/\//i.test(entryUrl)) {
    add('error', 'entry-url-protocol', '入口网址协议不受支持', `仅支持 http:// 或 https:// 网址：${entryUrl.slice(0, 80)}`, root)
  } else {
    try {
      const parsed = new URL(entryUrl)
      if (parsed.hostname.endsWith('example.invalid')) {
        add('warning', 'entry-url-placeholder', '仍在使用占位草稿网址', '请把地址栏替换为真实目标网址后再启动采集。', root)
      }
    } catch {
      add('error', 'entry-url-invalid', '入口网址无效', `无法解析网址：${entryUrl.slice(0, 80)}`, root)
    }
  }

  const seenIds = new Set<string>()
  let nodeCount = 0
  let extractCount = 0
  const tapNames = new Set<string>()
  const pendingApiTaps: Array<{ node: ExtractDataNode | ActionNode; tapName: string }> = []

  function checkExtractFields(node: ExtractDataNode): void {
    if (!Array.isArray(node.fields) || node.fields.length === 0) {
      add('error', 'extract-no-fields', '提取数据步骤没有字段', '请先在网页上点选至少 1 个采集字段。', node)
      return
    }
    const seenNames = new Set<string>()
    for (const field of node.fields) {
      const rawName = String(field.name ?? '')
      const name = rawName.trim()
      if (!name) {
        add('error', 'field-name-empty', '字段名称为空', '存在尚未命名的采集字段，请填写字段名或删除该字段。', node)
      } else {
        if (name.toLowerCase() === 'root') {
          add('error', 'field-name-reserved', '字段名使用了系统保留名', `字段「${name}」与系统保留名 Root 冲突，请改名。`, node)
        }
        if (seenNames.has(name)) {
          add('error', 'field-name-duplicate', '字段名称重复', `字段「${name}」出现了多次，请确保每个字段名唯一。`, node)
        }
        seenNames.add(name)
      }
      const extractType = String(field.extractType ?? '')
      const selector = String((field.useRelative ? field.relativeSelector : field.absSelector) ?? '').trim()
      const hasFieldLocator = Boolean(selector || field.semantic?.value?.trim())
      if (!NO_SELECTOR_EXTRACT_TYPES.has(extractType) && !hasFieldLocator) {
        add(
          'error',
          'field-selector-missing',
          `字段「${name || '未命名'}」未设置元素定位`,
          '请回到网页点选该字段，或在字段设置中补充 XPath / CSS 选择器。',
          node
        )
      }
      if (extractType === 'GenerateFixedValue' && !String(field.fixedValue ?? '').trim()) {
        add('warning', 'field-fixed-value-empty', `固定值字段「${name || '未命名'}」为空`, '固定值字段没有填写内容，采集结果将全部为空字符串。', node)
      }
    }
  }

  function checkLoop(node: LoopNode, depth: number): void {
    const lt = node.loopType
    if (lt === 'URLList') {
      const items = Array.isArray(node.items) ? node.items : []
      if (items.length === 0) {
        add('error', 'loop-url-list-empty', '网址循环列表为空', 'URLList 循环至少需要填写 1 条网址。', node)
      } else {
        const badIndex = items.findIndex(item => !/^https?:\/\//i.test(String(item ?? '').trim()))
        if (badIndex >= 0) {
          add(
            'error',
            'loop-url-list-invalid',
            '网址循环列表包含无效网址',
            `第 ${badIndex + 1} 条不是合法的 http(s) 网址：${String(items[badIndex] ?? '').slice(0, 80)}`,
            node
          )
        }
      }
    } else if (lt === 'TextList') {
      const items = Array.isArray(node.items) ? node.items : []
      if (items.length === 0) {
        add('error', 'loop-text-list-empty', '文本循环列表为空', 'TextList 循环至少需要填写 1 条文本。', node)
      }
    } else if (lt === 'VariableItemList' || lt === 'FixedItemList') {
      if (!hasLocator(node.locator)) {
        add('error', 'loop-list-locator-missing', '循环列表未设置元素 XPath', '请点选列表中的任意一项，或填写列表容器的 XPath。', node)
      }
      if (!Array.isArray(node.children) || node.children.length === 0) {
        add('warning', 'loop-list-empty-body', '循环列表内没有步骤', '循环体内没有提取或交互步骤，循环不会产出数据。', node)
      }
    } else if (lt === 'FixedItem') {
      const usingUiPagination = Boolean(opts.pagination)
      const paginationSelector = usingUiPagination
        ? opts.pagination!.selector.trim()
        : String(node.locator?.value ?? '').trim()
      const paginationMode = usingUiPagination
        ? opts.pagination!.mode
        : node.paginationMode === 'smart'
          ? 'smart'
          : 'fixed'
      const maxIterations = usingUiPagination ? opts.pagination!.maxPages : Number(node.maxIterations ?? 10)
      const paginationEnabled = usingUiPagination ? opts.pagination!.enabled : true

      if (paginationEnabled) {
        if (!paginationSelector && !node.locator?.semantic?.value?.trim()) {
          if (paginationMode === 'fixed') {
            add('error', 'pager-selector-missing', '翻页步骤未设置下一页 XPath', '固定翻页模式需要提供下一页按钮的定位器。', node)
          } else {
            add(
              'warning',
              'pager-smart-selector-empty',
              '智能翻页未设置候选 XPath',
              '运行时将尝试自动识别下一页按钮；如识别不准，建议补充一个下一页 XPath 作为起点。',
              node
            )
          }
        }
        if (paginationMode === 'fixed') {
          if (!Number.isFinite(maxIterations) || maxIterations < 1 || maxIterations > 9_999_999) {
            add('error', 'pager-max-invalid', '固定翻页次数无效', '最大翻页次数需为 1–9999999 之间的整数。', node)
          }
        }
      }
      if (!Array.isArray(node.children) || node.children.length === 0) {
        add('warning', 'pager-loop-empty-body', '翻页循环内没有步骤', '循环体内没有提取或点击步骤，翻页不会产出数据。', node)
      }
    }
    for (const child of node.children ?? []) walk(child, depth + 1)
  }

  function walk(node: ActionNode, depth: number): void {
    if (!node || typeof node !== 'object') return
    if (depth > 8) {
      add('error', 'depth-limit', '流程嵌套过深', '工作流最多支持 8 层嵌套，请减少循环或条件层级。')
      return
    }
    nodeCount += 1
    if (nodeCount > 80) {
      add('error', 'node-limit', '步骤数量超出上限', '工作流最多支持 80 个步骤节点。', node)
      return
    }
    if (!node.id || seenIds.has(node.id)) {
      add('error', 'node-id-duplicate', '步骤编号无效或重复', `节点编号「${String(node.id ?? '')}」为空或与其它步骤重复。`, node)
    } else {
      seenIds.add(node.id)
    }

    const kind = String(node.type ?? '')
    if (node.type === 'navigate') {
      if (node.id !== rootId) {
        if (!node.useLoopUrl && !String(node.url ?? '').trim()) {
          add('warning', 'sub-navigate-url-empty', '子页面步骤缺少网址', '详情页导航步骤未填写网址，也未启用循环 URL。', node)
        }
        if (node.useLoopUrl && node.openInNewTab && !String(node.loopUrlField ?? '').trim()) {
          add('warning', 'sub-navigate-loop-field-empty', '详情页未指定 URL 字段', '新标签页打开详情页时未指定循环 URL 字段，将退回使用当前页地址。', node)
        }
      }
      for (const child of node.children ?? []) walk(child, depth + 1)
    } else if (node.type === 'loop') {
      checkLoop(node, depth)
    } else if (node.type === 'extract_data') {
      extractCount += 1
      checkExtractFields(node)
    } else if (node.type === 'extract_api_tap') {
      extractCount += 1
      if (!String(node.tapName ?? '').trim()) {
        add('error', 'api-tap-name-empty', '接口提取步骤缺少嗅探名称', '请选择或填写要消费的接口嗅探 tapName。', node)
      }
      if (!Array.isArray(node.fields) || node.fields.length === 0) {
        add('error', 'api-tap-fields-empty', '接口提取步骤没有字段映射', '请至少配置 1 个 JSON 字段映射。', node)
      } else {
        const seen = new Set<string>()
        for (const fm of node.fields) {
          const name = String(fm.name ?? '').trim()
          if (!name) add('error', 'api-tap-field-name-empty', '接口字段名称为空', '接口字段映射存在空名称。', node)
          if (seen.has(name)) add('error', 'api-tap-field-name-duplicate', '接口字段名称重复', `接口字段「${name}」重复。`, node)
          seen.add(name)
          if (!String(fm.jsonPath ?? '').trim()) {
            add('error', 'api-tap-jsonpath-empty', `接口字段「${name || '未命名'}」缺少 JSONPath`, '请填写 JSONPath 提取表达式，例如 $.data.list[*]。', node)
          }
        }
      }
      pendingApiTaps.push({ node, tapName: String(node.tapName ?? '').trim() })
    } else if (node.type === 'network_tap') {
      const tapName = String(node.tapName ?? '').trim()
      if (!tapName) {
        add('error', 'network-tap-name-empty', '接口嗅探步骤缺少名称', '请填写 tapName，供接口提取步骤引用。', node)
      } else {
        tapNames.add(tapName)
      }
      if (!String(node.urlPattern ?? '').trim()) {
        add('error', 'network-tap-pattern-empty', '接口嗅探步骤缺少 URL 匹配', '请填写要监听的接口 URL 包含文本或通配模式。', node)
      }
    } else if (node.type === 'click') {
      if (!node.useLoopItem && !hasLocator(node.locator)) {
        add('error', 'click-locator-missing', '点击步骤未设置元素定位', '请点选要点击的按钮，或填写 XPath / CSS 选择器。', node)
      }
    } else if (node.type === 'enter_text') {
      if (!hasLocator(node.locator)) {
        add('error', 'enter-text-locator-missing', '输入步骤未设置元素定位', '请点选输入框，或填写 XPath / CSS 选择器。', node)
      }
      if (!node.useLoopText && !String(node.text ?? '').trim()) {
        add('warning', 'enter-text-empty', '输入文本为空', '输入步骤没有填写文本，也未启用循环文本。', node)
      }
    } else if (node.type === 'mouse_over') {
      if (!hasLocator(node.locator)) {
        add('error', 'mouse-over-locator-missing', '悬停步骤未设置元素定位', '请点选要悬停的元素，或填写 XPath / CSS 选择器。', node)
      }
    } else if (node.type === 'switch_combo') {
      if (!hasLocator(node.locator)) {
        add('error', 'switch-combo-locator-missing', '下拉选择步骤未设置元素定位', '请点选下拉框，或填写 XPath / CSS 选择器。', node)
      }
      if (!String(node.optionValue ?? '').trim()) {
        add('warning', 'switch-combo-option-empty', '下拉选项为空', '未指定要选择的 option 值。', node)
      }
    } else if (node.type === 'condition') {
      const branches = node.branches ?? []
      if (branches.length === 0) {
        add('warning', 'condition-no-branches', '条件分支为空', '条件步骤没有任何分支，将直接跳过。', node)
      }
      for (const br of branches) {
        if (br.mode === 'has_element' || br.mode === 'not_has_element') {
          if (!hasLocator(br.locator)) {
            add('error', 'condition-locator-missing', '条件分支缺少元素定位', `分支「${br.name || '未命名'}」判断元素是否存在，但未设置元素定位。`, node)
          }
        } else if (br.mode === 'contains_text' || br.mode === 'not_contains_text') {
          if (!String(br.text ?? '').trim()) {
            add('error', 'condition-text-empty', '条件分支缺少判断文本', `分支「${br.name || '未命名'}」判断页面是否包含文本，但文本为空。`, node)
          }
        }
        if (!Array.isArray(br.children) || br.children.length === 0) {
          add('warning', 'condition-branch-empty', '条件分支内没有步骤', `分支「${br.name || '未命名'}」没有配置子步骤。`, node)
        }
        for (const child of br.children ?? []) walk(child, depth + 1)
      }
    } else if (node.type === 'dismiss_overlay') {
      const selectors = Array.isArray(node.closeSelectors) ? node.closeSelectors.filter(s => s.trim()) : []
      if (!hasLocator(node.locator) && selectors.length === 0) {
        add('warning', 'dismiss-overlay-empty', '弹窗关闭步骤未配置关闭方式', '未设置关闭按钮定位器，也未提供候选关闭选择器。', node)
      }
    } else if (node.type === 'back_page' || node.type === 'break_loop' || node.type === 'complete' || node.type === 'manual_pause') {
      if (node.type === 'manual_pause' && !String(node.note ?? '').trim()) {
        add('info', 'manual-pause-note-empty', '人工暂停未填写提示语', '运行时将显示默认的人工确认提示。', node)
      }
    } else {
      add('error', 'unknown-node-type', '未知步骤类型', `无法识别的节点类型：${kind || '（空）'}`, node)
    }
  }

  walk(root, 1)

  if (extractCount === 0) {
    add('error', 'no-extract-step', '缺少数据提取步骤', '流程中至少需要一个「提取数据」或「接口提取」步骤才能产出数据。')
  } else if ((root.children?.length ?? 0) === 0) {
    add('warning', 'empty-flow', '流程为空', '当前流程只有「打开网页」步骤，尚未添加提取或交互步骤。')
  }

  for (const pending of pendingApiTaps) {
    if (pending.tapName && !tapNames.has(pending.tapName)) {
      add(
        'error',
        'api-tap-dangling',
        '接口提取引用了不存在的嗅探名称',
        `接口提取步骤使用的 tapName「${pending.tapName}」没有对应的「接口嗅探」步骤。`,
        pending.node
      )
    }
  }

  return issues.sort((a, b) => severityRank(a.severity) - severityRank(b.severity))
}

export function countDiagnostics(issues: readonly FlowDiagnostic[]): {
  errors: number
  warnings: number
  infos: number
} {
  let errors = 0
  let warnings = 0
  let infos = 0
  for (const issue of issues) {
    if (issue.severity === 'error') errors += 1
    else if (issue.severity === 'warning') warnings += 1
    else infos += 1
  }
  return { errors, warnings, infos }
}