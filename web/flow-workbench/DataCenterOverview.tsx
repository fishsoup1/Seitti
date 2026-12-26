import { formatCount } from './pagination-utils'
import { formatRatePercent, type DataCenterOverview as OverviewModel, type SevenDayBucket } from './datacenter-model'

type QueryState = 'idle' | 'loading' | 'ready' | 'error'

type DataCenterOverviewProps = {
  overview: OverviewModel
  state: QueryState
  tableCount: number | null
}

function stateText(state: QueryState, fallback: string): string {
  if (state === 'loading') return '正在读取…'
  if (state === 'error') return '读取失败，暂无法统计'
  if (state === 'idle') return '未连接本机宿主'
  return fallback
}

function stateHint(state: QueryState, readyFallback: string): string {
  if (state === 'loading') return '正在读取…'
  if (state === 'error') return '读取失败'
  if (state === 'idle') return '未连接本机宿主'
  return readyFallback
}

function TrendLines({ days, maxDaily }: { days: SevenDayBucket[]; maxDaily: number }) {
  const width = 364
  const height = 84
  const padX = 6
  const padTop = 9
  const padBottom = 9
  const usableHeight = height - padTop - padBottom
  const stepX = (width - padX * 2) / 6
  const safeMax = maxDaily > 0 ? maxDaily : 0
  const yOf = (value: number): number => {
    if (safeMax <= 0 || value <= 0) return height - padBottom
    return height - padBottom - (Math.min(value, safeMax) / safeMax) * usableHeight
  }
  const pointsOf = (pick: (day: SevenDayBucket) => number): string =>
    days
      .map((day, index) => `${(padX + stepX * index).toFixed(2)},${yOf(pick(day)).toFixed(2)}`)
      .join(' ')
  const newPoints = pointsOf(day => day.newCount)
  const updPoints = pointsOf(day => day.changedCount)
  const label = days
    .map(day => `${day.label} 新增 ${day.newCount} 更新 ${day.changedCount}`)
    .join('；')

  return (
    <div className="fw2-dc-trend">
      <svg
        className="fw2-dc-trend-svg"
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`近 7 天每日新增与更新折线：${label}`}
      >
        <line
          className="fw2-dc-trend-grid"
          x1={padX}
          y1={padTop}
          x2={width - padX}
          y2={padTop}
          vectorEffect="non-scaling-stroke"
        />
        <line
          className="fw2-dc-trend-grid"
          x1={padX}
          y1={padTop + usableHeight / 2}
          x2={width - padX}
          y2={padTop + usableHeight / 2}
          vectorEffect="non-scaling-stroke"
        />
        <line
          className="fw2-dc-trend-axis"
          x1={padX}
          y1={height - padBottom}
          x2={width - padX}
          y2={height - padBottom}
        />
        <polyline
          className="fw2-dc-line fw2-dc-line-new"
          data-dc-series="new"
          points={newPoints}
          fill="none"
          vectorEffect="non-scaling-stroke"
        />
        <polyline
          className="fw2-dc-line fw2-dc-line-upd"
          data-dc-series="updated"
          points={updPoints}
          fill="none"
          vectorEffect="non-scaling-stroke"
        />
        {days.map((day, index) => {
          const x = padX + stepX * index
          return (
            <g key={day.key}>
              <circle
                className="fw2-dc-dot fw2-dc-dot-new"
                cx={x}
                cy={yOf(day.newCount)}
                r={2.6}
                vectorEffect="non-scaling-stroke"
              >
                <title>{`${day.label} 新增 ${day.newCount}`}</title>
              </circle>
              <circle
                className="fw2-dc-dot fw2-dc-dot-upd"
                cx={x}
                cy={yOf(day.changedCount)}
                r={2.6}
                vectorEffect="non-scaling-stroke"
              >
                <title>{`${day.label} 更新 ${day.changedCount}`}</title>
              </circle>
            </g>
          )
        })}
      </svg>
      <div className="fw2-dc-trend-days" aria-hidden="true">
        {days.map(day => (
          <span key={day.key}>{day.label}</span>
        ))}
      </div>
    </div>
  )
}

