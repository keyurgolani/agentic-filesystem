import { useId, type HTMLAttributes, type ReactNode } from 'react';
import { ClaudeMark, Icon, KindGlyph } from '../icons';

export type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'run' | 'claude' | 'neutral';

const TONE_ICON: Record<Tone, string> = { ok: 'check', warn: 'alert', danger: 'x', info: 'info', run: 'refresh', claude: 'question', neutral: 'clock' };

/** A status pill: always an icon and a word (never colour alone). */
export function Pill({ tone = 'neutral', icon, children, className }: { tone?: Tone; icon?: string | null; children: ReactNode; className?: string }) {
  const ic = icon === null ? null : icon ?? TONE_ICON[tone];
  return (
    <span className={'ui-pill ' + (tone === 'claude' ? 'clay' : tone) + (className ? ' ' + className : '')}>
      {ic === 'spin' ? <span className="ui-spin" style={{ width: 11, height: 11, borderWidth: 1.5 }} aria-hidden="true" /> : ic && <Icon name={ic} />}
      {children}
    </span>
  );
}

export function Chip({
  tone,
  outline,
  icon,
  children,
  onRemove,
  removeLabel,
  className,
  ...rest
}: { tone?: 'accent' | 'claude'; outline?: boolean; icon?: string; children: ReactNode; onRemove?: () => void; removeLabel?: string } & HTMLAttributes<HTMLSpanElement>) {
  return (
    <span className={['ui-chip', tone === 'claude' ? 'clay' : tone, outline && 'outline', className].filter(Boolean).join(' ')} {...rest}>
      {tone === 'claude' && !icon ? <ClaudeMark size={12} /> : icon && <Icon name={icon} />}
      {children}
      {onRemove && (
        <button type="button" className="x" aria-label={removeLabel ?? 'Remove'} onClick={onRemove}>
          <Icon name="x" size={11} />
        </button>
      )}
    </span>
  );
}

export function Card({ pad, raised, interactive, className, children, ...rest }: { pad?: boolean; raised?: boolean; interactive?: boolean } & HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={['ui-card', pad && 'pad', raised && 'raised', interactive && 'interactive', className].filter(Boolean).join(' ')} {...rest}>
      {children}
    </div>
  );
}

export function Well({ pad, className, children, ...rest }: { pad?: boolean } & HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={['ui-well', pad && 'pad', className].filter(Boolean).join(' ')} {...rest}>
      {children}
    </div>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="ui-kbd">{children}</kbd>;
}

/** The platform's modifier: ⌘ on a Mac, Ctrl elsewhere. */
export const MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘' : 'Ctrl ';

export function Spinner({ claude, label }: { claude?: boolean; label?: string }) {
  return <span className={'ui-spin' + (claude ? ' clay' : '')} role={label ? 'status' : undefined} aria-label={label} aria-hidden={label ? undefined : true} />;
}

/** Claude's avatar: the eight-ray spark on a clay tile. Reserved for Claude. */
export function ClaudeAvatar({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  return (
    <span className={'ui-cav' + (size !== 'md' ? ' ' + size : '')} aria-hidden="true">
      <ClaudeMark size={size === 'lg' ? 22 : size === 'sm' ? 13 : 16} />
    </span>
  );
}

/** "by Claude": the spark mark with a word, in Claude's colour. */
export function ByClaude({ children = 'by Claude' }: { children?: ReactNode }) {
  return (
    <span className="ui-by-claude">
      <ClaudeMark size={12} />
      {children}
    </span>
  );
}

/** A block in Claude's voice (clay, with the spark). */
export function ClaudeSay({ children, className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={'ui-claude-say' + (className ? ' ' + className : '')} {...rest}>
      {children}
    </div>
  );
}

/** The app mark: two cards dropping into a tray, and a spark, on a teal gradient tile. */
export function AppMark({ size = 28 }: { size?: number }) {
  const id = useId().replace(/:/g, '');
  return (
    <svg className="ui-appmark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <defs>
        <linearGradient id={`amk${id}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#5a4032" />
          <stop offset="1" stopColor="#2e2018" />
        </linearGradient>
      </defs>
      <rect x="0.5" y="0.5" width="31" height="31" rx="9" fill={`url(#amk${id})`} />
      <rect x="7.3" y="7.6" width="8" height="11" rx="1.9" transform="rotate(-13 11.3 13.1)" fill="#f0bb85" />
      <rect x="14.2" y="5.6" width="8" height="11" rx="1.9" transform="rotate(9 18.2 11.1)" fill="#ffffff" />
      <path d="M5.6 17.6h20.8v5.2a3.6 3.6 0 0 1-3.6 3.6H9.2a3.6 3.6 0 0 1-3.6-3.6z" fill="#1c130d" opacity=".5" />
      <path d="M25.6 3.6l.95 2.15 2.15.95-2.15.95-.95 2.15-.95-2.15-2.15-.95 2.15-.95z" fill="#ffb46b" />
    </svg>
  );
}

/** A file kind as its Lagoon 2 glyph (a two-tone folder, or a page with a coloured label band). `icon` names a special
 * glyph (camera, layers…) drawn in a soft tile instead. */
export function FileIcon({ kind, icon, size = 28 }: { kind: string; icon?: string; size?: number }) {
  const glyph = !icon || ['folder', 'doc', 'file', 'image', 'film', 'music', 'code', 'archive', 'grid', 'comment', 'photo'].includes(icon);
  if (!glyph)
    return (
      <span className="ui-fic" style={{ width: size, height: size }} aria-hidden="true">
        <Icon name={icon!} size={Math.round(size * 0.6)} />
      </span>
    );
  const k = kind === 'sheet' ? 'doc' : kind;
  return (
    <span className="ui-fic glyph" style={{ width: size, height: size }} aria-hidden="true">
      <KindGlyph kind={k} ext={kind === 'sheet' ? 'xlsx' : undefined} size={Math.round(size * 0.82)} />
    </span>
  );
}
