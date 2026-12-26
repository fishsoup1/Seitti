export type LegacyPlan = {
  version: string
  name: string
  startUrl: string
  nodes: readonly (
    | { type: 'navigate'; id: string; url: string }
    | {
        type: 'extract'
        id: string
        itemSelector: string
        selectorType: 'css'
        fields: {
          name: string
          selector: string
          selectorType: 'css'
          extract: 'text' | 'html' | 'attribute'
          attribute?: string
          multiple?: boolean
          joinWith?: string
        }[]
      }
    | {
        type: 'paginate'
        id: string
        selector: string
        selectorType: 'css'
        maxPages: number
        startPage: number
      }
  )[]
}

export type SelectorKind = 'xpath' | 'css'
export type EnginePolicy = 'auto' | 'scrapy' | 'playwright'
export type LoopType =
  | 'FixedItem'
  | 'FixedItemList'
  | 'VariableItemList'
  | 'URLList'
  | 'TextList'
  | 'ScrollWeb'

export type PaginationMode = 'smart' | 'fixed'

export type ExtractType =
  | 'ExtractText'
  | 'ExtractHref'
  | 'ExtractSrc'
  | 'ExtractValue'
  | 'ExtractTextAreaValue'
  | 'ExtractHtml'
  | 'ExtractOuterHtml'
  | 'ExtractMultiLineMerge'
  | 'ExtractMediaLinks'
  | 'ExtractDownloadFile'
  | 'ExtractImageLink'
  | 'ExtractVideoLink'
  | 'ExtractAudioLink'
  | 'ExtractDocumentLink'
  | 'ExtractReviewCount'
  | 'ExtractCustomizeField'
  | 'ExtractPageURL'
  | 'ExtractPageTitle'
  | 'ExtractPageDescription'
  | 'ExtractPageKeywords'
  | 'ExtractPageSource'
  | 'ExtractCleanMarkdown'
  | 'ExtractFitMarkdown'
  | 'GenerateFixedValue'
  | 'GenerateCurrentDateTime'

export type CleanerType =
  | 'Trim'
  | 'Replace'
  | 'RegReplace'
  | 'RegMatch'
  | 'AddPrefix'
  | 'AddSuffix'
  | 'FormatDateTime'
  | 'FormatTimestamp'
  | 'FormatTimeZone'
  | 'HtmlDecode'

export type CleanerOp = {
  type: CleanerType
  find?: string
  replace?: string
  pattern?: string
  ignoreCase?: boolean
  matchAll?: boolean
  joinWith?: string
  prefix?: string
  suffix?: string
  format?: string
  unit?: 's' | 'ms' | 'auto'
  offsetMinutes?: number
}

export type OperatingSymbol =
  | 'StringEqual'
  | 'StringNotEqual'
  | 'StringContains'
  | 'StringNotContains'
  | 'StringEmpty'
  | 'StringNotEmpty'
  | 'IntGreaterThan'
  | 'IntLessThan'
  | 'IntGreaterThanOrEqual'
  | 'IntLessThanOrEqual'
  | 'DateGreaterThan'
  | 'DateLessThan'
  | 'DateGreaterThanOrEqual'
  | 'DateLessThanOrEqual'

export type TriggerAction = 'UploadExtractedData' | 'NotSave' | 'BreakLoop' | 'EndWorkflow'

export type TriggerCondition = {
  field: string
  op: OperatingSymbol
  value: string
  dateTimeType?: 'CurrentTime' | 'ZeroPoint' | 'Custom'
  cleaners?: CleanerOp[]
}

export type TriggerGroup = {
  conditions: TriggerCondition[]
}

export type TriggerRule = {
  id: string
  name: string
  enabled: boolean
  priority: number
  action: TriggerAction
  loopLevel: number
  groups: TriggerGroup[]
}

export type SemanticStrategy = 'role' | 'label' | 'placeholder' | 'testId' | 'text'

