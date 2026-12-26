import './primitives.css';
import type {
  ButtonHTMLAttributes,
  DialogHTMLAttributes,
  HTMLAttributes,
  ReactNode,
  Ref,
} from 'react';

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ControlSize = 'xs' | 'sm' | 'md';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ControlSize;
}

export function Button({
  variant = 'secondary',
  size = 'sm',
  type = 'button',
  className,
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      className={cx('os-btn', className)}
      data-variant={variant}
      data-size={size}
    />
  );
}

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  'aria-label': string;
  variant?: 'ghost' | 'secondary';
  size?: ControlSize;
}

export function IconButton({
  variant = 'ghost',
  size = 'sm',
  type = 'button',
  className,
  title,
  ...rest
}: IconButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      title={title ?? rest['aria-label']}
      className={cx('os-icon-btn', className)}
      data-variant={variant}
      data-size={size}
    />
  );
}

export type BadgeTone = 'neutral' | 'ok' | 'warn' | 'bad' | 'brand';

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  dot?: boolean;
}

export function Badge({
  tone = 'neutral',
  dot = false,
  className,
  children,
  ...rest
}: BadgeProps) {
  return (
    <span {...rest} className={cx('os-badge', className)} data-tone={tone}>
      {dot ? <span className="os-badge-dot" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}

export interface CardProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  title?: ReactNode;
  actions?: ReactNode;
  padding?: 'none' | 'sm' | 'md';
}

export function Card({
  title,
  actions,
  padding = 'md',
  className,
  children,
  ...rest
}: CardProps) {
  const hasHead = title !== undefined || actions !== undefined;
  return (
    <section {...rest} className={cx('os-card', className)} data-padding={padding}>
      {hasHead ? (
        <header className="os-card-head">
          {title !== undefined ? <h3 className="os-card-title">{title}</h3> : <span />}
          {actions}
        </header>
      ) : null}
      <div className="os-card-body">{children}</div>
    </section>
  );
}

export type DialogSize = 'sm' | 'md' | 'lg';

export interface DialogProps extends Omit<DialogHTMLAttributes<HTMLDialogElement>, 'title'> {
  ref?: Ref<HTMLDialogElement>;
  size?: DialogSize;
  title?: ReactNode;
  headerActions?: ReactNode;
  footer?: ReactNode;
}

export function Dialog({
  ref,
  size = 'md',
  title,
  headerActions,
  footer,
  className,
  children,
  ...rest
}: DialogProps) {
  const hasHead = title !== undefined || headerActions !== undefined;
  return (
    <dialog {...rest} ref={ref} className={cx('os-dialog', className)} data-size={size}>
      {hasHead ? (
        <header className="os-dialog-head">
          {title !== undefined ? <h2 className="os-dialog-title">{title}</h2> : <span />}
          {headerActions}
        </header>
      ) : null}
      <div className="os-dialog-body">{children}</div>
      {footer !== undefined ? <footer className="os-dialog-foot">{footer}</footer> : null}
    </dialog>
  );
}

export interface EmptyStateProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}

export function EmptyState({
  title,
  description,
  actions,
  className,
  ...rest
}: EmptyStateProps) {
  return (
    <div {...rest} className={cx('os-empty', className)}>
      <h3 className="os-empty-title">{title}</h3>
      {description !== undefined ? <p className="os-empty-desc">{description}</p> : null}
      {actions !== undefined ? <div className="os-empty-actions">{actions}</div> : null}
    </div>
  );
}
