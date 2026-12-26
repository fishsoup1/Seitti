import { useEffect, useRef } from 'react'
import { Mic, Square, X } from 'lucide-react'
import { Icon } from '../Icon'
import type { VoiceErrorCode, VoicePhase } from './ai-composer-logic'

const BAR_WIDTH = 2
const SYMMETRIC_BAR_PITCH = 4
const MIN_BAR_HEIGHT = 2
const LEVEL_GAIN = 2.5
const LEVEL_CURVE = 0.75
const SYMMETRIC_STILL_HEIGHT = 7

const VOICE_ERROR_SHORT: Record<VoiceErrorCode, string> = {
  'no-speech': '未检测到语音',
  'microphone-blocked': '麦克风权限受限',
  'microphone-missing': '未检测到麦克风',
  unavailable: '本机语音引擎不可用',
  'transcription-failed': '语音转写失败',
  interrupted: '录音已中断',
}

/**
 * Mirrors t3code's `VoiceLevelLine`: draws live microphone waveform bars on <canvas>
 * without React re-renders per frame and without inline styles.
 */
export function VoiceLevelLine({
  subscribe,
  history,
  live,
}: {
  subscribe: (listener: () => void) => () => void
  history: Float32Array
  live: boolean
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    const ctx = canvas?.getContext?.('2d')
    if (!canvas || !ctx) return
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches

    const draw = () => {
      const width = canvas.clientWidth || 168
      const height = canvas.clientHeight || 22
      const scale = (typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1
      const targetW = Math.round(width * scale)
      const targetH = Math.round(height * scale)
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW
        canvas.height = targetH
      }
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      ctx.clearRect(0, 0, width, height)
      ctx.fillStyle = getComputedStyle(canvas).color || '#eceef2'

      const bars = Math.max(5, 2 * Math.floor(width / (2 * SYMMETRIC_BAR_PITCH)) + 1)
      const lift = (v: number) => Math.min(1, Math.max(0, v) * LEVEL_GAIN) ** LEVEL_CURVE
      const current = lift(history[history.length - 1] ?? 0)
      const barW = scale < 2 ? BAR_WIDTH : 2.15

      for (let i = 0; i < bars; i++) {
        const level = reduced ? 0.4 : lift(history[history.length - bars + i] ?? 0)
        const pos = bars > 1 ? i / (bars - 1) : 1
        const center = Math.max(0, 1 - Math.abs(2 * pos - 1))
        const barH = reduced
          ? SYMMETRIC_STILL_HEIGHT
          : MIN_BAR_HEIGHT + (height - 4) * Math.max(0.08, level) * (0.33 + 0.67 * Math.sqrt(center))
        ctx.globalAlpha = (live ? 1 : 0.45) * (0.28 + 0.72 * (reduced ? current : Math.max(0.15, level)))
        const x = Math.round(pos * (width - barW) * scale) / scale
        ctx.fillRect(x, (height - barH) / 2, barW, barH)
      }
    }

    draw()
    return subscribe(draw)
  }, [history, live, subscribe])

  return <canvas ref={canvasRef} className="ai-voice-canvas" aria-hidden="true" />
}

/** Floating capsule meter rising above the composer card while recording (`ComposerDictationLevelPill`). */
export function ComposerDictationLevelPill({
  phase,
  history,
  subscribe,
  onDiscard,
}: {
  phase: VoicePhase
  history: Float32Array
  subscribe: (listener: () => void) => () => void
  onDiscard: () => void
}) {
  if (phase !== 'recording' && phase !== 'transcribing') return null
  return (
    <div className="ai-voice-meter-pill" role="status" aria-live="polite">
      <button
        type="button"
        className="ai-voice-pill-x"
        aria-label="放弃本次录音 (Esc)"
        title="放弃本次录音 (Esc)"
        onPointerDown={e => e.preventDefault()}
        onClick={onDiscard}
      >
        <Icon icon={X} size={14} />
      </button>
      <VoiceLevelLine subscribe={subscribe} history={history} live={phase === 'recording'} />
      <span className="ai-voice-meter-tag">{phase === 'recording' ? '录音中 · Esc 取消' : '转写中…'}</span>
    </div>
  )
}

/** Floating quiet `no-speech` or recoverable `VoiceInputErrorPill` (`ComposerSpeechNotice`). */
export function ComposerSpeechNotice({
  phase,
  errorCode,
  errorMessage,
  onRetry,
  onDismiss,
}: {
  phase: VoicePhase
  errorCode: VoiceErrorCode | null
  errorMessage: string | null
  onRetry: () => void
  onDismiss: () => void
}) {
  if (phase !== 'error') return null
  if (errorCode === 'no-speech') {
    return (
      <div className="ai-voice-pill" role="status">
        <span>未检测到语音</span>
      </div>
    )
  }
  const shortLabel = errorCode ? VOICE_ERROR_SHORT[errorCode] : '语音输入失败'
  return (
    <div className="ai-voice-pill" data-tone="error" role="status" title={errorMessage ?? shortLabel}>
      <button
        type="button"
        className="ai-voice-pill-x"
        aria-label="关闭语音错误提示"
        onPointerDown={e => e.preventDefault()}
        onClick={onDismiss}
      >
        <Icon icon={X} size={14} />
      </button>
      <span className="ai-voice-err-text">{shortLabel}</span>
      <button
        type="button"
        className="ai-voice-retry-btn"
        onPointerDown={e => e.preventDefault()}
        onClick={onRetry}
      >
        重试
      </button>
    </div>
  )
}

/**
 * Mirrors t3code's `ComposerSpeechButton`:
 * - Fixed icon size in every phase (never shifts layout)
 * - `onPointerDown={e => e.preventDefault()}` preserves editor focus
 * - Idle -> Mic, Recording -> red StopGlyph, Preparing/Transcribing -> Spinner
 */
export function ComposerSpeechButton({
  phase,
  disabled,
  onStart,
  onStop,
}: {
  phase: VoicePhase
  disabled?: boolean
  onStart: () => void
  onStop: () => void
}) {
  const recording = phase === 'recording'
  const busy = phase === 'preparing' || phase === 'transcribing'
  const label = recording
    ? '停止语音输入（Esc 取消）'
    : busy
      ? phase === 'preparing'
        ? '正在启动麦克风…'
        : '正在转写…'
      : '语音输入'

  return (
    <button
      type="button"
      className="ai-ctrl-btn ai-ctrl-icon-only"
      data-recording={recording || undefined}
      aria-label={label}
      aria-busy={busy || undefined}
      disabled={!recording && (busy || disabled)}
      title={label}
      onPointerDown={e => e.preventDefault()}
      onClick={() => {
        if (recording) onStop()
        else if (!busy && !disabled) onStart()
      }}
    >
      {recording ? (
        <Icon icon={Square} size={12} className="ai-stop-glyph" fill="currentColor" stroke="none" />
      ) : busy ? (
        <span className="ai-spinner-sm" aria-hidden="true" />
      ) : (
        <Icon icon={Mic} />
      )}
    </button>
  )
}