export type SemanticLocatorSpec = {
  strategy: SemanticStrategy
  value: string
  name?: string
  hasText?: string
  exact?: boolean
}

export type FingerprintTextPattern =
  | 'currency'
  | 'numeric'
  | 'date'
  | 'url_like'
  | 'short_label'
  | 'title_phrase'
  | 'long_body'
  | 'empty'

export type ElementFingerprint = {
  tag: string
  parentTag?: string
  grandParentTag?: string
  stableClasses: string[]
  parentStableClasses?: string[]
  stableAttrs: Record<string, string>
  siblingTags?: string[]
  childIndex?: number
  depth?: number
  textPattern?: FingerprintTextPattern
  hasHref?: boolean
  hasSrc?: boolean
  parentTextPattern?: FingerprintTextPattern
  parentAttrs?: Record<string, string>
  ancestors?: string[]
}

export type ElementLocator = {
  kind: SelectorKind
  value: string
  inIframe?: boolean
  iframeSelector?: string
  frameChain?: string[]
  semantic?: SemanticLocatorSpec
  fingerprint?: ElementFingerprint
}

export type ExtractField = {
  id: string
  name: string
  extractType: ExtractType
  attributeName?: string
  fixedValue?: string
  selectorKind: SelectorKind
  useRelative: boolean
  relativeSelector: string
  absSelector: string
  useBackup?: boolean
  useBackupRelative?: boolean
  backupRelativeSelector?: string
  backupAbsSelector?: string
  inIframe?: boolean
  iframeSelector?: string
  frameChain?: string[]
  semantic?: SemanticLocatorSpec
  adaptiveHeal?: boolean
  fingerprint?: ElementFingerprint
  bm25Query?: string
  allowSkip?: boolean
  allowDefault?: boolean
  defaultValue?: string
  multiple?: boolean
  joinWith?: string
  cleaners: CleanerOp[]
}

export type RetryConfig = {
  maxRetry: number
  intervalSec: number
  conditionText?: string
  retryConditions?: string[]
  retryOnEmpty?: boolean
}

export type ActionStepCommon = {
  waitBeforeSec?: number
  retry?: RetryConfig
}

export type JsonApiConfig = {
  publicFields?: {name:string;path:string}[]
  enabled: boolean
  itemsPath: string
  pageParam?: string
  startPage?: number
  maxPages?: number
  headers?: Record<string, string>
}

export type NavigateNode = ActionStepCommon & {
  id: string
  type: 'navigate'
  name: string
  url: string
  jsonApi?: JsonApiConfig
  useLoopUrl?: boolean
  loopUrlField?: string
  openInNewTab?: boolean
  timeoutSec?: number
  ordinaryPublisherRetry?: true
  /** Ordinary manual fixed static HTML only: wait 1–600 whole seconds after this page is parsed and before its rows commit; omitted when off. */
  ordinaryWaitAfterSec?: number
  ordinaryUrlVariable?: import('./ordinary-url-variable').OrdinaryUrlVariable
  clearCache?: boolean
  blockPopup?: boolean
  children: ActionNode[]
}

export type LoopNode = ActionStepCommon & {
  id: string
  type: 'loop'
  name: string
  loopType: LoopType
  locator?: ElementLocator
  items?: string[]
  maxIterations?: number
  paginationMode?: PaginationMode
  dedupOnScroll?: boolean
  scrollMode?: 'bottom' | 'screen'
  scrollCount?: number
  intervalMs?: number
  stopWhenUnchanged?: boolean
  /** Ordinary static-page mode only; keep the complete matching page then stop. */
  ordinaryDeclaredTarget?: string
  ordinaryApprovedPagerPaths?: string[]
  ordinaryPageExit?: {fieldId:string;op:'eq'|'contains'|'empty';value:string}
  children: ActionNode[]
}

export type ExtractDataNode = ActionStepCommon & {
  id: string
  type: 'extract_data'
  name: string
  useLoopItem: boolean
  mergeWithParentRow?: boolean
  fields: ExtractField[]
  triggers: TriggerRule[]
}

