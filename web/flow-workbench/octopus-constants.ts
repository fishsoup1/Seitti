/**
 * Octopus 10.2.1.283 Clean-Room Hard Constants, Enums & Validation Rules.
 * Sourced from feature_inventory.json & 全功能逆向拆解 / 全流程逻辑 specs.
 * 100% pure TypeScript; zero external network requests or proprietary binaries.
 */

export const HARD_CONSTANTS = {
  // Chrome & browser runtime (safe operational bounds; zero stealth evasion flags)
  CHROME_DEFAULT_BUILD: '147.0.7727.50',
  CHROME_DISK_CACHE_BYTES: 524_288_000,
  CHROME_WINDOW_SIZE: '1920,1200',
  CHROME_INSTALL_MAX_ATTEMPTS: 3,
  TASK_RUNNER_CMD_DEFAULT_TIMEOUT_MS: 12_000,
  TASK_RUNNER_CMD_MAX_TIMEOUT_MS: 30_000,
  WS_RECONNECT_MS: 3_000,
  NAVIGATE_TIMEOUT_DEFAULT_SEC: 120,

  // Human-like pacing telemetry constants
  HUMAN_CURSOR_DEFAULT_MS: 320,
  HUMAN_CURSOR_FLASH_MS: 140,
  HUMAN_SCROLL: {
    minSteps: 8,
    maxSteps: 48,
    minDelayMs: 14,
    maxDelayMs: 38,
    stepPx: 110,
  },

  // Smart recognition admission & analysis bounds
  RECOGNITION: {
    IFRAME_MIN_AREA_RATIO: 0.4,
    IFRAME_MIN_WIDTH_RATIO: 0.5,
    IFRAME_MIN_HEIGHT_RATIO: 0.45,
    SCROLL_ANALYSIS_MAX_ROUNDS: 13,
    SCROLL_ANALYSIS_STEP_PX: 200,
    SCROLL_ANALYSIS_INTERVAL_MS: 100,
    SIMILARITY_THRESHOLD: 0.52,
    MAX_NODE_IN_GENERALIZED: 10,
    FULL_COL_RATE_MIN: 0.27,
    MAX_CANDIDATES: 5,
    ARTICLE_THRESHOLD: 0.34,
    NEAR_PAGE_SECTION_MAX_PX: 300,
  },

  // AccessGuard diagnostic thresholds & recovery bounds
  ACCESS_GUARD: {
    SWITCH_THRESHOLD: 41,
    NORMAL_THRESHOLD: 29,
    MAX_UA_SWITCHES_PER_HOST: 3,
    MAX_PROXY_SWITCHES_PER_HOST: 3,
    RECOVERY_TIMEOUT_MS: 12_000,
    DOM_PRECHECK_TIMEOUT_MS: 5_000,
    FAIL_LOAD_TIMEOUT_MS: 8_000,
    COOLDOWN_TIMEOUT_MS: 30_000,
    DISMISSED_PROXY_HOSTS_LS_KEY: 'edit-page-proxy-recommendation-dismissed-hosts',
  },

  // AI Pagination Trial constants
  AI_PAGINATION: {
    SNAPSHOT_MAX_CHARS: 90_000,
    TEXT_TRUNCATE: 200,
    DUPLICATE_PROBE_COUNT: 3,
    JSON_PARSE_RETRIES: 2,
    STABILITY_POLL_MS: 200,
    STABILITY_REQUIRED: 2,
    DEFAULT_MODEL: 'gpt-4o-mini',
  },

  // OPA / Chat4Data runtime constants
  OPA: {
    CHUNK_MAX_ROWS: 100,
    UPLOAD_CONCURRENCY: 6,
    RETRY_MIN_MS: 1_000,
    RETRY_MAX_MS: 30_000,
    ZIP_INNER_FILE: 'test.xml',
    DEFLATE_LEVEL: 9,
    PRE_INTERACT_MIN_MS: 100,
    PRE_INTERACT_MAX_MS: 150,
    LAZY_LOAD_POLL_MS: 100,
    LAZY_LOAD_MAX_MS: 2_000,
    COLLECTED_MARKER_KEY: 'opa:collected',
    INJECTION_KEY: 'opa-injection-v1',
    INJECTION_VERSION: 2,
    INDEXED_DB_NAME: 'opa-agent-task-state',
    INDEXED_DB_VERSION: 1,
    BINDING_STORAGE_KEY: 'opa:task-bindings:v1',
  },

  // Export & batch URL limits
  EXPORT: {
    CSV_MAX_ROWS: 1_000_000,
    EXCEL_MAX_ROWS: 1_048_576,
    EXCEL_AUTO_WARN_ROWS: 100_000,
    EXCEL_CELL_MAX_CHARS: 32_767,
    CHUNK_ROWS_MAX: 20_000,
    CHUNK_BYTES_MAX: 100 * 1024 * 1024,
    FETCH_PAGE_SIZE: 500,
  },

  URL_GENERATION_MAX: 1_000_000,
  CLOUD_DATA_RETENTION_MONTHS: 3,
  CLOUD_LOG_RETENTION_HOURS: 48,

  // Regex library hard constraints
  REGEX_LIBRARY_MAX: 20,
  REGEX_NAME_MAX_CHARS: 10,
  REGEX_PREVIEW_FIRST_N: 5,

  // Concurrency advice (RAM GB -> recommended tasks)
  CONCURRENCY_ADVICE: {
    RAM_8GB_RECOMMENDED: 6,
    RAM_16GB_RECOMMENDED: 12,
  },

  // DOM protection markers (task-editor overlay)
  DOM_PROTECTION: {
    ATTRIBUTE: 'data-ext-task-flow-ui',
    ATTRIBUTE_VALUE: 'true',
    PROTECTED_ID_PREFIXES: [
      'ext-task-flow-',
      'smart-hint-wrapper-',
      'flow-panel-wrapper-',
      'toolbar-wrapper-',
      'smart-hint-popover-',
    ] as const,
  },

  RESERVED_FIELD_NAME: 'Root',
  ELECTRON_STORE_CONFIG_KEY: 'octopus8',
} as const

