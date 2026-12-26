import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useId,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type ReactNode,
} from 'react'
import { EmptyState } from '../primitives'
import {freshFieldPlan} from './ordinary-fresh-preview'
import {FreshDeclaredPreview} from './FreshDeclaredPreview'
import {declaredList} from './declared-list-recognition'
import {appendGrantedFields,setDeclaredPager,type GrantedView} from './ordinary-view-fields'
import {OrdinaryPageView,type PageViewControl,type OwnedPreview} from './OrdinaryPageView'
import {OrdinaryPagerRevision} from './OrdinaryPagerRevision'
import type {ElementCursor} from './ordinary-element-facts'
import {pickedPagerCSS} from './ordinary-picked-pager-xpath'
import {adoptDeclaredPagerXPath} from './ordinary-adopt-pager-xpath'
import {pickedListCSS,pickedListXPath} from './ordinary-picked-list-xpath'
import type {ElementCheck} from './CurrentElementFacts'
import {beginPagerRevision,revisePager,type PagerRevision} from './ordinary-pager-revision'
import { visibleDraft } from '../visible-picker'
import type { ActionNode, CleanerOp, CleanerType, ExtractField, FlowSample, PaginationMode, SelectorKind, TriggerRule, WorkflowDocV2 } from './dsl'
import { appendPickedFieldToLiveFlow, pickedSelectionToFlowV2 } from './live-pick'
import { evaluateOfflineSample } from './offline-eval'
import type { FlowTaskRecord } from './task-library'
import { attachDetailSubflowToWorkflow, attachLoopInteractionToWorkflow } from './smart-xpath-chain'
import { moveFlowNode, locateParent } from './flow-tree-edit'
import {sampleLocalTime} from './ordinary-sample-clock'
import {ordinaryFieldLinks,renameLinkedFields} from './ordinary-field-links'
import {OrdinaryLinkedFieldName} from './OrdinaryLinkedFieldName'
import {ordinaryDuplicateName,localLiteralFieldCopy,localOptionalFieldCopy,ordinaryMetaFieldCopy,ordinaryMetaDuplicateName,ordinarySameTaskFieldCopySource,ordinaryTitleStep,renameTreeNode} from './ordinary-tree'
import {OrdinaryStepTitle} from './OrdinaryStepTitle'
import {PreviewHeaderMenu} from './PreviewHeaderMenu'
import {reviewSampleDuplicates} from './ordinary-sample-dedup'
import {LocalLocatorInspector} from './LocalLocatorInspector'
import {LocalOptionalWait} from './LocalOptionalWait'
import {LocalRuleReview} from './LocalRuleReview'
import {EditorFieldTransfer} from './EditorFieldTransfer'
import {SnapshotReviewPane} from './SnapshotReviewPane'
import {ordinaryAddress,ordinaryWaitAfterEligible,projectOrdinary} from './ordinary-task-projection'
import {ordinaryViewportFieldBlockReason} from './ordinary-viewport-field-guard'
import {OrdinarySeedField,ordinarySeedList} from './OrdinarySeedField'
import {canManuallyReview} from './ordinary-manual-fields'
import {OrdinarySaveHint,showOrdinaryHintInSlot} from './OrdinarySaveHint'
import {isOrdinaryRule,useRuleReceipt,type OrdinaryRuleWriter} from './ordinary-rule-receipt'
import {OrdinaryJsonEditor} from './OrdinaryJsonEditor'
import {publicJsonIntent} from './ordinary-json-rule'
import {SampleDedupForm} from './SampleDedupForm'
import {PreviewFieldGroups} from './PreviewFieldGroups'
import {useSampleRows,SampleRowCards,sampleRowText,retainSampleRows} from './OrdinarySampleRows'
import './ordinary-sample-rows.css'
import { ExistingOrdinaryPagingExit } from './OrdinaryPagingExit'
import {OrdinaryViewportOptions} from './OrdinaryViewportOptions'
import { OrdinaryScrollReview, clearScrollReviewPlan } from './OrdinaryScrollReview'
import type {DetachedCut} from './ordinary-detached-cut'
import { OrdinaryTreeControls } from './OrdinaryTreeControls'
import './ordinary-tree.css'
import {copiedOutlineId} from './outline-copy'
import {OutlineCopyTools} from './OutlineCopyTools'
import type { FlowDropPosition } from './flow-tree-edit'
import {
  applyAllStepSettings,
  applyFieldEditsToDoc,
  makeTriggerRule,
  preserveQueryUrl,
  soleOrdinaryReplacement,
  readStepSettings,
  summarizeWorkflowDoc,
  updateListLocator,
} from './visual-picker-doc'
import type { EditorStepKey, StepSettingsSnapshot } from './visual-picker-doc'
import { getAppSettings } from './app-settings-store'
import { countDiagnostics, diagnoseWorkflowDoc } from './flow-diagnostics'
import {
  isGenericAutoFieldName,
  localizeFieldName,
  localizePickedFieldName,
  readStoredFieldNameLang,
  storeFieldNameLang,
  suggestSmartFieldName,
  uniqueSmartFieldName,
  type FieldNameLang,
} from './smart-field-name'
import { stageLists, type ReviewedList, type StagedLists } from './list-choice'
import {saveLocalRecognitionFeedback,exportLocalRecognitionReport} from './LocalRecognitionFeedback'
import { ListChoiceDialog } from './ListChoiceDialog'
import { DetailSamplePane } from './DetailSamplePane'
import {ScopedPreviewExport,detailCountLabel,usablePreviewNames,type PreviewDetailReceipt} from './ScopedPreviewExport'
import {htmlEligible,readHtml,writeHtml,forgetHtml,type HtmlEdit} from './ordinary-html-edit-session'
import { FieldMatchReview } from './FieldMatchReview'
import {CleanerOrder} from './CleanerOrder'
import { detailRecipe, isDetailLink } from './detail-sample'
import './visual-picker.css'
import { ClickLocatorField, PagerLocatorHelp, assessClickLocator, enclosingPagerLoop } from './ClickLocatorField'
import './visual-picker-r85.css'
import './visual-picker-editor-layout.css'
import {
  DEFAULT_VISUAL_PICKER_COLUMN_STEP,
  DEFAULT_VISUAL_PICKER_LOWER_STEP,
  VisualPickerEditorSplitter,
  type VisualPickerSplitStep,
} from './VisualPickerEditorSplit'

// 流程诊断暂时下线（保留 flow-diagnostics.ts 与面板样式，置 true 即可恢复）。
const FLOW_DIAGNOSTICS_ENABLED = false

// Monotonic across remounts: src/web_lab/native.rs ignores seq <= state.seq.
let globalWebLabSeq = 0
const nextWebLabSeq = () => ++globalWebLabSeq

function isRealHttpUrl(raw: string): boolean {
  const trimmed = raw.trim()
  return /^https?:\/\//i.test(trimmed) && !/\.(local|invalid)\b/i.test(trimmed)
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function hasStepId(node: ActionNode | undefined, targetId: string): boolean {
  if (!node) return false
  if (node.id === targetId) return true
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      if (hasStepId(child, targetId)) return true
    }
  }
  if (node.type === 'condition') {
    for (const branch of node.branches) {
      for (const child of branch.children) {
        if (hasStepId(child, targetId)) return true
      }
    }
  }
  return false
}

function guessSelectorKind(sel: string, fallback: SelectorKind): SelectorKind {
  const t = sel.trim()
  if (!t) return fallback
  return t.startsWith('//') || t.startsWith('(') ? 'xpath' : 'css'
}

function localizePickValue(raw: unknown, lang: FieldNameLang): unknown {
  if (!raw || typeof raw !== 'object') return raw
  const rec = raw as Record<string, unknown>
  const selection = rec.selection
  if (!selection || typeof selection !== 'object') return raw
  const sel = selection as Record<string, unknown>
  const rawNames = Array.isArray(sel.fieldNames) ? sel.fieldNames : []
  const rawMeta = Array.isArray(sel.fieldMeta) ? sel.fieldMeta : []
  const rawFields = Array.isArray(sel.fields) ? sel.fields : []
  const rawRows = Array.isArray(sel.rows) ? sel.rows : []
  const count = Math.max(rawNames.length, rawMeta.length, rawFields.length)
  if (count === 0) return raw
  const fieldNames: string[] = []
  const nameMap = new Map<string, string>()
  const fieldMeta = rawMeta.map(entry => (entry && typeof entry === 'object' ? { ...(entry as Record<string, unknown>) } : entry))
  for (let i = 0; i < count; i++) {
    const meta =
      rawMeta[i] && typeof rawMeta[i] === 'object'
        ? (rawMeta[i] as { name?: unknown; extract?: unknown; attribute?: unknown; selector?: unknown })
        : undefined
    const selector =
      meta?.selector && typeof meta.selector === 'object'
        ? String((meta.selector as { value?: unknown }).value ?? '')
        : ''
    const extractRaw = String(meta?.extract ?? 'text').toLowerCase()
    const attribute = typeof meta?.attribute === 'string' ? meta.attribute : ''
    let extractType = 'ExtractText'
    if (extractRaw === 'href') extractType = 'ExtractHref'
    else if (extractRaw === 'src') extractType = 'ExtractSrc'
    else if (extractRaw === 'html' || extractRaw === 'innerhtml' || extractRaw === 'outerhtml') extractType = 'ExtractHtml'
    else if (extractRaw === 'value') extractType = 'ExtractValue'
    else if (extractRaw === 'attribute') extractType = 'ExtractCustomizeField'
    const values = rawRows
      .map(row => {
        if (!row || typeof row !== 'object') return ''
        const vals = (row as { values?: unknown }).values
        return Array.isArray(vals) ? String(vals[i] ?? '') : ''
      })
      .filter(v => v.trim().length > 0)
    const sourceName = String(rawNames[i] ?? meta?.name ?? '')
    const localized = localizePickedFieldName(sourceName, lang, {
      selector,
      extractType,
      attribute,
      values,
    })
    fieldNames.push(localized)
    if (sourceName && !nameMap.has(sourceName)) nameMap.set(sourceName, localized)
    if (fieldMeta[i] && typeof fieldMeta[i] === 'object') {
      ;(fieldMeta[i] as Record<string, unknown>).name = localized
    }
  }
  // Metadata is optional. Do not invent an empty array or sanitize away a malformed value.
  let localizedRec: Record<string, unknown> = { ...rec, selection: { ...sel, fieldNames, ...(Array.isArray(sel.fieldMeta) ? { fieldMeta } : {}) } }
  const remapName = (value: string): string => nameMap.get(value) ?? value
  const loopClick = rec.loopClick
  if (loopClick && typeof loopClick === 'object') {
    const lc = loopClick as Record<string, unknown>
    if (typeof lc.linkField === 'string') {
      localizedRec = { ...localizedRec, loopClick: { ...lc, linkField: remapName(lc.linkField) } }
    }
  }
  const mouseAction = rec.mouseAction
  if (mouseAction && typeof mouseAction === 'object') {
    const ma = mouseAction as Record<string, unknown>
    if (typeof ma.field === 'string') {
      localizedRec = { ...localizedRec, mouseAction: { ...ma, field: remapName(ma.field) } }
    }
  }
  return localizedRec
}

// The native WebView2 child window paints above every DOM layer of the shell, so any
// shell modal/popover that reaches the viewport must hide it until the overlay closes.
function workbenchOverlayOpen(): boolean {
  const overlays = document.querySelectorAll(
    'dialog[open], [aria-modal="true"], .app-modal, .usage-modal, .fw2-modal-backdrop, .fw2-vpick-modal-mask, .fw2-vpick-row-drawer'
  )
  for (const node of overlays) {
    if (!node.closest('[hidden]')) return true
  }
  return false
}

type AutoRecognizeResult = { sample: FlowSample }

const EMPTY_EXPORT_ROWS: Record<string, string>[] = []

function buildExportRows(
  rows: readonly string[][],
  fields: readonly ExtractField[]
): Record<string, string>[] {
  return rows.map(cells =>
    Object.fromEntries(fields.map((f, i) => [f.name || `字段${i + 1}`, cells[i] ?? '']))
  )
}

export type VisualPickerViewProps = {
  visible: boolean
  task: FlowTaskRecord
  invokeHost?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  onAutoRecognize: (url: string) => Promise<AutoRecognizeResult | null>
  persistOrdinaryRule?: OrdinaryRuleWriter
  onSaveRule: (nextDoc: WorkflowDocV2, sample: FlowSample | null, runAfter: boolean) => void
  onBack: () => void
  onOpenTaskSettings?: () => void
  onOpenPreLogin?: () => void
  onOpenExport?: (rows: Record<string, string>[], cols: string[]) => void
  onOpenOrdinaryResult?: (id:string)=>void
}

type TriggerOp = TriggerRule['groups'][number]['conditions'][number]['op']
type AddMetaKind =
  | 'time'
  | 'fixed'
  | 'pageUrl'
  | 'pageTitle'
  | 'pageDescription'
  | 'pageKeywords'
  | 'pageSource'

const CLEANER_OPTIONS: Array<{ value: CleanerType; label: string }> = [
  { value: 'Trim', label: '去除首尾空格' },
  { value: 'Replace', label: '替换（查找/替换）' },
  { value: 'RegReplace', label: '正则替换' },
  { value: 'RegMatch', label: '正则匹配' },
  { value: 'AddPrefix', label: '添加前缀' },
  { value: 'AddSuffix', label: '添加后缀' },
  { value: 'FormatDateTime', label: '时间格式化' },
  { value: 'FormatTimestamp', label: '时间戳转换' },
  { value: 'FormatTimeZone', label: '时区时间转换' },
  { value: 'HtmlDecode', label: 'HTML 解码' },
]

const TRIGGER_OPS: Array<{ value: TriggerOp; label: string }> = [
  { value: 'StringEqual', label: '等于' },
  { value: 'StringNotEqual', label: '不等于' },
  { value: 'StringContains', label: '包含' },
  { value: 'StringNotContains', label: '不包含' },
  { value: 'StringEmpty', label: '为空' },
  { value: 'StringNotEmpty', label: '不为空' },
  { value: 'IntGreaterThan', label: '大于' },
  { value: 'IntLessThan', label: '小于' },
  { value: 'IntGreaterThanOrEqual', label: '大于等于' },
  { value: 'IntLessThanOrEqual', label: '小于等于' },
  { value: 'DateGreaterThan', label: '日期晚于' },
  { value: 'DateLessThan', label: '日期早于' },
  { value: 'DateGreaterThanOrEqual', label: '日期晚于等于' },
  { value: 'DateLessThanOrEqual', label: '日期早于等于' },
]

const TRIGGER_ACTIONS: Array<{ value: TriggerRule['action']; label: string }> = [
  { value: 'NotSave', label: '丢弃本条数据' },
  { value: 'BreakLoop', label: '结束循环' },
  { value: 'EndWorkflow', label: '结束本次采集' },
  { value: 'UploadExtractedData', label: '立即上传本条数据' },
]

const FIELD_TYPE_OPTIONS: Array<{ value: ExtractField['extractType']; label: string }> = [
  { value: 'ExtractText', label: '提取文本' },
  { value: 'ExtractHref', label: '提取链接地址' },
  { value: 'ExtractSrc', label: '提取图片/媒体地址' },
  { value: 'ExtractValue', label: '提取元素属性值' },
  { value: 'ExtractTextAreaValue', label: '提取输入框的值' },
  { value: 'ExtractHtml', label: '提取 InnerHtml' },
  { value: 'ExtractOuterHtml', label: '提取 OuterHtml' },
  { value: 'ExtractMultiLineMerge', label: '多行文本合并' },
  { value: 'ExtractMediaLinks', label: '提取所有媒体链接' },
  { value: 'ExtractDownloadFile', label: '提取文件下载链接' },
  { value: 'ExtractImageLink', label: '提取图片链接' },
  { value: 'ExtractVideoLink', label: '提取视频链接' },
  { value: 'ExtractAudioLink', label: '提取音频链接' },
  { value: 'ExtractDocumentLink', label: '提取文档链接' },
  { value: 'ExtractReviewCount', label: '提取评论数' },
  { value: 'ExtractCustomizeField', label: '自定义字段' },
  { value: 'ExtractPageURL', label: '当前页面网址' },
  { value: 'ExtractPageTitle', label: '当前页面标题' },
  { value: 'ExtractPageDescription', label: '当前页面描述' },
  { value: 'ExtractPageKeywords', label: '当前页面关键词' },
  { value: 'ExtractPageSource', label: '当前页面源码' },
  { value: 'ExtractCleanMarkdown', label: '正文 Markdown' },
  { value: 'ExtractFitMarkdown', label: 'Fit Markdown' },
  { value: 'GenerateFixedValue', label: '固定字段' },
  { value: 'GenerateCurrentDateTime', label: '采集时间' },
]

const PAGE_META_TYPES: Array<ExtractField['extractType']> = [
  'ExtractPageURL',
  'ExtractPageTitle',
  'ExtractPageDescription',
  'ExtractPageKeywords',
  'ExtractPageSource',
]

function fieldUsesSelector(type: ExtractField['extractType']): boolean {
  return type !== 'GenerateFixedValue' && type !== 'GenerateCurrentDateTime' && !PAGE_META_TYPES.includes(type)
}

function fieldTypeTag(field: ExtractField): { label: string; title: string } {
  if (field.extractType === 'GenerateCurrentDateTime') return { label: '日', title: '日期时间' }
  return { label: 'T', title: '文本字段' }
}

function flowLoopRange(node: Extract<ActionNode, { type: 'loop' }>): string {
  if (node.loopType === 'FixedItem') {
    if (node.paginationMode === 'smart') return '不限'
    return (node.maxIterations ?? 0) > 0 ? `${node.maxIterations} 页` : ''
  }
  if ((node.loopType === 'URLList' || node.loopType === 'TextList') && node.items?.length) {
    return `${node.items.length} 条`
  }
  return (node.maxIterations ?? 0) > 0 ? `${node.maxIterations} 次` : ''
}

const LOOP_TYPE_OPTIONS: Array<{ value: StepSettingsSnapshot['listLoopType']; label: string }> = [
  { value: 'VariableItemList', label: '不固定元素列表' },
  { value: 'FixedItemList', label: '固定元素列表' },
  { value: 'FixedItem', label: '单个元素' },
  { value: 'URLList', label: '网址列表' },
  { value: 'TextList', label: '文本列表' },
  { value: 'ScrollWeb', label: '滚动网页' },
]

type PickMode = 'idle' | 'authorarm' | 'authorsingle' | 'pager'

function VpickIconLock() {
  return (
    <svg className="fw2-vpick-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="3.3" y="7" width="9.4" height="6.6" rx="1.4" />
      <path d="M5.4 7V5.4a2.6 2.6 0 0 1 5.2 0V7M8 9.8v1.4" />
    </svg>
  )
}

function VpickIconTable() {
  return (
    <svg className="fw2-vpick-svg" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="2.4" y="2.8" width="11.2" height="10.4" rx="1.3" />
      <path d="M2.4 6.3h11.2M6.3 6.3v6.9" />
    </svg>
  )
}

function VpickIconStep() {
  return (
    <svg className="fw2-vpick-svg" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="2.8" y="3.1" width="10.4" height="3.4" rx="1" />
      <path d="M8 6.5v4.3" />
      <rect x="3.6" y="10.8" width="8.8" height="2.8" rx="1" />
    </svg>
  )
}

function VpickIconGear() {
  return (
    <svg className="fw2-vpick-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M9.4 1.8H6.6l-.5 1.9c-.4.1-.8.3-1.1.6l-1.8-.7-1.4 2.4 1.4 1.3a4.4 4.4 0 0 0 0 1.4L1.8 10l1.4 2.4 1.8-.7c.3.3.7.5 1.1.6l.5 1.9h2.8l.5-1.9c.4-.1.8-.3 1.1-.6l1.8.7 1.4-2.4-1.4-1.3a4.4 4.4 0 0 0 0-1.4L14.2 6l-1.4-2.4-1.8.7a4 4 0 0 0-1.1-.6l-.5-1.9Z" />
      <circle cx="8" cy="8" r="1.9" />
    </svg>
  )
}

function VpickIconSave() {
  return (
    <svg className="fw2-vpick-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M2.6 2.4h8.1l2.9 2.9v8.3H2.6V2.4Z" />
      <path d="M5.1 2.4v3.4h5V2.4M5.1 13.4V9.2h5.8v4.2" />
    </svg>
  )
}

function VpickIconPlay() {
  return (
    <svg className="fw2-vpick-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M5.2 3.3 12.6 8l-7.4 4.7V3.3Z" />
    </svg>
  )
}

function VpickIconHint() {
  return (
    <svg className="fw2-vpick-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M2.5 3.1h11v7.8H7.2l-2.9 2.2v-2.2H2.5V3.1Z" />
      <path d="M5.1 5.9h5.8M5.1 8.1h3.9" />
    </svg>
  )
}

function VpickIconBack() {
  return (
    <svg className="fw2-vpick-svg" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M9.6 3.2 4.8 8l4.8 4.8M5.4 8h7.2" />
    </svg>
  )
}

function VpickIconRefresh() {
  return (
    <svg className="fw2-vpick-svg" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M14 8a6 6 0 1 1-6-6c1.68 0 3.29.67 4.49 1.83L14 5.4" />
      <path d="M14 2.2v3.2h-3.2" />
    </svg>
  )
}

function VpickIconPencil() {
  return (
    <svg className="fw2-vpick-svg" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M3.2 12.8 3.9 9.7 11 2.6l2.4 2.4-7.1 7.1-3.1.7ZM9.7 3.9l2.4 2.4" />
    </svg>
  )
}

function VpickIconUndo() {
  return (
    <svg className="fw2-vpick-svg" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M2 8a6 6 0 1 0 6-6c-1.68 0-3.29.67-4.49 1.83L2 5.4" />
      <path d="M2 2.2v3.2h3.2" />
    </svg>
  )
}

function VpickIconEllipsis() {
  return (
    <svg className="fw2-vpick-svg" width="14" height="14" viewBox="0 0 16 16" fill="currentColor" stroke="none" aria-hidden="true" focusable="false">
      <circle cx="3.4" cy="8" r="1.05" />
      <circle cx="8" cy="8" r="1.05" />
      <circle cx="12.6" cy="8" r="1.05" />
    </svg>
  )
}

function VpickIconChevronRight() {
  return (
    <svg className="fw2-vpick-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M6.2 3.8 10.4 8l-4.2 4.2" />
    </svg>
  )
}

function VpickIconChevronDown() {
  return (
    <svg className="fw2-vpick-svg" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M3.8 6.2 8 10.4l4.2-4.2" />
    </svg>
  )
}

function VpickIconChevronsRight() {
  return (
    <svg className="fw2-vpick-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M4.2 3.8 8.4 8l-4.2 4.2M8.4 3.8 12.6 8l-4.2 4.2" />
    </svg>
  )
}

function VpickIconChevronsLeft() {
  return (
    <svg className="fw2-vpick-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M11.8 3.8 7.6 8l4.2 4.2M7.6 3.8 3.4 8l4.2 4.2" />
    </svg>
  )
}

function VpickIconPlus() {
  return (
    <svg className="fw2-vpick-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M8 3.2v9.6M3.2 8h9.6" />
    </svg>
  )
}

function VpickIconClose() {
  return (
    <svg className="fw2-vpick-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" />
    </svg>
  )
}

function VpickIconRows() {
  return (
    <svg className="fw2-vpick-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M3.2 4.5h9.6M3.2 8h9.6M3.2 11.5h9.6" />
    </svg>
  )
}


function savedPreviewUrl(task: FlowTaskRecord): string {
  const saved = task.doc.root.url.trim()
  // A single-URL rule may have been explicitly moved since its seed was created.
  // For batch tasks, only restore one of the actual selectable seed URLs.
  if (saved && (task.urls.length <= 1 || task.urls.slice(0, 100).includes(saved))) return saved
  return task.urls[0] ?? ''
}

