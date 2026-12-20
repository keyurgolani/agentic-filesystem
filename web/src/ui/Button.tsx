import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Icon } from '../icons';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'claude' | 'danger' | 'danger-solid' | 'subtle' | 'ok';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: string;
  iconRight?: string;
  /** Shows a spinner and the label (for example "Testing…"); the button stays clickable only if not disabled. */
  busy?: boolean;
  block?: boolean;
  shake?: boolean;
  children?: ReactNode;
}

/** Primary, secondary, ghost, Claude and danger buttons (24/28/32/40 px). Press scales to 0.97. */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', icon, iconRight, busy, block, shake, className, children, type = 'button', ...rest },
  ref,
) {
  const cls = ['ui-btn', variant !== 'secondary' && (variant === 'claude' ? 'clay' : variant), size !== 'md' && size, block && 'block', shake && 'shake', className].filter(Boolean).join(' ');
  return (
    <button ref={ref} type={type} className={cls} aria-busy={busy || undefined} {...rest}>
      {busy ? <span className="ui-spin" aria-hidden="true" /> : icon ? <Icon name={icon} /> : null}
      {children}
      {iconRight && <Icon name={iconRight} />}
    </button>
  );
});

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: string;
  /** Required: the accessible name (also the tooltip). */
  label: string;
  size?: 'xs' | 'sm' | 'md';
  on?: boolean;
  bordered?: boolean;
  /** A small clay dot (an unread reply). */
  dot?: boolean;
  iconSize?: number;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon, label, size = 'md', on, bordered, dot, iconSize, className, type = 'button', ...rest },
  ref,
) {
  const cls = ['ui-ibtn', size !== 'md' && size, on && 'on', bordered && 'bd', className].filter(Boolean).join(' ');
  return (
    <button ref={ref} type={type} className={cls} aria-label={label} title={rest.title ?? label} aria-pressed={on ?? undefined} {...rest}>
      <Icon name={icon} size={iconSize ?? (size === 'xs' ? 14 : 17)} />
      {dot && <span className="ui-dot-badge" aria-hidden="true" />}
    </button>
  );
});