export const DetailType = {
  Article: 0,
  Form: 1,
  List: 3,
} as const
export type DetailTypeValue = (typeof DetailType)[keyof typeof DetailType]

export const PagingType = {
  NextPage: 0,
  LoadMore: 1,
  LocalScroll: 2,
} as const
export type PagingTypeValue = (typeof PagingType)[keyof typeof PagingType]

export const ScrollType = {
  ScrollToBottom: 0,
  ScrollOneScreen: 1,
} as const
export type ScrollTypeValue = (typeof ScrollType)[keyof typeof ScrollType]

export const StartMode = {
  Unknown: 0,
  TaskTemplates: 1,
  TaskList: 2,
  TaskEdit: 3,
  Timing: 4,
} as const
export type StartModeValue = (typeof StartMode)[keyof typeof StartMode]

export const RunnerStatus = {
  Idle: 0,
  Start: 1,
  Pause: 2,
  Stop: 3,
  Complete: 4,
  Queue: 5,
} as const
export type RunnerStatusValue = (typeof RunnerStatus)[keyof typeof RunnerStatus]

export const OperationType = {
  Execute: 1,
  Export: 2,
  Copy: 3,
  Download: 4,
  Tips: 99,
  Config: 100,
} as const
export type OperationTypeValue = (typeof OperationType)[keyof typeof OperationType]

export const OperatingSymbol = {
  StringEqual: 1,
  StringNotEqual: 2,
  StringContains: 3,
  StringNotContains: 4,
  IntGreaterThan: 5,
  IntLessThan: 6,
  IntGreaterThanOrEqual: 7,
  IntLessThanOrEqual: 8,
  StringNotEmpty: 9,
  StringEmpty: 10,
  DateGreaterThan: 11,
  DateLessThan: 12,
  DateGreaterThanOrEqual: 13,
  DateLessThanOrEqual: 14,
} as const
export type OperatingSymbolValue = (typeof OperatingSymbol)[keyof typeof OperatingSymbol]

export const ExtractTriggerStatus = {
  UploadExtractedData: 0,
  NotSave: 1,
  BreakLoop: 2,
  EndWorkflow: 3,
  Other: 100,
} as const
export type ExtractTriggerStatusValue =
  (typeof ExtractTriggerStatus)[keyof typeof ExtractTriggerStatus]

export const DateTimeType = {
  CurrentTime: 1,
  ZeroPoint: 2,
  Custom: 3,
} as const
export type DateTimeTypeValue = (typeof DateTimeType)[keyof typeof DateTimeType]

export const DownloadRenameType = {
  SourceFileName: 0,
  SourceFileMD5: 1,
  AcquisitionTime: 2,
  FieldValue: 3,
} as const
export type DownloadRenameTypeValue =
  (typeof DownloadRenameType)[keyof typeof DownloadRenameType]