function stableDocValue(v:unknown):string{
 if(Array.isArray(v))return '['+v.map(stableDocValue).join(',')+']'
 if(v&&typeof v==='object')return '{'+Object.keys(v as Record<string,unknown>).filter(k=>(v as Record<string,unknown>)[k]!==undefined).sort().map(k=>JSON.stringify(k)+':'+stableDocValue((v as Record<string,unknown>)[k])).join(',')+'}'
 return JSON.stringify(v)??'null'
}
function sameDocExceptScrollPlans(base:WorkflowDocV2,next:WorkflowDocV2):boolean{
 const {localScrollReviewPlans:_b,...rb}=base,{localScrollReviewPlans:_n,...rn}=next
 return stableDocValue(rb)===stableDocValue(rn)
}
export function isPureScrollWebFieldRename(baseline:WorkflowDocV2,working:WorkflowDocV2,candidate:WorkflowDocV2):boolean{
 type ExNode=Extract<ActionNode,{type:'extract_data'}>
 const fixedTree=(d:WorkflowDocV2):{extract:ExNode}|null=>{
  if(d.root.type!=='navigate'||!Array.isArray(d.root.children)||d.root.children.length!==1)return null
  const l=d.root.children[0]
  if(!l||l.type!=='loop'||l.loopType!=='ScrollWeb'||!l.locator||!Array.isArray(l.children)||l.children.length!==1)return null
  const x=l.children[0]
  return x&&x.type==='extract_data'&&Array.isArray(x.fields)&&x.fields.length>0?{extract:x}:null
 }
 const bt=fixedTree(baseline),wt=fixedTree(working),ct=fixedTree(candidate)
 if(!bt||!wt||!ct)return false
 const shape=(d:WorkflowDocV2)=>{
  const copy=structuredClone(d)
  const r=copy.root as Extract<ActionNode,{type:'navigate'}>
  const loop= r.children[0] as Extract<ActionNode,{type:'loop'}>
  const ex=loop.children[0] as ExNode
  ex.fields=ex.fields.map(f=>({...f,name:''}))
  return stableDocValue(copy)
 }
 const sb=shape(baseline)
 if(sb!==shape(working)||sb!==shape(candidate))return false
 const bn=bt.extract.fields.map(f=>f.name),wn=wt.extract.fields.map(f=>f.name),cn=ct.extract.fields.map(f=>f.name)
 const sameNames=(a:string[],b:string[])=>a.length===b.length&&a.every((n,i)=>n===b[i])
 return !sameNames(bn,wn)&&sameNames(wn,cn)
}
export function isPureOrdinaryFieldRename(baseline:WorkflowDocV2,working:WorkflowDocV2,candidate:WorkflowDocV2,urls:readonly string[]):boolean{
 type ExNode=Extract<ActionNode,{type:'extract_data'}>
 const fixedTree=(d:WorkflowDocV2):ExNode|null=>{
  if(d.root.type!=='navigate'||!Array.isArray(d.root.children)||d.root.children.length!==1)return null
  const l=d.root.children[0]
  if(!l||l.type!=='loop'||l.loopType!=='VariableItemList'||!Array.isArray(l.children)||l.children.length!==1)return null
  const x=l.children[0]
  return x&&x.type==='extract_data'&&Array.isArray(x.fields)&&x.fields.length>0?x:null
 }
 const bt=fixedTree(baseline),wt=fixedTree(working),ct=fixedTree(candidate)
 if(!bt||!wt||!ct)return false
 const hasUndefined=(v:unknown):boolean=>Array.isArray(v)?v.some(hasUndefined):!!v&&typeof v==='object'?Object.values(v as Record<string,unknown>).some(hasUndefined):v===undefined
 if(hasUndefined(baseline)||hasUndefined(working)||hasUndefined(candidate))return false
 try{projectOrdinary(baseline,urls);projectOrdinary(candidate,urls)}catch{return false}
 const shape=(d:WorkflowDocV2)=>{
  const copy=structuredClone(d)
  const r=copy.root as Extract<ActionNode,{type:'navigate'}>
  const loop=r.children[0] as Extract<ActionNode,{type:'loop'}>
  const ex=loop.children[0] as ExNode
  ex.fields=ex.fields.map(f=>({...f,name:''}))
  return stableDocValue(copy)
 }
 const sb=shape(baseline)
 if(sb!==shape(working)||sb!==shape(candidate))return false
 const bn=bt.fields.map(f=>f.name),wn=wt.fields.map(f=>f.name),cn=ct.fields.map(f=>f.name)
 const sameNames=(a:string[],b:string[])=>a.length===b.length&&a.every((n,i)=>n===b[i])
 return !sameNames(bn,wn)&&sameNames(wn,cn)
}
const ORDINARY_LIST_LOOP_TYPES:string[]=['FixedItem','FixedItemList','VariableItemList','URLList','TextList','ScrollWeb']
function changedListParamPatch(applied:StepSettingsSnapshot,live:StepSettingsSnapshot):Partial<StepSettingsSnapshot>|null{
 const patch:Partial<StepSettingsSnapshot>={}
 if(applied.listLoopType!==live.listLoopType)patch.listLoopType=live.listLoopType
 if(applied.listMaxIterations!==live.listMaxIterations)patch.listMaxIterations=live.listMaxIterations
 if(applied.listIntervalMs!==live.listIntervalMs)patch.listIntervalMs=live.listIntervalMs
 if(applied.listDedupOnScroll!==live.listDedupOnScroll)patch.listDedupOnScroll=live.listDedupOnScroll
 return Object.keys(patch).length?patch:null
}
function directOrdinaryListTree(doc:WorkflowDocV2,url:string):Extract<ActionNode,{type:'loop'}>|null{
 const root=doc.root
 if(root.type!=='navigate'||root.url!==url||root.ordinaryUrlVariable!==undefined||root.useLoopUrl===true)return null
 if(!Array.isArray(root.children)||root.children.length!==1)return null
 const list=root.children[0]
 if(!list||list.type!=='loop'||list.loopType!=='VariableItemList'||typeof list.id!=='string'||!list.id)return null
 if(!Array.isArray(list.children)||list.children.length!==1)return null
 const extract=list.children[0]
 if(!extract||extract.type!=='extract_data')return null
 return list
}
function probeListNumber(v:number,min:number,max:number,fallback:number):number{
 const n=Number(v);return Number.isFinite(n)?Math.max(min,Math.min(max,Math.round(n))):fallback
}
export function ordinaryListParamBlockReason(baseline:WorkflowDocV2,working:WorkflowDocV2,urls:readonly string[],live:StepSettingsSnapshot):string|null{
 if(urls.length!==1)return null
 const source=urls[0]
 if(!source||!ordinaryAddress(source))return null
 const baseList=directOrdinaryListTree(baseline,source),workList=directOrdinaryListTree(working,source)
 if(!baseList||!workList||baseList.id!==workList.id||baseline.root.id!==working.root.id)return null
 if(stableDocValue(baseList.locator??null)!==stableDocValue(workList.locator??null))return null
 try{projectOrdinary(baseline,urls);projectOrdinary(working,urls)}catch{return null}
 const patch=changedListParamPatch(readStepSettings(working),live)
 if(!patch)return null
 const probe=structuredClone(working)
 const probeList=probe.root.children[0]
 if(!probeList||probeList.type!=='loop'||probeList.id!==workList.id||probeList.loopType!=='VariableItemList')return null
 if(patch.listLoopType!==undefined)probeList.loopType=(ORDINARY_LIST_LOOP_TYPES.includes(patch.listLoopType)?patch.listLoopType:'VariableItemList') as typeof probeList.loopType
 if(patch.listMaxIterations!==undefined)probeList.maxIterations=probeListNumber(patch.listMaxIterations,1,10000,200)
 if(patch.listIntervalMs!==undefined){
  const interval=probeListNumber(patch.listIntervalMs,0,600000,0)
  if(interval>0)probeList.intervalMs=interval
  else delete probeList.intervalMs
 }
 if(patch.listDedupOnScroll!==undefined)probeList.dedupOnScroll=Boolean(patch.listDedupOnScroll)
 try{projectOrdinary(probe,urls);return null}catch(e){
  const reason=e instanceof Error?e.message:'当前循环列表参数不兼容普通任务。'
  return `当前循环列表参数不能用于普通任务，未应用也未写入：${reason} 请修改为兼容参数，或取消本次修改。`
 }
}
export function VisualPickerView(props:VisualPickerViewProps){
  if(publicJsonIntent(props.task.doc))return <OrdinaryJsonEditor key={props.task.id} visible={props.visible} task={props.task} back={props.onBack} save={props.onSaveRule} persist={props.persistOrdinaryRule}/>
  if(props.invokeHost&&ordinaryAddress(savedPreviewUrl(props.task)))return <ExistingVisualPickerView key={props.task.id} {...props} invokeHost={undefined} pageHost={props.invokeHost} onOpenPreLogin={undefined}/>
  return <ExistingVisualPickerView {...props}/>
}
function ExistingVisualPickerView({
  visible,
  task,
  invokeHost,
  onAutoRecognize,
  onSaveRule, persistOrdinaryRule,
  onBack,
  onOpenTaskSettings,
  onOpenPreLogin,
  onOpenExport,onOpenOrdinaryResult,pageHost,
}: VisualPickerViewProps & {pageHost?:VisualPickerViewProps['invokeHost']}) {
  const initialUrl = savedPreviewUrl(task)
  const initialSummary = useMemo(() => summarizeWorkflowDoc(task.doc), [task.id])

  const [activeUrl, setActiveUrl] = useState(initialUrl)
  const [urlDraft, setUrlDraft] = useState(initialUrl)
  const pageViewRef=useRef<PageViewControl>(null),[pageReceipt,setPageReceipt]=useState<OwnedPreview|null>(null),[localPagePick,setLocalPagePick]=useState(false)
  const recognizedView=useRef<GrantedView|null>(null),[pagerRevision,editPager]=useState<PagerRevision|null>(null)
  const [publicCursor,setPublicCursor]=useState<ElementCursor|null>(null)
  const localPageCurrent=Boolean(pageHost&&pageReceipt?.url===activeUrl)
  useEffect(()=>{recognizedView.current=null;setPageReceipt(null);setLocalPagePick(false);editPager(null)},[task.id,activeUrl])
  const [recoveryChoice,setRecoveryChoice]=useState<HtmlEdit|null>(null),[wasRestored,setWasRestored]=useState(false)
  const entered=useRef(task),pendingWorkspace=useRef<null|{id:string;stash:()=>boolean}>(null)
  const urlEditor=useRef<HTMLInputElement>(null)
  const [workingDoc, setWorkingDoc] = useState<WorkflowDocV2>(() => structuredClone(task.doc))
  const [workingSample, setWorkingSample] = useState<FlowSample | null>(null)
  const [sampleRows, setSampleRows] = useState<string[][]>([])
  const [paginationEnabled, setPaginationEnabled] = useState(initialSummary.paginationEnabled)
  const [nextSelector, setNextSelector] = useState(initialSummary.nextSelector)
  const [nextKind, setNextKind] = useState<SelectorKind>(initialSummary.nextKind)
  const [maxPages, setMaxPages] = useState(initialSummary.maxPages)
  const [maxPagesDraft, setMaxPagesDraft] = useState(String(initialSummary.maxPages))
  const [pagerMode, setPagerMode] = useState<PaginationMode>(initialSummary.pagerMode)
  const [dirty, setDirty] = useState(false)
  const [outlineRevision,setOutlineRevision]=useState(0)
  const manualTreeEdit=useRef(false)
  const scrollPlanEdited=useRef(false)
  const savedBaselineRef=useRef<WorkflowDocV2>(structuredClone(task.doc))
  useLayoutEffect(()=>{savedBaselineRef.current=structuredClone(task.doc);scrollPlanEdited.current=false},[task.id,visible])
  const [scrollReviewId,setScrollReviewId]=useState('')
  const [cutView,showCut]=useState<DetachedCut|null>(null)
  const treePreviewHistory=useRef<{before:string;after:string;rows:string[][];total:number}[]>([])
  const [treeMenuId,setTreeMenuId]=useState(''),treePanelId=useId(),treeAnchor=useRef<HTMLButtonElement|null>(null)
  function closeTreeMenu(){setTreeMenuId('');if(treeAnchor.current?.isConnected)treeAnchor.current.focus({preventScroll:true})}
  const [folded,setFolded]=useState<Set<string>>(()=>new Set())
  useEffect(()=>{setFolded(new Set());setTreeMenuId('');manualTreeEdit.current=false},[task.id])
  const [showWorkflow, setShowWorkflow] = useState(() => getAppSettings().openFlowByDefault)
  const [workflowColumnStep, setWorkflowColumnStep] = useState<VisualPickerSplitStep>(DEFAULT_VISUAL_PICKER_COLUMN_STEP)
  const [lowerPanelStep, setLowerPanelStep] = useState<VisualPickerSplitStep>(DEFAULT_VISUAL_PICKER_LOWER_STEP)
  const [activePreviewField, setActivePreviewField] = useState<number | null>(null)
  const [activePreviewRow, setActivePreviewRow] = useState<number | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const stepConfigHeadingRef = useRef<HTMLDivElement | null>(null)
  const configFootWasDirty = useRef(false)
  const [narrowPreview, setNarrowPreview] = useState(false)
  const [showDiagnostics, setShowDiagnostics] = useState(false)
  const [ordinarySaveHint,setOrdinarySaveHint]=useState(false)
  const ordinarySaveOpener=useRef<HTMLButtonElement>(null)
  const ordinarySaveEligible=useMemo(()=>{try{projectOrdinary(workingDoc,task.urls);return true}catch{return false}},[workingDoc,task.urls])
  const afterWaitEligible=useMemo(()=>ordinaryWaitAfterEligible(workingDoc,task.urls),[workingDoc,task.urls])
  useEffect(()=>{setOrdinarySaveHint(false)},[task.id,visible])
  const [showPreview, setShowPreview] = useState(true)
  const [pickMode, setPickMode] = useState<PickMode>('idle')
  const [hintVisible, setHintVisible] = useState(true)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [isError, setIsError] = useState(false)
  const [draggingFlowId, setDraggingFlowId] = useState<string | null>(null)
  const [flowDropTarget, setFlowDropTarget] = useState<{ id: string; position: FlowDropPosition } | null>(null)
  const [selectedStep, setStepKey] = useState<EditorStepKey>('extract')
  const [chosenNodeId,chooseNode]=useState('')
  function setSelectedStep(key:EditorStepKey){
    chooseNode('');setScrollReviewId('');setStepKey(key)
    selectStepPreview(key === 'click' && Boolean(summary.pagerClickId))
  }
  const [configTab, setConfigTab] = useState<'basic' | 'advanced' | 'retry'>('basic')
  const showAfterWait=selectedStep==='open'&&(afterWaitEligible||workingDoc.root.ordinaryWaitAfterSec!==undefined)
  const [stepCfg, setStepCfg] = useState<StepSettingsSnapshot>(() => readStepSettings(task.doc))
  const [stepName, setStepName] = useState(initialSummary.stepName || '提取列表数据')
  const [collectInLoop, setCollectInLoop] = useState(initialSummary.collectInLoop)
  const [previewExpanded, setPreviewExpanded] = useState(false),[samplePage,setSamplePage]=useState(0),[fieldOverview,setFieldOverview]=useState(false)
  useEffect(()=>{setSamplePage(0);setFieldOverview(false)},[sampleRows,task.id])
  const [stagedLists, setStagedLists] = useState<StagedLists | null>(null)
  const recognitionVersion = useRef(0)
  const [totalRows, setTotalRows] = useState(0)
  const [previewPage, setPreviewPage] = useState<1 | 2 | 'pager'>(1)
  function selectStepPreview(pager: boolean) {
    if (pager) {
      setFieldOverview(false)
      setPreviewPage('pager')
    } else {
      setPreviewPage(page => page === 'pager' ? 1 : page)
    }
  }
  const [rowDetail, setRowDetail] = useState<number | null>(null)
  const [rowMode,setRowMode]=useState<'table'|'card'>('table')
  const [formalDedup,showFormalDedup]=useState(false)
  const supportsFormalDedup=useMemo(()=>{
    if(ordinarySaveEligible&&(workingDoc.settings?.dedupFields?.length??0)===0&&(task.urls.length===0||(task.urls.length===1&&task.urls[0]===workingDoc.root.url)))return true
    try{projectOrdinary({...workingDoc,settings:{...workingDoc.settings,dedupFields:[]}});return true}catch{return false}
  },[workingDoc,ordinarySaveEligible,task.urls])
  const [dedupOpen,showDedup]=useState(false),[reviewSnapshot,showSnapshot]=useState(false),[transferOpen,showTransfer]=useState(false)
  const [transferUndo,setTransferUndo]=useState<null|{origin:'template'|'review'|'field-remove';before:WorkflowDocV2;after:WorkflowDocV2;rows:string[][];empty:string[][];count:number;dirty:boolean}>(null)
  const [rowAction,setRowAction]=useState(''),[copyFallback,setCopyFallback]=useState(''),rowCopyEpoch=useRef(0)
  useEffect(()=>{setRowDetail(null);setRowAction('');setCopyFallback('')},[sampleRows])
  useEffect(()=>{rowCopyEpoch.current++;setRowAction('');setCopyFallback('');return ()=>{rowCopyEpoch.current++}},[rowDetail,sampleRows])
  const [addFieldMenu, setAddFieldMenu] = useState(false)
  const addFieldAnchor=useRef<HTMLButtonElement>(null)
  const [fieldMenuIdx, setFieldMenuIdx] = useState<number | null>(null)
  const [showFixedField, setShowFixedField] = useState(false)
  const [fixedFieldName, setFixedFieldName] = useState('')
  const [fixedFieldValue, setFixedFieldValue] = useState('')
  const [formatFieldIdx, setFormatFieldIdx] = useState<number | null>(null)
  const [cleanerType, setCleanerType] = useState<CleanerType>('Trim')
  const [cleanerArg, setCleanerArg] = useState('')
  const [cleanerReplacement, setCleanerReplacement] = useState('')
  const [fieldSettingsIdx, setFieldSettingsIdx] = useState<number | null>(null)
  const [triggerFormOpen, setTriggerFormOpen] = useState(false)
  const [trigField, setTrigField] = useState('')
  const [trigOp, setTrigOp] = useState<TriggerOp>('IntLessThan')
  const [trigValue, setTrigValue] = useState(''),[dateBase,setDateBase]=useState<'Custom'|'CurrentTime'|'ZeroPoint'>('Custom')
  const [compareMode,setCompareMode]=useState<'raw'|'Trim'|'HtmlDecode'|'Replace'>('raw'),[compareFrom,setCompareFrom]=useState(''),[compareTo,setCompareTo]=useState('')
  const [trigAction, setTrigAction] = useState<TriggerRule['action']>('NotSave')
  const [showNextLevel, setShowNextLevel] = useState(false)
  const [fieldNameLang, setFieldNameLang] = useState<FieldNameLang>(() => readStoredFieldNameLang())
  const [toolsMoreOpen, setToolsMoreOpen] = useState(false)
  const [flowToolsOpen, setFlowToolsOpen] = useState(false)
  const [previewGroupsOpen, setPreviewGroupsOpen] = useState(false)
  const [previewMoreOpen, setPreviewMoreOpen] = useState(false)
  const [previewMoreFit, setPreviewMoreFit] = useState<{placement:'bottom'|'top';maxRows:number}>({placement:'bottom',maxRows:0})
  const previewMoreBtnRef = useRef<HTMLButtonElement|null>(null)
  const previewMorePanelRef = useRef<HTMLDivElement|null>(null)
  const [configMoreOpen, setConfigMoreOpen] = useState(false)
  const flowToolsPanelId = useId()

  useEffect(() => {
    if (!toolsMoreOpen && !flowToolsOpen && !previewGroupsOpen && !previewMoreOpen) return
    const closeOutside = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (toolsMoreOpen && !target.closest('.fw2-vpick-tools-more-wrap')) setToolsMoreOpen(false)
      if (flowToolsOpen && !target.closest('.fw2-vpick-flow-top')) setFlowToolsOpen(false)
      if (previewGroupsOpen && !target.closest('.fw2-vpick-preview-group-wrap')) setPreviewGroupsOpen(false)
      if (previewMoreOpen && !target.closest('.fw2-vpick-preview-more-wrap')) setPreviewMoreOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (previewMoreOpen && previewMorePanelRef.current?.contains(document.activeElement)) previewMoreBtnRef.current?.focus({preventScroll:true})
      setToolsMoreOpen(false)
      setFlowToolsOpen(false)
      setPreviewGroupsOpen(false)
      setPreviewMoreOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [toolsMoreOpen, flowToolsOpen, previewGroupsOpen, previewMoreOpen])

  useLayoutEffect(() => {
    if (!previewMoreOpen) {
      setPreviewMoreFit(prev => prev.placement === 'bottom' && prev.maxRows === 0 ? prev : {placement:'bottom',maxRows:0})
      return
    }
    const trigger = previewMoreBtnRef.current
    const panel = previewMorePanelRef.current
    const root = rootRef.current ?? panel?.closest<HTMLElement>('.fw2-vpick-root') ?? null
    if (!trigger || !panel || !root) return
    const GAP = 5
    const SAFE = 8
    let raf = 0
    const update = () => {
      if (!trigger.isConnected || !panel.isConnected || panel.hidden) return
      const triggerRect = trigger.getBoundingClientRect()
      const rootRect = root.getBoundingClientRect()
      const panelStyle = getComputedStyle(panel)
      const borderY = (parseFloat(panelStyle.borderTopWidth) || 0) + (parseFloat(panelStyle.borderBottomWidth) || 0)
      const naturalHeight = panel.scrollHeight + borderY
      const viewportHeight = Math.min(window.innerHeight, document.documentElement.clientHeight || window.innerHeight)
      const topBound = Math.max(0, rootRect.top) + SAFE
      const bottomBound = Math.min(viewportHeight, rootRect.bottom) - SAFE
      const below = Math.max(0, bottomBound - (triggerRect.bottom + GAP))
      const above = Math.max(0, (triggerRect.top - GAP) - topBound)
      let placement: 'bottom' | 'top' = 'bottom'
      if (below >= naturalHeight) placement = 'bottom'
      else if (above >= naturalHeight) placement = 'top'
      else placement = above > below ? 'top' : 'bottom'
      const room = placement === 'bottom' ? below : above
      let maxRows = 0
      if (room < naturalHeight) {
        const rows = panel.querySelectorAll('button')
        const firstRow = rows[0]
        if (firstRow && rows.length) {
          const rowHeight = firstRow.getBoundingClientRect().height
          const gap = parseFloat(panelStyle.rowGap) || parseFloat(panelStyle.gap) || 0
          const paddingY = (parseFloat(panelStyle.paddingTop) || 0) + (parseFloat(panelStyle.paddingBottom) || 0)
          if (rowHeight > 0) {
            const fit = Math.floor((room - borderY - paddingY + gap) / (rowHeight + gap))
            maxRows = Math.max(1, Math.min(rows.length, fit))
            if (maxRows >= rows.length) maxRows = 0
          }
        }
      }
      setPreviewMoreFit(prev => prev.placement === placement && prev.maxRows === maxRows ? prev : {placement,maxRows})
    }
    const schedule = () => {
      if (raf) return
      raf = requestAnimationFrame(() => { raf = 0; update() })
    }
    update()
    window.addEventListener('resize', schedule)
    const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    resizeObserver?.observe(trigger)
    resizeObserver?.observe(panel)
    resizeObserver?.observe(root)
    const preview = trigger.closest('.fw2-vpick-preview')
    if (preview) resizeObserver?.observe(preview)
    const mutationObserver = typeof MutationObserver === 'undefined' ? null : new MutationObserver(schedule)
    mutationObserver?.observe(panel, {childList:true, subtree:true})
    return () => {
      window.removeEventListener('resize', schedule)
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [previewMoreOpen])

  function closeTreeAndTools() {
    setFlowToolsOpen(false)
    closeTreeMenu()
  }
  function openConfigTab(tab: 'basic' | 'advanced' | 'retry') {
    setConfigTab(tab)
    setConfigMoreOpen(true)
  }

  const viewportRef = useRef<HTMLDivElement | null>(null)
  const hostRectRef = useRef<HTMLDivElement | null>(null)
  const lastKeyRef = useRef('')
  const lastWebLabSyncRef = useRef('')
  const lastModeRef = useRef<'show' | 'hide' | 'close' | ''>('')
  const closedRef = useRef(false)
  const pickModeRef = useRef<PickMode>('idle')
  const hintVisibleRef = useRef(true)
  const hiddenOverlayModeRef = useRef<Exclude<PickMode, 'idle'> | null>(null)
  const busyRef = useRef(false)
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const armRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const rafRef = useRef<number | null>(null)
  const pendingNavUrlRef = useRef<string | null>(null)
  const activeUrlRef = useRef(activeUrl)
  const spotlightActiveRef = useRef(false)
  const autoArmedUrlRef = useRef('')
  const receipt=useRuleReceipt(persistOrdinaryRule,task.id,visible,task.doc)
  const aliveRef = useRef(true)
  const dragFlowRef = useRef('')
  const saveRunRef = useRef<() => void>(() => {})
  // The pulse loop is started from an effect closure; refs keep successive
  // commits in the same pick session reading the latest flow and sample rows.
  const fixedOrdinarySources=ordinarySeedList(workingDoc.root,task.urls)
  function changeFixedOrdinarySource(loop:boolean,address:string){if(!fixedOrdinarySources?.includes(address))return;const prev=workingDocRef.current;const root={...prev.root,useLoopUrl:loop,url:address};delete root.ordinaryUrlVariable;const next={...prev,root};workingDocRef.current=next;setWorkingDoc(next);setDirty(true)}
  const workingDocRef = useRef(workingDoc)
  const sampleRowsRef = useRef(sampleRows)
  const fieldNameLangRef = useRef(fieldNameLang)
  workingDocRef.current = workingDoc
  sampleRowsRef.current = sampleRows
  fieldNameLangRef.current = fieldNameLang
  hintVisibleRef.current = hintVisible

  useEffect(() => {
    setMaxPagesDraft(String(maxPages))
  }, [maxPages])

  // pickModeRef / busyRef are mirrored at every mutation site; assigning from state here
  // would let a lagging render overwrite a ref that a just-started async action already set.
  activeUrlRef.current = activeUrl

  const realHostActive = Boolean(invokeHost) && isRealHttpUrl(activeUrl)
  const hintShown = hintVisible && pickMode !== 'idle'
  const summary = useMemo(() => summarizeWorkflowDoc(workingDoc), [workingDoc])
  const primaryReplacement=useMemo(()=>soleOrdinaryReplacement(workingDoc),[workingDoc])
  const fields = summary.fields
  const rejectedFieldName = useRef<{doc:WorkflowDocV2;reason:string}|null>(null)
  const fieldLinks = useMemo(()=>ordinaryFieldLinks(workingDoc,task.urls),[workingDoc,task.urls])
  const sampleDedup=useMemo(()=>reviewSampleDuplicates(fields,sampleRows,Array.isArray(workingDoc.localPreviewDedup?.fieldIds)?workingDoc.localPreviewDedup.fieldIds:[]),[fields,sampleRows,workingDoc.localPreviewDedup])
  const shown=useSampleRows(sampleDedup.rows,sampleRows,JSON.stringify([task.id,workingDoc.localPreviewDedup?.fieldIds??[]])),shownRows=shown.rows
  const diagnostics = useMemo(
    () =>
      FLOW_DIAGNOSTICS_ENABLED
        ? diagnoseWorkflowDoc(workingDoc, {
            url: activeUrl.trim() || workingDoc.root.url,
            pagination: {
              enabled: paginationEnabled,
              selector: nextSelector,
              mode: pagerMode,
              maxPages,
            },
          })
        : [],
    [workingDoc, activeUrl, paginationEnabled, nextSelector, pagerMode, maxPages]
  )
  const diagCounts = useMemo(() => countDiagnostics(diagnostics), [diagnostics])
  const hasDetailSubflow = useMemo(() => hasStepId(workingDoc.root, 'step_nav_detail'), [workingDoc])
  const pagerPreview = previewPage === 'pager' && selectedStep === 'click' && summary.pagerClickId &&
    (!chosenNodeId || chosenNodeId === summary.pagerClickId)
  const previewScope = fieldOverview ? 'overview' : pagerPreview ? 'pager' : previewPage === 2 ? 'detail' : 'list'
  const listScope = previewScope === 'list'
  const [detailExport,setDetailExport]=useState<PreviewDetailReceipt|null>(null)
  const exportColumns=useMemo(()=>fields.map(f=>f.name),[fields])
  const sampleScope = listScope || previewScope === 'detail'
  const exportableRows=useMemo(()=>showPreview&&sampleScope&&usablePreviewNames(exportColumns)
    ?buildExportRows(shownRows,fields):EMPTY_EXPORT_ROWS,[showPreview,sampleScope,exportColumns,shownRows,fields])
  const formatField = formatFieldIdx !== null ? (fields[formatFieldIdx] ?? null) : null
  const settingsField = fieldSettingsIdx !== null ? (fields[fieldSettingsIdx] ?? null) : null

  async function captureElement(): Promise<void> {
    if (!invokeHost || !realHostActive || busyRef.current || pickModeRef.current === 'idle') return
    busyRef.current = true
    setBusy(true)
    try {
      const path = await invokeHost('export_web_lab_element')
      if (path && aliveRef.current) tell('已保存元素截图')
    } catch (e) {
      if (aliveRef.current) tell(errText(e), true)
    } finally {
      busyRef.current = false
      if (aliveRef.current) setBusy(false)
    }
  }

  function tell(msg: string, error = false): void {
    setStatus(msg)
    setIsError(error)
  }

  function docHasListLoop(doc: WorkflowDocV2): boolean {
    const walk = (nodes: ActionNode[]): boolean =>
      nodes.some(node => {
        if (node.type === 'loop') return true
        if (node.type === 'navigate') return walk(node.children)
        if (node.type === 'condition') return node.branches.some(branch => walk(branch.children))
        return false
      })
    return walk(doc.root.children)
  }

  // Keeps the injected orange operation prompt in sync with fields edited in
  // the workbench (delete/clear/append) without disturbing a live selection.
  function syncPickerState(doc: WorkflowDocV2): void {
    if (!invokeHost || !isRealHttpUrl(activeUrlRef.current) || pickModeRef.current === 'idle') return
    const count = summarizeWorkflowDoc(doc).fields.length
    void invokeHost('pick_web_lab', {
      action: { sync: { fields: count, loop: docHasListLoop(doc) } },
    }).catch(() => undefined)
  }

  function clearTimers(): void {
    if (pulseTimerRef.current) {
      clearTimeout(pulseTimerRef.current)
      pulseTimerRef.current = null
    }
    if (armRetryRef.current) {
      clearTimeout(armRetryRef.current)
      armRetryRef.current = null
    }
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }

  function sendWebLab(
    mode: 'show' | 'hide' | 'close',
    bounds?: { left: number; top: number; right: number; bottom: number },
    address?: string
  ): Promise<void> {
    if (!invokeHost) return Promise.resolve()
    const payload =
      mode === 'show' && bounds
        ? { mode, bounds, full: true, seq: nextWebLabSeq(), ...(address ? { address } : {}) }
        : { mode, seq: nextWebLabSeq() }
    const dedupKey = mode === 'show' && bounds ? JSON.stringify({ mode, bounds, full: true }) : mode
    if (mode !== 'close' && !address && dedupKey === lastKeyRef.current && lastModeRef.current === mode) {
      return Promise.resolve()
    }
    lastKeyRef.current = dedupKey
    lastModeRef.current = mode
    return invokeHost('open_web_lab', { update: payload })
      .then(() => undefined)
      .catch(e => {
        if (mode === 'show' && aliveRef.current) tell(errText(e), true)
      })
  }

  function closeWebLabSync(): void {
    clearTimers()
    pickModeRef.current = 'idle'
    hiddenOverlayModeRef.current = null
    lastWebLabSyncRef.current = ''
    if (closedRef.current || !invokeHost || lastModeRef.current === '' || lastModeRef.current === 'close') {
      closedRef.current = true
      return
    }
    closedRef.current = true
    void sendWebLab('close')
  }

  function shouldHide(): boolean {
    const vp = viewportRef.current
    if (!visible || !vp || closedRef.current || !invokeHost || !isRealHttpUrl(activeUrlRef.current)) return true
    if (document.hidden || vp.closest('[hidden]')) return true
    if (workbenchOverlayOpen()) return true
    return false
  }

  function schedulePulse(): void {
    if (pulseTimerRef.current) {
      clearTimeout(pulseTimerRef.current)
      pulseTimerRef.current = null
    }
    if (pickModeRef.current === 'idle' || shouldHide() || !invokeHost) return
    pulseTimerRef.current = setTimeout(async () => {
      pulseTimerRef.current = null
      if (pickModeRef.current === 'idle' || shouldHide() || !invokeHost) return
      if (busyRef.current) {
        schedulePulse()
        return
      }
      try {
        const res = (await invokeHost('pick_web_lab', { action: 'pulse' })) as { command?: string } | null
        if (!aliveRef.current || (pickModeRef.current as PickMode) === 'idle') return
        switch (res?.command) {
          case 'selectall':
            void invokePick('selectall')
            break
          case 'children':
            void invokePick('children')
            break
          case 'undo':
            void invokePick('undo')
            break
          case 'preview':
            void collectPicked()
            break
          case 'setpager':
            void collectPagerPicked()
            break
          case 'single':
            void armPicker('authorsingle')
            break
          case 'batch':
            void armPicker('authorarm')
            break
          case 'stop':
            void resetPickerSelection()
            break
          case 'prelogin':
            void handlePrelogin()
            break
          case 'autorecognize':
            void handleAutoRecognizeClick()
            break
          case 'saveandrun':
            saveRunRef.current()
            break
        }
      } catch (e) {
        const msg = errText(e)
        if (/重新开启|页面或标签已切换/.test(msg) && aliveRef.current) {
          // A shell modal hides the native page (which clears its picker epoch).
          // Keep the mode so closing the modal can re-arm it instead of dropping
          // the user back into browse mode.
          if (shouldHide()) return
          setPickMode('idle')
          pickModeRef.current = 'idle'
          return
        }
      }
      schedulePulse()
    }, 350)
  }

  async function syncPickerHint(visible: boolean): Promise<void> {
    if (!invokeHost || !isRealHttpUrl(activeUrlRef.current)) return
    await invokeHost('pick_web_lab', { action: { hint: { visible } } })
  }

  async function handleToggleHint(): Promise<void> {
    if (!realHostActive) {
      tell('当前网页不支持切换操作提示', true)
      return
    }
    if (hintVisibleRef.current && pickModeRef.current !== 'idle') {
      hintVisibleRef.current = false
      setHintVisible(false)
      try {
        await syncPickerHint(false)
        if (aliveRef.current) tell('已隐藏操作提示弹窗，点击顶部「操作提示」可重新显示')
      } catch (e) {
        hintVisibleRef.current = true
        setHintVisible(true)
        if (aliveRef.current) tell(errText(e), true)
      }
      return
    }
    hintVisibleRef.current = true
    setHintVisible(true)
    if (pickModeRef.current === 'idle') {
      await armPicker('authorarm')
      return
    }
    try {
      await syncPickerHint(true)
      if (aliveRef.current) tell('已显示操作提示弹窗')
    } catch (e) {
      hintVisibleRef.current = false
      setHintVisible(false)
      if (aliveRef.current) tell(errText(e), true)
    }
  }

  async function armPicker(next: Exclude<PickMode, 'idle'>, isRetry = false): Promise<void> {
    if (!invokeHost || !isRealHttpUrl(activeUrlRef.current) || shouldHide()) return
    if (busyRef.current && !isRetry) return
    setBusy(true)
    busyRef.current = true
    try {
      await invokeHost('pick_web_lab', { action: next })
      clearSpotlight()
      if (!aliveRef.current) return
      if (!hintVisibleRef.current) await syncPickerHint(false).catch(() => undefined)
      if (!aliveRef.current) return
      setPickMode(next)
      pickModeRef.current = next
      tell(
        next === 'authorarm'
          ? '点选模式：左键点击网页元素，系统会自动识别同类列表并显示操作提示'
          : next === 'pager'
            ? '翻页按钮点选：请在网页中点击下一页或加载更多按钮'
            : '单项点选：左键点击目标文字元素'
      )
      schedulePulse()
    } catch (e) {
      if (!aliveRef.current) return
      const msg = errText(e)
      if (!isRetry && /等待网页加载|未就绪/.test(msg)) {
        armRetryRef.current = setTimeout(() => {
          armRetryRef.current = null
          if (aliveRef.current && !shouldHide()) void armPicker(next, true)
        }, 1200)
      } else {
        tell(msg, true)
      }
    } finally {
      busyRef.current = false
      if (aliveRef.current) setBusy(false)
    }
  }

  async function invokePick(action: 'selectall' | 'children' | 'undo'): Promise<void> {
    if (!invokeHost || pickModeRef.current === 'idle' || busyRef.current) return
    setBusy(true)
    busyRef.current = true
    try {
      const res = (await invokeHost('pick_web_lab', { action })) as { matched?: number; fields?: number } | null
      if (!aliveRef.current) return
      if (action === 'selectall') tell(`已选中 ${res?.matched ?? 0} 条同类项，可点「采集所选字段数据」查看结果`)
      else if (action === 'children') tell(`已选中全部子元素 ${res?.fields ?? 0} 个字段，可继续点选网页补充字段`)
      else tell('已返回上一步选择')
    } catch (e) {
      if (aliveRef.current) tell(errText(e), true)
    } finally {
      busyRef.current = false
      if (aliveRef.current) setBusy(false)
    }
  }

  async function cancelPicker(): Promise<void> {
    if (pulseTimerRef.current) {
      clearTimeout(pulseTimerRef.current)
      pulseTimerRef.current = null
    }
    setPickMode('idle')
    pickModeRef.current = 'idle'
    hiddenOverlayModeRef.current = null
    if (invokeHost && isRealHttpUrl(activeUrlRef.current)) {
      await invokeHost('pick_web_lab', { action: 'cancel' }).catch(() => undefined)
      clearSpotlight()
    }
    if (aliveRef.current) tell('浏览模式：可正常点击翻页或登录')
  }

  // Cancelling the current element selection must stay in pick mode (Octoparse
  // behavior); only the explicit 浏览模式 switch / 预登录 may enter browse mode.
  async function resetPickerSelection(): Promise<void> {
    if (!invokeHost || !isRealHttpUrl(activeUrlRef.current) || busyRef.current) return
    if (pulseTimerRef.current) {
      clearTimeout(pulseTimerRef.current)
      pulseTimerRef.current = null
    }
    setBusy(true)
    busyRef.current = true
    try {
      await invokeHost('pick_web_lab', { action: 'cancel' }).catch(() => undefined)
      await invokeHost('pick_web_lab', { action: 'authorarm' })
      if (!aliveRef.current) return
      if (!hintVisibleRef.current) await syncPickerHint(false).catch(() => undefined)
      if (!aliveRef.current) return
      setPickMode('authorarm')
      pickModeRef.current = 'authorarm'
      hiddenOverlayModeRef.current = null
      tell('已取消当前选择，请继续点选网页元素')
      schedulePulse()
    } catch (e) {
      if (aliveRef.current) tell(errText(e), true)
    } finally {
      busyRef.current = false
      if (aliveRef.current) setBusy(false)
    }
  }

  function applyPagerSelection(xpath: string, label: string): void {
    const clean = xpath.trim()
    if (!clean) {
      tell('未能识别翻页按钮，请重新点选', true)
      return
    }
    const pages = Math.max(1, Math.round(maxPages || 1))
    const cfg: StepSettingsSnapshot = {
      ...stepCfg,
      stepName,
      collectInLoop,
      clickSelector: clean,
      clickKind: 'xpath',
    }
    const nextDoc = applyAllStepSettings(workingDocRef.current, cfg, {
      enabled: true,
      selector: clean,
      kind: 'xpath',
      maxPages: pages,
      mode: pagerMode,
    })
    const normalized = readStepSettings(nextDoc)
    workingDocRef.current = nextDoc
    setWorkingDoc(nextDoc)
    setStepCfg(normalized)
    setStepName(normalized.stepName)
    setCollectInLoop(normalized.collectInLoop)
    setNextSelector(clean)
    setNextKind('xpath')
    setPaginationEnabled(true)
    setSelectedStep('page')
    setConfigTab('basic')
    setDirty(true)
    const suffix = label ? `「${label}」` : ''
    tell(`已识别翻页按钮${suffix}：${clean}`)
    window.setTimeout(() => {
      if (!aliveRef.current) return
      void armPicker('authorarm', true).then(() => {
        if (aliveRef.current) tell(`已识别翻页按钮${suffix}：${clean}`)
      })
    }, 0)
  }

  // “仅选单项”提交一次后，页面内 picker 已自动恢复同类识别；这里同步前端状态，
  // 让下一次采集会先 selectall，并保持右侧点选状态一致。
  function leaveSingleMode(): void {
    if (pickModeRef.current !== 'authorsingle') return
    pickModeRef.current = 'authorarm'
    setPickMode('authorarm')
  }

  function applyPicked(raw: unknown): void {
    clearSpotlight()
    const rawHint = raw && typeof raw === 'object' ? (raw as { hint?: unknown }).hint : undefined
    if (typeof rawHint === 'string') {
      if (rawHint === 'choice') tell('请先在操作台选择「文本内容」或「链接地址」')
      else if (rawHint === 'confirm') tell('请先在操作台点击「选中全部」后再确认', true)
      else tell('请先点选要提取的字段后再确认', true)
      return
    }
    const rawSelection = raw && typeof raw === 'object' && 'selection' in raw
      ? (raw as { selection?: unknown }).selection
      : raw
    const pagerSelection = rawSelection && typeof rawSelection === 'object'
      ? (rawSelection as { pager?: unknown }).pager
      : undefined
    if (pagerSelection && typeof pagerSelection === 'object') {
      const pager = pagerSelection as { xpath?: unknown; text?: unknown }
      applyPagerSelection(
        typeof pager.xpath === 'string' ? pager.xpath : '',
        typeof pager.text === 'string' ? pager.text.replace(/\s+/g, ' ').trim() : ''
      )
      return
    }
    if (
      rawSelection &&
      typeof rawSelection === 'object' &&
      (rawSelection as { choiceRequired?: unknown }).choiceRequired === true
    ) {
      tell('请先在操作台选择「文本内容」或「链接地址」')
      return
    }
    const rawLoopRel = rawSelection && typeof rawSelection === 'object'
      ? (rawSelection as { loopRelativeFields?: unknown }).loopRelativeFields
      : undefined
    const loopRelativeFields = Array.isArray(rawLoopRel)
      ? rawLoopRel.map(entry => {
          if (!entry || typeof entry !== 'object') return null
          const rec = entry as { relativeSelector?: unknown; values?: unknown }
          if (typeof rec.relativeSelector !== 'string' || !rec.relativeSelector.trim()) return null
          return {
            relativeSelector: rec.relativeSelector,
            values: Array.isArray(rec.values)
              ? rec.values.slice(0, 40).map(value => String(value ?? '').slice(0, 2000))
              : undefined,
          }
        })
      : undefined
    const draft = visibleDraft(localizePickValue(raw, fieldNameLangRef.current), document)
    const preservedUrl = preserveQueryUrl(activeUrlRef.current, draft.sourceUrl)
    const payload = {
      sourceUrl: preservedUrl,
      sample: draft.sample,
      ir: {
        ...draft.ir,
        name: task.name,
        nodes: [draft.ir.nodes[0]!, { ...draft.ir.nodes[1]!, fields: draft.fields }],
      },
    }
    const loopClick = raw && typeof raw === 'object'
      ? (raw as { loopClick?: { linkField?: unknown } }).loopClick
      : undefined
    const loopField = loopClick && typeof loopClick.linkField === 'string' ? loopClick.linkField : ''
    const mouseAction = raw && typeof raw === 'object'
      ? (raw as { mouseAction?: { action?: unknown; field?: unknown } }).mouseAction
      : undefined
    const mouseKind = mouseAction?.action === 'click' || mouseAction?.action === 'hover' ? mouseAction.action : ''
    const mouseField = mouseAction && typeof mouseAction.field === 'string' ? mouseAction.field : ''
    const actionPick = Boolean(loopField || (mouseKind && mouseField))

    if (!actionPick) {
      const appended = appendPickedFieldToLiveFlow(payload, workingDocRef.current, {
        matched: draft.matched,
        rows: draft.rows,
        existingRows: sampleRowsRef.current,
        loopRelativeFields,
        lang: fieldNameLangRef.current,
      })
      if (appended) {
        workingDocRef.current = appended.doc
        sampleRowsRef.current = appended.rows
        setWorkingDoc(appended.doc)
        setWorkingSample(prev => prev ?? { url: preservedUrl, html: draft.sample })
        setSampleRows(appended.rows)
        setPreviewExpanded(false)
        setPreviewPage(1)
        setSelectedStep('extract')
        setShowPreview(true)
        setDirty(true)
        tell('')
        syncPickerState(appended.doc)
        leaveSingleMode()
        schedulePulse()
        return
      }
    }

    const built = pickedSelectionToFlowV2(payload, workingDocRef.current, fieldNameLangRef.current)
    built.doc.name = task.name
    built.doc.root.url = preservedUrl
    const withPager = applyAllStepSettings(
      built.doc,
      composeStepCfg(stepCfg),
      {
        enabled: paginationEnabled,
        selector: nextSelector,
        kind: guessSelectorKind(nextSelector, nextKind),
        maxPages,
        mode: pagerMode,
      }
    )
    let nextDoc = withPager
    let nextPage: 1 | 2 = 1
    if (loopField) {
      try {
        nextDoc = attachDetailSubflowToWorkflow(withPager, loopField)
        nextPage = 2
      } catch {
        nextDoc = withPager
      }
    } else if (mouseKind && mouseField) {
      try {
        nextDoc = attachLoopInteractionToWorkflow(withPager, mouseField, mouseKind)
      } catch {
        nextDoc = withPager
      }
    }
    const nextCfg = readStepSettings(nextDoc)
    workingDocRef.current = nextDoc
    sampleRowsRef.current = draft.rows
    setWorkingDoc(nextDoc)
    setStepCfg(nextCfg)
    setStepName(nextCfg.stepName)
    setCollectInLoop(nextCfg.collectInLoop)
    setWorkingSample({ url: preservedUrl, html: draft.sample })
    setSampleRows(draft.rows)
    setTotalRows(draft.matched)
    setPreviewExpanded(false)
    setPreviewPage(nextPage)
    setSelectedStep('extract')
    setShowPreview(true)
    setDirty(true)
    // Octoparse clears the live selection after applying a preview while keeping
    // the completion prompt armed, so the next click starts the next field.
    tell(
      nextPage === 2
        ? `已生成「循环点击每个链接」子流程（${loopField}）`
        : mouseKind && mouseField
          ? `已添加「${mouseKind === 'click' ? '点击该链接' : '移动到元素上'}」步骤（${mouseField}）`
          : ''
    )
    syncPickerState(nextDoc)
    leaveSingleMode()
    schedulePulse()
  }

  // Octoparse's "采集所选字段数据": confirm the inferred list first when needed,
  // then read the selected fields into the preview in one action.
  async function collectPagerPicked(): Promise<void> {
    if (!invokeHost || !isRealHttpUrl(activeUrlRef.current) || busyRef.current) return
    setBusy(true)
    busyRef.current = true
    try {
      const raw = await invokeHost('pick_web_lab', { action: 'read' })
      if (!aliveRef.current) return
      applyPicked(raw)
    } catch (e) {
      if (aliveRef.current) tell(errText(e), true)
    } finally {
      busyRef.current = false
      if (aliveRef.current) setBusy(false)
    }
  }

  async function collectPicked(): Promise<void> {
    if (!invokeHost || !isRealHttpUrl(activeUrlRef.current) || busyRef.current) return
    setBusy(true)
    busyRef.current = true
    try {
      if (pickModeRef.current !== 'pager') {
        try {
          await invokeHost('pick_web_lab', { action: 'selectall' })
        } catch {
          // Single/no-list selections still go straight to read below.
        }
      }
      const raw = await invokeHost('pick_web_lab', { action: 'read' })
      if (!aliveRef.current) return
      applyPicked(raw)
    } catch (e) {
      if (aliveRef.current) tell(errText(e), true)
    } finally {
      busyRef.current = false
      if (aliveRef.current) setBusy(false)
    }
  }

  function elementCheck(role:ElementCheck['role'],kind:SelectorKind,selector:string):ElementCheck|undefined{
    const view=recognizedView.current,css=kind==='css'?selector:kind==='xpath'?(role==='row'?pickedListCSS(selector):pickedPagerCSS(selector)):null
    if(!localPageCurrent||!view?.inspectionKey||!css)return undefined
    const base=workingDoc,entry=base.root.children[0],list=entry?.type==='loop'&&entry.loopType==='FixedItem'?entry.children[0]:entry
    const xpath=role==='row'&&kind==='css'&&view.list===css&&list?.id===titleNode?.id?pickedListXPath(css):null
    const canList=Boolean(xpath&&list?.type==='loop'&&list.loopType==='VariableItemList')
    const canPager=role==='next'&&kind==='css'&&view.next?.selector===css&&entry?.type==='loop'&&entry.loopType==='FixedItem'&&entry.ordinaryDeclaredTarget===view.next.target&&(entry.id===titleNode?.id||entry.children[1]?.id===titleNode?.id)
    return {role,selector:css,cursor:publicCursor,read:c=>{const host=pageViewRef.current;if(!host)throw Error('当前页已关闭。');return host.inspect(c)},...((canList||canPager)&&!stepFormDirty&&visible&&urlDraft.trim()===activeUrl?{adoptPicked:()=>{
      if(workingDocRef.current!==base||recognizedView.current!==view||busyRef.current||!publicCursor||publicCursor.revision!==view.inspectionKey||publicCursor.selector!==css||publicCursor.role!==role||base.root.url!==activeUrl)throw Error('当前页面或草稿已变化，未改动。')
      if(canPager){
       const next=adoptDeclaredPagerXPath(base,task.urls,view,publicCursor)
       const sum=summarizeWorkflowDoc(next)
       workingDocRef.current=next;setWorkingDoc(next);setStepCfg(readStepSettings(next));setNextSelector(sum.nextSelector);setNextKind(sum.nextKind);setDirty(true);tell('已将点选翻页写为 XPath，保持原目标和页数；尚未保存或启动。')
       return
      }
      const before=projectOrdinary(base,task.urls),next=updateListLocator(base,xpath!,'xpath')
      if(before.list!==css||JSON.stringify(projectOrdinary(next,task.urls))!==JSON.stringify(before))throw Error('点选结果不能等价表示现有列表，未改动。')
      workingDocRef.current=next;setWorkingDoc(next);setDirty(true);tell('已将点选列表写为 XPath，仍匹配同一组行；尚未保存或启动。')
    }}:{})}
  }
  function focusDeclaredPager(){editPager(null);setLocalPagePick(true);requestAnimationFrame(()=>pageViewRef.current?.focusPager())}
  function startPagerEdit(v:GrantedView,cap?:number){
    if(!pageHost||!pageReceipt||pageReceipt.url!==activeUrl||recognizedView.current!==v||stepFormDirty||urlDraft.trim()!==activeUrl||!visible)throw Error('请先确认当前页面并应用未完成的参数。')
    const base=workingDocRef.current,p=base.root.children[0];if(p?.type!=='loop'||p.loopType!=='FixedItem'||!p.ordinaryDeclaredTarget)return false
    editPager(beginPagerRevision(base,task.urls,activeUrl,task.id,v,cap));return true
  }
  function applyPagerRevision(cap:number){
    if(!pagerRevision||!pageReceipt||pageReceipt.url!==activeUrl||!visible||busyRef.current||stepFormDirty||urlDraft.trim()!==activeUrl)throw Error('当前页面或步骤已变化，未覆盖。')
    const d=revisePager(pagerRevision,workingDocRef.current,task.urls,activeUrl,task.id,recognizedView.current,cap),sum=summarizeWorkflowDoc(d),cfg=readStepSettings(d)
    workingDocRef.current=d;setWorkingDoc(d);setStepCfg(cfg);setPaginationEnabled(sum.paginationEnabled);setNextSelector(sum.nextSelector);setNextKind(sum.nextKind);setMaxPages(sum.maxPages);setMaxPagesDraft(String(sum.maxPages));setPagerMode(sum.pagerMode);if(!sum.paginationEnabled&&(selectedStep==='page'||selectedStep==='click'))setSelectedStep('list');setDirty(true);editPager(null);tell('翻页修改已应用到草稿；尚未保存或启动。')
  }
  function useDeclaredPager(view:GrantedView,cap:number,approvedPaths?:string[]){
    if(!visible||!pageHost||!pageReceipt||pageReceipt.url!==activeUrl||recognizedView.current!==view||stepFormDirty||busyRef.current||urlDraft.trim()!==activeUrl||!view.next)throw Error('页面或步骤已变化，未应用翻页规则。')
    if(approvedPaths===undefined&&startPagerEdit(view,cap))return
    const d=setDeclaredPager(workingDocRef.current,task.urls,activeUrl,view,cap,approvedPaths),cfg=readStepSettings(d)
    workingDocRef.current=d;setWorkingDoc(d);setStepCfg(cfg);setPaginationEnabled(true);setNextSelector(view.next.selector);setNextKind('css');setMaxPages(cap);setMaxPagesDraft(String(cap));setPagerMode('fixed');setDirty(true);tell('翻页规则已加入草稿，未打开下一页。')
  }
  function useDeclaredFields(view:GrantedView,indices:number[]){
    if(!visible||!pageHost||!pageReceipt||pageReceipt.url!==activeUrl||stepFormDirty||busyRef.current)throw Error('页面或步骤已变化；先应用当前修改。')
    const a=appendGrantedFields(workingDocRef.current,task.urls,activeUrl,view,indices),cfg=readStepSettings(a.doc)
    workingDocRef.current=a.doc;sampleRowsRef.current=a.rows;setWorkingDoc(a.doc);setStepCfg(cfg);setStepName(cfg.stepName);setCollectInLoop(cfg.collectInLoop);setWorkingSample(pageReceipt);setSampleRows(retainSampleRows(a.rows));setTotalRows(a.rows.length);setPreviewPage(1);setPreviewExpanded(false);setShowPreview(true);setSelectedStep('extract');chooseNode(a.step);setConfigTab('basic');setDirty(true);tell('已添加 '+a.added.length+' 个字段到当前草稿，尚未保存。')
  }
  async function handleAutoRecognizeClick(): Promise<void> {
    if (busyRef.current || stagedLists) return
    const token=++recognitionVersion.current, url=activeUrlRef.current
    setBusy(true); busyRef.current=true
    try {
      const res=pageHost?(pageReceipt?.url===url?{sample:pageReceipt}:null):await onAutoRecognize(url)
      if (!aliveRef.current || token!==recognitionVersion.current || url!==activeUrlRef.current) return
      if (!res) { tell('未取得当前页面样本，可改用手动点选。',true);return }
      if (new URL(res.sample.url).origin !== new URL(url).origin) {tell('网址跳转到了其他站点，请确认目标网址后重新选择。',true);return}
      if(pageHost&&recognizedView.current&&startPagerEdit(recognizedView.current))return
      const staged=(pageHost?declaredList(workingDocRef.current,res.sample,recognizedView.current,task.urls):null)??stageLists(workingDocRef.current,res.sample)
      if (!staged.choices.length&&!canManuallyReview(staged)) {tell('没有发现重复列表，当前规则未更改。可直接点选网页元素。',true);return}
      setStagedLists(staged)
    } catch(e) {
      if(aliveRef.current && token===recognitionVersion.current)tell(errText(e),true)
    } finally {
      busyRef.current=false; if(aliveRef.current)setBusy(false)
    }
  }

  function applyChosenList(res: ReviewedList): void {
    if (!stagedLists || stagedLists.base !== workingDocRef.current || (stagedLists.declared && stagedLists.declared.view!==recognizedView.current)) {setStagedLists(null);tell('草稿已变化，请重新识别。',true);return}
    const nextDoc=structuredClone(res.doc);nextDoc.name=task.name
    const sum=summarizeWorkflowDoc(nextDoc), cfg=readStepSettings(nextDoc)
    workingDocRef.current=nextDoc;setWorkingDoc(nextDoc);setStepCfg(cfg);setStepName(cfg.stepName)
    setCollectInLoop(cfg.collectInLoop);setSelectedStep('extract');setWorkingSample(res.sample)
    const cols=sum.fields.map(f=>f.name)
    setSampleRows(retainSampleRows(res.rows.slice(0,250).map(row=>cols.map(k=>row[k]??''))));setTotalRows(res.rows.length)
    setPreviewPage(1);setPreviewExpanded(false);setShowPreview(true);setDirty(true)
    // Do not carry an earlier draft's pagination controls into the chosen current-page rule.
    setPaginationEnabled(sum.paginationEnabled);setNextSelector(sum.nextSelector);setNextKind(sum.nextKind)
    setMaxPages(sum.maxPages);setMaxPagesDraft(String(sum.maxPages));setPagerMode(sum.pagerMode);setStagedLists(null)
    tell('已加入草稿，尚未保存。')
  }

  useEffect(() => {
    setStagedLists(null)
    recognitionVersion.current++
    lastWebLabSyncRef.current = ''
  }, [activeUrl, visible])

  function syncBounds(): void {
    // The same WebView2 tab is resized, with no navigation or device spoofing.
    const vp = hostRectRef.current
    if (!vp || closedRef.current || !invokeHost) return
    if (shouldHide()) {
      if (workbenchOverlayOpen() && pickModeRef.current !== 'idle') {
        hiddenOverlayModeRef.current = pickModeRef.current
      }
      if (lastWebLabSyncRef.current !== 'hide') {
        lastWebLabSyncRef.current = 'hide'
        void sendWebLab('hide')
      }
      return
    }
    const box = vp.getBoundingClientRect()
    const dpr = window.devicePixelRatio || 1
    const dpi = Math.round(dpr * 96)
    const minLeft = Math.floor((56 * dpi + 95) / 96)
    const maxLeft = Math.floor((324 * dpi + 95) / 96)
    const left = Math.max(minLeft, Math.min(maxLeft, Math.ceil(box.left * dpr)))
    const top = Math.ceil(box.top * dpr)
    const right = vp.dataset.narrow
      ? Math.min(Math.ceil((viewportRef.current?.getBoundingClientRect().right ?? box.right) * dpr), left + Math.ceil(box.width * dpr))
      : Math.ceil(box.right * dpr)
    const bottom = Math.ceil(box.bottom * dpr)
    if (right - left < 275 * dpr || bottom - top < 116 * dpr) {
      if (lastWebLabSyncRef.current !== 'hide') {
        lastWebLabSyncRef.current = 'hide'
        void sendWebLab('hide')
      }
      return
    }
    const dest = pendingNavUrlRef.current ?? undefined
    pendingNavUrlRef.current = null
    const syncKey = `show:${left},${top},${right},${bottom}`
    if (!dest && lastWebLabSyncRef.current === syncKey && !hiddenOverlayModeRef.current) {
      return
    }
    lastWebLabSyncRef.current = syncKey
    void sendWebLab('show', { left, top, right, bottom }, dest).then(() => {
      const restoreMode = hiddenOverlayModeRef.current
      hiddenOverlayModeRef.current = null
      if (dest && aliveRef.current && autoArmedUrlRef.current !== dest) {
        autoArmedUrlRef.current = dest
        void armPicker('authorarm')
      } else if (!dest && aliveRef.current && restoreMode) {
        void armPicker(restoreMode, true)
      } else if (!dest && aliveRef.current && pickModeRef.current !== 'idle') {
        // Hide clears the native selection epoch; resume pulse so a stale mode resets cleanly.
        schedulePulse()
      }
    })
  }

  function queueSync(): void {
    if (rafRef.current !== null) return
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null
      syncBounds()
    })
  }

  useEffect(() => {
    recognitionVersion.current++
    setStagedLists(null)
    const nextUrl = savedPreviewUrl(task)
    entered.current=task;const prior=readHtml(task),restored=prior&&!prior.conflict?prior.edit:null,initialDoc=restored?.doc??task.doc
    setRecoveryChoice(prior?.conflict?prior.edit:null);setWasRestored(Boolean(restored))
    const nextSum = summarizeWorkflowDoc(initialDoc)
    setActiveUrl(nextUrl)
    setUrlDraft(nextUrl)
    setNarrowPreview(false)
    setScrollReviewId('');showDedup(false);showSnapshot(false);showTransfer(false);setTransferUndo(null)
    setWorkingDoc(structuredClone(initialDoc))
    setWorkingSample(null)
    setSampleRows([])
    setTotalRows(0)
    setPreviewExpanded(false)
    setSelectedStep(restored?.focus??(nextSum.fields.length > 0 ? 'extract' : 'open'))
    setConfigTab(restored?.tab??'basic')
    setStepCfg(readStepSettings(initialDoc))
    setStepName(nextSum.stepName || '提取列表数据')
    setCollectInLoop(nextSum.collectInLoop)
    setPaginationEnabled(nextSum.paginationEnabled)
    setNextSelector(nextSum.nextSelector)
    setNextKind(nextSum.nextKind)
    setMaxPages(nextSum.maxPages)
    setPagerMode(nextSum.pagerMode)
    setPreviewPage(1)
    setRowDetail(null)
    setAddFieldMenu(false)
    setFieldMenuIdx(null)
    setShowFixedField(false)
    setFormatFieldIdx(null)
    setFieldSettingsIdx(null)
    setActivePreviewField(null)
    setActivePreviewRow(null)
    hiddenOverlayModeRef.current = null
    setTriggerFormOpen(false)
    setShowNextLevel(false)
    setDirty(Boolean(restored))
    autoArmedUrlRef.current = ''
    if (isRealHttpUrl(nextUrl)) {
      pendingNavUrlRef.current = nextUrl
      closedRef.current = false
      queueSync()
    }
  }, [task.id])

  useEffect(() => {
    aliveRef.current = true
    if (!invokeHost || !isRealHttpUrl(activeUrl)) {
      return () => {
        aliveRef.current = false
      }
    }
    closedRef.current = false
    pendingNavUrlRef.current = activeUrl
    syncBounds()

    const hostRect = hostRectRef.current
    const ro = typeof ResizeObserver !== 'undefined' && hostRect ? new ResizeObserver(() => queueSync()) : null
    if (ro && hostRect) ro.observe(hostRect)

    const mo = new MutationObserver(records => {
      const relevant = records.some(rec => {
        if (
          rec.type === 'attributes' &&
          (rec.attributeName === 'open' || rec.attributeName === 'aria-modal')
        ) {
          return true
        }
        const el = rec.target instanceof Element ? rec.target : rec.target.parentElement
        if (!el) return true
        if (el.closest('dialog,[role="dialog"],[aria-modal="true"]')) return true
        return !el.closest(
          '.fw2-vpick-preview-body,.fw2-vpick-steps,.fw2-vpick-config-body,.fw2-vpick-header'
        )
      })
      if (relevant) queueSync()
    })
    mo.observe(document.body, {
      attributes: true,
      attributeFilter: ['open', 'hidden', 'class', 'style', 'aria-hidden', 'aria-modal'],
      childList: true,
      subtree: true,
    })

    const onResize = () => queueSync()
    const onVis = () => queueSync()
    const onPageHide = () => closeWebLabSync()
    const onBatch = () => void armPicker('authorarm')
    const onSingle = () => void armPicker('authorsingle')
    const onAll = () => void invokePick('selectall')
    const onUndo = () => void invokePick('undo')
    const onPrev = () => void collectPicked()
    const onEsc = () => void cancelPicker()
    const onRet = () => {
      closeWebLabSync()
      onBack()
    }

    window.addEventListener('resize', onResize)
    window.addEventListener('pagehide', onPageHide)
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('cc-focus-batch', onBatch)
    window.addEventListener('cc-focus-single', onSingle)
    window.addEventListener('cc-focus-select-all', onAll)
    window.addEventListener('cc-focus-undo', onUndo)
    window.addEventListener('cc-focus-preview', onPrev)
    window.addEventListener('cc-focus-escape', onEsc)
    window.addEventListener('cc-focus-return', onRet)

    return () => {
      aliveRef.current = false
      ro?.disconnect()
      mo.disconnect()
      window.removeEventListener('resize', onResize)
      window.removeEventListener('pagehide', onPageHide)
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('cc-focus-batch', onBatch)
      window.removeEventListener('cc-focus-single', onSingle)
      window.removeEventListener('cc-focus-select-all', onAll)
      window.removeEventListener('cc-focus-undo', onUndo)
      window.removeEventListener('cc-focus-preview', onPrev)
      window.removeEventListener('cc-focus-escape', onEsc)
      window.removeEventListener('cc-focus-return', onRet)
      closeWebLabSync()
    }
  }, [activeUrl, invokeHost, visible])

  useEffect(() => {
    queueSync()
  }, [showWorkflow, showPreview, workflowColumnStep, lowerPanelStep])

  // Picker modals/drawers live in the trusted shell DOM, which sits underneath the
  // native WebView2 child HWND. Hide the native page while one is open so the dialog
  // is visible and the full-window mask doesn't look like a frozen page; restore it
  // immediately after the modal closes.
  useEffect(() => {
    queueSync()
    if (pickModeRef.current !== 'idle') schedulePulse()
  }, [showNextLevel, showFixedField, formatFieldIdx, fieldSettingsIdx, rowDetail])

  function handleNavigateUrl(target: string): void {
    const clean = target.trim()
    if (!clean) return
    if(pageHost&&(!ordinaryAddress(clean)||ordinaryAddress(clean)?.origin!==ordinaryAddress(initialUrl)?.origin||!task.urls.includes(clean)&&clean!==initialUrl)){tell('本机静态查看只接受当前任务中、同一发布方的明确页面。',true);return}
    setActiveUrl(clean)
    setUrlDraft(clean)
    autoArmedUrlRef.current = ''
    if (isRealHttpUrl(clean)) {
      pendingNavUrlRef.current = clean
      closedRef.current = false
      lastKeyRef.current = ''
      queueSync()
    }
  }

  function currentPagerSnapshot() {
    return {
      enabled: paginationEnabled,
      selector: nextSelector,
      kind: guessSelectorKind(nextSelector, nextKind),
      maxPages,
      mode: pagerMode,
    }
  }

  function recomputePreview(doc: WorkflowDocV2): boolean {
    if (!workingSample) return false
    try {
      let ordinary=false;try{projectOrdinary(doc);ordinary=true}catch{/* Nonordinary workflows retain their existing preview semantics. */}
      const report = evaluateOfflineSample(doc,[workingSample],undefined,ordinary)
      const nextFields = summarizeWorkflowDoc(doc).fields
      const rows = report.rows.map(row => nextFields.map(f => row[f.name] ?? ''))
      setSampleRows(retainSampleRows(rows))
      setTotalRows(rows.length)
      return true
    } catch(e) {
      if(summarizeWorkflowDoc(doc).fields.some(f=>f.allowDefault===true)){setSampleRows([]);setTotalRows(0);tell(e instanceof Error?e.message:'字段样本未通过核对。',true)}
      return false
    }
  }

  function composeStepCfg(base: StepSettingsSnapshot = stepCfg): StepSettingsSnapshot {
    return {
      ...base,
      stepName,
      collectInLoop,
    }
  }

  function persistStepCfg(cfg: StepSettingsSnapshot, msg: string): WorkflowDocV2 {
    const next = applyAllStepSettings(workingDoc, composeStepCfg(cfg), currentPagerSnapshot())
    const normalized = readStepSettings(next)
    setWorkingDoc(next)
    setStepCfg(normalized)
    setStepName(normalized.stepName)
    setCollectInLoop(normalized.collectInLoop)
    setDirty(true)
    if (msg) tell(msg)
    workingDocRef.current=next;return next
  }

  function uniqueFieldName(base: string): string {
    const clean = base.trim() || '字段'
    const existing = new Set(fields.map(f => f.name))
    if (!existing.has(clean)) return clean
    let i = 2
    while (existing.has(`${clean}_${i}`)) i++
    return `${clean}_${i}`
  }

  function appendField(field: ExtractField, fallbackValue: string): void {
    const next = applyFieldEditsToDoc(workingDoc, [...fields, field])
    workingDocRef.current = next
    setWorkingDoc(next)
    setDirty(true)
    setAddFieldMenu(false)
    setShowFixedField(false)
    const recomputed = recomputePreview(next)
    if (!recomputed) {
      const nextRows = sampleRows.map(row => [...row, fallbackValue])
      sampleRowsRef.current = nextRows
      setSampleRows(nextRows)
      setTotalRows(prev => Math.max(prev, sampleRows.length))
    }
    syncPickerState(next)
    tell(`已添加字段「${field.name}」`)
  }

  function addMetaField(kind: AddMetaKind, fixedName = '', fixedValue = ''): boolean {
    const id = `fld_meta_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    const build = (name: string, extractType: ExtractField['extractType'], fixed?: string): ExtractField => ({
      id,
      name: uniqueFieldName(name),
      extractType,
      fixedValue: fixed,
      selectorKind: 'css',
      useRelative: false,
      relativeSelector: '',
      absSelector: '',
      cleaners: [],
    })
    let field: ExtractField
    let fallback = ''
    if (kind === 'time') { field = build('采集时间', 'GenerateCurrentDateTime'); fallback = sampleLocalTime(new Date()) }
    else if (kind === 'fixed') { field = build(fixedName || '固定字段', 'GenerateFixedValue', fixedValue); fallback = fixedValue }
    else if (kind === 'pageUrl') field = build('页面网址', 'ExtractPageURL')
    else if (kind === 'pageTitle') field = build('页面标题', 'ExtractPageTitle')
    else if (kind === 'pageDescription') field = build('页面描述', 'ExtractPageDescription')
    else if (kind === 'pageKeywords') field = build('页面关键词', 'ExtractPageKeywords')
    else field = build('页面源码', 'ExtractPageSource')
    const working = workingDocRef.current
    const candidate = applyFieldEditsToDoc(working, [...fields, field])
    const blocked = ordinaryViewportFieldBlockReason(savedBaselineRef.current, working, candidate, task.urls)
    if (blocked) {
      tell(blocked, true)
      if (kind !== 'fixed') setAddFieldMenu(false)
      return false
    }
    appendField(field, fallback)
    return true
  }

  function addFieldHint(): void {
    if(pageHost){setAddFieldMenu(false);if(localPageCurrent){setLocalPagePick(true);requestAnimationFrame(()=>pageViewRef.current?.focusFirst())}return}
    if (pickModeRef.current === 'idle') void armPicker('authorarm')
    setAddFieldMenu(false)
    tell('请在点选模式下继续点击网页中的元素，系统会自动追加数据列')
  }

  function closeFormatEditor(): void {
    setFormatFieldIdx(null)
    setCleanerArg('')
    setCleanerReplacement('')
  }

  function buildCleanerFromForm(): CleanerOp {
    const arg = cleanerArg.trim()
    if (cleanerType === 'Replace') return { type: 'Replace', find: arg || ' ', replace: cleanerReplacement }
    if (cleanerType === 'RegReplace') return { type: 'RegReplace', pattern: arg || '\\s+', replace: cleanerReplacement }
    if (cleanerType === 'RegMatch') return { type: 'RegMatch', pattern: arg || '[0-9]+\\.?[0-9]*' }
    if (cleanerType === 'AddPrefix') return { type: 'AddPrefix', prefix: arg || '[前缀] ' }
    if (cleanerType === 'AddSuffix') return { type: 'AddSuffix', suffix: arg || ' [后缀]' }
    if (cleanerType === 'FormatDateTime' || cleanerType === 'FormatTimestamp' || cleanerType === 'FormatTimeZone') {
      return {
        type: cleanerType,
        format: arg || 'YYYY-MM-DD HH:mm:ss',
        offsetMinutes: 480,
        ...(cleanerType === 'FormatTimestamp' ? { unit: 'auto' as const } : {}),
      }
    }
    return { type: cleanerType }
  }

  function updateFieldPatch(index: number, patch: Partial<ExtractField>): void {
    if (!fields[index]) return
    const updated = fields.map((f, i) => (i === index ? { ...f, ...patch } : f))
    const working = workingDocRef.current
    const next = applyFieldEditsToDoc(working, updated)
    const blocked = ordinaryViewportFieldBlockReason(savedBaselineRef.current, working, next, task.urls)
    if (blocked) {
      tell(blocked, true)
      return
    }
    workingDocRef.current = next
    setWorkingDoc(next)
    setDirty(true)
    recomputePreview(next)
  }

  function applyCleanerToField(index: number): void {
    const target = fields[index]
    if (!target) return
    let op:CleanerOp
    let plainText=false
    if(target.extractType==='ExtractText'&&['Replace','AddPrefix','AddSuffix'].includes(cleanerType)&&isOrdinaryRule(workingDoc)){try{projectOrdinary(workingDoc);plainText=true}catch{/* leave other editors unchanged */}}
    if(plainText){
      // The data here is a literal, not a label. A single space is a valid search; a blank replacement removes it.
      if(!cleanerArg.length){tell(cleanerType==='Replace'?'查找文本不能为空；可输入一个空格。':'前缀或后缀不能为空；可输入一个空格。',true);return}
      if(cleanerArg.length>256||cleanerType==='Replace'&&cleanerReplacement.length>256||target.cleaners.length>=20){tell('普通文本每项限 256 字符，每列最多 20 项清洗。',true);return}
      op=cleanerType==='Replace'?{type:'Replace',find:cleanerArg,replace:cleanerReplacement}:cleanerType==='AddPrefix'?{type:'AddPrefix',prefix:cleanerArg}:{type:'AddSuffix',suffix:cleanerArg}
    }else{op=buildCleanerFromForm()}
    const updated = fields.map((f, i) => (i === index ? { ...f, cleaners: [...f.cleaners, op] } : f))
    const next = applyFieldEditsToDoc(workingDoc, updated)
    setWorkingDoc(next)
    setDirty(true)
    const label = CLEANER_OPTIONS.find(o => o.value === cleanerType)?.label ?? cleanerType
    const recomputed = recomputePreview(next)
    if (!recomputed) {
      // Without a live sample, still keep the preview shape and flag the applied formatter.
      setSampleRows(prev => prev.map(row => [...row]))
    }
    tell(`已为「${target.name}」应用数据格式化：${label}`)
  }

  function clearFieldCleaners(index: number): void {
    const target = fields[index]
    if (!target) return
    const updated = fields.map((f, i) => (i === index ? { ...f, cleaners: [] } : f))
    const next = applyFieldEditsToDoc(workingDoc, updated)
    setWorkingDoc(next)
    setDirty(true)
    recomputePreview(next)
    tell(`已清除「${target.name}」的全部数据格式化`)
  }

  function applyTriggerChange(nextTriggers: TriggerRule[], msg: string): void {
    const next=persistStepCfg({ ...stepCfg, stepName, collectInLoop, triggers: nextTriggers }, msg)
    try{projectOrdinary(next);recomputePreview(next)}catch{/* Unsupported tasks keep the existing preview. */}
  }

  function addTrigger(): void {
    if (fields.length === 0) {
      tell('请先配置至少 1 个采集字段，再新增触发器', true)
      return
    }
    const fieldName = trigField || fields[0]!.name
    const relative=ordinarySaveEligible&&trigOp.startsWith('Date')&&dateBase!=='Custom'
    const rule = makeTriggerRule(fields, fieldName, trigOp, relative?'':trigValue, trigAction)
    if(relative){rule.groups[0]!.conditions[0]!.dateTimeType=dateBase;rule.name=(rule.name+' · '+(dateBase==='CurrentTime'?'运行开始时刻':'运行日 UTC 零点')).slice(0,60)}
    if(ordinaryAddress(workingDoc.root.url)&&compareMode!=='raw'){
      if(compareMode==='Replace'&&(!compareFrom||compareFrom.length>128||Array.from(compareTo).length>Array.from(compareFrom).length)){tell('请填写要替换的固定文字；替换后不可更长。',true);return}
      rule.groups[0]!.conditions[0]!.cleaners=[compareMode==='Replace'?{type:'Replace',find:compareFrom,replace:compareTo}:{type:compareMode}]
    }
    applyTriggerChange([...stepCfg.triggers, rule], `已新增触发器「${rule.name}」`)
    setTriggerFormOpen(false)
    setTrigValue('');setDateBase('Custom')
  }

  function toggleTrigger(index: number): void {
    const nextTriggers = stepCfg.triggers.map((t, i) => (i === index ? { ...t, enabled: !t.enabled } : t))
    applyTriggerChange(nextTriggers, '已更新触发器启用状态')
  }

  function removeTrigger(index: number): void {
    const nextTriggers = stepCfg.triggers.filter((_, i) => i !== index)
    applyTriggerChange(nextTriggers, '已删除触发器')
  }

  function handleNextLevelPick(fieldName: string): void {
    if (!fields.some(f => f.name === fieldName && isDetailLink(f))) return
    try {
      const withDetail = attachDetailSubflowToWorkflow(workingDoc, fieldName, detailRecipe(workingDoc)?.rule.fields)
      setWorkingDoc(withDetail)
      setShowNextLevel(false)
      setPreviewPage(2)
      setDirty(true)
      tell(`已按「${fieldName}」生成二级详情页子流程（打开详情页 → 提取详情页数据）`)
    } catch (e) {
      tell(errText(e), true)
    }
  }

  function handleOpenNextLevel(): void {
    if (fields.length === 0) {
      tell('请先配置列表字段，再进入下一级页面', true)
      return
    }
    if (hasDetailSubflow) {
      setPreviewPage(listScope ? 2 : 1)
      tell(listScope ? '已切换到下一级页面数据预览' : '已返回一级列表数据预览')
      return
    }
    if (!fields.some(isDetailLink)) {tell('请先添加链接地址字段，再配置详情页。',true);return}
    setShowNextLevel(true)
  }

  function applyRenamedColumns(updated:ExtractField[]):boolean {
    try{
      if(fieldLinks&&stepFormDirty)throw Error('先应用或取消正在修改的步骤，再改字段名。')
      const d=fieldLinks?renameLinkedFields(workingDocRef.current,task.urls,updated):applyFieldEditsToDoc(workingDocRef.current,updated)
      if(fieldLinks){const triggers=readStepSettings(d).triggers;setStepCfg(prev=>({...prev,triggers}))}
      rejectedFieldName.current=null;workingDocRef.current=d;setWorkingDoc(d);setDirty(true);return true
    }catch(e){const reason=e instanceof Error?e.message:'未改动字段名。';if(fieldLinks)rejectedFieldName.current={doc:workingDocRef.current,reason};tell(reason,true);return false}
  }

  function handleRenameField(index: number, nextName: string): boolean {
    const updated: ExtractField[] = fields.map((f, i) => (i === index ? { ...f, name: nextName } : f))
    return applyRenamedColumns(updated)
  }

  function smartSuggestionForField(index: number, lang: FieldNameLang): string {
    const field = fields[index]
    if (!field) return ''
    const values = sampleRows.map(row => String(row?.[index] ?? '')).filter(v => v.trim().length > 0)
    return suggestSmartFieldName({
      selector: field.relativeSelector || field.absSelector || field.backupRelativeSelector || field.backupAbsSelector,
      extractType: field.extractType,
      values,
      attribute: field.attributeName,
      lang,
    })
  }

  function handleSmartRenameField(index: number): void {
    const field = fields[index]
    if (!field) return
    setFieldMenuIdx(null)
    const lang = fieldNameLangRef.current
    const suggestion = smartSuggestionForField(index, lang)
    if (!suggestion) {
      tell(`「${field.name}」没有足够的语义线索，暂时无法自动命名`, true)
      return
    }
    const otherNames = fields.filter((_, i) => i !== index).map(f => f.name)
    const nextName = uniqueSmartFieldName(suggestion, otherNames)
    if (!nextName || nextName === field.name) {
      tell(`「${field.name}」已经是合适的字段名`)
      return
    }
    const updated: ExtractField[] = fields.map((f, i) => (i === index ? { ...f, name: nextName } : f))
    if(!applyRenamedColumns(updated))return
    tell(`已智能命名「${field.name}」为「${nextName}」`)
  }

  function handleToggleFieldNameLang(): void {
    const nextLang: FieldNameLang = fieldNameLang === 'zh' ? 'en' : 'zh'
    const desired: Array<string | null> = fields.map((field, index) => {
      const current = field.name
      const localized = localizeFieldName(current, nextLang)
      if (isGenericAutoFieldName(current)) {
        return smartSuggestionForField(index, nextLang) || localized || current
      }
      if (localized && localized.toLowerCase() !== current.toLowerCase()) return localized
      const zhSuggestion = smartSuggestionForField(index, 'zh')
      const enSuggestion = smartSuggestionForField(index, 'en')
      const target = nextLang === 'en' ? enSuggestion : zhSuggestion
      const matchesSmartName =
        Boolean(zhSuggestion && current.toLowerCase() === zhSuggestion.toLowerCase()) ||
        Boolean(enSuggestion && current.toLowerCase() === enSuggestion.toLowerCase())
      if (matchesSmartName && target) return target
      return null
    })
    const changed: Array<string | null> = desired.map((name, index) =>
      name && name.toLowerCase() !== fields[index]!.name.toLowerCase() ? name : null
    )
    const unchangedNames = fields.filter((_, index) => !changed[index]).map(f => f.name)
    const updates = new Map<number, string>()
    const assignedNames: string[] = []
    changed.forEach((candidate, index) => {
      if (!candidate) return
      const unique = uniqueSmartFieldName(candidate, [...unchangedNames, ...assignedNames]) || candidate
      assignedNames.push(unique)
      updates.set(index, unique)
    })
    setFieldNameLang(nextLang)
    fieldNameLangRef.current = nextLang
    storeFieldNameLang(nextLang)
    const label = nextLang === 'en' ? 'English' : '中文'
    if (updates.size === 0) {
      tell(`字段命名语言已切换为 ${label}，后续智能命名将使用该语言`)
      return
    }
    const updated: ExtractField[] = fields.map((f, index) =>
      updates.has(index) ? { ...f, name: updates.get(index)! } : f
    )
    if(!applyRenamedColumns(updated))return
    tell(`字段命名语言已切换为 ${label}，已更新 ${updates.size} 个字段名`)
  }

  const localCopyLimit=ordinarySaveEligible?12:64
  const localFieldSource=(f:ExtractField)=>ordinarySameTaskFieldCopySource(f,ordinarySaveEligible)
  function duplicateOrdinaryField(index:number){
    const selected=fields[index],original=selected&&localFieldSource(selected);if(!original||fields.length>=localCopyLimit)return
    const meta=ordinaryMetaFieldCopy(original,ordinarySaveEligible)
    const field={...structuredClone(original),id:'field_'+crypto.randomUUID(),name:meta?ordinaryMetaDuplicateName(meta.name,fields.map(f=>f.name)):ordinarySaveEligible||localLiteralFieldCopy(original)?ordinaryDuplicateName(original.name,fields.map(f=>f.name)):uniqueFieldName(original.name.slice(0,48)+'（副本）')}
    const nextFields=[...fields.slice(0,index+1),field,...fields.slice(index+1)],doc=applyFieldEditsToDoc(workingDoc,nextFields)
    if(ordinarySaveEligible){try{projectOrdinary(doc,task.urls)}catch{tell('副本不符合普通任务的字段规则，未改动。',true);return}}
    const rows=sampleRows.map(r=>[...r.slice(0,index+1),r[index]??'',...r.slice(index+1)])
    workingDocRef.current=doc;sampleRowsRef.current=rows;setWorkingDoc(doc);setSampleRows(rows);setFieldMenuIdx(null);setFieldSettingsIdx(null);setFormatFieldIdx(null);setDirty(true)
  }

  function handleDeleteField(index: number): void {
    const linked=fieldLinks?.get(fields[index]?.id??'')
    if(linked){tell('该字段仍用于'+[...linked].join('、')+'，请先解除引用。',true);return}
    const updated = fields.filter((_, i) => i !== index)
    const nextDoc = applyFieldEditsToDoc(workingDoc, updated)
    const nextRows = sampleRows.map(row => row.filter((_, i) => i !== index))
    const raw=fields[index],plain=raw&&localFieldSource(raw)
    if(plain&&(localLiteralFieldCopy(plain)||localOptionalFieldCopy(plain,ordinarySaveEligible)||ordinaryMetaFieldCopy(plain,ordinarySaveEligible))&&!stepFormDirty&&pickModeRef.current==='idle'){
      setTransferUndo({origin:'field-remove',before:workingDoc,after:nextDoc,rows:sampleRows,empty:nextRows,count:totalRows,dirty})
    }
    workingDocRef.current = nextDoc
    sampleRowsRef.current = nextRows
    setWorkingDoc(nextDoc)
    setSampleRows(nextRows)
    if (formatFieldIdx === index) closeFormatEditor()
    else if (formatFieldIdx !== null && formatFieldIdx > index) setFormatFieldIdx(formatFieldIdx - 1)
    if (fieldSettingsIdx === index) setFieldSettingsIdx(null)
    else if (fieldSettingsIdx !== null && fieldSettingsIdx > index) setFieldSettingsIdx(fieldSettingsIdx - 1)
    if (fieldMenuIdx === index) setFieldMenuIdx(null)
    else if (fieldMenuIdx !== null && fieldMenuIdx > index) setFieldMenuIdx(fieldMenuIdx - 1)
    setDirty(true)
    syncPickerState(nextDoc)
  }

  function reloadPage(): void {
    if (!invokeHost || !isRealHttpUrl(activeUrlRef.current)) return
    pendingNavUrlRef.current = activeUrlRef.current
    lastKeyRef.current = ''
    closedRef.current = false
    queueSync()
    tell('正在刷新当前网页…')
  }

  async function handlePrelogin(): Promise<void> {
    if(pageHost)return
    if (pickModeRef.current !== 'idle') await cancelPicker()
    onOpenPreLogin?.()
    tell('预登录：已切换为浏览模式，请在网页中完成登录并保存 Cookie 会话，完成后关闭「浏览模式」继续点选')
  }

  function handleClearFields(): void {
    if(!listScope)return
    if(fieldLinks?.size){tell('仍有字段被普通规则引用，请先解除引用再清空。',true);return}
    const nextDoc = applyFieldEditsToDoc(workingDoc, [])
    workingDocRef.current = nextDoc
    sampleRowsRef.current = []
    setWorkingDoc(nextDoc)
    setSampleRows([])
    setTotalRows(0)
    setSelectedStep('open')
    setFormatFieldIdx(null)
    setFieldMenuIdx(null)
    setAddFieldMenu(false)
    setTriggerFormOpen(false)
    setPreviewPage(1)
    setDirty(true)
    syncPickerState(nextDoc)
  }

  function stepWaitBeforeSec(): number {
    if (selectedStep === 'open') return stepCfg.navWaitBeforeSec
    if (selectedStep === 'page') return stepCfg.pagerWaitBeforeSec
    if (selectedStep === 'click') return stepCfg.clickWaitBeforeSec
    if (selectedStep === 'list') return stepCfg.listWaitBeforeSec
    return stepCfg.waitBeforeSec
  }

  function setStepWaitBeforeSec(v: number): void {
    const n = Math.max(0, Math.min(600, Number.isFinite(v) ? v : 0))
    setStepCfg(prev => {
      if (selectedStep === 'open') return { ...prev, navWaitBeforeSec: n }
      if (selectedStep === 'page') return { ...prev, pagerWaitBeforeSec: n }
      if (selectedStep === 'click') return { ...prev, clickWaitBeforeSec: n }
      if (selectedStep === 'list') return { ...prev, listWaitBeforeSec: n }
      return { ...prev, waitBeforeSec: n }
    })
    setDirty(true)
  }

  function handleApplyStep(): void {
    const cfg = composeStepCfg()
    const blocked = ordinaryListParamBlockReason(savedBaselineRef.current, workingDocRef.current, task.urls, cfg)
    if (blocked) { tell(blocked, true); return }
    const label =
      selectedStep === 'open'
        ? '打开网页'
        : selectedStep === 'page'
          ? '循环翻页'
          : selectedStep === 'click'
            ? '点击翻页'
            : selectedStep === 'list'
              ? '循环列表'
              : stepName || '提取列表数据'
    persistStepCfg(cfg, `已应用「${label}」步骤设置`)
  }

  function buildFinalDoc(draftOnly=false): WorkflowDocV2 | null {
    if(cutView?.base===workingDoc){tell('请先粘贴或取消剪切，再保存或采集。',true);return null}
    if (fields.length === 0) {
      if(draftOnly && manualTreeEdit.current){const d=structuredClone(workingDoc);d.name=task.name;return d}
      tell('请先在网页上点选元素配置至少 1 个采集字段，再保存或采集。', true)
      return null
    }
    const trimmed = fields.map(f => f.name.trim())
    if (trimmed.some(n => !n) || new Set(trimmed).size !== trimmed.length) {
      tell('字段名不能为空且不能重复，请修正后再保存。', true)
      return null
    }
    if (paginationEnabled && !nextSelector.trim()) {
      tell('启用翻页时请填写下一页选择器。', true)
      return null
    }
    const detail=detailRecipe(workingDoc)
    if (detail && !fields.some(f=>f.name===detail.link && isDetailLink(f))) {
      tell('详情来源不再是有效链接字段，请重新选择来源或移除详情步骤。',true);return null
    }
    const renamed = fields.map((f, i) => ({ ...f, name: trimmed[i]! }))
    let finalDoc = applyFieldEditsToDoc(workingDoc, renamed)
    // A sole ordinary replacement already has authoritative step IDs and rules. Merely
    // saving its fields must not regenerate the fixed pager or add untouched click settings.
    const pagerUnchanged=paginationEnabled===summary.paginationEnabled&&(!paginationEnabled||
      (nextSelector.trim()===summary.nextSelector.trim()&&nextKind===summary.nextKind&&maxPages===summary.maxPages&&pagerMode===summary.pagerMode))
    const baselineDoc=savedBaselineRef.current
    const pureScrollFieldOnly=draftOnly===true&&task.id.length>0&&task.name===baselineDoc.name&&ordinaryAddress(baselineDoc.root.url)!==null&&task.urls.includes(baselineDoc.root.url)&&activeUrl.trim()===baselineDoc.root.url&&urlDraft.trim()===activeUrl.trim()&&!stepFormDirty&&pagerUnchanged&&cutView?.base!==workingDoc&&!recoveryChoice&&isPureScrollWebFieldRename(baselineDoc,workingDoc,finalDoc)
    const pureOrdinaryFieldOnly=draftOnly===true&&task.id.length>0&&task.name===baselineDoc.name&&ordinaryAddress(baselineDoc.root.url)!==null&&task.urls.includes(baselineDoc.root.url)&&activeUrl.trim()===baselineDoc.root.url&&urlDraft.trim()===activeUrl.trim()&&!stepFormDirty&&pagerUnchanged&&cutView?.base!==workingDoc&&!recoveryChoice&&isPureOrdinaryFieldRename(baselineDoc,workingDoc,finalDoc,task.urls)
    if(!pureScrollFieldOnly&&!pureOrdinaryFieldOnly&&(!primaryReplacement||!ordinarySaveEligible||stepFormDirty||!pagerUnchanged))finalDoc = applyAllStepSettings(finalDoc, composeStepCfg(), currentPagerSnapshot())
    finalDoc.name = task.name
    finalDoc.root.name = finalDoc.root.name.trim().slice(0, 60) || '打开网页'
    if (activeUrl.trim() && !(fixedOrdinarySources && (typeof finalDoc.root.useLoopUrl==='boolean'||finalDoc.root.ordinaryUrlVariable!==undefined))) finalDoc.root.url = activeUrl.trim()
    return finalDoc
  }

  function rejectUnappliedFieldName(){
    const bad=rejectedFieldName.current;rejectedFieldName.current=null
    if(bad&&bad.doc===workingDocRef.current){tell(bad.reason+' 本次未保存或启动。',true);return true}
    return false
  }
  function handleSave(runAfter: boolean): void {
    if(rejectUnappliedFieldName())return
    if(scrollPlanEdited.current){
      const baseDoc=savedBaselineRef.current,working=workingDocRef.current
      const planChanged=stableDocValue(baseDoc.localScrollReviewPlans??null)!==stableDocValue(working.localScrollReviewPlans??null)
      const otherDraftChanged=!sameDocExceptScrollPlans(baseDoc,working)||stepFormDirty||urlDraft.trim()!==activeUrl.trim()||cutView?.base===working||!!recoveryChoice
      if(runAfter||otherDraftChanged){
        tell('滚动预览方案与字段/步骤/分页/来源等草稿修改或运行请求不能混合保存，请分开保存；本次未写入任何内容，全部草稿已保留。',true)
        return
      }
      if(!planChanged){
        scrollPlanEdited.current=false;setDirty(false);tell('滚动预览方案未发生变化，无需保存。')
        return
      }
      receipt.after(structuredClone(working),confirmed=>{
        savedBaselineRef.current=structuredClone(confirmed);scrollPlanEdited.current=false
        setWorkingDoc(confirmed)
        setDirty(false)
        setWasRestored(false);setRecoveryChoice(null)
        tell('已保存滚动预览方案（未启动采集）。')
        onSaveRule(confirmed,workingSample,false)
        manualTreeEdit.current=false
        setOutlineRevision(v=>v+1)
      },message=>{setDirty(true);tell(message,true)})
      return
    }
    const finalDoc = buildFinalDoc(!runAfter)
    if (!finalDoc||recoveryChoice) return
    const listBlocked = ordinaryListParamBlockReason(savedBaselineRef.current, workingDocRef.current, task.urls, composeStepCfg())
    if (listBlocked) { tell(listBlocked, true); return }
    if (runAfter && FLOW_DIAGNOSTICS_ENABLED) {
      const gateIssues = diagnoseWorkflowDoc(finalDoc)
      const gateCounts = countDiagnostics(gateIssues)
      if (gateCounts.errors > 0) {
        const firstError = gateIssues.find(issue => issue.severity === 'error')
        setShowWorkflow(true)
        setShowDiagnostics(true)
        if (firstError?.stepKey) setSelectedStep(firstError.stepKey)
        tell(`流程预检未通过（${gateCounts.errors} 个错误）：${firstError?.title ?? '请先处理流程诊断中的错误'}`, true)
        return
      }
    }
    receipt.after(finalDoc,confirmed=>{
    savedBaselineRef.current=structuredClone(confirmed);scrollPlanEdited.current=false
    setWorkingDoc(confirmed)
    if (runAfter && isOrdinaryRule(confirmed)) {
      tell('规则已校验通过，请在启动窗口确认采集环境')
      onSaveRule(confirmed, workingSample, true)
      return
    }
    setDirty(false)
    setWasRestored(false);setRecoveryChoice(null)
    tell(runAfter?'已保存离线普通规则，未启动采集。':'已保存采集规则（未启动采集）')
    onSaveRule(confirmed, workingSample, runAfter)
    manualTreeEdit.current=false
    setOutlineRevision(v=>v+1)
    },message=>{setDirty(true);tell(message,true)})
  }
  saveRunRef.current = () => {
    if (pulseTimerRef.current) {
      clearTimeout(pulseTimerRef.current)
      pulseTimerRef.current = null
    }
    setPickMode('idle')
    pickModeRef.current = 'idle'
    if (invokeHost && isRealHttpUrl(activeUrlRef.current)) {
      void invokeHost('pick_web_lab', { action: 'cancel' }).catch(() => undefined)
    }
    handleSave(true)
  }

  function handleBack(): void {
    if(dirty&&!recoveryChoice&&htmlEligible(entered.current)&&!pendingWorkspace.current?.stash()){
      if(!window.confirm('此修改不在普通规则暂存范围内。放弃未暂存的修改并返回？'))return
      forgetHtml(entered.current)
    }
    closeWebLabSync()
    onBack()
  }

  function hasActualPagerLoop(nodes: ActionNode[]): boolean {
    for (const node of nodes) {
      if (node.type === 'loop' && (node.id === 'step_loop_page' || node.loopType === 'FixedItem')) return true
      if (node.type === 'loop' || node.type === 'navigate') {
        if (hasActualPagerLoop(node.children)) return true
      } else if (node.type === 'condition') {
        for (const branch of node.branches) {
          if (hasActualPagerLoop(branch.children)) return true
        }
      }
    }
    return false
  }

  function flowNodeLabel(node: ActionNode): string {
    if(copiedOutlineId(node.id)&&node.name.endsWith('（副本）'))return node.name
    if (node.type === 'loop') {
      if (node.id === 'step_loop_page' || node.loopType === 'FixedItem') return node.name || '循环翻页'
      if (
        node.id === 'step_loop_pick' ||
        node.id === 'step_loop_items' ||
        node.loopType === 'VariableItemList' ||
        node.loopType === 'FixedItemList' ||
        node.loopType === 'TextList' ||
        node.loopType === 'URLList'
      ) {
        return node.name || '循环列表'
      }
      return node.name || '循环'
    }
    if (node.type === 'extract_data') {
      return node.id === summary.extractId ? stepName.trim() || '提取列表数据' : node.name || '提取列表数据'
    }
    if (node.type === 'click') return node.name || '点击翻页'
    if (node.type === 'navigate') {
      const name = (node.name || '打开网页').trim()
      return /^打开实页/.test(name) ? '打开实页' : name
    }
    return node.name || '步骤'
  }

  function flowStepKey(node: ActionNode): EditorStepKey {
    if (node.type === 'extract_data') return 'extract'
    if (node.type === 'click') return 'click'
    if (node.type === 'loop') return node.id === 'step_loop_page' || node.loopType === 'FixedItem' ? 'page' : 'list'
    if (node.type === 'navigate' || node.id === workingDoc.root.id) return 'open'
    return 'extract'
  }

  function flowNodeMeta(node: ActionNode): string {
    if (node.type === 'extract_data') {
      return fields.length > 0 ? `${fields.length} 个采集字段` : '点选网页或「智能识别」生成字段'
    }
    if (node.type === 'click') {
      const sel = node.locator?.value || nextSelector
      return sel ? `${node.locator?.kind === 'xpath' ? 'XPath' : '选择器'}：${sel}` : '未配置翻页选择器'
    }
    if (node.type === 'loop') {
      const sel = node.locator?.value
      return sel ? `${node.locator?.kind === 'xpath' ? 'XPath' : 'CSS'}：${sel}` : '未设置元素XPath'
    }
    if (node.type === 'navigate') return node.url || activeUrl || '未设置网址'
    return node.name || node.type
  }

  function spotSelectorsForNode(node: ActionNode): Array<{ kind: SelectorKind; selector: string; all: boolean }> {
    const out: Array<{ kind: SelectorKind; selector: string; all: boolean }> = []
    const seen = new Set<string>()
    const add = (kind: SelectorKind | undefined, value: string | undefined, all = false) => {
      const selector = (value || '').trim()
      if (!selector || selector === ':scope' || selector.length > 4096 || out.length >= 24) return
      const cleanKind: SelectorKind = kind === 'xpath' ? 'xpath' : 'css'
      const key = `${cleanKind}\n${selector}`
      if (seen.has(key)) return
      seen.add(key)
      out.push({ kind: cleanKind, selector, all })
    }
    if (node.type === 'loop') {
      const pager = node.id === 'step_loop_page' || node.loopType === 'FixedItem'
      add(node.locator?.kind, node.locator?.value || (pager ? nextSelector : ''), !pager)
    } else if (node.type === 'click') {
      add(node.locator?.kind, node.locator?.value, false)
    } else if (node.type === 'extract_data') {
      for (const field of node.fields.slice(0, 24)) {
        add(field.selectorKind, field.absSelector || field.relativeSelector, Boolean(field.multiple))
      }
    } else if (node.type === 'enter_text' || node.type === 'mouse_over' || node.type === 'switch_combo') {
      add(node.locator?.kind, node.locator?.value, false)
    } else if (node.type === 'dismiss_overlay') {
      add(node.locator?.kind, node.locator?.value, false)
      for (const selector of node.closeSelectors ?? []) add('css', selector, false)
    } else if (node.type === 'condition') {
      for (const branch of node.branches) add(branch.locator?.kind, branch.locator?.value, false)
    }
    return out
  }

  function runSpotlight(node: ActionNode): void {
    if (!invokeHost || !isRealHttpUrl(activeUrlRef.current)) return
    const selectors = spotSelectorsForNode(node)
    if (selectors.length === 0) {
      clearSpotlight()
      return
    }
    spotlightActiveRef.current = true
    void invokeHost('pick_web_lab', { action: { spot: { selectors } } }).catch(() => undefined)
  }

  function clearSpotlight(): void {
    if (!spotlightActiveRef.current) return
    spotlightActiveRef.current = false
    if (!invokeHost || !isRealHttpUrl(activeUrlRef.current)) return
    void invokeHost('pick_web_lab', { action: { spot: { selectors: [] } } }).catch(() => undefined)
  }

  function selectFlowNode(node: ActionNode): void {
    const replacement = node === primaryReplacement?.list || node === primaryReplacement?.extract
    if(!replacement && copiedOutlineId(node.id)){tell('这是同级副本，此处不改写主步骤。可从「复制与撤销」撤回本次复制。');return}
    selectStepPreview(node.type === 'click' && node.id === summary.pagerClickId)
    const scroll=node.type==='loop'&&node.loopType==='ScrollWeb'
    setStepKey(flowStepKey(node));chooseNode(node.id);setScrollReviewId(scroll?node.id:'');setConfigMoreOpen(false);setFlowToolsOpen(false)
    if(node.type==='click')setConfigTab('basic')
    if(replacement)return
    if(scroll){setConfigTab('basic');return}
    runSpotlight(node)
  }

  function startFlowDrag(e: ReactDragEvent<HTMLElement>, nodeId: string): void {
    if (nodeId === workingDoc.root.id) {
      e.preventDefault()
      return
    }
    e.stopPropagation()
    dragFlowRef.current = nodeId
    setDraggingFlowId(nodeId)
    try {
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('application/x-opensilk-flow-node', nodeId)
        e.dataTransfer.setData('text/plain', nodeId)
      }
    } catch {
      // DragEvent.dataTransfer is read-only in tests and synthetic events.
    }
  }

  function finishFlowDrag(): void {
    dragFlowRef.current = ''
    setDraggingFlowId(null)
    setFlowDropTarget(null)
  }

  function resolveFlowDropPosition(e: ReactDragEvent<HTMLElement>, node: ActionNode): FlowDropPosition {
    const rect = e.currentTarget.getBoundingClientRect()
    const y = typeof e.clientY === 'number' ? e.clientY : rect.top + rect.height / 2
    const isContainer = node.type === 'loop' || node.type === 'navigate' || node.type === 'condition'
    if (!isContainer) return rect.height > 0 && y < rect.top + rect.height / 2 ? 'before' : 'after'
    if (!(rect.height > 0)) return 'inside'
    const ratio = (y - rect.top) / rect.height
    if (ratio < 0.25) return 'before'
    if (ratio > 0.75) return 'after'
    return 'inside'
  }

  function applyFlowDrop(sourceId: string, targetId: string, position: FlowDropPosition): void {
    if (!sourceId || sourceId === targetId) return
    const next = moveFlowNode(workingDoc, sourceId, targetId, position)
    if (!next) {
      tell('该步骤不能拖到自身内部', true)
      return
    }
    setWorkingDoc(next)
    setDirty(true)
    tell('已调整采集流程顺序')
  }

  function onFlowDragOver(e: ReactDragEvent<HTMLElement>, node: ActionNode): void {
    const source = dragFlowRef.current
    if (!source || source === node.id) return
    e.preventDefault()
    e.stopPropagation()
    try {
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
    } catch {
      // ignore synthetic test events without a writable dataTransfer
    }
    const position = resolveFlowDropPosition(e, node)
    setFlowDropTarget(prev =>
      prev?.id === node.id && prev.position === position ? prev : { id: node.id, position }
    )
  }

  function onFlowDrop(e: ReactDragEvent<HTMLElement>, node: ActionNode): void {
    e.preventDefault()
    e.stopPropagation()
    const source = dragFlowRef.current
    const position = resolveFlowDropPosition(e, node)
    finishFlowDrag()
    applyFlowDrop(source, node.id, position)
  }

  function onRootDragOver(e: ReactDragEvent<HTMLElement>, position: 'before' | 'inside'): void {
    if (!dragFlowRef.current) return
    e.preventDefault()
    e.stopPropagation()
    try {
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
    } catch {
      // ignore
    }
    setFlowDropTarget(prev =>
      prev?.id === workingDoc.root.id && prev.position === position
        ? prev
        : { id: workingDoc.root.id, position }
    )
  }

  function onRootDrop(e: ReactDragEvent<HTMLElement>, position: 'before' | 'inside'): void {
    e.preventDefault()
    e.stopPropagation()
    const source = dragFlowRef.current
    finishFlowDrag()
    applyFlowDrop(source, workingDoc.root.id, position)
  }

  function onDropInsideLoop(e: ReactDragEvent<HTMLElement>, loopId: string): void {
    e.preventDefault()
    e.stopPropagation()
    const source = dragFlowRef.current
    finishFlowDrag()
    applyFlowDrop(source, loopId, 'inside')
  }

  function moreTree(node:ActionNode){return <button type="button" className="fw2-tree-more" aria-label={'步骤操作：'+(node.name||'未命名步骤')} aria-expanded={treeMenuId===node.id} aria-controls={treeMenuId===node.id?treePanelId:undefined} draggable={false}
    onPointerDown={e=>e.stopPropagation()} onKeyDown={e=>e.stopPropagation()} onClick={e=>{e.stopPropagation();treeAnchor.current=e.currentTarget;setTreeMenuId(old=>old===node.id?'':node.id);setFlowToolsOpen(true)}}><VpickIconEllipsis /></button>}
  function renderFlowNode(node: ActionNode, depth = 0): ReactNode {
    const label = flowNodeLabel(node)
    const stepKey = flowStepKey(node)
    const active = (!copiedOutlineId(node.id)||node===primaryReplacement?.list||node===primaryReplacement?.extract)&&selectedStep === stepKey&&(!chosenNodeId||chosenNodeId===node.id)
    const dropCls =
      flowDropTarget?.id === node.id ? `fw2-vpick-drop-${flowDropTarget.position}` : ''
    const dragCls = draggingFlowId === node.id ? 'fw2-vpick-dragging' : ''

    if (node.type === 'loop' || node.type === 'navigate' || node.type === 'condition') {
      const children =
        node.type === 'condition' ? node.branches.flatMap(branch => branch.children) : node.children
      return (
        <div
          key={node.id}
          className={`fw2-vpick-loop ${depth > 0 ? 'fw2-vpick-loop-inner' : ''} ${active ? 'active' : ''} ${dropCls} ${dragCls}`}
          role="button"
          tabIndex={0}
          aria-label={`${label}步骤`}
          aria-pressed={active}
          data-flow-id={node.id}
          draggable={node.id !== workingDoc.root.id}
          onDragStart={e => startFlowDrag(e, node.id)}
          onDragEnd={finishFlowDrag}
          onDragOver={e => onFlowDragOver(e, node)}
          onDrop={e => onFlowDrop(e, node)}
          onClick={e => {
            e.stopPropagation()
            selectFlowNode(node)
          }}
          onKeyDown={e => {
            if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
              e.preventDefault()
              e.stopPropagation()
              selectFlowNode(node)
            }
          }}
        >
          <div className="fw2-vpick-loop-head">
            <button type="button" className="fw2-tree-collapse" aria-label={(folded.has(node.id)?'展开':'折叠')+'子步骤：'+label}
              aria-expanded={!folded.has(node.id)} draggable={false} onPointerDown={e=>e.stopPropagation()} onKeyDown={e=>e.stopPropagation()}
              onClick={e=>{e.stopPropagation();setFolded(old=>{const next=new Set(old);if(next.has(node.id))next.delete(node.id);else next.add(node.id);return next})}}>{folded.has(node.id)?<VpickIconChevronRight />:<VpickIconChevronDown />}</button>
            <span className="fw2-vpick-loop-label">{label}</span>
            {node.type === 'loop' && flowLoopRange(node) && <span className="fw2-vpick-loop-range">{flowLoopRange(node)}</span>}
            {moreTree(node)}
          </div>
          <div className="fw2-vpick-nested" hidden={folded.has(node.id)}>
            {children.length > 0 ? (
              children.map((child, i) => (
                <Fragment key={child.id}>
                  {i > 0 && (
                    <div className="fw2-vpick-arrow" aria-hidden="true">
                      ↓
                    </div>
                  )}
                  {renderFlowNode(child, depth + 1)}
                </Fragment>
              ))
            ) : (
              <div className="fw2-vpick-loop-empty">拖入步骤到此循环</div>
            )}
            {draggingFlowId && draggingFlowId !== node.id && (
              <div
                className="fw2-vpick-loop-dropzone"
                onDragOver={e => {
                  e.preventDefault()
                  e.stopPropagation()
                  setFlowDropTarget({ id: node.id, position: 'inside' })
                }}
                onDrop={e => onDropInsideLoop(e, node.id)}
              >
                拖到此循环内
              </div>
            )}
          </div>
        </div>
      )
    }

    const isExtract = node.type === 'extract_data'
    const isCurrent = isExtract && node.id === summary.extractId
    return (
      <div className="fw2-tree-node-line" key={node.id}><button
        key={node.id}
        type="button"
        className={`fw2-vpick-step fw2-vpick-step-btn ${isCurrent ? 'fw2-vpick-current-step' : ''} ${active ? 'active' : ''} ${dropCls} ${dragCls}`}
        aria-pressed={active}
        title={flowNodeMeta(node)}
        data-flow-id={node.id}
        draggable
        onDragStart={e => startFlowDrag(e, node.id)}
        onDragEnd={finishFlowDrag}
        onDragOver={e => onFlowDragOver(e, node)}
        onDrop={e => onFlowDrop(e, node)}
        onClick={e => {
          e.stopPropagation()
          selectFlowNode(node)
        }}
      >
        <div className="fw2-vpick-step-head">
          <div className="fw2-vpick-step-title">{label}</div>
        </div>
        <div className="fw2-vpick-step-meta">{flowNodeMeta(node)}</div>
      </button>{moreTree(node)}</div>
    )
  }

  function renderFlowNodes(nodes: ActionNode[], depth = 0): ReactNode {
    return nodes.map((node, i) => (
      <Fragment key={node.id}>
        {i > 0 && (
          <div className="fw2-vpick-arrow" aria-hidden="true">
            ↓
          </div>
        )}
        {renderFlowNode(node, depth)}
      </Fragment>
    ))
  }

  const actualPagerPresent = useMemo(
    () => hasActualPagerLoop(workingDoc.root.children),
    [workingDoc]
  )

  function changeListLocator(value: string, kind: SelectorKind): void {
    setWorkingDoc(prev => updateListLocator(prev, value, kind))
    setDirty(true)
  }

  const pageCount=Math.max(1,Math.ceil(shownRows.length/25)),actualSamplePage=Math.max(0,Math.min(samplePage,pageCount-1)),sampleOffset=previewExpanded?actualSamplePage*25:0
  const visiblePreviewRows=shownRows.slice(sampleOffset,sampleOffset+(previewExpanded?25:10))
  const hasFlowNodes = fields.length > 0 || workingDoc.root.children.length > 0
  const firstStepPageHasRows = Boolean(recognizedView.current?.rows.length)
  const firstStepReason = pageHost
    ? !localPageCurrent
      ? '请先在内嵌页完成发布方授权并读取当前页。'
      : !firstStepPageHasRows
        ? '当前页没有可识别的列表数据。'
        : ''
    : !realHostActive
      ? '当前未连接内嵌网页；请确认任务网址为真实 HTTP(S) 且内嵌页可用。'
      : ''
  const firstStepDisabled = busy || Boolean(stagedLists) || (pageHost ? localPageCurrent && !firstStepPageHasRows : !realHostActive)
  function handleFirstStepClick(): void {
    if (busy || stagedLists) return
    if (pageHost && !localPageCurrent) {
      const urlField = rootRef.current?.querySelector<HTMLInputElement | HTMLSelectElement>('.fw2-vpick-url-wrap input, .fw2-vpick-url-wrap select')
      urlField?.focus()
      if (urlField instanceof HTMLInputElement) urlField.select()
    }
    if (firstStepReason) {
      tell(firstStepReason, true)
      return
    }
    void handleAutoRecognizeClick()
  }
  const appliedStepCfg = readStepSettings(workingDoc)
  const liveStepCfg = composeStepCfg()
  const configFieldsDiffer = (Object.keys(appliedStepCfg) as Array<keyof StepSettingsSnapshot>).some(key =>
    key === 'triggers'
      ? JSON.stringify(appliedStepCfg.triggers) !== JSON.stringify(liveStepCfg.triggers)
      : appliedStepCfg[key] !== liveStepCfg[key]
  )
  const pagerFormDirty =
    selectedStep === 'page' &&
    (paginationEnabled !== summary.paginationEnabled ||
      nextSelector.trim() !== summary.nextSelector.trim() ||
      (paginationEnabled && (maxPages !== summary.maxPages || pagerMode !== summary.pagerMode)))
  const openUrlDirty = selectedStep === 'open' && urlDraft.trim() !== activeUrl.trim()
  const stepFormDirty = configFieldsDiffer || pagerFormDirty || openUrlDirty
  const chosenLoc=chosenNodeId?locateParent(workingDoc.root,chosenNodeId):null
  const titleNode=chosenLoc?.arr[chosenLoc.idx];const canEditChosenTitle=!!titleNode&&ordinaryTitleStep(workingDoc,titleNode.id)
  const selectedStepName = titleNode
    ? flowNodeLabel(titleNode)
    : selectedStep === 'open'
      ? flowNodeLabel(workingDoc.root)
      : selectedStep === 'page'
        ? '循环翻页'
        : selectedStep === 'click'
          ? '点击翻页'
          : selectedStep === 'list'
            ? '循环列表'
            : stepName.trim() || '提取列表数据'
  const complexTitleNode = Boolean(
    titleNode &&
      (titleNode.type === 'navigate' ||
        titleNode.type === 'condition' ||
        (titleNode.type !== 'extract_data' && titleNode.type !== 'click' && titleNode.type !== 'loop') ||
        (titleNode.type === 'loop' && titleNode.loopType === 'ScrollWeb'))
  )
  const paramWaitSec = complexTitleNode && titleNode ? titleNode.waitBeforeSec ?? 0 : stepWaitBeforeSec()
  const paramWaitText = paramWaitSec > 0 ? `执行前等待 ${paramWaitSec} 秒` : '立即执行'
  const enabledTriggerCount = stepCfg.triggers.filter(trigger => trigger.enabled).length
  const paramTriggerText =
    selectedStep !== 'extract' || complexTitleNode
      ? '按流程顺序执行'
      : stepCfg.triggers.length === 0
        ? '未设置触发器'
        : stepCfg.triggers.length === 1
          ? `${stepCfg.triggers[0]!.enabled ? '已启用' : '已停用'} · ${stepCfg.triggers[0]!.name}`
          : `${enabledTriggerCount}/${stepCfg.triggers.length} 条启用`
  const paramFailText =
    selectedStep === 'open' && ordinarySaveEligible && workingDoc.root.ordinaryPublisherRetry === true
      ? '发布方重读一次'
      : '任务默认策略'
  const paramRetryText = complexTitleNode && titleNode
    ? titleNode.retry && titleNode.retry.maxRetry > 0
      ? `${titleNode.retry.maxRetry} 次 · 间隔 ${titleNode.retry.intervalSec} 秒`
      : '未启用'
    : selectedStep === 'extract'
      ? stepCfg.retryEnabled
        ? `${stepCfg.retryMax} 次 · 间隔 ${stepCfg.retryIntervalSec} 秒`
        : '未启用'
      : selectedStep === 'click'
        ? stepCfg.clickRetryMax > 0
          ? `${stepCfg.clickRetryMax} 次 · 间隔 ${stepCfg.clickRetryIntervalSec} 秒`
          : '未启用'
        : selectedStep === 'open' && ordinarySaveEligible && workingDoc.root.ordinaryPublisherRetry === true
          ? '发布方重读一次'
          : titleNode?.retry && titleNode.retry.maxRetry > 0
            ? `${titleNode.retry.maxRetry} 次 · 间隔 ${titleNode.retry.intervalSec} 秒`
            : '未启用'
  const previewGroupLabel = fieldOverview
    ? '全部字段'
    : previewScope === 'pager'
      ? '翻页步骤'
      : previewScope === 'detail'
        ? '页面 2'
        : stepName.trim() || '页面 1'
  const showPrimarySmart = listScope && (fields.length === 0 || totalRows === 0)
  const previewMenuActive = transferOpen || reviewSnapshot || dedupOpen || formalDedup
  useEffect(() => {
    const wasDirty = configFootWasDirty.current
    configFootWasDirty.current = stepFormDirty
    if (wasDirty && !stepFormDirty && (!document.activeElement || document.activeElement === document.body || !document.activeElement.isConnected)) {
      stepConfigHeadingRef.current?.focus({ preventScroll: true })
    }
  }, [stepFormDirty])
  const clickPager=titleNode?.type==='click'?enclosingPagerLoop(workingDoc,titleNode.id):null
  const clickDeclaredAppend=Boolean(clickPager?.ordinaryDeclaredTarget)
  const clickLocatorCheck=assessClickLocator({
    kind:stepCfg.clickKind,
    selector:stepCfg.clickSelector,
    useLoopItem:stepCfg.clickUseLoopItem,
    ajaxLoad:stepCfg.clickAjaxLoad,
    pagerKind:guessSelectorKind(nextSelector,nextKind),
    pagerSelector:paginationEnabled?nextSelector:'',
    declaredAppend:clickDeclaredAppend,
  })
  const treeLocation=treeMenuId?locateParent(workingDoc.root,treeMenuId):null
  const treeMenuNode=treeMenuId===workingDoc.root.id?workingDoc.root:treeLocation?.arr[treeLocation.idx]??null
  function applyReviewedDraft(next:WorkflowDocV2,origin:'template'|'review'){
    if(stepFormDirty)return
    const empty:string[][]=[]
    setTransferUndo({origin,before:workingDoc,after:next,rows:sampleRows,empty,count:totalRows,dirty})
    installReviewedDraft(next,empty,0,true)
  }
  function installReviewedDraft(doc:WorkflowDocV2,rows:string[][],total:number,changed:boolean){
    const cfg=readStepSettings(doc),s=summarizeWorkflowDoc(doc)
    setStepCfg(cfg);setStepName(cfg.stepName);setCollectInLoop(cfg.collectInLoop)
    setNextSelector(s.nextSelector);setNextKind(s.nextKind);setPaginationEnabled(s.paginationEnabled)
    workingDocRef.current=doc;sampleRowsRef.current=rows;setWorkingDoc(doc);setSampleRows(rows);setTotalRows(total);setDirty(changed)
  }
  function undoReviewed(origin:'template'|'review'|'field-remove'){
    const x=transferUndo
    return (origin!=='field-remove'||dirty)&&!stepFormDirty&&x?.origin===origin&&x.after===workingDoc&&x.empty===sampleRows?()=>{installReviewedDraft(x.before,x.rows,x.count,x.dirty);setTransferUndo(null)}:null
  }
  useEffect(()=>{treePreviewHistory.current=[]},[task.id,outlineRevision])
  function acceptOrdinaryTree(doc:WorkflowDocV2,changed:boolean,undo=false){
    const before=JSON.stringify(workingDoc.root),after=JSON.stringify(doc.root),history=treePreviewHistory.current
    let rows:string[][]=[],total=0
    if(undo){const old=history.at(-1);if(old?.before===after&&old.after===before){history.pop();rows=old.rows;total=old.total}}
    else{history.push({before,after,rows:sampleRows,total:totalRows});while(history.length>12)history.shift()}
    sampleRowsRef.current=rows
    const cfg=readStepSettings(doc)
    manualTreeEdit.current=changed
    workingDocRef.current=doc;setWorkingDoc(doc);setStepCfg(cfg);setStepName(cfg.stepName);setCollectInLoop(cfg.collectInLoop)
    setSampleRows(rows);setTotalRows(total);setRowDetail(null);setDirty(changed)
  }

  pendingWorkspace.current={id:task.id,stash:()=>{
    if(!dirty||recoveryChoice)return true
    if(!htmlEligible(entered.current))return false
    if(entered.current.id!==task.id||activeUrl!==entered.current.doc.root.url||urlDraft!==activeUrl||!(selectedStep==='open'||selectedStep==='list'||selectedStep==='extract'))return false
    try{const doc=applyAllStepSettings(workingDoc,composeStepCfg(),currentPagerSnapshot());return writeHtml(entered.current,{doc,focus:selectedStep,tab:configTab})}catch{return false}
  }}
  useEffect(()=>{const key=task.id,stash=()=>{const x=pendingWorkspace.current;if(x?.id===key)x.stash()};window.addEventListener('pagehide',stash);return()=>{window.removeEventListener('pagehide',stash);stash()}},[task.id])
  useEffect(()=>{
    const old=entered.current;if(old.id!==task.id||old===task||old.updatedAt===task.updatedAt&&old.doc===task.doc||!htmlEligible(old)||!htmlEligible(task))return
    if(dirty&&old.createdAt===task.createdAt&&old.doc.root.url===task.doc.root.url)pendingWorkspace.current?.stash()
    entered.current=task;const r=readHtml(task)
    if(r?.conflict&&dirty){setRecoveryChoice(r.edit);setWasRestored(false);return}
    if(!dirty){installReviewedDraft(structuredClone(task.doc),[],0,false);setWasRestored(false)}
  },[task.id,task.updatedAt,task.doc])
  function takeWorkspace(s:HtmlEdit|null){const d=s?.doc??task.doc;installReviewedDraft(structuredClone(d),[],0,!!s);setSelectedStep(s?.focus??'extract');setConfigTab(s?.tab??'basic');setRecoveryChoice(null);setWasRestored(!!s);entered.current=task;if(s)writeHtml(task,s);else forgetHtml(task)}
  if(recoveryChoice)return <section aria-label="规则草稿冲突" role="alert"><p>任务规则有更新，旧草稿未覆盖。</p><button type="button" onClick={()=>takeWorkspace(recoveryChoice)}>以旧草稿继续编辑</button> <button type="button" onClick={()=>takeWorkspace(null)}>使用已保存规则</button> <button type="button" onClick={onBack}>返回任务列表</button></section>
  const localReviewAllowed=Boolean(pageHost&&localPageCurrent&&pageReceipt?.url===activeUrl&&workingDoc.root.url===activeUrl&&task.urls.length===1&&task.urls[0]===activeUrl&&!workingDoc.root.ordinaryUrlVariable)
  const localReviewSample=localReviewAllowed?pageReceipt:workingSample
  const localReviewNative=localReviewAllowed&&pageHost&&localReviewSample===pageReceipt?{kind:'ordinary-native-granted' as const,view:recognizedView.current}:undefined
  return (
    <div
      ref={rootRef}
      className="fw2-vpick-root"
      data-editor-layout="workspace"
      data-vpick-col-step={String(workflowColumnStep)}
      data-vpick-split-step={String(lowerPanelStep)}
      inert={receipt.pending} aria-busy={receipt.pending}
      aria-label="可视化点选规则配置"
      data-flow-open={showWorkflow ? 'true' : 'false'}
      data-preview-open={showPreview ? 'true' : 'false'}
    >
      {visible&&ordinarySaveHint&&ordinarySaveEligible&&<OrdinarySaveHint name={workingDoc.name} close={()=>{setOrdinarySaveHint(false);setToolsMoreOpen(true);requestAnimationFrame(()=>ordinarySaveOpener.current?.focus({preventScroll:true}))}} prepare={()=>{setOrdinarySaveHint(false);handleSave(true)}}/>}
      {pagerRevision&&<OrdinaryPagerRevision stage={pagerRevision} commit={applyPagerRevision} cancel={()=>editPager(null)} pick={focusDeclaredPager}/>}
      {stagedLists && <ListChoiceDialog stage={stagedLists} onApply={applyChosenList} onCancel={()=>setStagedLists(null)} onLocalFeedback={invokeHost?issue=>saveLocalRecognitionFeedback(invokeHost,issue):undefined} onExportLocalReport={invokeHost?(issue,recordedAtUtc)=>exportLocalRecognitionReport(invokeHost,issue,recordedAtUtc):undefined} localFeedbackKey={task.id}/>} 
      <div className="fw2-vpick-header">
        <div className="fw2-vpick-topbar">
          <div className="fw2-vpick-tools-left">
          <div className="fw2-vpick-task">
            <button
              type="button"
              className="fw2-vpick-icon-btn"
              aria-label="返回任务列表"
              title="返回任务列表"
              onClick={handleBack}
            >
              <VpickIconBack />
            </button>
          </div>

          <button
            type="button"
            className="fw2-vpick-icon-btn fw2-vpick-reload-btn"
            aria-label="刷新当前网页"
            title="刷新当前网页"
            disabled={pageHost?!localPageCurrent:!realHostActive}
            onClick={pageHost?()=>pageViewRef.current?.refresh():reloadPage}
          >
            <VpickIconRefresh />
          </button>

          <div className="fw2-vpick-url-wrap">
            {task.urls.length > 1 ? (
              <select
                aria-label="切换预览网址"
                value={activeUrl}
                onChange={e => handleNavigateUrl(e.target.value)}
              >
                {task.urls.slice(0, 100).map((u, idx) => (
                  <option key={`${idx}_${u}`} value={u}>
                    [{idx + 1}/{task.urls.length}] {u}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                aria-label="点选目标网址" ref={urlEditor}
                title="输入网址后按回车打开"
                value={urlDraft}
                onChange={e => setUrlDraft(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') handleNavigateUrl(urlDraft)
                  if (e.key === 'Escape') {setUrlDraft(activeUrl);e.currentTarget.select()}
                }}
              />
            )}
            {task.urls.length<=1&&urlDraft===activeUrl ? <button type="button" className="fw2-vpick-url-reset" aria-label="编辑当前网址" title="选中网址进行编辑，不会自动打开" onClick={()=>{urlEditor.current?.focus();urlEditor.current?.select()}}><VpickIconPencil /></button> : <button
              type="button"
              className="fw2-vpick-url-reset"
              aria-label="还原当前网址"
              title="还原为当前网址"
              disabled={urlDraft === activeUrl}
              onClick={() => setUrlDraft(activeUrl)}
            >
              <VpickIconUndo />
            </button>}
          </div>

          <div className="fw2-vpick-web-tools">
            <button
              type="button"
              className="fw2-quiet fw2-vpick-tool-btn fw2-vpick-prelogin"
              title="在当前网页预登录"
              onClick={() => void handlePrelogin()}
            >
              <VpickIconLock />
              <span>预登录</span>
            </button>
            <span className="fw2-vpick-tool-sep" aria-hidden="true" />
            <button
              type="button"
              role="switch"
              aria-checked={pageHost?localPagePick:pickMode!=='idle'}
              aria-label="点选模式"
              title={pageHost?(localPagePick?'返回浏览授权的列表文字':'点选本页声明的列表行'):pickMode === 'idle' ? '当前为浏览模式；点击关闭并进入点选模式' : '当前为点选模式；点击开启浏览模式'}
              className="fw2-vpick-switch"
              disabled={pageHost?!localPageCurrent:!realHostActive || busy}
              onClick={() => {
                if(pageHost){setLocalPagePick(v=>!v);return}
                if (pickMode === 'idle') void armPicker('authorarm')
                else void cancelPicker()
              }}
            >
              <span className="fw2-vpick-switch-label">点选模式</span>
              <span className="fw2-vpick-switch-track" aria-hidden="true"><span className="fw2-vpick-switch-thumb" aria-hidden="true" /></span>
            </button>
            <div className="fw2-vpick-tools-more-wrap">
              <button
                type="button"
                className="fw2-vpick-icon-btn fw2-vpick-more-btn"
                aria-label="更多网页工具"
                aria-haspopup="true"
                aria-expanded={toolsMoreOpen}
                title="更多网页工具"
                onClick={() => setToolsMoreOpen(open => !open)}
              >
                <VpickIconEllipsis />
              </button>
              <div className="fw2-vpick-tools-more-panel" role="group" aria-label="更多网页工具" hidden={!toolsMoreOpen}>
                <button
                  type="button"
                  className="fw2-quiet fw2-vpick-aux fw2-vpick-narrow"
                  aria-pressed={narrowPreview}
                  title="按 390px 宽度预览响应式布局，不会切换成手机浏览器"
                  disabled={!realHostActive}
                  onClick={() => setNarrowPreview(value => !value)}
                >
                  窄屏预览
                </button>
                <button
                  type="button"
                  className="fw2-quiet fw2-vpick-aux"
                  disabled={!realHostActive || pickMode === 'idle' || busy}
                  title="点选一个完整可见的普通元素后，本地保存为 PNG"
                  onClick={() => void captureElement()}
                >
                  元素截图
                </button>
                {showOrdinaryHintInSlot(ordinarySaveEligible,realHostActive,pickMode!=='idle')&&<button ref={ordinarySaveOpener} type="button" className="fw2-quiet fw2-vpick-tool-btn fw2-vpick-hint-btn" aria-haspopup="dialog" aria-pressed={ordinarySaveHint} title="打开当前普通任务操作提示" onClick={()=>setOrdinarySaveHint(true)}><VpickIconHint/><span>操作提示</span></button>}
                {!showOrdinaryHintInSlot(ordinarySaveEligible,realHostActive,pickMode!=='idle')&&<button
                  type="button"
                  className="fw2-quiet fw2-vpick-tool-btn fw2-vpick-hint-btn"
                  aria-pressed={hintShown}
                  disabled={!realHostActive}
                  title={hintShown ? '隐藏网页操作提示弹窗' : '显示网页操作提示弹窗'}
                  onClick={() => void handleToggleHint()}
                >
                  <VpickIconHint />
                  <span>操作提示</span>
                </button>}
                {wasRestored&&dirty&&<button type="button" className="fw2-quiet fw2-vpick-tool-btn" title="仅丢弃此任务在本窗口恢复的规则，不改已保存任务" onClick={()=>takeWorkspace(null)}>丢弃恢复的草稿</button>}
              </div>
            </div>
          </div>
          </div>

          <div className="fw2-vpick-right">
            <button
              type="button"
              className="fw2-quiet fw2-vpick-tool-btn"
              aria-label="设置"
              title="任务设置"
              onClick={() => {
                if (onOpenTaskSettings) onOpenTaskSettings()
                else tell('任务设置面板未接入，无法打开', true)
              }}
            >
              <VpickIconGear />
              <span className="fw2-vpick-settings-label">设置</span>
            </button>
            <button
              type="button"
              className="fw2-vpick-save-btn"
              title={dirty ? '保存采集规则' : '当前没有未保存的修改'}
              onClick={() => {
                if (!dirty) {
                  if(rejectUnappliedFieldName())return
                  tell('当前没有未保存的修改')
                  return
                }
                handleSave(false)
              }}
            >
              <VpickIconSave />
              <span>保存</span>
            </button>
            <button type="button" className="fw2-primary fw2-vpick-collect-btn" aria-label="采集" title="开始采集" onClick={() => handleSave(true)}>
              <VpickIconPlay />
              <span className="fw2-vpick-collect-label">采集</span>
            </button>
          </div>
        </div>
      </div>

      <div className="fw2-vpick-main">
        <div id="visualPickViewport" ref={viewportRef} className="fw2-vpick-viewport">
          <div ref={hostRectRef} className="fw2-vpick-host-rect" data-narrow={narrowPreview || undefined} aria-hidden="true" />
          {pageHost&&<OrdinaryPageView key={task.id+':'+activeUrl} ref={pageViewRef} host={pageHost} url={activeUrl} pick={localPagePick} onExportDetail={onOpenExport} detailOwner={{id:task.id,name:task.name}} onOpenDetailResult={onOpenOrdinaryResult} onCursor={setPublicCursor} onPick={useDeclaredFields} onPager={useDeclaredPager} onSample={(sample,view)=>{recognizedView.current=view??null;setPageReceipt(sample)}}/>}
          {!pageHost&&!realHostActive && (
            <div className="fw2-vpick-fallback" aria-label="离线规则预览占位">
              <h3>{invokeHost ? '当前网址为离线或测试地址' : '桌面端内嵌浏览器未连接'}</h3>
              <p>
                真实 HTTP(S) 网址会在此区域内嵌打开网页供点选；右栏上方查看流程步骤，右栏下方配置所选步骤，下方预览并管理字段，完成后点顶部「保存」。
              </p>
              <div className="fw2-vpick-url-list">
                {task.urls.slice(0, 20).join('\n')}
                {task.urls.length > 20 ? `\n… 共 ${task.urls.length} 条网址` : ''}
              </div>
            </div>
          )}
        </div>

        {showWorkflow ? (
          <aside className="fw2-vpick-flow" aria-label="采集流程面板">
            <div className="fw2-vpick-flow-top">
            <button
              type="button"
              className="fw2-vpick-flow-collapse"
              aria-label="收起采集流程"
              title="收起采集流程"
              onClick={() => setShowWorkflow(false)}
            >
              <VpickIconChevronsRight />
            </button>
            <button
              type="button"
              className="fw2-vpick-flow-tools-toggle"
              aria-label="流程操作"
              aria-expanded={flowToolsOpen}
              aria-controls={flowToolsPanelId}
              title="复制、撤销与结构操作"
              onClick={() => setFlowToolsOpen(open => !open)}
            >
              操作
            </button>
            <div className="fw2-vpick-flow-head fw2-vpick-r85-flow-head" role="heading" aria-level={2}>
              <span className="fw2-vpick-flow-title" aria-hidden="true">任务流程</span>
              <span className="fw2-vpick-sr-only">流程步骤</span>
            </div>

            {FLOW_DIAGNOSTICS_ENABLED && (showDiagnostics || diagCounts.errors > 0 || diagCounts.warnings > 0) && (
            <div className="fw2-vpick-diag" data-state={diagCounts.errors > 0 ? 'error' : diagCounts.warnings > 0 ? 'warn' : 'ok'}>
              <button
                type="button"
                className="fw2-vpick-diag-toggle"
                aria-expanded={showDiagnostics}
                onClick={() => setShowDiagnostics(v => !v)}
              >
                <span className="fw2-vpick-diag-title">流程诊断</span>
                <span className="fw2-vpick-diag-pill" data-tone={diagCounts.errors > 0 ? 'error' : diagCounts.warnings > 0 ? 'warn' : 'ok'}>
                  {diagCounts.errors > 0
                    ? `${diagCounts.errors} 个错误${diagCounts.warnings > 0 ? ` · ${diagCounts.warnings} 提醒` : ''}`
                    : diagCounts.warnings > 0
                      ? `${diagCounts.warnings} 项提醒`
                      : '预检通过'}
                </span>
                <span className="fw2-vpick-diag-caret" aria-hidden="true">{showDiagnostics ? <VpickIconChevronDown /> : <VpickIconChevronRight />}</span>
              </button>
              {showDiagnostics && (
                <div className="fw2-vpick-diag-panel" role="list" aria-label="流程预检结果">
                  {diagnostics.length === 0 ? (
                    <div className="fw2-vpick-diag-empty">未发现配置缺口，可启动采集。</div>
                  ) : (
                    diagnostics.map(issue => (
                      <button
                        key={issue.id}
                        type="button"
                        role="listitem"
                        className="fw2-vpick-diag-item"
                        data-severity={issue.severity}
                        data-clickable={Boolean(issue.stepKey)}
                        title={issue.stepKey ? '点击定位到对应步骤' : issue.title}
                        onClick={() => {
                          if (issue.stepKey) setSelectedStep(issue.stepKey)
                        }}
                      >
                        <span className="fw2-vpick-diag-icon" aria-hidden="true">
                          {issue.severity === 'error' ? '!' : issue.severity === 'warning' ? '△' : 'i'}
                        </span>
                        <span className="fw2-vpick-diag-copy">
                          <strong>{issue.title}</strong>
                          <span>{issue.detail}</span>
                        </span>
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>
            )}

            <div id={flowToolsPanelId} className="fw2-vpick-flow-tools-panel" role="group" aria-label="流程操作" hidden={!flowToolsOpen}>
              <div className="fw2-vpick-flow-tools-head">
                <strong>流程操作</strong>
                <button type="button" aria-label="关闭流程操作" title="关闭" onClick={() => setFlowToolsOpen(false)}><VpickIconClose /></button>
              </div>
              {FLOW_DIAGNOSTICS_ENABLED && (
                <button
                  type="button"
                  className="fw2-vpick-flow-diag-entry"
                  aria-expanded={showDiagnostics}
                  onClick={() => setShowDiagnostics(value => !value)}
                >
                  <span>流程诊断</span>
                  <span className="fw2-vpick-flow-diag-state" data-tone={diagCounts.errors > 0 ? 'error' : diagCounts.warnings > 0 ? 'warn' : 'ok'}>
                    {diagCounts.errors > 0 ? `${diagCounts.errors} 个错误` : diagCounts.warnings > 0 ? `${diagCounts.warnings} 项提醒` : '预检通过'}
                  </span>
                </button>
              )}
              <OrdinaryTreeControls key={task.id+':'+outlineRevision} panelId={treePanelId} scope={task.id} doc={workingDoc} node={treeMenuNode} dirty={dirty} pending={stepFormDirty} apply={acceptOrdinaryTree} close={closeTreeAndTools} showCut={showCut}/>
              <OutlineCopyTools task={task.id+':'+outlineRevision} doc={workingDoc} dirty={dirty} apply={(d,changed)=>{setWorkingDoc(d);setDirty(changed)}}/>
            </div>
            <div className="fw2-vpick-steps">
              <div className="fw2-vpick-event fw2-vpick-start" aria-label="开始">
                <span className="fw2-vpick-event-icon" aria-hidden="true" />
                <span className="fw2-vpick-flow-terminal">开始</span>
              </div>
              <div className="fw2-vpick-arrow" aria-hidden="true">↓</div>
              <div className="fw2-tree-node-line fw2-vpick-root-line">
                <button
                  type="button"
                  className={`fw2-vpick-step fw2-vpick-step-btn ${selectedStep === 'open' ? 'active' : ''} ${
                    flowDropTarget?.id === workingDoc.root.id && flowDropTarget.position === 'before'
                      ? 'fw2-vpick-drop-after'
                      : ''
                  }`}
                  aria-pressed={selectedStep === 'open'}
                  onClick={() => selectFlowNode(workingDoc.root)}
                  onDragOver={e => onRootDragOver(e, 'before')}
                  onDrop={e => onRootDrop(e, 'before')}
                >
                  <div className="fw2-vpick-step-title">{flowNodeLabel(workingDoc.root)}</div>
                </button>{moreTree(workingDoc.root)}
                {hasFlowNodes && !actualPagerPresent && (
                  <button
                    type="button"
                    className="fw2-vpick-node-add fw2-vpick-add-pager"
                    aria-label="添加循环翻页"
                    title="添加循环翻页步骤（打开对应真实操作）"
                    onClick={e => {
                      e.stopPropagation()
                      setSelectedStep('page')
                      setConfigTab('basic')
                      if (realHostActive) void armPicker('pager')
                      else tell('请在下方步骤设置中填写下一页 XPath')
                    }}
                  >
                    <VpickIconPlus />
                  </button>
                )}
              </div>

              {hasFlowNodes ? (
                <>
                  <div className="fw2-vpick-arrow" aria-hidden="true">↓</div>
                  {renderFlowNodes((cutView?.base===workingDoc&&cutView.clip.scope===task.id?cutView.draft:workingDoc).root.children)}
                </>
              ) : (
                <>
                  <div className="fw2-vpick-arrow" aria-hidden="true">↓</div>
                  <div className="fw2-vpick-flow-empty">
                    <button
                      type="button"
                      className="fw2-vpick-add-first-step"
                      disabled={firstStepDisabled}
                      title={firstStepReason || '识别当前已授权页面中的列表，选择后加入草稿'}
                      onClick={handleFirstStepClick}
                    >
                      <VpickIconPlus />
                      <span>添加首个步骤</span>
                    </button>
                    {firstStepReason && <span className="fw2-vpick-flow-empty-reason">{firstStepReason}</span>}
                  </div>
                </>
              )}
              <div className="fw2-vpick-arrow" aria-hidden="true">↓</div>
              <div
                className={`fw2-vpick-event fw2-vpick-end ${
                  flowDropTarget?.id === workingDoc.root.id && flowDropTarget.position === 'inside'
                    ? 'fw2-vpick-drop-before'
                    : ''
                }`}
                aria-label="结束"
                onDragOver={e => onRootDragOver(e, 'inside')}
                onDrop={e => onRootDrop(e, 'inside')}
              >
                <span className="fw2-vpick-event-icon" aria-hidden="true" />
                <span className="fw2-vpick-event-label">结束</span>
              </div>
            </div>
            </div>
            <div className="fw2-vpick-flow-bottom">
            <div className="fw2-vpick-step-config" aria-label="步骤设置">
              <div ref={stepConfigHeadingRef} tabIndex={-1} className="fw2-vpick-flow-head fw2-vpick-r85-config-head fw2-vpick-step-config-head" role="heading" aria-level={3}>
                <span className="fw2-vpick-config-step-icon" aria-hidden="true"><VpickIconStep /></span>
                <button
                  type="button"
                  className="fw2-vpick-config-title-btn"
                  aria-label={`编辑步骤名称：${selectedStepName}`}
                  title="编辑步骤名称与基础设置"
                  onClick={() => openConfigTab('basic')}
                >
                  <span className="fw2-vpick-r85-config-step">{selectedStepName}</span>
                </button>
                <button
                  type="button"
                  className="fw2-vpick-config-more-toggle"
                  aria-expanded={configMoreOpen}
                  onClick={() => setConfigMoreOpen(open => !open)}
                >
                  {configMoreOpen ? '收起设置' : '更多设置'}
                </button>
              </div>
              <div className="fw2-vpick-config-scroll">
                <div className="fw2-vpick-param-list" aria-label="步骤参数">
                  <div className="fw2-vpick-param-row">
                    <span className="fw2-vpick-param-label">触发时机</span>
                    <div className="fw2-vpick-param-control">
                      <button
                        type="button"
                        className="fw2-vpick-param-value"
                        aria-label={`编辑触发时机：${paramWaitText}`}
                        title={paramWaitText}
                        onClick={() => openConfigTab('advanced')}
                      >
                        <span className="fw2-vpick-param-text">{paramWaitText}</span>
                        <span className="fw2-vpick-param-chevron" aria-hidden="true"><VpickIconChevronRight /></span>
                      </button>
                    </div>
                  </div>
                  <div className="fw2-vpick-param-row">
                    <span className="fw2-vpick-param-label">执行条件</span>
                    <div className="fw2-vpick-param-control">
                      <button
                        type="button"
                        className="fw2-vpick-param-value"
                        aria-label={`编辑执行条件：${paramTriggerText}`}
                        title={paramTriggerText}
                        onClick={() => openConfigTab('basic')}
                      >
                        <span className="fw2-vpick-param-text">{paramTriggerText}</span>
                        <span className="fw2-vpick-param-chevron" aria-hidden="true"><VpickIconChevronRight /></span>
                      </button>
                    </div>
                  </div>
                  <div className="fw2-vpick-param-row">
                    <span className="fw2-vpick-param-label">{selectedStep === 'open' && ordinarySaveEligible ? '失败处理' : '查看失败处理'}</span>
                    <div className="fw2-vpick-param-control">
                      <button
                        type="button"
                        className="fw2-vpick-param-value"
                        aria-label={`${selectedStep === 'open' && ordinarySaveEligible ? '失败处理' : '查看失败处理'}：${paramFailText}`}
                        title={paramFailText}
                        onClick={() => openConfigTab('retry')}
                      >
                        <span className="fw2-vpick-param-text">{paramFailText}</span>
                        <span className="fw2-vpick-param-chevron" aria-hidden="true"><VpickIconChevronRight /></span>
                      </button>
                    </div>
                  </div>
                  <div className="fw2-vpick-param-row">
                    <span className="fw2-vpick-param-label">失败重试</span>
                    <div className="fw2-vpick-param-control">
                      <button
                        type="button"
                        className="fw2-vpick-param-value"
                        aria-label={`编辑失败重试：${paramRetryText}`}
                        title={paramRetryText}
                        onClick={() => openConfigTab('retry')}
                      >
                        <span className="fw2-vpick-param-text">{paramRetryText}</span>
                        <span className="fw2-vpick-param-chevron" aria-hidden="true"><VpickIconChevronRight /></span>
                      </button>
                    </div>
                  </div>
                </div>

                {selectedStep === 'extract' && !complexTitleNode && (triggerFormOpen || stepCfg.triggers.length > 0) && (
                  <div className="fw2-vpick-config-triggers">
                    {triggerFormOpen && (
                      <div className="fw2-vpick-trigger-form" aria-label="新增触发器表单">
                        <label className="fw2-vpick-field-label">
                          <span>字段</span>
                          <select
                            aria-label="触发器字段"
                            value={trigField || fields[0]?.name || ''}
                            onChange={e => setTrigField(e.target.value)}
                          >
                            {fields.map(f => (
                              <option key={f.id} value={f.name}>
                                {f.name}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="fw2-vpick-field-label">
                          <span>条件</span>
                          <select
                            aria-label="触发器条件"
                            value={trigOp}
                            onChange={e => setTrigOp(e.target.value as TriggerOp)}
                          >
                            {TRIGGER_OPS.map(o => (
                              <option key={o.value} value={o.value}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                        </label>
                        {ordinaryAddress(workingDoc.root.url)&&<details><summary>比较前处理</summary><label className="fw2-vpick-field-label"><span>比较使用的文本</span><select aria-label="比较使用的文本" value={compareMode} onChange={e=>setCompareMode(e.target.value as typeof compareMode)}><option value="raw">原值</option><option value="Trim">去首尾空格</option><option value="HtmlDecode">解码 HTML 实体</option><option value="Replace">固定替换</option></select></label>{compareMode==='Replace'&&<><label>查找<input aria-label="比较前查找文本" maxLength={128} value={compareFrom} onChange={e=>setCompareFrom(e.target.value)}/></label><label>替换为<input aria-label="比较前替换为" maxLength={128} value={compareTo} onChange={e=>setCompareTo(e.target.value)}/></label></>}<small>仅用于判断，保留行的原始字段值。</small></details>}
                        {ordinarySaveEligible&&trigOp.startsWith('Date')&&<label className="fw2-vpick-field-label"><span>比较基准</span><select aria-label="日期比较基准" value={dateBase} onChange={e=>setDateBase(e.target.value as typeof dateBase)}><option value="Custom">指定日期</option><option value="CurrentTime">运行开始时刻</option><option value="ZeroPoint">运行当天零点（UTC）</option></select>{dateBase!=='Custom'&&<small>预览取本次预览时刻；正式运行从首次开始时计算，暂停恢复不重算。</small>}</label>}
                        {trigOp !== 'StringEmpty' && trigOp !== 'StringNotEmpty' && !(ordinarySaveEligible&&trigOp.startsWith('Date')&&dateBase!=='Custom') && (
                          <label className="fw2-vpick-field-label">
                            <span>值</span>
                            <input
                              type="text"
                              aria-label="触发器值"
                              value={trigValue}
                              onChange={e => setTrigValue(e.target.value)}
                            />
                          </label>
                        )}
                        <label className="fw2-vpick-field-label">
                          <span>动作</span>
                          <select
                            aria-label="触发器动作"
                            value={trigAction}
                            onChange={e => setTrigAction(e.target.value as TriggerRule['action'])}
                          >
                            {TRIGGER_ACTIONS.map(a => (
                              <option key={a.value} value={a.value}>
                                {a.label}
                              </option>
                            ))}
                          </select>
                        </label>
                        <div className="fw2-vpick-trigger-form-foot">
                          <button type="button" className="fw2-primary" onClick={addTrigger}>
                            添加
                          </button>
                          <button type="button" className="fw2-quiet" onClick={() => setTriggerFormOpen(false)}>
                            取消
                          </button>
                        </div>
                      </div>
                    )}
                    {stepCfg.triggers.length > 0 && (
                      <ul className="fw2-vpick-trigger-list" aria-label="触发器列表">
                        {stepCfg.triggers.map((t, i) => (
                          <li key={t.id}>
                            <label>
                              <input
                                type="checkbox"
                                checked={t.enabled}
                                aria-label={`启用触发器 ${t.name}`}
                                onChange={() => toggleTrigger(i)}
                              />
                              <span title={t.name}>{t.name}</span>
                            </label>
                            <button
                              type="button"
                              aria-label={`删除触发器 ${t.name}`}
                              onClick={() => removeTrigger(i)}
                            >
                              <VpickIconClose />
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                <div className="fw2-vpick-config-details" hidden={!configMoreOpen}>
                  <div className="fw2-vpick-config-tabs" role="tablist" aria-label="步骤设置分类">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={configTab === 'basic'}
                      aria-pressed={configTab === 'basic'}
                      onClick={() => openConfigTab('basic')}
                    >
                      基础设置
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={configTab === 'advanced'}
                      aria-pressed={configTab === 'advanced'}
                      onClick={() => openConfigTab('advanced')}
                    >
                      高级设置
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={configTab === 'retry'}
                      aria-pressed={configTab === 'retry'}
                      onClick={() => openConfigTab('retry')}
                    >
                      重试
                    </button>
                  </div>

                  {selectedStep === 'extract' && !complexTitleNode && configTab === 'basic' && (
                    <button
                      type="button"
                      className="fw2-vpick-param-add fw2-vpick-config-trigger-add"
                      title="新增执行条件触发器"
                      onClick={() => {
                        if (fields.length === 0) {
                          tell('请先配置字段，再新增触发器', true)
                          return
                        }
                        if(!triggerFormOpen){setCompareMode('raw');setCompareFrom('');setCompareTo('')}
                        setTriggerFormOpen(v => !v)
                        if (!trigField) setTrigField(fields[0]!.name)
                      }}
                    >
                      + 新增触发器
                    </button>
                  )}

                  <div className="fw2-vpick-config-body">
                {configTab==='basic'&&titleNode?.type==='loop'&&titleNode.loopType==='VariableItemList'&&<LocalLocatorInspector key={task.id+':'+titleNode.id} kind={titleNode.locator?.kind??'xpath'} selector={titleNode.locator?.value??''} sample={workingSample} current={elementCheck('row',titleNode.locator?.kind??'xpath',titleNode.locator?.value??'')}/>}
                  {configTab==='basic'&&titleNode?.type==='loop'&&titleNode.loopType==='FixedItem'&&<LocalLocatorInspector key={task.id+':'+titleNode.id} kind={nextKind} selector={nextSelector} sample={workingSample} current={elementCheck('next',nextKind,nextSelector)}/>}
                  {configTab==='basic'&&titleNode?.type==='click'&&<LocalLocatorInspector key={task.id+':'+titleNode.id} kind={stepCfg.clickKind} selector={stepCfg.clickSelector} sample={workingSample} current={elementCheck('next',stepCfg.clickKind,stepCfg.clickSelector)} runtimeNotice={clickLocatorCheck.state==='ok'?null:'仅表示静态样本命中，不代表普通运行时定位有效'}/>}
                  {canEditChosenTitle&&titleNode&&configTab==='basic'&&<OrdinaryStepTitle key={titleNode.id} name={titleNode.name} apply={value=>{const next=renameTreeNode(workingDoc,titleNode.id,value).doc;workingDocRef.current=next;setWorkingDoc(next);manualTreeEdit.current=true;setDirty(true)}}/>}
                {scrollReviewId && selectedStep==='list' && configTab==='basic' ? <OrdinaryScrollReview key={task.id+':'+scrollReviewId} saved={workingDoc.localScrollReviewPlans?.[scrollReviewId]} apply={p=>{scrollPlanEdited.current=true;setWorkingDoc(d=>({...d,localScrollReviewPlans:{...d.localScrollReviewPlans,[scrollReviewId]:p}}));manualTreeEdit.current=true;setDirty(true)}} clear={()=>{const next=clearScrollReviewPlan(workingDocRef.current,scrollReviewId);if(next!==workingDocRef.current){scrollPlanEdited.current=true;workingDocRef.current=next;setWorkingDoc(next);manualTreeEdit.current=true;setDirty(true)}}}/> : configTab === 'retry' ? (
                  <>
                    <div className="fw2-vpick-config-group-title">重试设置</div>
                    {selectedStep === 'extract' ? (
                      <>
                        <label className="fw2-vpick-check-inline">
                          <input
                            type="checkbox"
                            checked={stepCfg.retryEnabled}
                            aria-label="失败重试"
                            onChange={e => {
                              setStepCfg(prev => ({
                                ...prev,
                                retryEnabled: e.target.checked,
                                retryMax: e.target.checked && prev.retryMax <= 0 ? 1 : prev.retryMax,
                              }))
                              setDirty(true)
                            }}
                          />
                          <span>失败重试</span>
                        </label>
                        {stepCfg.retryEnabled && (
                          <>
                            <label className="fw2-vpick-field-label">
                              <span>重试次数</span>
                              <input
                                type="number"
                                aria-label="重试次数"
                                min={1}
                                max={10}
                                value={stepCfg.retryMax}
                                onChange={e => {
                                  setStepCfg(prev => ({
                                    ...prev,
                                    retryMax: Math.max(1, Math.min(10, Number(e.target.value) || 1)),
                                  }))
                                  setDirty(true)
                                }}
                              />
                            </label>
                            <label className="fw2-vpick-field-label">
                              <span>重试间隔（秒）</span>
                              <input
                                type="number"
                                aria-label="重试间隔"
                                min={0}
                                max={300}
                                value={stepCfg.retryIntervalSec}
                                onChange={e => {
                                  setStepCfg(prev => ({
                                    ...prev,
                                    retryIntervalSec: Math.max(0, Math.min(300, Number(e.target.value) || 0)),
                                  }))
                                  setDirty(true)
                                }}
                              />
                            </label>
                          </>
                        )}
                      </>
                    ) : selectedStep === 'click' ? (
                      <>
                        <label className="fw2-vpick-field-label">
                          <span>重试次数</span>
                          <input
                            type="number"
                            aria-label="点击翻页重试次数"
                            min={0}
                            max={10}
                            value={stepCfg.clickRetryMax}
                            onChange={e => {
                              setStepCfg(prev => ({
                                ...prev,
                                clickRetryMax: Math.max(0, Math.min(10, Number(e.target.value) || 0)),
                              }))
                              setDirty(true)
                            }}
                          />
                        </label>
                        <label className="fw2-vpick-field-label">
                          <span>重试间隔（秒）</span>
                          <input
                            type="number"
                            aria-label="点击翻页重试间隔"
                            min={0}
                            max={300}
                            value={stepCfg.clickRetryIntervalSec}
                            onChange={e => {
                              setStepCfg(prev => ({
                                ...prev,
                                clickRetryIntervalSec: Math.max(0, Math.min(300, Number(e.target.value) || 0)),
                              }))
                              setDirty(true)
                            }}
                          />
                        </label>
                      </>
                    ) : (
                      selectedStep==='open'&&ordinarySaveEligible?<label className="fw2-vpick-check-inline"><input type="checkbox" aria-label="按发布方请求重读一次" checked={workingDoc.root.ordinaryPublisherRetry===true} onChange={e=>{const d=structuredClone(workingDocRef.current);if(e.target.checked)d.root.ordinaryPublisherRetry=true;else delete d.root.ordinaryPublisherRetry;workingDocRef.current=d;setWorkingDoc(d);setDirty(true)}}/><span>发布方明确要求短暂等待时，按其指定间隔重读同一页一次；其他失败停止。</span></label>:<div className="fw2-vpick-meta-block">
                        <span>通用策略</span>
                        <strong>当前步骤失败时按任务默认策略自动重试</strong>
                      </div>
                    )}
                  </>
                ) : configTab === 'advanced' ? (
                  <>
                    <div className="fw2-vpick-config-group-title">步骤执行前</div>
                    <label className="fw2-vpick-check-inline">
                      <input
                        type="checkbox"
                        checked={stepWaitBeforeSec() > 0}
                        aria-label="执行前等待"
                        onChange={e => setStepWaitBeforeSec(e.target.checked ? 1 : 0)}
                      />
                      <span>执行前等待</span>
                    </label>
                    {stepWaitBeforeSec() > 0 && (
                      <label className="fw2-vpick-field-label">
                        <span>等待秒数</span>
                        <input
                          type="number"
                          aria-label="执行前等待秒数"
                          min={0}
                          max={600}
                          value={stepWaitBeforeSec()}
                          onChange={e => setStepWaitBeforeSec(Number(e.target.value) || 0)}
                        />
                      </label>
                    )}
                    {showAfterWait && (
                      <>
                        <div className="fw2-vpick-config-group-title">步骤执行后</div>
                        <label className="fw2-vpick-check-inline">
                          <input
                            type="checkbox"
                            checked={stepCfg.navWaitAfterSec > 0}
                            aria-label="执行后等待"
                            onChange={e => {
                              setStepCfg(prev => ({ ...prev, navWaitAfterSec: e.target.checked ? 1 : 0 }))
                              setDirty(true)
                            }}
                          />
                          <span>执行后等待</span>
                        </label>
                        {stepCfg.navWaitAfterSec > 0 && (
                          <label className="fw2-vpick-field-label">
                            <span>等待秒数</span>
                            <input
                              type="number"
                              aria-label="执行后等待秒数"
                              min={1}
                              max={600}
                              step={1}
                              value={stepCfg.navWaitAfterSec}
                              onChange={e => {
                                const raw = Number(e.target.value)
                                const n = Number.isFinite(raw) ? Math.max(1, Math.min(600, Math.round(raw))) : 1
                                setStepCfg(prev => ({ ...prev, navWaitAfterSec: n }))
                                setDirty(true)
                              }}
                            />
                          </label>
                        )}
                        <small>仅手动固定静态 HTML 普通纯文字任务（含已锁定固定路径的 a.class 分页）：页面已成功解析并通过原有检查后、提交本次页面前等待，固定分页仅首入口等待且不重复，等待期间可暂停或停止；不延长网络请求超时，不作用于失败或受限页面，不适用于自动计划。</small>
                      </>
                    )}
                                      </>
                ) : selectedStep === 'extract' ? (
                  <>
                    <label className="fw2-vpick-field-label">
                      <span>步骤名</span>
                      <input
                        type="text"
                        aria-label="步骤名"
                        value={stepName}
                        onChange={e => {
                          setStepName(e.target.value)
                          setDirty(true)
                        }}
                      />
                    </label>
                    <label className="fw2-vpick-check-inline">
                      <input
                        type="checkbox"
                        checked={collectInLoop}
                        onChange={e => {
                          setCollectInLoop(e.target.checked)
                          setDirty(true)
                        }}
                      />
                      <span>采集当前循环中设置的元素</span>
                    </label>
                  </>
                ) : selectedStep === 'page' ? (
                  <>
                    <ExistingOrdinaryPagingExit doc={workingDoc} apply={d=>{setWorkingDoc(d);workingDocRef.current=d;manualTreeEdit.current=true;setDirty(true)}}/>
                    <div className="fw2-vpick-config-group-row">
                      <div className="fw2-vpick-config-group-title">循环翻页</div>
                      <button
                        type="button"
                        className="fw2-quiet fw2-vpick-pager-pick"
                        aria-pressed={pageHost?localPagePick:pickMode === 'pager'}
                        disabled={busy||(pageHost?(!localPageCurrent||!recognizedView.current?.next):!realHostActive)}
                        title={pageHost?'点选当前授权页面已声明的翻页控件':'在网页中点击下一页或加载更多按钮，自动识别为翻页 XPath'}
                        onClick={() => {if(pageHost)focusDeclaredPager();else void armPicker('pager')}}
                      >
                        {pickMode === 'pager' ? '请在网页中点击翻页按钮…' : '点选翻页按钮'}
                      </button>
                    </div>
                    <label className="fw2-vpick-field-label">
                      <span>定位方式</span>
                      <select
                        aria-label="循环翻页定位方式"
                        value={nextKind}
                        onChange={e => {
                          setNextKind(e.target.value as SelectorKind)
                          setDirty(true)
                        }}
                      >
                        <option value="xpath">XPath</option>
                        <option value="css">CSS 选择器</option>
                      </select>
                    </label>
                    <div className="fw2-vpick-field-label"><div className="fw2-vpick-r85-field-head"><label htmlFor="fw2-pager-target">{nextKind === 'xpath' ? '元素XPath' : '元素CSS选择器'}</label><PagerLocatorHelp kind={nextKind}/></div>
                      <input id="fw2-pager-target"
                        type="text"
                        aria-label="下一页选择器"
                        placeholder={nextKind === 'xpath' ? "未设置XPath，例如 //a[@class='next']" : '未设置CSS选择器'}
                        value={nextSelector}
                        onChange={e => {
                          setNextSelector(e.target.value)
                          setDirty(true)
                        }}
                      />
                    </div>
                    <label className="fw2-vpick-field-label">
                      <span>循环方式</span>
                      <select
                        aria-label="循环翻页方式"
                        value="FixedItem"
                        onChange={() => undefined}
                      >
                        <option value="FixedItem">单个元素</option>
                      </select>
                    </label>
                    <label className="fw2-vpick-check-inline">
                      <input
                        type="checkbox"
                        checked={paginationEnabled}
                        onChange={e => {
                          setPaginationEnabled(e.target.checked)
                          setDirty(true)
                        }}
                      />
                      <span>启用翻页</span>
                    </label>
                    {paginationEnabled && (
                      <>
                        <label className="fw2-vpick-field-label">
                          <span>翻页方式</span>
                          <select
                            aria-label="翻页方式"
                            value={pagerMode}
                            onChange={e => {
                              setPagerMode(e.target.value === 'smart' ? 'smart' : 'fixed')
                              setDirty(true)
                            }}
                          >
                            <option value="smart">智能翻页</option>
                            <option value="fixed">固定翻页次数</option>
                          </select>
                        </label>
                        {pagerMode === 'smart' ? (
                          <div className="fw2-vpick-pager-hint">
                            自动识别最后一页：不限页数，每页重新识别下一页按钮（XPath 变化也能继续）；按钮消失、禁用、地址重复或页面内容不再变化时停止。
                          </div>
                        ) : (
                          <div className="fw2-vpick-pager-inline">
                            <span>最大翻页数</span>
                            <input
                              type="text"
                              inputMode="numeric"
                              autoComplete="off"
                              className="fw2-vpick-pager-num"
                              aria-label="最大翻页数"
                              value={maxPagesDraft}
                              onChange={e => {
                                const digits = e.target.value.replace(/\D/g, '').slice(0, 7)
                                setMaxPagesDraft(digits)
                                if (digits) {
                                  const nextPages = Math.max(1, Number(digits) || 1)
                                  if (nextPages !== maxPages) setMaxPages(nextPages)
                                }
                                setDirty(true)
                              }}
                              onBlur={() => setMaxPagesDraft(String(maxPages))}
                            />
                          </div>
                        )}
                        <label className="fw2-vpick-field-label">
                          <span>翻页等待（秒）</span>
                          <input
                            type="number"
                            aria-label="翻页等待秒数"
                            min={0}
                            max={600}
                            value={stepCfg.pagerWaitBeforeSec}
                            onChange={e => {
                              setStepCfg(prev => ({
                                ...prev,
                                pagerWaitBeforeSec: Math.max(0, Math.min(600, Number(e.target.value) || 0)),
                              }))
                              setDirty(true)
                            }}
                          />
                        </label>
                        <label className="fw2-vpick-field-label">
                          <span>翻页间隔（毫秒）</span>
                          <input
                            type="number"
                            aria-label="翻页间隔毫秒"
                            min={0}
                            max={600000}
                            value={stepCfg.pagerIntervalMs}
                            onChange={e => {
                              setStepCfg(prev => ({
                                ...prev,
                                pagerIntervalMs: Math.max(0, Math.min(600000, Number(e.target.value) || 0)),
                              }))
                              setDirty(true)
                            }}
                          />
                        </label>
                      </>
                    )}
                  </>
                ) : selectedStep === 'click' ? (
                  <>
                    <div className="fw2-vpick-config-group-title">点击翻页</div>
                    <ClickLocatorField
                      kind={stepCfg.clickKind}
                      value={stepCfg.clickSelector}
                      assessment={clickLocatorCheck}
                      onChange={value => {
                        setStepCfg(prev => ({ ...prev, clickSelector: value }))
                        setDirty(true)
                      }}
                    />
                    <div className="fw2-vpick-radio-row" role="radiogroup" aria-label="点击目标作用范围">
                      <label>
                        <input
                          type="radio"
                          name="fw2-click-xpath-mode"
                          aria-label={stepCfg.clickKind==='xpath'?'拼接循环项XPath':'相对循环项CSS'}
                          checked={stepCfg.clickUseLoopItem}
                          onChange={() => {
                            setStepCfg(prev => ({ ...prev, clickUseLoopItem: true }))
                            setDirty(true)
                          }}
                        />
                        <span>{stepCfg.clickKind==='xpath'?'拼接循环项XPath':'相对循环项CSS'}</span>
                      </label>
                      <label>
                        <input
                          type="radio"
                          name="fw2-click-xpath-mode"
                          aria-label={stepCfg.clickKind==='xpath'?'绝对XPath':'整页CSS'}
                          checked={!stepCfg.clickUseLoopItem}
                          onChange={() => {
                            setStepCfg(prev => ({ ...prev, clickUseLoopItem: false }))
                            setDirty(true)
                          }}
                        />
                        <span>{stepCfg.clickKind==='xpath'?'绝对XPath':'整页CSS'}</span>
                      </label>
                    </div>
                    <label className="fw2-vpick-field-label">
                      <span>翻页类型</span>
                      <select
                        aria-label="翻页类型"
                        value={stepCfg.clickKind}
                        onChange={e => {
                          const kind=e.target.value as SelectorKind;setStepCfg(prev=>({...prev,clickKind:kind}))
                          setDirty(true)
                        }}
                      >
                        <option value="css">CSS 选择器</option>
                        <option value="xpath">XPath</option>
                      </select>
                    </label>
                    <label className="fw2-vpick-check-inline">
                      <input
                        type="checkbox"
                        checked={stepCfg.clickAjaxLoad}
                        aria-label="AJAX 加载"
                        onChange={e => {
                          setStepCfg(prev => ({ ...prev, clickAjaxLoad: e.target.checked }))
                          setDirty(true)
                        }}
                      />
                      <span>AJAX 加载</span>
                    </label>
                    <label className="fw2-vpick-field-label">
                      <span>AJAX 超时（秒）</span>
                      <input
                        type="number"
                        aria-label="AJAX 超时"
                        min={1}
                        max={600}
                        value={stepCfg.clickAjaxTimeoutSec}
                        onChange={e => {
                          setStepCfg(prev => ({
                            ...prev,
                            clickAjaxTimeoutSec: Math.max(1, Math.min(600, Number(e.target.value) || 1)),
                          }))
                          setDirty(true)
                        }}
                      />
                    </label>
                    <label className="fw2-vpick-field-label">
                      <span>重试次数</span>
                      <input
                        type="number"
                        aria-label="点击翻页重试次数"
                        min={0}
                        max={10}
                        value={stepCfg.clickRetryMax}
                        onChange={e => {
                          setStepCfg(prev => ({
                            ...prev,
                            clickRetryMax: Math.max(0, Math.min(10, Number(e.target.value) || 0)),
                          }))
                          setDirty(true)
                        }}
                      />
                    </label>
                    <label className="fw2-vpick-field-label">
                      <span>重试间隔（秒）</span>
                      <input
                        type="number"
                        aria-label="点击翻页重试间隔"
                        min={0}
                        max={300}
                        value={stepCfg.clickRetryIntervalSec}
                        onChange={e => {
                          setStepCfg(prev => ({
                            ...prev,
                            clickRetryIntervalSec: Math.max(0, Math.min(300, Number(e.target.value) || 0)),
                          }))
                          setDirty(true)
                        }}
                      />
                    </label>
                  </>
                ) : selectedStep === 'list' ? (
                  <>
                    <div className="fw2-vpick-config-group-title">循环列表</div>
                    {(supportsFormalDedup||Boolean(workingDoc.ordinaryViewport))&&<OrdinaryViewportOptions key={task.id+':saved-viewport'} value={workingDoc.ordinaryViewport??null} change={plan=>{const next={...workingDocRef.current};if(plan){next.ordinaryViewport=plan;projectOrdinary(next,task.urls)}else delete next.ordinaryViewport;workingDocRef.current=next;setWorkingDoc(next);setDirty(true)}}/>}
                    <label className="fw2-vpick-field-label">
                      <span>定位方式</span>
                      <select
                        aria-label="循环列表定位方式"
                        value={summary.loopKind}
                        onChange={e => changeListLocator(summary.loopSelector, e.target.value as SelectorKind)}
                      >
                        <option value="xpath">XPath</option>
                        <option value="css">CSS 选择器</option>
                      </select>
                    </label>
                    <label className="fw2-vpick-field-label">
                      <span>{summary.loopKind === 'xpath' ? '元素XPath' : '元素CSS选择器'}</span>
                      <input
                        type="text"
                        aria-label="循环列表元素XPath"
                        placeholder={
                          summary.loopKind === 'xpath'
                            ? '未设置XPath，在网页中左键点击重复条目'
                            : '未设置CSS选择器，在网页中左键点击重复条目'
                        }
                        value={summary.loopSelector}
                        onChange={e => changeListLocator(e.target.value, summary.loopKind)}
                      />
                    </label>
                    <label className="fw2-vpick-field-label">
                      <span>循环方式</span>
                      <select
                        aria-label="循环方式"
                        value={stepCfg.listLoopType}
                        onChange={e => {
                          setStepCfg(prev => ({
                            ...prev,
                            listLoopType: e.target.value as StepSettingsSnapshot['listLoopType'],
                          }))
                          setDirty(true)
                        }}
                      >
                        {LOOP_TYPE_OPTIONS.map(o => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="fw2-vpick-field-label">
                      <span>最大循环数</span>
                      <input
                        type="number"
                        aria-label="最大循环数"
                        min={1}
                        max={10000}
                        value={stepCfg.listMaxIterations}
                        onChange={e => {
                          setStepCfg(prev => ({
                            ...prev,
                            listMaxIterations: Math.max(1, Math.min(10000, Number(e.target.value) || 1)),
                          }))
                          setDirty(true)
                        }}
                      />
                    </label>
                    <label className="fw2-vpick-field-label">
                      <span>循环间隔（毫秒）</span>
                      <input
                        type="number"
                        aria-label="循环间隔毫秒"
                        min={0}
                        max={600000}
                        value={stepCfg.listIntervalMs}
                        onChange={e => {
                          setStepCfg(prev => ({
                            ...prev,
                            listIntervalMs: Math.max(0, Math.min(600000, Number(e.target.value) || 0)),
                          }))
                          setDirty(true)
                        }}
                      />
                    </label>
                    <label className="fw2-vpick-check-inline">
                      <input
                        type="checkbox"
                        checked={stepCfg.listDedupOnScroll}
                        aria-label="滚动加载去重"
                        onChange={e => {
                          setStepCfg(prev => ({ ...prev, listDedupOnScroll: e.target.checked }))
                          setDirty(true)
                        }}
                      />
                      <span>滚动加载去重</span>
                    </label>
                    </>
                ) : (
                  <>
                    <label className="fw2-vpick-field-label">
                      <span>步骤名</span>
                      <input
                        type="text"
                        aria-label="步骤名"
                        maxLength={60}
                        value={workingDoc.root.name}
                        onChange={e => {
                          const name = e.target.value.slice(0, 60)
                          setWorkingDoc(prev => ({ ...prev, root: { ...prev.root, name } }))
                          setDirty(true)
                        }}
                        onBlur={() => {
                          if (!workingDoc.root.name.trim()) {
                            setWorkingDoc(prev => ({ ...prev, root: { ...prev.root, name: '打开网页' } }))
                          }
                        }}
                      />
                    </label>
                    {fixedOrdinarySources?<OrdinarySeedField root={workingDoc.root} urls={fixedOrdinarySources} apply={changeFixedOrdinarySource} onVariable={v=>{const prev=workingDocRef.current;const root={...prev.root,ordinaryUrlVariable:v};delete root.useLoopUrl;const next={...prev,root};projectOrdinary(next,task.urls);workingDocRef.current=next;setWorkingDoc(next);setDirty(true)}}/>:<label className="fw2-vpick-field-label">
                      <span>网址</span>
                      <textarea
                        className="fw2-vpick-url-textarea"
                        aria-label="打开网页网址"
                        rows={2}
                        value={urlDraft}
                        onChange={e => setUrlDraft(e.target.value)}
                        onBlur={() => {
                          const next = urlDraft.trim()
                          if (next && next !== activeUrl) handleNavigateUrl(next)
                        }}
                      />
                    </label>}
                    <label className="fw2-vpick-field-label">
                      <span>网页加载超时（秒）</span>
                      <input
                        type="number"
                        aria-label="网页加载超时"
                        min={1}
                        max={600}
                        value={stepCfg.navTimeoutSec}
                        onChange={e => {
                          setStepCfg(prev => ({
                            ...prev,
                            navTimeoutSec: Math.max(1, Math.min(600, Number(e.target.value) || 1)),
                          }))
                          setDirty(true)
                        }}
                      />
                    </label>
                    <label className="fw2-vpick-check-inline">
                      <input
                        type="checkbox"
                        checked={stepCfg.navBlockPopup}
                        aria-label="阻止弹窗"
                        onChange={e => {
                          setStepCfg(prev => ({ ...prev, navBlockPopup: e.target.checked }))
                          setDirty(true)
                        }}
                      />
                      <span>阻止弹窗</span>
                    </label>
                    <label className="fw2-vpick-check-inline">
                      <input
                        type="checkbox"
                        checked={stepCfg.disableImages}
                        aria-label="不加载图片"
                        onChange={e => {
                          setStepCfg(prev => ({ ...prev, disableImages: e.target.checked }))
                          setDirty(true)
                        }}
                      />
                      <span>不加载图片（加快打开速度）</span>
                    </label>
                  </>
                )}
              </div>
                </div>
              </div>

              {stepFormDirty && (
              <div className="fw2-vpick-config-foot">
                <button
                  type="button"
                  className="fw2-primary fw2-vpick-apply"
                  title="应用当前步骤设置"
                  onClick={handleApplyStep}
                >
                  应用
                </button>
                <span className="fw2-vpick-dirty-label">有未应用的修改</span>
              </div>
            )}
            </div>

            <div className="fw2-vpick-flow-status" hidden={!status} data-error={isError} role={isError ? 'alert' : 'status'} title={status}>
              {status}
            </div>
            </div>
          </aside>
        ) : (
          <button
            type="button"
            className="fw2-vpick-flow-expand fw2-vpick-r85-rail"
            aria-label="展开采集流程"
            title="展开流程步骤与定位设置"
            onClick={() => setShowWorkflow(true)}
          >
            <span className="fw2-vpick-r85-rail-icon" aria-hidden="true"><VpickIconChevronsLeft /></span>
            <span className="fw2-vpick-r85-rail-label" aria-hidden="true">流程<br />定位</span>
          </button>
        )}
        <VisualPickerEditorSplitter
          orientation="horizontal"
          step={lowerPanelStep}
          onChange={setLowerPanelStep}
          rootRef={rootRef}
        />
        {showWorkflow && (
          <VisualPickerEditorSplitter
            orientation="vertical"
            step={workflowColumnStep}
            onChange={setWorkflowColumnStep}
            rootRef={rootRef}
          />
        )}
      </div>

      <section
        className="fw2-vpick-preview"
        data-collapsed={!showPreview}
        aria-label="点选提取结果预览"
      >
        <div className="fw2-vpick-preview-head">
          <div className="fw2-vpick-preview-title">
            <span className="fw2-vpick-preview-icon" aria-hidden="true"><VpickIconTable /></span>
            <strong>数据预览</strong>
            <span className="fw2-vpick-preview-sep" aria-hidden="true" />
            <div className="fw2-vpick-preview-group-wrap">
              <button
                type="button"
                className="fw2-vpick-group-chip"
                aria-expanded={previewGroupsOpen}
                aria-haspopup="true"
                title="切换字段分组与全部字段总览"
                onClick={() => setPreviewGroupsOpen(open => !open)}
              >
                <span className="fw2-vpick-group-chip-label">{previewGroupLabel}</span>
                <span className="fw2-vpick-group-caret" aria-hidden="true"><VpickIconChevronDown /></span>
              </button>
              <div className="fw2-vpick-preview-tree" aria-label="字段分组" hidden={!previewGroupsOpen}>
                <button type="button" className="fw2-vpick-tree-head" aria-pressed={fieldOverview} onClick={()=>{setFieldOverview(true);setPreviewGroupsOpen(false)}}>全部字段</button>
                <div
                  className="fw2-vpick-tree-page"
                  role="button"
                  tabIndex={0}
                  aria-pressed={listScope}
                  onClick={() => {setFieldOverview(false);setPreviewPage(1);setPreviewGroupsOpen(false)}}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      setFieldOverview(false);setPreviewPage(1);setPreviewGroupsOpen(false)
                    }
                  }}
                >
                  ▾ 页面 1
                </div>
                {fields.length > 0 && (
                  <button
                    type="button"
                    className="fw2-vpick-tree-step"
                    onClick={() => {
                      setFieldOverview(false);setSelectedStep('extract');chooseNode(summary.extractId);setConfigTab('basic')
                      setPreviewPage(1);setPreviewGroupsOpen(false)
                    }}
                  >
                    {stepName.trim() || '提取列表数据'}
                  </button>
                )}
                {hasDetailSubflow && (
                  <button
                    type="button"
                    className="fw2-vpick-tree-page"
                    aria-pressed={!fieldOverview&&previewPage === 2}
                    onClick={() => {setFieldOverview(false);setPreviewPage(2);setPreviewGroupsOpen(false)}}
                  >
                    ▾ 页面 2（下一级）
                  </button>
                )}
              </div>
            </div>
            <span className="fw2-vpick-preview-count">{listScope?'共'+totalRows+'条数据'+(shown.count>0?' · 已移除 '+shown.count+' 条小样':''):fieldOverview?'字段总览':previewScope==='pager'?'共0条数据':detailCountLabel(workingDoc,exportableRows,detailExport)}</span>
            {listScope&&<span className="fw2-vpick-preview-fieldcount">{fields.length} 字段</span>}
            {listScope&&sampleRows.length<totalRows&&<span className="fw2-vpick-sample-note">当前已取得 {sampleRows.length} 条可导出样本</span>}
            {listScope&&shownRows.length > 10 && (
              <button
                type="button"
                className="fw2-quiet fw2-vpick-more"
                onClick={() => {setPreviewExpanded(v=>!v);setSamplePage(0)}}
              >
                {previewExpanded ? '收起' : '查看更多'}
              </button>
            )}
          </div>
          <div className="fw2-vpick-preview-actions">
            {listScope && <button
              type="button"
              className="fw2-quiet fw2-vpick-preview-action-main"
              aria-pressed={fieldOverview}
              disabled={fields.length === 0}
              title="查看全部字段总览"
              onClick={() => {
                setShowPreview(true)
                if (fieldOverview) {
                  setFieldOverview(false)
                  setPreviewPage(1)
                } else {
                  setFieldOverview(true)
                }
              }}
            >
              列显示
            </button>}
            {fields.length>0 && listScope && <button type="button" className="fw2-quiet fw2-vpick-preview-action-main" aria-label={rowMode==='table'?'切换为纵向字段卡':'切换为横向表格'} aria-pressed={rowMode==='table'} title={rowMode==='table'?'切换为纵向字段卡':'切换为横向表格'} onClick={()=>setRowMode(rowMode==='table'?'card':'table')}>表格</button>}
            <span className="fw2-vpick-export-slot">
              <ScopedPreviewExport doc={workingDoc} parents={exportableRows} columns={exportColumns} view={previewScope} detail={detailExport} open={onOpenExport} unavailable={()=>tell('导出对话框未接入，无法导出当前预览',true)}/>
            </span>
            {listScope&&undoReviewed('field-remove')&&<button type="button" className="fw2-quiet fw2-vpick-preview-undo" onClick={()=>undoReviewed('field-remove')?.()}>撤回删除字段</button>}
            {listScope&&shown.count>0&&<button type="button" className="fw2-quiet fw2-vpick-preview-undo" onClick={shown.undo}>撤回移除（{shown.count}）</button>}
            {showPrimarySmart&&<button
              type="button"
              className="fw2-quiet fw2-vpick-preview-action-main fw2-vpick-preview-smart"
              title="识别当前页面中的列表与字段"
              disabled={busy||Boolean(pageHost&&!localPageCurrent)}
              onClick={() => void handleAutoRecognizeClick()}
            >
              智能识别
            </button>}
            <div className="fw2-vpick-preview-more-wrap">
              <button
                ref={previewMoreBtnRef}
                type="button"
                className="fw2-quiet fw2-vpick-preview-more-btn"
                aria-expanded={previewMoreOpen}
                aria-haspopup="true"
                data-active={previewMenuActive ? 'true' : undefined}
                onClick={() => setPreviewMoreOpen(open => !open)}
              >
                更多
              </button>
              <div ref={previewMorePanelRef} className="fw2-vpick-preview-more-panel" role="group" aria-label="更多预览操作" data-placement={previewMoreFit.placement} data-max-rows={previewMoreFit.maxRows > 0 ? previewMoreFit.maxRows : undefined} hidden={!previewMoreOpen}>
                {listScope&&<button type="button" className="fw2-quiet" aria-expanded={transferOpen} onClick={()=>{setShowPreview(true);showTransfer(v=>!v);setPreviewMoreOpen(false)}}>字段模板</button>}
                {fields.length>0&&(workingSample||(localPageCurrent&&ordinarySaveEligible))&&listScope&&<button type="button" className="fw2-quiet" aria-expanded={reviewSnapshot} onClick={()=>{setShowPreview(true);showSnapshot(v=>!v);setPreviewMoreOpen(false)}}>核对快照</button>}
                {fields.length>0&&listScope&&<button type="button" className="fw2-quiet" aria-expanded={dedupOpen} onClick={()=>{setShowPreview(true);showFormalDedup(false);showDedup(v=>!v);setPreviewMoreOpen(false)}}>小样去重</button>}
                {fields.length>0&&listScope&&supportsFormalDedup&&<button type="button" className="fw2-quiet" aria-expanded={formalDedup} onClick={()=>{setShowPreview(true);showDedup(false);showFormalDedup(v=>!v);setPreviewMoreOpen(false)}}>正式去重</button>}
                {listScope&&<button
                  type="button"
                  className="fw2-quiet fw2-vpick-lang-btn"
                  aria-label="切换字段命名语言"
                  aria-pressed={fieldNameLang === 'en'}
                  title={`当前字段命名语言：${fieldNameLang === 'zh' ? '中文' : 'English'}，点击切换`}
                  onClick={handleToggleFieldNameLang}
                >
                  {fieldNameLang === 'zh' ? '命名：中' : '命名：EN'}
                </button>}
                {listScope&&!showPrimarySmart&&<button
                  type="button"
                  className="fw2-quiet"
                  disabled={busy||Boolean(pageHost&&!localPageCurrent)}
                  onClick={() => {setPreviewMoreOpen(false);void handleAutoRecognizeClick()}}
                >
                  智能识别
                </button>}
                {sampleScope&&<button
                  type="button"
                  className="fw2-quiet"
                  disabled={fields.length === 0}
                  aria-pressed={previewPage === 2 && hasDetailSubflow}
                  title={hasDetailSubflow ? '切换一级页面与下一级详情页数据' : '选择下一级网页链接并生成详情页子流程'}
                  onClick={() => {setPreviewMoreOpen(false);handleOpenNextLevel()}}
                >
                  {hasDetailSubflow && previewPage === 2 ? '返回一级页面' : '进入下一级页面'}
                </button>}
                {listScope&&fields.length > 0 && (
                  <button type="button" className="fw2-quiet fw2-vpick-menu-danger" onClick={() => {setPreviewMoreOpen(false);handleClearFields()}}>
                    清空字段
                  </button>
                )}
              </div>
            </div>
            <button
              type="button"
              className="fw2-quiet fw2-vpick-r85-preview-toggle"
              aria-expanded={showPreview}
              title={showPreview ? '收起数据预览' : '展开数据预览'}
              onClick={() => setShowPreview(v => !v)}
            >
              {showPreview ? '收起 ▾' : '展开 ▴'}
            </button>
          </div>
        </div>

        {showPreview&&listScope&&transferOpen&&<EditorFieldTransfer doc={workingDoc} sample={workingSample} localSample={pageHost?(localPageCurrent?pageReceipt:null):workingSample} trustedCurrent={Boolean(pageHost&&localPageCurrent&&pageReceipt)} fields={fields} invokeHost={pageHost??invokeHost} pending={stepFormDirty} close={()=>showTransfer(false)} changed={d=>applyReviewedDraft(d,'template')} undo={undoReviewed('template')}/>}
        {showPreview&&listScope&&reviewSnapshot&&workingSample&&<LocalOptionalWait sample={workingSample}/>}
        {showPreview&&listScope&&reviewSnapshot&&localReviewSample&&<LocalRuleReview doc={workingDoc} sample={localReviewSample} pending={stepFormDirty} nativeContext={localReviewNative} apply={d=>applyReviewedDraft(d,'review')} undo={undoReviewed('review')} {...(localReviewAllowed&&pageHost?{localReview:{enabled:true,host:pageHost}}:{})}/>} 
        {showPreview&&listScope&&reviewSnapshot&&ordinarySaveEligible&&localPageCurrent&&pageReceipt&&<FreshDeclaredPreview doc={workingDoc} urls={task.urls} url={activeUrl} receipt={pageReceipt} current={sampleRows} blocked={stepFormDirty||shown.count>0} read={()=>{if(!pageViewRef.current||!recognizedView.current)return Promise.reject(Error('页面已关闭。'));freshFieldPlan(workingDoc,task.urls,activeUrl,recognizedView.current);return pageViewRef.current.readPreview()}} apply={(rows,s)=>{sampleRowsRef.current=rows;setSampleRows(rows);setWorkingSample(s);setTotalRows(rows.length);setSamplePage(0);setRowDetail(null)}}/>}
      {showPreview&&listScope&&reviewSnapshot&&workingSample&&<SnapshotReviewPane doc={workingDoc} sample={workingSample} current={sampleRows} removed={shown.count} close={()=>showSnapshot(false)} apply={r=>{sampleRowsRef.current=r.rows;setSampleRows(r.rows);setTotalRows(r.total)}}/>}
        {showPreview&&listScope&&formalDedup&&supportsFormalDedup&&<SampleDedupForm formal key={task.id+':formal:'+fields.map(f=>f.id).join(',')} fields={fields} saved={fields.filter(f=>workingDoc.settings.dedupFields.includes(f.name)).map(f=>f.id)} close={()=>showFormalDedup(false)} apply={ids=>{setWorkingDoc(doc=>({...doc,settings:{...doc.settings,dedupFields:fields.filter(f=>ids.includes(f.id)).map(f=>f.name)}}));setDirty(true)}}/>}
        {showPreview&&listScope&&dedupOpen&&<SampleDedupForm key={task.id+':'+fields.map(f=>f.id).join(',')} fields={fields} saved={Array.isArray(workingDoc.localPreviewDedup?.fieldIds)?workingDoc.localPreviewDedup.fieldIds:[]} close={()=>showDedup(false)} apply={fieldIds=>{setWorkingDoc(doc=>{const next={...doc};if(fieldIds.length)next.localPreviewDedup={fieldIds};else delete next.localPreviewDedup;return next});setDirty(true);setRowDetail(null)}}/>}
        {showPreview&&listScope&&workingDoc.localPreviewDedup&&<output className="fw2-sample-dedup-status" aria-live="polite">{sampleDedup.problem||('已折叠 '+sampleDedup.duplicates+' 条完全重复；保留 '+sampleDedup.conflicts+' 条同键冲突、'+sampleDedup.incomplete+' 条空键。')}</output>}
        {showPreview && (
          <div className="fw2-vpick-preview-body">
            <div className="fw2-vpick-preview-table-wrap">
              {listScope&&previewExpanded&&pageCount>1&&<nav aria-label="本地小样分页"><button type="button" disabled={actualSamplePage===0} onClick={()=>setSamplePage(actualSamplePage-1)}>上一组样本</button><span> 第 {actualSamplePage+1} / {pageCount} 组 · 第 {sampleOffset+1}–{sampleOffset+visiblePreviewRows.length} 条 </span><button type="button" disabled={actualSamplePage+1>=pageCount} onClick={()=>setSamplePage(actualSamplePage+1)}>下一组样本</button></nav>}
              {previewScope === 'pager' ? <EmptyState title="此翻页步骤没有预览数据" description="选择提取步骤或页面分组可查看样本。" /> :
              fieldOverview?<PreviewFieldGroups doc={workingDoc} fields={fields} first={()=>{setFieldOverview(false);setPreviewPage(1)}} detail={()=>{setFieldOverview(false);setPreviewPage(2)}}/>:previewPage === 2 && hasDetailSubflow ? (
                <DetailSamplePane publish={setDetailExport} doc={workingDoc} rows={exportableRows} fields={fields} host={pageHost??invokeHost} load={pageHost?async()=>null:onAutoRecognize} rebind={()=>setShowNextLevel(true)}/>
              ) : fields.length === 0 ? (
                <div className="fw2-vpick-empty">
                  <strong className="fw2-vpick-empty-title">未配置字段</strong>
                  <span>点选网页内容或点击「智能识别」获取采集字段内容</span>
                </div>
              ) : rowMode==='card' ? <SampleRowCards names={fields.map(f=>f.name)} rows={visiblePreviewRows} open={setRowDetail} offset={sampleOffset}/> : (
                <table className="fw2-vpick-table">
                  <thead>
                    <tr>
                      <th className="fw2-vpick-row-idx">#</th>
                      {fields.map((f, i) => (
                        <th
                          key={`${f.id}_${i}`}
                          className={fieldMenuIdx === i ? 'fw2-vpick-th-open' : undefined}
                          data-field-active={activePreviewField === i ? 'true' : undefined}
                          onClick={() => setActivePreviewField(i)}
                          onMouseEnter={() => setActivePreviewField(i)}
                          onFocusCapture={() => setActivePreviewField(i)}
                        >
                          <div className="fw2-vpick-th-wrap">
                            <span className="fw2-vpick-type-icon" title={fieldTypeTag(f).title} aria-hidden="true">{fieldTypeTag(f).label}</span>
                            <span className="fw2-vpick-col-name" title={f.name}>{f.name || `字段${i + 1}`}</span>
                            <div className="fw2-vpick-add-field-wrap fw2-vpick-col-menu-wrap">
                              <button
                                type="button"
                                className="fw2-vpick-col-mini fw2-vpick-col-more"
                                aria-label={`第 ${i + 1} 列更多操作`}
                                aria-haspopup="menu"
                                aria-expanded={fieldMenuIdx === i}
                                title="更多操作"
                                onClick={() => setFieldMenuIdx(fieldMenuIdx === i ? null : i)}
                              >
                                <VpickIconEllipsis />
                              </button>
                              {fieldMenuIdx === i && (
                                <div
                                  className="fw2-vpick-add-menu fw2-vpick-col-menu"
                                  role="menu"
                                  aria-label={`第 ${i + 1} 列操作菜单`}
                                >
                                  <button type="button" role="menuitem" title={ordinarySaveEligible&&fields.length>=localCopyLimit?'普通本地任务最多 12 个字段':'副本保留静态字段、支持的文字清洗与普通缺项标记'} disabled={fields.length>=localCopyLimit||!localFieldSource(f)} onClick={()=>duplicateOrdinaryField(i)}>复制字段</button>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    title={`根据元素特征和预览内容自动生成字段名（${fieldNameLang === 'zh' ? '中文' : 'English'}）`}
                                    onClick={() => handleSmartRenameField(i)}
                                  >
                                    智能命名
                                  </button>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    title="设置字段清洗规则"
                                    onClick={() => {
                                      setFieldMenuIdx(null)
                                      setFormatFieldIdx(formatFieldIdx === i ? null : i)
                                      setCleanerType('Trim')
                                      setCleanerArg('')
                                      setCleanerReplacement('')
                                    }}
                                  >
                                    数据格式化
                                  </button>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    title="字段名称、定位与取值"
                                    onClick={() => {
                                      setFieldMenuIdx(null)
                                      setFieldSettingsIdx(fieldSettingsIdx === i ? null : i)
                                    }}
                                  >
                                    字段设置
                                  </button>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    className="fw2-vpick-col-danger"
                                    onClick={() => {
                                      setFieldMenuIdx(null)
                                      handleDeleteField(i)
                                    }}
                                  >
                                    删除字段
                                  </button>
                                </div>
                              )}
                            </div>
                          </div>
                        </th>
                      ))}
                      <th className="fw2-vpick-add-col">
                        <div className="fw2-vpick-add-field-wrap">
                          <button
                            type="button"
                            className="fw2-vpick-add-field" ref={addFieldAnchor}
                            aria-label="添加字段"
                            aria-expanded={addFieldMenu}
                            title="添加字段"
                            onClick={() => {
                              setFieldMenuIdx(null)
                              setAddFieldMenu(v => !v)
                            }}
                          >
                            <VpickIconPlus />
                          </button>
                          {addFieldMenu && (
                            <PreviewHeaderMenu anchor={addFieldAnchor.current} close={()=>setAddFieldMenu(false)}>
                              <button type="button" role="menuitem" disabled={Boolean(pageHost&&!localPageCurrent)} onClick={addFieldHint}>
                                从网页点选字段
                              </button>
                              <button type="button" role="menuitem" onClick={() => addMetaField('time')}>
                                采集时间
                              </button>
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setAddFieldMenu(false)
                                  setShowFixedField(true)
                                }}
                              >
                                固定字段
                              </button>
                              <button type="button" role="menuitem" onClick={() => addMetaField('pageUrl')}>
                                页面网址
                              </button>
                              <button type="button" role="menuitem" onClick={() => addMetaField('pageTitle')}>
                                页面标题
                              </button>
                              <button type="button" role="menuitem" onClick={() => addMetaField('pageDescription')}>
                                页面描述
                              </button>
                              <button type="button" role="menuitem" onClick={() => addMetaField('pageKeywords')}>
                                页面关键词
                              </button>
                              <button type="button" role="menuitem" onClick={() => addMetaField('pageSource')}>
                                页面源码
                              </button>
                            </PreviewHeaderMenu>
                          )}
                        </div>
                      </th>
                      <th className="fw2-vpick-op-col"><span className="fw2-vpick-sr-only">操作</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {visiblePreviewRows.length > 0 ? (
                      visiblePreviewRows.map((cells, rIdx) => (
                        <tr
                          key={rIdx}
                          data-row-active={activePreviewRow === rIdx ? 'true' : undefined}
                          onMouseEnter={() => setActivePreviewRow(rIdx)}
                          onFocusCapture={() => setActivePreviewRow(rIdx)}
                        >
                          <td className="fw2-vpick-row-idx">{sampleOffset + rIdx + 1}</td>
                          {fields.map((_, cIdx) => (
                            <td key={cIdx} title={cells[cIdx] ?? ''}>
                              <span className="fw2-vpick-cell-text">{cells[cIdx] ?? ''}</span>
                            </td>
                          ))}
                          <td className="fw2-vpick-add-col" />
                          <td className="fw2-vpick-op-col">
                            <button
                              type="button"
                              className="fw2-vpick-row-op"
                              aria-label={`查看第 ${sampleOffset + rIdx + 1} 行详情`}
                              title="查看行详情"
                              onClick={() => setRowDetail(sampleOffset+rIdx)}
                            >
                              <VpickIconRows />
                            </button>
                          </td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td className="fw2-vpick-row-idx">—</td>
                        <td colSpan={fields.length + 2}>
                          {shown.count>0?'当前小样已全部移除，可点击「撤回移除」恢复。':`已配置 ${fields.length} 个字段；在网页点选后点击「采集所选字段数据」查看样本行`}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}
      </section>

      {showNextLevel && (
        <div className="fw2-vpick-modal-mask">
          <div className="fw2-vpick-inline-modal" role="dialog" aria-label="进入下一级页面">
            <strong>请选择下一级网页链接</strong>
            <p className="fw2-vpick-modal-tip">
              从当前字段中选择一个链接字段生成二级详情页子流程；也可以回到网页直接点选「进入下一级页面」链接。
            </p>
            <div className="fw2-vpick-nextlevel-list">
              {fields.filter(isDetailLink).map((f, i) => (
                <button
                  key={`${f.id}_${i}`}
                  type="button"
                  onClick={() => handleNextLevelPick(f.name)}
                >
                  选择「{f.name || `字段${i + 1}`}」
                </button>
              ))}
            </div>
            <div className="fw2-vpick-modal-foot">
              <button
                type="button"
                className="fw2-quiet"
                onClick={() => {
                  setShowNextLevel(false)
                  void armPicker('authorarm')
                  tell('请在网页上点选需要进入的下一级链接（可先在字段类型中选择「链接地址」）')
                }}
              >
                从网页点选
              </button>
              <button type="button" className="fw2-quiet" onClick={() => setShowNextLevel(false)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {showFixedField && (
        <div className="fw2-vpick-modal-mask">
          <div className="fw2-vpick-inline-modal" role="dialog" aria-label="添加固定字段">
            <strong>添加固定字段</strong>
            <label className="fw2-vpick-field-label">
              <span>字段名</span>
              <input
                type="text"
                aria-label="固定字段名"
                value={fixedFieldName}
                onChange={e => setFixedFieldName(e.target.value)}
              />
            </label>
            <label className="fw2-vpick-field-label">
              <span>固定值</span>
              <input
                type="text"
                aria-label="固定字段值"
                value={fixedFieldValue}
                onChange={e => setFixedFieldValue(e.target.value)}
              />
            </label>
            <div className="fw2-vpick-modal-foot">
              <button
                type="button"
                className="fw2-primary"
                onClick={() => {
                  if (!fixedFieldName.trim()) {
                    tell('请填写固定字段的名称', true)
                    return
                  }
                  if (!addMetaField('fixed', fixedFieldName, fixedFieldValue)) return
                  setFixedFieldName('')
                  setFixedFieldValue('')
                }}
              >
                确定
              </button>
              <button type="button" className="fw2-quiet" onClick={() => setShowFixedField(false)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {formatFieldIdx !== null && formatField && (
        <div className="fw2-vpick-modal-mask">
          <div className="fw2-vpick-inline-modal" role="dialog" aria-label="数据格式化">
            <strong>数据格式化 · {formatField.name}</strong>
            <div className="fw2-vpick-trigger-row">
              <span>已应用 {formatField.cleaners.length} 个格式化规则</span>
              <button
                type="button"
                className="fw2-quiet"
                onClick={() => clearFieldCleaners(formatFieldIdx ?? -1)}
              >
                清空全部
              </button>
            </div>
            <CleanerOrder field={formatField} scope={summary} sample={workingSample} label={v=>CLEANER_OPTIONS.find(o=>o.value===v)?.label??v} apply={cleaners=>updateFieldPatch(formatFieldIdx,{cleaners})}/>
            <label className="fw2-vpick-field-label">
              <span>格式化方式</span>
              <select
                aria-label="格式化方式"
                value={cleanerType}
                onChange={e => setCleanerType(e.target.value as CleanerType)}
              >
                {CLEANER_OPTIONS.map(o => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            {cleanerType !== 'Trim' && cleanerType !== 'HtmlDecode' && (
              <label className="fw2-vpick-field-label">
                <span>
                  {cleanerType === 'Replace'
                    ? '查找文本'
                    : cleanerType === 'RegReplace' || cleanerType === 'RegMatch'
                      ? '正则表达式'
                      : cleanerType === 'AddPrefix'
                        ? '前缀'
                        : cleanerType === 'AddSuffix'
                          ? '后缀'
                          : '时间格式'}
                </span>
                <input
                  type="text"
                  aria-label="格式化参数"
                  placeholder={
                    cleanerType === 'Replace'
                      ? '要查找的文本，例如：-'
                      : cleanerType === 'RegReplace' || cleanerType === 'RegMatch'
                        ? '例如：\\s+ 或 ([0-9]+\\.[0-9]+)'
                        : cleanerType === 'FormatDateTime' || cleanerType === 'FormatTimestamp' || cleanerType === 'FormatTimeZone'
                          ? '例如：YYYY-MM-DD HH:mm:ss'
                          : '例如：¥ 或 元'
                  }
                  value={cleanerArg}
                  onChange={e => setCleanerArg(e.target.value)}
                />
              </label>
            )}
            {(cleanerType === 'Replace' || cleanerType === 'RegReplace') && (
              <label className="fw2-vpick-field-label">
                <span>替换为</span>
                <input
                  type="text"
                  aria-label="格式化替换为"
                  placeholder="留空表示删除匹配内容"
                  value={cleanerReplacement}
                  onChange={e => setCleanerReplacement(e.target.value)}
                />
              </label>
            )}
            <div className="fw2-vpick-modal-foot">
              <button
                type="button"
                className="fw2-primary"
                onClick={() => applyCleanerToField(formatFieldIdx ?? -1)}
              >
                应用格式化
              </button>
              <button type="button" className="fw2-quiet" onClick={closeFormatEditor}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {fieldSettingsIdx !== null && settingsField && (
        <div className="fw2-vpick-modal-mask">
          <div className="fw2-vpick-inline-modal" role="dialog" aria-label="字段设置">
            <strong>字段设置 · 第 {fieldSettingsIdx + 1} 列</strong>
            <label className="fw2-vpick-field-label">
              <span>字段名</span>
              {fieldLinks?<OrdinaryLinkedFieldName key={settingsField.id} value={settingsField.name} label="字段名设置" commit={n=>handleRenameField(fieldSettingsIdx,n)}/>:(<input
                type="text"
                aria-label="字段名设置"
                value={settingsField.name}
                onChange={e => updateFieldPatch(fieldSettingsIdx ?? -1, { name: e.target.value })}
              />)}
            </label>
            <label className="fw2-vpick-field-label">
              <span>提取类型</span>
              <select
                aria-label="字段提取类型"
                value={settingsField.extractType}
                onChange={e =>
                  updateFieldPatch(fieldSettingsIdx ?? -1, {
                    extractType: e.target.value as ExtractField['extractType'],
                  })
                }
              >
                {FIELD_TYPE_OPTIONS.map(o => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            {settingsField.extractType==='ExtractText'&&settingsField.useRelative&&ordinarySaveEligible&&<label className="fw2-vpick-field-label"><span>本机列表字段缺失时</span><select aria-label="本机列表字段缺失时" value={settingsField.allowDefault?settingsField.defaultValue:'required'} onChange={e=>{const v=e.target.value,patch={allowDefault:v==='required'?undefined:true,defaultValue:v==='required'?undefined:v};try{projectOrdinary(applyFieldEditsToDoc(workingDoc,fields.map((f,i)=>i===fieldSettingsIdx?{...f,...patch}:f)),task.urls);updateFieldPatch(fieldSettingsIdx,patch)}catch(err){tell(err instanceof Error?err.message:'不能应用这个缺项设置。',true)}}}><option value="required">停止并报告</option>{['未提供','—'].map(v=><option key={v} value={v} disabled={!fields.some((f,i)=>i!==fieldSettingsIdx&&!f.allowDefault)||workingDoc.settings.dedupFields.includes(settingsField.name)}>填入「{v}」</option>)}</select></label>}
            {settingsField.extractType === 'GenerateFixedValue' && (
              <label className="fw2-vpick-field-label">
                <span>固定值</span>
                <input
                  type="text"
                  aria-label="字段固定值"
                  value={settingsField.fixedValue ?? ''}
                  onChange={e => updateFieldPatch(fieldSettingsIdx ?? -1, { fixedValue: e.target.value })}
                />
              </label>
            )}
            {settingsField.extractType === 'ExtractValue' && (
              <label className="fw2-vpick-field-label">
                <span>属性名</span>
                <input
                  type="text"
                  aria-label="字段属性名"
                  placeholder="例如：data-id / href / title"
                  value={settingsField.attributeName ?? ''}
                  onChange={e => updateFieldPatch(fieldSettingsIdx ?? -1, { attributeName: e.target.value })}
                />
              </label>
            )}
            {settingsField.multiple && (
              <>
                <div className="fw2-vpick-check-inline">
                  <label>
                    <input
                      type="checkbox"
                      aria-label="合并多个匹配元素"
                      checked={true}
                      onChange={e =>
                        updateFieldPatch(fieldSettingsIdx ?? -1, {
                          multiple: e.target.checked,
                          joinWith: settingsField.joinWith ?? ', ',
                        })
                      }
                    />
                    <span>合并当前行内的多个匹配元素为一个字段</span>
                  </label>
                </div>
                <label className="fw2-vpick-field-label">
                  <span>合并分隔符</span>
                  <input
                    type="text"
                    aria-label="多元素合并分隔符"
                    placeholder="默认：, "
                    value={settingsField.joinWith ?? ', '}
                    onChange={e =>
                      updateFieldPatch(fieldSettingsIdx ?? -1, { joinWith: e.target.value.slice(0, 8) })
                    }
                  />
                </label>
              </>
            )}
            {fieldUsesSelector(settingsField.extractType) && (
              <>
                <div className="fw2-vpick-check-inline">
                  <label>
                    <input
                      type="checkbox"
                      aria-label="使用相对选择器"
                      checked={settingsField.useRelative}
                      onChange={e =>
                        updateFieldPatch(fieldSettingsIdx ?? -1, { useRelative: e.target.checked })
                      }
                    />
                    <span>使用相对选择器（相对当前循环项）</span>
                  </label>
                </div>
                <label className="fw2-vpick-field-label">
                  <span>定位方式</span>
                  <select
                    aria-label="字段定位方式"
                    value={settingsField.selectorKind}
                    onChange={e =>
                      updateFieldPatch(fieldSettingsIdx ?? -1, {
                        selectorKind: e.target.value as SelectorKind,
                      })
                    }
                  >
                    <option value="css">CSS 选择器</option>
                    <option value="xpath">XPath</option>
                  </select>
                </label>
                {settingsField.useRelative ? (
                  <label className="fw2-vpick-field-label">
                    <span>相对选择器</span>
                    <input
                      type="text"
                      aria-label="字段相对选择器"
                      placeholder="例如：.title 或 ./span[@class='price']"
                      value={settingsField.relativeSelector}
                      onChange={e =>
                        updateFieldPatch(fieldSettingsIdx ?? -1, { relativeSelector: e.target.value })
                      }
                    />
                  </label>
                ) : (
                  <label className="fw2-vpick-field-label">
                    <span>绝对选择器</span>
                    <input
                      type="text"
                      aria-label="字段绝对选择器"
                      placeholder="例如：article h3 a 或 //article//a"
                      value={settingsField.absSelector}
                      onChange={e =>
                        updateFieldPatch(fieldSettingsIdx ?? -1, { absSelector: e.target.value })
                      }
                    />
                  </label>
                )}
                {settingsField.useRelative && (
                  <label className="fw2-vpick-field-label">
                    <span>备用绝对选择器</span>
                    <input
                      type="text"
                      aria-label="字段绝对选择器"
                      value={settingsField.absSelector}
                      onChange={e =>
                        updateFieldPatch(fieldSettingsIdx ?? -1, { absSelector: e.target.value })
                      }
                    />
                  </label>
                )}
              </>
            )}
            {fieldUsesSelector(settingsField.extractType)&&<FieldMatchReview sample={workingSample} field={settingsField} scope={summary} apply={patch=>updateFieldPatch(fieldSettingsIdx,patch)}/>}
            <div className="fw2-vpick-modal-foot">
              <button
                type="button"
                className="fw2-quiet"
                onClick={() => {
                  handleDeleteField(fieldSettingsIdx ?? -1)
                }}
              >
                删除字段
              </button>
              <button
                type="button"
                className="fw2-primary"
                onClick={() => setFieldSettingsIdx(null)}
              >
                完成
              </button>
            </div>
          </div>
        </div>
      )}

      {rowDetail !== null && shownRows[rowDetail] && (
        <aside className="fw2-vpick-row-drawer" role="dialog" aria-label="数据行详情">
          <div className="fw2-vpick-row-drawer-head">
            <strong>
              数据行详情 · 第 {rowDetail + 1} / {shownRows.length} 行
            </strong>
            <div className="fw2-vpick-row-drawer-actions">
              <button
                type="button"
                className="fw2-quiet"
                disabled={rowDetail <= 0}
                onClick={() => setRowDetail(r => Math.max(0, (r ?? 0) - 1))}
              >
                上一条
              </button>
              <button
                type="button"
                className="fw2-quiet"
                disabled={rowDetail >= shownRows.length - 1}
                onClick={() => setRowDetail(r => Math.min(shownRows.length - 1, (r ?? 0) + 1))}
              >
                下一条
              </button>
              <button
                type="button"
                className="fw2-vpick-row-op"
                aria-label="关闭行详情"
                title="关闭"
                onClick={() => setRowDetail(null)}
              >
                <VpickIconClose />
              </button>
            </div>
          </div>
          <div className="fw2-sample-row-tools"><button type="button" className="fw2-quiet" onClick={async()=>{const generation=++rowCopyEpoch.current,value=sampleRowText(fields.map(f=>f.name),shownRows[rowDetail]!);try{await navigator.clipboard.writeText(value);if(generation!==rowCopyEpoch.current)return;setCopyFallback('');setRowAction('已复制当前行的字段名和值。')}catch{if(generation!==rowCopyEpoch.current)return;setCopyFallback(value);setRowAction('请在下方手动复制当前行。')}}}>复制行内容</button>
            <button type="button" className="fw2-quiet" onClick={()=>{shown.remove(rowDetail);setRowDetail(null)}}>仅从当前预览移除</button>
            {rowAction&&<output aria-live="polite">{rowAction}</output>}{copyFallback&&<textarea aria-label="手动复制的行内容" readOnly value={copyFallback} onFocus={e=>e.currentTarget.select()}/>}</div>
          <div className="fw2-vpick-row-drawer-list">
            {fields.map((f, i) => (
              <div key={`${f.id}_${i}`} className="fw2-vpick-row-field">
                <dt>{f.name || `字段${i + 1}`}</dt>
                <dd>{(shownRows[rowDetail!] ?? [])[i] || '—'}</dd>
              </div>
            ))}
          </div>
        </aside>
      )}
    </div>
  )
}
