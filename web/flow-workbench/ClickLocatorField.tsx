import { useEffect, useId, useRef, useState } from 'react'
import { Button, Dialog } from '../primitives'
import type { ActionNode, LoopNode, SelectorKind, WorkflowDocV2 } from './dsl-types'
import { ordinaryPagerLocator } from './ordinary-pager-locator'

export type ClickLocatorState = 'empty' | 'invalid' | 'mismatch' | 'ok'

export type ClickLocatorAssessment = {
  state: ClickLocatorState
  message: string
  normalized: string | null
  pagerTarget: string | null
}

// Mirrors ordinary-task-projection nextLoc(): the click step and its outer pager must resolve to the same target.
export function ordinaryClickLocator(kind: SelectorKind, raw: string, declaredAppend: boolean): string | null {
  const value = raw.trim()
  if (!value) return null
  return ordinaryPagerLocator(kind, value, declaredAppend)
}

export function assessClickLocator(input: {
  kind: SelectorKind
  selector: string
  useLoopItem: boolean
  ajaxLoad: boolean
  pagerKind: SelectorKind
  pagerSelector: string
  declaredAppend: boolean
}): ClickLocatorAssessment {
  const { kind, selector, useLoopItem, ajaxLoad, pagerKind, pagerSelector, declaredAppend } = input
  const label = kind === 'xpath' ? '元素XPath' : '元素CSS选择器'
  const value = selector.trim()
  if (!value) {
    return {
      state: 'empty',
      message:
        kind === 'xpath'
          ? '未填写元素XPath：请填写以 // 开头的受支持 XPath，例如 //a[@class="next"]；点问号查看范围与示例。'
          : '未填写元素CSS选择器：例如 .next 或 nav a.next；点问号查看范围与示例。',
      normalized: null,
      pagerTarget: null,
    }
  }
  const normalized = ordinaryClickLocator(kind, value, declaredAppend)
  if (!normalized) {
    return {
      state: 'invalid',
      message:
        kind === 'xpath'
          ? '定位格式不受支持：仅支持 // 开头的有限静态 XPath（白名单标签 + 固定 id/class，最多 4 级）；不支持任意函数、序号或其它属性；已声明翻页控件可采用点选生成的固定模板。点问号查看示例。'
          : '定位格式不受支持：仅支持白名单标签、.class、#id（或固定 [id]/[class]）及最多 4 级空格 / > 组合；不支持伪类、通配属性或其它标签。点问号查看示例。',
      normalized: null,
      pagerTarget: null,
    }
  }
  const pagerRaw = pagerSelector.trim()
  const pagerTarget = pagerRaw ? ordinaryClickLocator(pagerKind, pagerRaw, declaredAppend) : null
  if (!pagerRaw || !pagerTarget) {
    return {
      state: 'mismatch',
      message: '与分页目标不一致：外层循环翻页尚未设置可用的下一页定位；请先在循环翻页步骤填写并应用分页目标。',
      normalized,
      pagerTarget: null,
    }
  }
  if (normalized !== pagerTarget) {
    return {
      state: 'mismatch',
      message: `与分页目标不一致：当前点击定位解析为 ${normalized}，外层翻页目标为 ${pagerTarget}；两者需指向同一元素。`,
      normalized,
      pagerTarget,
    }
  }
  if (!useLoopItem) {
    return {
      state: 'mismatch',
      message:
        kind === 'xpath'
          ? '与分页目标不一致：作用范围当前不是「拼接循环项XPath」；普通点击翻页必须勾选「拼接循环项XPath」。'
          : '与分页目标不一致：作用范围当前不是「相对循环项CSS」；普通点击翻页必须勾选「相对循环项CSS」。',
      normalized,
      pagerTarget,
    }
  }
  if (ajaxLoad) {
    return {
      state: 'mismatch',
      message: '与分页目标不一致：普通运行只支持与循环翻页一致的下一页链接，不支持 AJAX 加载点击，请取消「AJAX 加载」。',
      normalized,
      pagerTarget,
    }
  }
  return {
    state: 'ok',
    message: `静态校验通过：${label}格式受支持且与分页目标一致；这只是本地格式与一致性校验，尚未执行网页点击。`,
    normalized,
    pagerTarget,
  }
}