export const DownloadRepeatPolicy = {
  AutoRename: 0,
  Cover: 1,
  SkipNonDownload: 2,
} as const
export type DownloadRepeatPolicyValue =
  (typeof DownloadRepeatPolicy)[keyof typeof DownloadRepeatPolicy]

export const DownloadUrlSplitType = {
  LineBreak: 0,
  Comma: 1,
  Blank: 2,
} as const
export type DownloadUrlSplitTypeValue =
  (typeof DownloadUrlSplitType)[keyof typeof DownloadUrlSplitType]

export const DOWNLOAD_ERROR_TYPES = [
  'URLSplitError',
  'URLInvalid',
  'SaveError',
  'FileDownloadError',
  'FileCoverError',
  'FilenameRepetSkip',
  'FilenameRenameError',
  'DownloadFolderCreateError',
] as const
export type DownloadErrorType = (typeof DOWNLOAD_ERROR_TYPES)[number]

export const LocalCaptchaType = {
  TextInput: 0,
  Chars: 1,
  Drags: 2,
  reCAPTCHA_V2: 3,
  HCaptcha: 4,
  reCAPTCHA_V3: 63,
  Silder: 64,
  Click: 65,
  SilderWithoutImage: 128,
  Cloudflare: 999,
} as const

export const CaptchaAvailableStatus = {
  None: 0,
  Success: 1,
  AccountExpired: 2,
  NoBalance: 3,
  ReachTodayLimit: 4,
  ServerError: 9,
} as const

export const CorrelativeStartMode = {
  TaskStartsCollection: 'TaskStartsCollection',
  TaskCompletesCollection: 'TaskCompletesCollection',
  CompletedOrCollectionStopped: 'CompletedOrCollectionStopped',
  ManualStart: 'ManualStart',
} as const
export type CorrelativeStartModeValue =
  (typeof CorrelativeStartMode)[keyof typeof CorrelativeStartMode]

/**
 * Enforces URL batch generation hard cap (1,000,000 URLs).
 */
export function enforceUrlBatchCap(urls: readonly string[]): {
  urls: string[]
  truncated: boolean
  droppedCount: number
  warning?: string
} {
  if (urls.length <= HARD_CONSTANTS.URL_GENERATION_MAX) {
    return { urls: [...urls], truncated: false, droppedCount: 0 }
  }
  const kept = urls.slice(0, HARD_CONSTANTS.URL_GENERATION_MAX)
  const droppedCount = urls.length - kept.length
  return {
    urls: kept,
    truncated: true,
    droppedCount,
    warning: `批量生成网址超过上限（1,000,000 条），已仅保留前 1,000,000 条，忽略 ${droppedCount} 条。`,
  }
}

/**
 * Enforces CannotSaveWhileRunning hard rule.
 */
export function assertCanSaveTask(isTaskRunning: boolean): { ok: boolean; error?: string } {
  if (isTaskRunning) {
    return { ok: false, error: '任务正在运行中，无法保存设置（CannotSaveWhileRunning）。' }
  }
  return { ok: true }
}

/**
 * Recommends max local concurrency based on host RAM (8G->6, 16G->12).
 */
export function recommendLocalConcurrency(ramGb: number, requestedTasks: number): {
  recommendedMax: number
  shouldQueue: boolean
  queuedCount: number
  hint: string
} {
  const recommendedMax =
    ramGb >= 16
      ? HARD_CONSTANTS.CONCURRENCY_ADVICE.RAM_16GB_RECOMMENDED
      : HARD_CONSTANTS.CONCURRENCY_ADVICE.RAM_8GB_RECOMMENDED
  const queuedCount = Math.max(0, requestedTasks - recommendedMax)
  return {
    recommendedMax,
    shouldQueue: queuedCount > 0,
    queuedCount,
    hint:
      queuedCount > 0
        ? `参考建议：8G 内存建议 ≤6 个、16G 内存建议 ≤12 个；当前请求 ${requestedTasks} 个，超出部分（${queuedCount} 个）将进入排队状态。`
        : `当前并发 ${requestedTasks} 个在推荐范围（≤${recommendedMax}）内，可直接启动。`,
  }
}

/**
 * Checks whether an element matches protected task-editor overlay rules (dom-protection.js semantics).
 */
export function isProtectedOverlayNode(id: string | null | undefined, attrValue: string | null | undefined): boolean {
  if (attrValue === HARD_CONSTANTS.DOM_PROTECTION.ATTRIBUTE_VALUE) return true
  if (!id) return false
  return HARD_CONSTANTS.DOM_PROTECTION.PROTECTED_ID_PREFIXES.some(prefix => id.startsWith(prefix))
}