export type ClickNode = ActionStepCommon & {
  id: string
  type: 'click'
  name: string
  useLoopItem?: boolean
  locator?: ElementLocator
  ajaxLoad?: boolean
  ajaxTimeoutSec?: number
  openInNewTab?: boolean
}

export type EnterTextNode = ActionStepCommon & {
  id: string
  type: 'enter_text'
  name: string
  locator?: ElementLocator
  text: string
  useLoopText?: boolean
  pressEnter?: boolean
}

export type MouseOverNode = ActionStepCommon & {
  id: string
  type: 'mouse_over'
  name: string
  locator?: ElementLocator
}

export type SwitchComboNode = ActionStepCommon & {
  id: string
  type: 'switch_combo'
  name: string
  locator?: ElementLocator
  optionValue: string
}

export type ConditionBranch = {
  id: string
  name: string
  mode: 'always' | 'has_element' | 'not_has_element' | 'contains_text' | 'not_contains_text'
  locator?: ElementLocator
  text?: string
  children: ActionNode[]
}

export type ConditionNode = ActionStepCommon & {
  id: string
  type: 'condition'
  name: string
  branches: ConditionBranch[]
}

export type SimpleNode = ActionStepCommon & {
  id: string
  type: 'back_page' | 'break_loop' | 'complete' | 'manual_pause'
  name: string
  note?: string
  captchaKind?: 'image' | 'slider' | 'click' | 'turnstile' | 'recaptcha' | 'hcaptcha'
}

export type DismissOverlayNode = ActionStepCommon & {
  id: string
  type: 'dismiss_overlay'
  name: string
  locator?: ElementLocator
  closeSelectors?: string[]
}

export type NetworkTapNode = ActionStepCommon & {
  id: string
  type: 'network_tap'
  name: string
  tapName: string
  urlPattern: string
  method?: 'GET' | 'POST' | 'ANY'
}

export type ApiTapFieldMapping = {
  id: string
  name: string
  jsonPath: string
  cleaners: CleanerOp[]
}

export type ExtractApiTapNode = ActionStepCommon & {
  id: string
  type: 'extract_api_tap'
  name: string
  tapName: string
  consumeMode?: 'latest' | 'all' | 'drain'
  itemsPath: string
  fields: ApiTapFieldMapping[]
}

export type ActionNode =
  | NavigateNode
  | LoopNode
  | ExtractDataNode
  | ClickNode
  | EnterTextNode
  | MouseOverNode
  | SwitchComboNode
  | ConditionNode
  | SimpleNode
  | DismissOverlayNode
  | NetworkTapNode
  | ExtractApiTapNode

export type WorkflowSettingsV2 = {
  timeoutSec: number
  disableImages: boolean
  dedupFields: string[]
}

export type WorkflowDocV2 = {
  /** Stable field IDs for local sample display/export only. */
  localPreviewDedup?: {fieldIds:string[]}
  /** Explicit formal viewport reads on an owner-granted, script-disabled static DOM. */
  ordinaryViewport?: import('./ordinary-viewport').ViewportPlan
  /** Editor-only local review. Never forwarded as engine controls. */
  localScrollReviewPlans?: Record<string,import('./ordinary-scroll').ScrollPlan>
  version: '2.0'
  name: string
  enginePolicy: EnginePolicy
  settings: WorkflowSettingsV2
  root: NavigateNode
}

export type FlowSample = {
  url: string
  html: string
  ordinaryPageText?: {revision:string;selectors:string[]}
  ordinaryRowText?: {revision:string;selectors:string[]}
  ordinaryLinkField?: {revision:string;selector:string}
}

export type StoreLike = Pick<Storage, 'getItem' | 'setItem'>

export type FlowHistory = {
  doc: WorkflowDocV2
  past: WorkflowDocV2[]
  store: StoreLike
  key: string
  raw: string | null
}
