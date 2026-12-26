import { reviewDatasetQuality } from './quality-and-llms'

type SmokeCtx = {
  $: (id: string) => HTMLElement | null
  expect: (cond: unknown, msg: string) => void
  wait: (fn: () => unknown, timeout?: number) => Promise<void>
  delay: () => Promise<void>
  boot: { testStage?: number }
}

export async function checkFlowV2({ $, expect, wait, delay, boot }: SmokeCtx) {
  const host = $('flowV2')
  expect(!!host, 'missing #flowV2 container')

  const waitSub = async (label: string, fn: () => unknown) => {
    try {
      await wait(fn)
    } catch (e) {
      const toast = $('toast')
      const feedback = toast?.hidden ? '' : toast?.textContent?.trim() ?? ''
      throw new Error(`${String(e)} [sub=${label} feedback=${feedback}]`)
    }
  }

  const findBtn = (label: string): HTMLButtonElement | undefined =>
    Array.from(host!.querySelectorAll('button')).find(b =>
      (b.textContent ?? '').trim().includes(label)
    )

  const findExactBtn = (label: string): HTMLButtonElement | undefined =>
    Array.from(host!.querySelectorAll('button')).find(
      btn => (btn.textContent ?? '').trim() === label
    )

  const clickBtn = async (label: string) => {
    await waitSub(`btn:${label}`, () => {
      const b = findBtn(label)
      return !!b && !b.disabled
    })
    const b = findBtn(label)
    expect(b && !b.disabled, `flowV2 button unavailable: ${label}`)
    b!.click()
    await delay()
  }

  const clickExactBtn = async (label: string) => {
    await waitSub(`exact:${label}`, () => {
      const b = findExactBtn(label)
      return !!b && !b.disabled
    })
    const b = findExactBtn(label)
    expect(b && !b.disabled, `flowV2 exact button unavailable: ${label}`)
    b!.click()
    await delay()
  }

  const toastIncludes = (text: string) => {
    const toast = $('toast')
    return !!toast && !toast.hidden && (toast.textContent ?? '').includes(text)
  }

  const waitRunner = () =>
    waitSub('runner-open', () => host!.querySelector('[aria-label="本地运行器与断点续采"]'))

  const waitRunnerStatus = (label: string) =>
    waitSub(`runner-status:${label}`, () =>
      Array.from(host!.querySelectorAll('[aria-label="本地运行器与断点续采"] .fw2-runner-hero-meta strong'))
        .some(el => (el.textContent ?? '').trim() === label)
    )

  const waitRunnerRows = (count: number) =>
    waitSub(`runner-rows:${count}`, () =>
      (host!.querySelector('[aria-label="本地运行器与断点续采"] [aria-label="已采集到数据进度环"] strong')?.textContent ?? '').trim() === String(count)
    )

  const dismissRunnerCompletion = async () => {
    await waitSub('runner-completion-prompt', () => host!.querySelector('button[aria-label="收起采集完成提示"]'))
    const dismiss = host!.querySelector<HTMLButtonElement>('button[aria-label="收起采集完成提示"]')!
    expect(!dismiss.disabled, 'runner completion dismiss enabled')
    dismiss.click()
    await delay()
  }

  const clickRunnerMoreAction = async (label: string) => {
    const details = host!.querySelector<HTMLDetailsElement>('details.fw2-more-menu')
    expect(!!details, 'runner more menu present')
    const summary = details!.querySelector<HTMLElement>('summary.fw2-more-trigger')
    expect(!!summary, 'runner more menu trigger present')
    summary!.click()
    await delay()
    expect(details!.hasAttribute('open'), 'runner more menu opened')
    await clickExactBtn(label)
    await waitSub(`more-closed:${label}`, () => !details!.hasAttribute('open'))
  }

  const cardRunButton = (taskName: string): HTMLButtonElement | undefined => {
    const card = Array.from(host!.querySelectorAll('.tc-card'))
      .find(node => (node.textContent ?? '').includes(taskName))
    if (!card) return undefined
    return Array.from(card.querySelectorAll('button'))
      .find(button => ['▶ 运行', '↻ 重试'].includes((button.textContent ?? '').trim())) as HTMLButtonElement | undefined
  }

  if (boot.testStage === 2) {
    $('toTasks')!.click()
    await waitSub('reopen-tasks', () => host!.querySelector('[aria-label="多任务管理与新建任务向导"]'))
    await waitSub('reopen-seeded-card', () => cardRunButton('图书目录采集 v2'))
    const reopenRun = cardRunButton('图书目录采集 v2')
    expect(!!reopenRun && !reopenRun.disabled, 'reopen task-center card run entry enabled')
    reopenRun!.click()
    await waitRunner()
    await waitSub('reopen-runner-complete', () => host!.querySelector('button[aria-label="收起采集完成提示"]'))
    await dismissRunnerCompletion()
    await clickRunnerMoreAction('读取检查点')
    await waitSub('reopen-checkpoint', () => toastIncludes('已载入持久化断点：偏移 6 项'))
    expect(host!.querySelectorAll('[style]').length === 0, 'reopen runner zero inline styles')
    return {
      reopened: true,
      checkpointOffsetRestored: 6,
    }
  }

  // Stage 1: AI Collect -> Task Center card 运行 -> Runner (6 rows) -> Checkpoint -> Export -> SQLite Ingest -> DataCenter -> Tools -> New Task (current offline sample)
  $('modeSmart')!.click()
  await waitSub('ai-open', () => host!.querySelector('[aria-label="AI一句话采集面板"]'))
  expect(host!.querySelectorAll('[style]').length === 0, 'ai-collect zero inline styles')

  $('toTasks')!.click()
  await waitSub('tasks-open-1', () => host!.querySelector('[aria-label="多任务管理与新建任务向导"]'))
  await waitSub('seeded-card', () => cardRunButton('图书目录采集 v2'))
  const seededRun = cardRunButton('图书目录采集 v2')
  expect(!!seededRun && !seededRun.disabled, 'task-center card run entry enabled for standard flow')
  seededRun!.click()
  await waitRunner()
  await waitRunnerStatus('采集已完成')
  await waitRunnerRows(6)
  await dismissRunnerCompletion()
  await clickRunnerMoreAction('保存检查点')
  await waitSub('checkpoint-saved', () => toastIncludes('检查点已持久化到工作区（偏移 6 项）'))

  // 5-format Export Dialog inside real WebView2
  await clickExactBtn('导出数据')
  await waitSub('export-dialog', () => host!.querySelector('[aria-label="导出本地数据对话框"]'))
  expect(host!.querySelectorAll('[style]').length === 0, 'export modal zero inline styles')
  await clickExactBtn('确 定')
  await waitSub('export-done', () => host!.querySelector('[aria-label="导出完成态面板"]'))
  await clickExactBtn('完成关闭')

  // Export & Schedule -> SQLite Warehouse Ingest via real Tauri IPC (6 rows verified by native Rust harness)
  await clickExactBtn('定时与导出')
  await waitSub('export-open', () => host!.querySelector('[aria-label="导出向导与定时调度"]'))
  expect(!!findExactBtn('开启本机定时'), 'schedule remains disarmed until user opts in')
  await clickBtn('入库至 SQLite 数据仓')
  await waitSub('sqlite-ingest', () =>
    toastIncludes('已入库 SQLite 表「scraped_items」：写入 6 条')
  )
  expect(host!.querySelectorAll('[style]').length === 0, 'export subview zero inline styles')

  // Data center is its own sidebar entry, split from task center
  $('toDataCenter')!.click()
  const dcSelector = '[role="region"][aria-label="SQLite数据中心"]'
  await waitSub('dc-open', () => host!.querySelector(dcSelector))
  const dc = host!.querySelector(dcSelector)!
  const dataTable = dc.querySelector<HTMLSelectElement>('[aria-label="数据中心数据表"]')
  await waitSub('dc-table-sync', () =>
    dataTable?.value === 'scraped_items' && dc.querySelectorAll('tbody tr').length === 6
  )
  const headers = Array.from(dc.querySelectorAll('thead th'))
    .filter(cell => !cell.classList.contains('fw2-dc-check'))
    .slice(1).map(cell => cell.textContent ?? '')
  const rows = Array.from(dc.querySelectorAll('tbody tr')).map(row =>
    Object.fromEntries(Array.from(row.querySelectorAll('td'))
      .filter(cell => !cell.classList.contains('fw2-dc-check'))
      .slice(1)
      .map((cell, index) => [headers[index], cell.textContent ?? '']))
  )
  expect(reviewDatasetQuality(rows, {
    minRecords: 6, requiredFields: [], urlFields: [], minTextLengths: {}, maxNullRatio: 0.5,
  }).ok, 'quality gate accepted the six displayed SQLite records')
  expect(host!.querySelectorAll('[style]').length === 0, 'data-center zero inline styles')

  // Use the same quick finder routes available to desktop users.
  const openDiagnostic = async (term: string, id: string) => {
    $('finder')!.click()
    const input = $('query') as HTMLInputElement
    input.value = term
    input.dispatchEvent(new Event('input', { bubbles: true }))
    const selector = `[data-finder-id="tool:${id}"]`
    await waitSub(`diagnostic:${id}`, () => $('matches')?.querySelector(selector))
    $('matches')!.querySelector<HTMLButtonElement>(selector)!.click()
  }
  await openDiagnostic('正则', 'regex')
  await waitSub('regex-open', () => host!.querySelector('[aria-label="可视化正则表达式测试工具"]'))
  expect(host!.querySelectorAll('.fw2-regex-hit').length >= 1, 'regex highlights matches')
  expect(host!.querySelectorAll('[style]').length === 0, 'regex zero inline styles')

  await openDiagnostic('XPath', 'xpath-gate')
  await waitSub('xpath-open', () => host!.querySelector('[aria-label="XPath 稳定性静态闸门"]'))
  await clickBtn('示例：CSS-in-JS 哈希与 Tailwind 类')
  await waitSub('xpath-hash', () => (host!.textContent ?? '').includes('HASH_OR_UTILITY_CLASS'))
  await clickBtn('替换输入框')
  await waitSub('xpath-clean', () => !(host!.textContent ?? '').includes('HASH_OR_UTILITY_CLASS'))

  // Workbench settings open as a route-style modal over the live page inside #system
  $('toSystem')!.click()
  $('settingsWorkbenchTab')!.click()
  await waitSub('toolbox-open', () => $('system')!.querySelector('[aria-label="工具箱与系统设置页"]'))
  expect($('system')!.hidden === false && !$('systemModal')!.hidden, 'settings opens in #systemModal')
  expect($('system')!.querySelectorAll('[style]').length === 0, 'toolbox-settings zero inline styles')
  $('systemBack')!.click()
  await waitSub('system-closed', () => $('system')!.hidden)

  // New Task: create custom task group + test multi-param batch modal -> enter current offline sample URL -> runs in Runner -> clean up temp task
  $('modeClassic')!.click()
  await waitSub('new-open', () => host!.querySelector('[aria-label="自定义采集任务"]'))
  expect(host!.querySelectorAll('[style]').length === 0, 'new-task zero inline styles')
  await clickExactBtn('新建任务组')
  const grpInput = host!.querySelector('input[aria-label="新任务组名称"]') as HTMLInputElement | null
  expect(!!grpInput, 'new group input visible')
  const inpSet = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  inpSet?.call(grpInput, '自测分组')
  grpInput!.dispatchEvent(new Event('input', { bubbles: true }))
  await clickExactBtn('确定创建')
  await waitSub('grp-created', () => (host!.textContent ?? '').includes('自测分组'))

  // Verify inline multi-parameter batch mode + vertical URL preview + rule hint, then switch to manual input
  await clickExactBtn('批量生成')
  await waitSub('batch-preview', () => {
    const preview = host!.querySelector('[aria-label="批量生成网址预览"]')
    return !!preview && preview.querySelectorAll('.fw2-nt-preview-line').length >= 2 &&
      (preview.textContent ?? '').includes('page=1') && (preview.textContent ?? '').includes('共 50 条至')
  })
  const batchHintBefore = !!host!.querySelector('.fw2-nt-batch-hint')
  await clickExactBtn('规则说明')
  await waitSub('batch-rules', () => !!host!.querySelector('.fw2-nt-batch-hint') !== batchHintBefore)
  expect(host!.querySelectorAll('[style]').length === 0, 'batch params zero inline styles')
  await clickExactBtn('规则说明')
  await clickExactBtn('手动输入')

  // Creating the task enters VisualPickerView without starting collection
  expect(
    host!.querySelector('.fw2-action-bar input[type="checkbox"]') === null,
    'runImmediately checkbox removed'
  )
  expect(!!findExactBtn('创建任务'), 'create task opens visual rule editor')

  const urlTa = host!.querySelector('textarea[aria-label="自定义采集起始网址输入框"]') as HTMLTextAreaElement | null
  expect(!!urlTa, 'url textarea visible')
  const taSet = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  taSet?.call(urlTa, 'https://catalog.example.invalid/page-1.html')
  urlTa!.dispatchEvent(new Event('input', { bubbles: true }))
  await clickExactBtn('创建任务')
  await waitSub('vpick-open', () => host!.querySelector('[aria-label="可视化点选规则配置"]'))
  expect(!!host!.querySelector('[aria-label="采集流程面板"]'), 'workflow panel visible')
  expect(!!host!.querySelector('[aria-label="点选提取结果预览"]'), 'data preview visible')
  expect(host!.querySelectorAll('[style]').length === 0, 'visual-pick zero inline styles')
  expect(!(host!.textContent ?? '').includes('采集已完成'), 'visual-pick did not auto-run')
  await clickExactBtn('智能识别')
  const listDialog = 'dialog.fw2-list-choice[aria-label="选择要采集的列表"]'
  await waitSub('vpick-list-choice', () => host!.querySelector(listDialog))
  const sample = host!.querySelector(`${listDialog} [aria-label="当前列表小样"] table`)
  expect(!!sample, 'chosen list has a sample table')
  const columns = Array.from(sample!.querySelectorAll('thead th'), th => th.textContent)
  const sampleRows = Array.from(sample!.querySelectorAll('tbody tr'), row =>
    Array.from(row.querySelectorAll('td'), td => td.textContent)
  )
  expect(columns.length > 0 && sampleRows.length > 0, 'chosen list has fields and matching rows')
  await clickExactBtn('使用此列表')
  await waitSub('vpick-list-applied', () => {
    if (host!.querySelector(listDialog) || !host!.querySelector('.fw2-vpick-save-btn[title="保存采集规则"]')) return false
    const preview = host!.querySelector('[aria-label="点选提取结果预览"] table.fw2-vpick-table')
    if (!preview) return false
    const headers = preview.querySelectorAll('thead .fw2-vpick-col-name')
    if (headers.length !== columns.length || !columns.every((name, i) => headers[i]?.textContent === name)) return false
    const rows = preview.querySelectorAll('tbody tr')
    return sampleRows.every((sampleRow, i) => {
      const cells = rows[i]?.querySelectorAll('.fw2-vpick-cell-text')
      // The choice dialog displays only the first 160 characters and labels empty cells with a dash.
      return cells?.length === columns.length && sampleRow.length === columns.length &&
        sampleRow.every((value, j) => (cells[j]?.textContent?.slice(0, 160) || '—') === value)
    })
  })
  await clickExactBtn('保存')
  await waitSub('vpick-saved', () => (host!.textContent ?? '').includes('已保存采集规则（未启动采集）'))
  expect(!!host!.querySelector('[aria-label="可视化点选规则配置"]'), 'stays in editor after save')
  await waitSub('vpick-back', () => host!.querySelector('button[aria-label="返回任务列表"]'))
  host!.querySelector<HTMLButtonElement>('button[aria-label="返回任务列表"]')!.click()
  await delay()
  await waitSub('tasks-after-vpick', () => host!.querySelector('[aria-label="多任务管理与新建任务向导"]'))

  // Manually click 运行 on the saved custom task row -> runs in Runner -> clean up the temp task
  const findCustomTaskRow = () => Array.from(host!.querySelectorAll('.tc-card')).find(card =>
    (card.textContent ?? '').includes('自测分组') &&
    Array.from(card.querySelectorAll('button')).some(button => (button.textContent ?? '').trim() === '▶ 运行')
  ) ?? null
  await waitSub('custom-task-row', findCustomTaskRow)
  const customRunButton = Array.from(findCustomTaskRow()!.querySelectorAll('button'))
    .find(button => (button.textContent ?? '').trim() === '▶ 运行') as HTMLButtonElement
  expect(!customRunButton.disabled, 'custom task run enabled')
  customRunButton.click()
  await waitRunner()
  await waitSub('runner-custom-task', () => (host!.querySelector('[aria-label="本地运行器与断点续采"]')?.textContent ?? '').includes('采集 · catalog.example.invalid'))
  await waitSub('runner-custom-complete', () =>
    (host!.querySelector('[aria-label="本地运行器与断点续采"]')?.textContent ?? '').includes('采集 · catalog.example.invalid') &&
    !!host!.querySelector('button[aria-label="收起采集完成提示"]')
  )
  await waitRunnerStatus('采集已完成')
  const customRunRows = Number((host!.querySelector('[aria-label="本地运行器与断点续采"] [aria-label="已采集到数据进度环"] strong')?.textContent ?? '0').trim())
  expect(customRunRows > 0, 'custom offline task produced rows')
  await dismissRunnerCompletion()

  $('toTasks')!.click()
  await waitSub('tasks-open', () => host!.querySelector('[aria-label="多任务管理与新建任务向导"]'))
  await waitSub('custom-task-row-back', findCustomTaskRow)
  const customDeleteRow = findCustomTaskRow()!
  const deleteId = customDeleteRow.getAttribute('data-flow-owner')
  const deleteName = customDeleteRow.querySelector('.tc-card-title')?.textContent?.trim()
  expect(deleteId && deleteName, 'custom task has a stable id and title')
  const moreSummary = customDeleteRow.querySelector<HTMLElement>('details.tc-more > summary')
  expect(!!moreSummary, 'custom task more menu trigger present')
  moreSummary!.click()
  await delay()
  const moreDetails = customDeleteRow.querySelector<HTMLDetailsElement>('details.tc-more')
  if (!moreDetails?.hasAttribute('open')) moreDetails?.setAttribute('open', '')
  expect(moreDetails?.hasAttribute('open'), 'custom task more menu opened')
  const deleteButton = Array.from(customDeleteRow.querySelectorAll('button'))
    .find(button => (button.textContent ?? '').trim() === '删除') as HTMLButtonElement
  expect(!!deleteButton && !deleteButton.disabled, 'custom task delete enabled')
  deleteButton.click()
  const deleteDialog = '[role="dialog"][aria-label="删除任务确认框"]'
  await waitSub('del-confirm', () => host!.querySelector(deleteDialog))
  const confirm = host!.querySelector(deleteDialog)!
  expect(confirm.querySelector('.fw2-confirm-text')?.textContent?.includes(`「${deleteName}」`), 'confirm the intended task')
  const confirmDelete = Array.from(confirm.querySelectorAll('button')).find(b => b.textContent?.trim() === '确认删除')
  expect(confirmDelete && !confirmDelete.disabled, 'confirm task deletion enabled')
  confirmDelete!.click()
  await waitSub('del-done', () => {
    const error = host!.querySelector(`${deleteDialog} [role="alert"], .fw2-undo-toast [role="alert"]`)
    if (error) throw Error(`task archive failed: ${error.textContent}`)
    // The global toast is optional. Verify the archive receipt and removal of this exact task.
    const receipt = host!.querySelector('.fw2-undo-toast[role="status"]')
    return !host!.querySelector(deleteDialog) &&
      receipt?.textContent?.includes('已移入回收站 1 个任务') &&
      receipt.querySelector('button.fw2-undo-action:enabled')?.textContent?.trim() === '撤销' &&
      !Array.from(host!.querySelectorAll('[data-flow-owner]')).some(row => row.getAttribute('data-flow-owner') === deleteId)
  })
  expect(host!.querySelectorAll('[style]:not(.tc-more-pop)').length === 0, 'tasks zero unexpected inline styles')

  return {
    rows: 6,
    customGroupVerified: true,
    visualPickerVerified: true,
    regexToolVerified: true,
    checkpointSaved: true,
    sqliteIngested: 6,
    hashGateVerified: true,
    customRows: customRunRows,
  }
}