export function enclosingPagerLoop(doc: WorkflowDocV2, clickId: string): LoopNode | null {
  function walk(node: ActionNode, pager: LoopNode | null): LoopNode | null {
    if (node.id === clickId) return pager
    const nextPager = node.type === 'loop' && node.loopType === 'FixedItem' ? node : pager
    if (node.type === 'navigate' || node.type === 'loop') {
      for (const child of node.children) {
        if (child.id === clickId) return nextPager
        const found = walk(child, nextPager)
        if (found) return found
      }
    } else if (node.type === 'condition') {
      for (const branch of node.branches) {
        for (const child of branch.children) {
          if (child.id === clickId) return nextPager
          const found = walk(child, nextPager)
          if (found) return found
        }
      }
    }
    return null
  }
  return walk(doc.root, null)
}

function LocatorHelpContent(props: { kind: SelectorKind }) {
  const { kind } = props
  if (kind === 'css') {
    return (
      <>
        <div className="fw2-vpick-r85-help-title">支持范围（仅普通静态运行时）</div>
        <ul className="fw2-vpick-r85-help-list">
          <li>整段不超过 120 字符；每段只能由白名单标签、<code>.class</code>、<code>#id</code> 或固定 <code>[id="值"]</code> / <code>[class="值"]</code> 组成，最多 4 段。</li>
          <li>段间只用空格（后代）或 <code> &gt; </code>（子元素）；不支持伪类、通配属性、兄弟选择器、逗号并集或其它标签。</li>
          <li>白名单标签：a、article、main、nav、section、ul、ol、li、table、tbody、tr、td、p、div、span、h1–h6、strong、time；仅当外层翻页已声明追加目标时，才额外接受 <code>button.类名</code>。</li>
        </ul>
        <div className="fw2-vpick-r85-help-title">可用示例</div>
        <ul className="fw2-vpick-r85-help-list">
          <li><code>a.next</code>、<code>nav a[id="next"]</code>、<code>div.pager &gt; a#next</code></li>
        </ul>
        <div className="fw2-vpick-r85-help-title">不可用示例</div>
        <ul className="fw2-vpick-r85-help-list">
          <li><code>a:last-child</code>、<code>a[rel="next"]</code>、<code>div a, span b</code></li>
        </ul>
        <div className="fw2-vpick-r85-help-title">与分页目标和预览的关系</div>
        <ul className="fw2-vpick-r85-help-list">
          <li>点击步骤必须与外层循环翻页的下一页定位解析为同一目标；勾选“相对循环项CSS”，且不能启用 AJAX 加载。</li>
          <li>填写后可在编辑器下方“核对定位样本”里用已取快照或本地 HTML 核对命中；只读静态样本，不点击、不访问新页面、不执行脚本，不扩大执行权限。</li>
        </ul>
      </>
    )
  }
  return (
    <>
      <div className="fw2-vpick-r85-help-title">支持范围（仅普通静态运行时）</div>
      <ul className="fw2-vpick-r85-help-list">
        <li>必须以 <code>//</code> 开头，整段不超过 160 字符；不支持轴、通用函数与并集。</li>
        <li>每一级只能是白名单标签（a、article、main、nav、section、ul、ol、li、table、tbody、tr、td、p、div、span、h1–h6、strong、time），最多 4 级，级间用 <code>/</code> 或 <code>//</code>。</li>
        <li>每级可追加一个固定条件 <code>[@id="值"]</code> 或 <code>[@class="值"]</code>；值只能是单个字母/下划线开头的标识符，不支持空格多类、通配、其它属性或 <code>[1]</code> 位置序号。</li>
        <li>不支持任意动态表达式，例如 <code>text()</code>、<code>starts-with()</code>、<code>following-sibling</code>。仅已声明的同一翻页控件，支持点选产生的固定 class 标记 XPath；普通运行仍使用原 CSS 定位。</li>
      </ul>
      <div className="fw2-vpick-r85-help-title">可用示例</div>
      <ul className="fw2-vpick-r85-help-list">
        <li><code>{'//a[@class="next"]'}</code> → 等价 <code>a[class="next"]</code></li>
        <li><code>{'//nav/a[@id="next"]'}</code> → 等价 <code>nav &gt; a[id="next"]</code></li>
        <li><code>{'//div[@id="pager"]/a'}</code> → 等价 <code>div[id="pager"] &gt; a</code></li>
      </ul>
      <div className="fw2-vpick-r85-help-title">不可用示例</div>
      <ul className="fw2-vpick-r85-help-list">
        <li><code>{'//a[contains(text(),"下一页")]'}</code>、<code>{'//a[1]'}</code>、<code>{'//a[@rel="next"]'}</code></li>
      </ul>
      <div className="fw2-vpick-r85-help-title">与分页目标和预览的关系</div>
      <ul className="fw2-vpick-r85-help-list">
        <li>点击步骤必须与外层循环翻页的下一页定位解析为同一目标；勾选“拼接循环项XPath”，且不能启用 AJAX 加载。</li>
        <li>填写后可在编辑器下方“核对定位样本”里用已取快照或本地 HTML 核对命中；只读静态样本，不点击、不访问新页面、不执行脚本，不扩大执行权限。</li>
      </ul>
    </>
  )
}

