import type { LucideIcon, LucideProps } from 'lucide-react'

export const ICON_STROKE = 1.75

export type IconProps = Omit<LucideProps, 'ref'> & {
  icon: LucideIcon
  size?: number
  strokeWidth?: number
}

/**
 * Shared Lucide wrapper: one 24-grid geometry, default 1.75 stroke and
 * currentColor. Brand marks and data-driven glyphs stay outside this wrapper.
 */
export function Icon({
  icon: Glyph,
  size = 16,
  strokeWidth = ICON_STROKE,
  className,
  ...props
}: IconProps) {
  const labeled =
    typeof props['aria-label'] === 'string' || typeof props['aria-labelledby'] === 'string'
  return (
    <Glyph
      size={size}
      strokeWidth={strokeWidth}
      className={className}
      focusable="false"
      aria-hidden={labeled ? undefined : true}
      {...props}
    />
  )
}