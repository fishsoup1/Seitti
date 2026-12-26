import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Clock3, Globe } from 'lucide-react'
import { parseStoredPngDataUrl } from './TaskMonitorIdentity'
import { MAX_RECENT_RUNS, runDescription } from './TaskMonitorModel'
import type { TaskMonitorHistory as TaskMonitorHistoryData } from './TaskMonitorModel'

export function TaskMonitorSiteIcon({ iconDataUrl, large = false }: { iconDataUrl?: string | null; large?: boolean }) {
  const safe = useMemo(() => parseStoredPngDataUrl(iconDataUrl), [iconDataUrl])
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)
  useEffect(() => {
    setFailedSrc(null)
    if (!safe) return
    const img = imgRef.current
    if (!img) return
    // WebView2 can fail a data URL synchronously while src is being committed,
    // before React's delegated onError listener is attached. Check the settled
    // element state as well so a broken icon always falls back to the globe.
    if (img.complete && img.naturalWidth === 0) {
      setFailedSrc(safe.dataUrl)
      return
    }
    const onDecodeError = (): void => {
      if (img.naturalWidth === 0) setFailedSrc(safe.dataUrl)
    }
    img.addEventListener('error', onDecodeError)
    return () => img.removeEventListener('error', onDecodeError)
  }, [safe])
  const broken = Boolean(safe && failedSrc === safe.dataUrl)
  const showImage = Boolean(safe && !broken)
  return (
    <span className={`tc-mon-site-icon${large ? ' is-large' : ''}`} data-kind={showImage ? 'image' : 'globe'} aria-hidden="true">
      {showImage && safe
        ? <img ref={imgRef} className="tc-mon-site-img" alt="" draggable={false} onError={() => setFailedSrc(safe.dataUrl)} src={safe.dataUrl} />
        : <Globe size={large ? 24 : 18} strokeWidth={1.7} aria-hidden="true" />}
    </span>
  )
}

export function TaskMonitorHistory({ history, compact = false, ariaLabel = '近10次运行历史' }: {
  history: TaskMonitorHistoryData
  compact?: boolean
  ariaLabel?: string
}) {
  const [hoverId, setHoverId] = useState<string | null>(null)
  const [focusId, setFocusId] = useState<string | null>(null)
  const tipId = useId()

  if (history.state !== 'ready' || history.runs.length === 0) {
    const state = history.state === 'empty' ? 'empty' : 'unavailable'
    return (
      <div className={`tc-mon-history${compact ? ' is-compact' : ''}`} data-state={state}>
        <div className="tc-mon-history-empty" data-state={state}>
          {state === 'empty' ? '暂无运行记录' : '不可用'}
        </div>
      </div>
    )
  }

  const runs = history.runs.slice(-MAX_RECENT_RUNS)
  const activeRun = runs.find(run => run.id === (hoverId ?? focusId)) ?? null

  return (
    <div className={`tc-mon-history${compact ? ' is-compact' : ''}`} data-state="ready">
      <div className="tc-mon-history-strip tc-micro-svg" role="group" aria-label={ariaLabel}>
        {runs.map(run => {
          const description = runDescription(run)
          return (
            <button
              key={run.id}
              type="button"
              className="tc-mon-run-slot"
              data-run-id={run.id}
              data-tone={run.tone}
              aria-label={description}
              aria-describedby={tipId}
              title={description}
              onMouseEnter={() => setHoverId(run.id)}
              onMouseLeave={() => setHoverId(current => current === run.id ? null : current)}
              onFocus={() => setFocusId(run.id)}
              onBlur={() => setFocusId(current => current === run.id ? null : current)}
              onClick={() => setFocusId(run.id)}
            >
              <svg className="tc-mon-run-glyph" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
                <rect x="3" y="3" width="14" height="14" rx="4" />
                <title>{description}</title>
              </svg>
            </button>
          )
        })}
      </div>
      <div id={tipId} className="tc-mon-run-tip" role="tooltip" hidden={!activeRun}>
        {activeRun ? runDescription(activeRun) : ''}
      </div>
    </div>
  )
}

export function TaskMonitorHistoryBlock({ history, ariaLabel }: { history: TaskMonitorHistoryData; ariaLabel?: string }) {
  return (
    <div className="tc-mon-history-block" data-history-state={history.state}>
      <div className="tc-mon-history-head">
        <Clock3 className="tc-mon-icon-history" size={13} strokeWidth={1.7} aria-hidden="true" />
        <span className="tc-mon-history-title">近10次运行</span>
      </div>
      <TaskMonitorHistory history={history} ariaLabel={ariaLabel ?? '近10次运行历史'} />
    </div>
  )
}