export function ClickLocatorField(props: {
  kind: SelectorKind
  value: string
  onChange: (value: string) => void
  assessment: ClickLocatorAssessment
}) {
  const { kind, value, onChange, assessment } = props
  const inputId = useId()
  const hintId = useId()
  const helpId = useId()
  const helpButtonRef = useRef<HTMLButtonElement | null>(null)
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const [helpOpen, setHelpOpen] = useState(false)
  const label = kind === 'xpath' ? '元素XPath' : '元素CSS选择器'

  useEffect(() => {
    const dialog = dialogRef.current
    if (!helpOpen || !dialog || dialog.open) return
    if (typeof dialog.showModal === 'function') {
      try {
        dialog.showModal()
        return
      } catch {
        // Fall back to a non-modal dialog if the browser refuses showModal.
      }
    }
    dialog.setAttribute('open', '')
  }, [helpOpen])

  function closeHelp() {
    const dialog = dialogRef.current
    if (dialog?.open) dialog.close()
    setHelpOpen(false)
    requestAnimationFrame(() => helpButtonRef.current?.focus())
  }

  return (
    <div className="fw2-vpick-field-label fw2-vpick-r85-locator-field">
      <div className="fw2-vpick-r85-field-head">
        <label htmlFor={inputId}>{label}</label>
        <button
          ref={helpButtonRef}
          type="button"
          className="fw2-vpick-icon-btn fw2-vpick-r85-help-btn"
          aria-label={`${label}帮助`}
          title={`查看${label}支持范围与示例`}
          aria-expanded={helpOpen}
          aria-controls={helpId}
          onClick={() => setHelpOpen(true)}
        >
          ?
        </button>
      </div>
      <input
        id={inputId}
        aria-label="点击元素选择器"
        aria-invalid={assessment.state !== 'ok'}
        aria-describedby={hintId}
        value={value}
        onChange={event => onChange(event.target.value)}
        placeholder={kind === 'xpath' ? "//a[@class='next']" : 'a.next'}
        spellCheck={false}
        autoComplete="off"
      />
      <div id={hintId} role="status" className="fw2-vpick-r85-hint" data-state={assessment.state}>
        {assessment.message}
      </div>
      {helpOpen && (
        <Dialog
          ref={dialogRef}
          id={helpId}
          size="sm"
          aria-label={`${label}帮助`}
          title={`${label}帮助`}
          footer={
            <Button type="button" variant="secondary" size="sm" onClick={closeHelp}>
              关闭
            </Button>
          }
          onCancel={event => {
            event.preventDefault()
            closeHelp()
          }}
          onClose={() => {
            setHelpOpen(false)
            helpButtonRef.current?.focus()
          }}
          onClick={event => {
            if (event.target === dialogRef.current) closeHelp()
          }}
        >
          <div className="fw2-vpick-r85-help-body">
            <LocatorHelpContent kind={kind} />
          </div>
        </Dialog>
      )}
    </div>
  )
}

export function PagerLocatorHelp({kind}:{kind:SelectorKind}){
 const button=useRef<HTMLButtonElement>(null),dialog=useRef<HTMLDialogElement>(null),id=useId(),[open,setOpen]=useState(false)
 useEffect(()=>{if(open&&dialog.current&&!dialog.current.open)dialog.current.showModal()},[open])
 function close(){if(dialog.current?.open)dialog.current.close();setOpen(false);requestAnimationFrame(()=>button.current?.focus())}
 return <><button ref={button} type="button" className="fw2-vpick-icon-btn fw2-vpick-r85-help-btn" aria-label="循环翻页定位帮助" aria-expanded={open} aria-controls={id} onClick={()=>setOpen(true)}>?</button>
 {open&&<Dialog ref={dialog} id={id} size="sm" title="循环翻页定位帮助" aria-label="循环翻页定位帮助" onClose={()=>{setOpen(false);button.current?.focus()}} onCancel={e=>{e.preventDefault();close()}} footer={<Button type="button" variant="secondary" size="sm" onClick={close}>关闭</Button>}><div className="fw2-vpick-r85-help-body"><LocatorHelpContent kind={kind}/><p>点选只采用已经核实的发布方翻页控件与路径；转换为 XPath 不访问下一页，也不改变页数。</p></div></Dialog>}</>
}