export function DataCenterOverview({ overview, state, tableCount }: DataCenterOverviewProps) {
  const ready = state === 'ready'
  const totalValue = ready && overview.total.value != null ? formatCount(overview.total.value) : '—'
  const totalNote = ready
    ? overview.total.reason ||
      (tableCount != null ? `全部 ${tableCount} 张数据表` : '全部已入库数据表')
    : stateText(state, '全部已入库数据表')

  const todayText = overview.today.reason
  const batchDup = overview.quality.batchDuplicate
  const dupAvailable = ready && batchDup.available && batchDup.validatedRuns > 0 && batchDup.ratePercent != null
  const dupReason = ready ? batchDup.reason : stateText(state, '—')
  const dupHint = ready
    ? batchDup.available && batchDup.validatedRuns > 0
      ? `仅按已校验 ${batchDup.validatedRuns} 批统计`
      : dupReason
    : stateHint(state, '')
  const dupTitle =
    ready && batchDup.available && batchDup.validatedRuns > 0
      ? `批内重复率 = Σ(rows_received − rows_upserted) / Σ rows_received，覆盖已校验 ${batchDup.validatedRuns} 批；不使用 same_count，也不代表跨批重复`
      : dupReason
  const nullReason = overview.quality.nullRate.reason || '接口未提供全表空值统计'
  const storageReason = overview.storage.reason || '接口未返回存储占用字节数'

  return (
    <section
      id="fw2-dc-overview"
      className="fw2-dc-overview"
      aria-label="全局数据概览指标"
      data-state={state}
      data-overview-collapsed="false"
    >
      <div className="fw2-dc-ov-col fw2-dc-ov-total" data-dc-ov="total">
        <div className="fw2-dc-ov-head">
          <span className="fw2-dc-ov-label">累计记录</span>
          <span className="fw2-dc-ov-badge" data-dc-metric="total-scope" title={totalNote}>
            {totalNote}
          </span>
        </div>
        <div className="fw2-dc-ov-total-group">
          <strong className="fw2-dc-ov-value" data-dc-metric="total-records">
            {totalValue}
          </strong>
          {ready && overview.today.available ? (
            <span className="fw2-dc-ov-today" data-dc-truth="complete" data-dc-metric="today-records">
              <span className="fw2-dc-ov-today-cap">今日</span>
              <span className="fw2-dc-ov-new">+{formatCount(overview.today.newCount ?? 0)} 新增</span>
              <span className="fw2-dc-ov-upd">+{formatCount(overview.today.changedCount ?? 0)} 更新</span>
            </span>
          ) : (
            <span
              className="fw2-dc-ov-today fw2-dc-ov-today-muted"
              data-dc-truth={ready ? 'insufficient' : state === 'loading' ? 'loading' : 'unavailable'}
              title={ready ? todayText : undefined}
              aria-label={`今日 —${ready && todayText ? `，${todayText}` : ''}`}
              data-dc-metric="today-incomplete"
            >
              今日 —
            </span>
          )}
        </div>
      </div>

      <div
        className="fw2-dc-ov-col fw2-dc-ov-trend"
        data-dc-ov="trend"
        data-dc-truth={ready ? (overview.sevenDay.available ? 'complete' : 'insufficient') : state}
      >
        <div className="fw2-dc-ov-head">
          <span className="fw2-dc-ov-label">近 7 天新增 / 更新</span>
          {ready && overview.sevenDay.available ? (
            <span className="fw2-dc-ov-legend">
              <span className="fw2-dc-ov-new" data-dc-metric="7d-new">
                新增 {formatCount(overview.sevenDay.newCount ?? 0)}
              </span>
              <span className="fw2-dc-ov-upd" data-dc-metric="7d-upd">
                更新 {formatCount(overview.sevenDay.changedCount ?? 0)}
              </span>
            </span>
          ) : null}
        </div>
        {ready && overview.sevenDay.available ? (
          <TrendLines days={overview.sevenDay.days} maxDaily={overview.sevenDay.maxDaily} />
        ) : (
          <div className="fw2-dc-ov-trend-empty">
            <strong
              className="fw2-dc-ov-value fw2-dc-ov-value-mid"
              data-dc-metric="7d-unavailable"
              data-dc-truth={ready ? 'insufficient' : state}
              title={ready ? overview.sevenDay.reason : undefined}
            >
              —
            </strong>
            <span
              className="fw2-dc-ov-hint"
              data-dc-metric="7d-unavailable-hint"
              title={ready ? overview.sevenDay.reason : undefined}
            >
              {stateHint(state, '近 7 天窗口或批次未完整覆盖')}
            </span>
          </div>
        )}
      </div>

      <div className="fw2-dc-ov-col fw2-dc-ov-quality" data-dc-ov="quality">
        <span className="fw2-dc-ov-label">数据质量</span>
        <div className="fw2-dc-ov-metric">
          <span className="fw2-dc-ov-mk">批内重复率</span>
          <strong
            className="fw2-dc-ov-mv"
            data-dc-metric="batch-duplicate-rate"
            data-dc-truth={ready ? (dupAvailable ? 'complete' : 'unavailable') : state}
            title={dupTitle}
          >
            {dupAvailable ? formatRatePercent(batchDup.ratePercent ?? 0) : '—'}
          </strong>
        </div>
        <div className="fw2-dc-ov-metric">
          <span className="fw2-dc-ov-mk">全局缺失率</span>
          <strong
            className="fw2-dc-ov-mv fw2-dc-ov-mv-muted"
            data-dc-metric="global-null-rate"
            data-dc-truth="unavailable"
            title={`${nullReason}；样本空值不代表全表缺失率`}
          >
            —
          </strong>
        </div>
        <span className="fw2-dc-ov-hint" data-dc-metric="batch-duplicate-note" title={dupTitle}>
          {dupHint}
        </span>
      </div>

      <div className="fw2-dc-ov-col fw2-dc-ov-storage" data-dc-ov="storage">
        <span className="fw2-dc-ov-label">存储占用</span>
        <div className="fw2-dc-ov-storage-row" title={storageReason}>
          <span className="fw2-dc-ov-dot fw2-dc-ov-dot-new" aria-hidden="true" />
          <span className="fw2-dc-ov-mk">数据库</span>
          <strong className="fw2-dc-ov-mv fw2-dc-ov-mv-muted" data-dc-metric="storage-database">—</strong>
        </div>
        <div className="fw2-dc-ov-storage-row" title={storageReason}>
          <span className="fw2-dc-ov-dot fw2-dc-ov-dot-upd" aria-hidden="true" />
          <span className="fw2-dc-ov-mk">文件</span>
          <strong className="fw2-dc-ov-mv fw2-dc-ov-mv-muted" data-dc-metric="storage-files">—</strong>
        </div>
        <span className="fw2-dc-ov-hint" data-dc-metric="storage-note" title={storageReason}>
          {storageReason}
        </span>
      </div>
    </section>
  )
}