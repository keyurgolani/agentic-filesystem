// Lagoon 2's shared vocabulary (COMPONENTS §12, §19-21): one set of tags, statuses, counts and filter chips; meters,
// charts and step lists; skeletons, empty states, banners, thumbnails and the confirmation dialog. A tag says what
// something is, a status what state it is in, a count how many; colour says who (teal you, clay Claude), never how
// urgent. Every chart has its numbers as text for screen readers.
import { useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { ClaudeMark, Icon, KindGlyph } from '../icons';
import { thumbUrl, type Kind } from '../api';

// ------------------------------------------------------------------ tags, statuses, counts, filter chips

/** What something is: 20 px, surface-3, an optional icon. `outline` for a revision or a quiet label. */
export function Tag({ icon, outline, tone, children, className, title }: { icon?: string; outline?: boolean; tone?: 'accent' | 'warn'; children: ReactNode; className?: string; title?: string }) {
  return (
    <span className={['ui-tag', outline && 'outline', tone, className].filter(Boolean).join(' ')} title={title}>
      {icon && <Icon name={icon} size={12} />}
      {children}
    </span>
  );
}

/** Claude says, asks or sees: clay with the spark (identity, never alarm). */
export function ClaudeTag({ children, icon, className, title }: { children: ReactNode; icon?: string; className?: string; title?: string }) {
  return (
    <span className={'ui-tag clay' + (className ? ' ' + className : '')} title={title}>
      {icon ? <Icon name={icon} size={12} /> : <ClaudeMark size={12} />}
      {children}
    </span>
  );
}

export type ChangeKind = 'added' | 'moved' | 'renamed' | 'recycled' | 'kept';
const CHANGE: Record<ChangeKind, [string, string]> = {
  added: ['plus', 'new'],
  moved: ['arrowRight', 'moved'],
  renamed: ['pencil', 'renamed'],
  recycled: ['trash', 'Recycle Bin'],
  kept: ['check', 'kept'],
};
/** What will change: a soft fill in the change colour, an icon and a lowercase word (never colour alone). */
export function ChangeTag({ kind, children, count }: { kind: ChangeKind; children?: ReactNode; count?: number }) {
  const [icon, word] = CHANGE[kind];
  return (
    <span className={'ui-tag ch-' + kind}>
      <Icon name={icon} size={12} />
      {count != null && <b className="ui-num">{count.toLocaleString()}</b>}
      {children ?? word}
    </span>
  );
}

export type StatusTone = 'ok' | 'run' | 'warn' | 'bad' | 'claude' | 'off' | 'neutral';
/** What state something is in: a 7 px dot and a word, no fill. `run` has a halo. */
export function Status({ tone = 'neutral', children, className, title }: { tone?: StatusTone; children?: ReactNode; className?: string; title?: string }) {
  return (
    <span className={'ui-status ' + (tone === 'claude' ? 'clay' : tone) + (className ? ' ' + className : '')} title={title}>
      {children}
    </span>
  );
}

/** How many: an 18 px pill, tabular. ink = needs you, accent = selected or new, claude = Claude's questions, soft = totals. */
export function CountBadge({ n, tone = 'ink', label, className }: { n: number; tone?: 'ink' | 'accent' | 'claude' | 'soft'; label?: string; className?: string }) {
  if (!n) return null;
  return (
    <span className={'ui-count ' + (tone === 'claude' ? 'clay' : tone) + (className ? ' ' + className : '')} aria-label={label}>
      {n > 99 ? '99+' : n.toLocaleString()}
    </span>
  );
}

/** A filter you can toggle: a 28 px outlined pill; on = accent-2 with a check. */
export function FilterChip({ on, icon, count, children, className, ...rest }: { on?: boolean; icon?: string; count?: number; children: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className={'ui-fchip' + (on ? ' on' : '') + (className ? ' ' + className : '')} aria-pressed={!!on} {...rest}>
      {on ? <Icon name="check" size={14} /> : icon ? <Icon name={icon} size={14} /> : null}
      {children}
      {count != null && <span className="c ui-num">{count.toLocaleString()}</span>}
    </button>
  );
}

// ------------------------------------------------------------------ meters and charts

export interface Seg {
  value: number;
  color: string;
  label: string;
}
/** A segmented meter (storage by kind, what's inside): 2 px gaps, full radius, track line-1. */
export function Meter({ segs, total, height = 6, label }: { segs: Seg[]; total?: number; height?: number; label?: string }) {
  const sum = segs.reduce((a, b) => a + b.value, 0);
  const t = Math.max(total ?? sum, sum, 1);
  return (
    <span className="ui-meter" style={{ height }} role="img" aria-label={label ?? segs.map((s) => `${s.label} ${Math.round((100 * s.value) / t)}%`).join(', ')}>
      {segs
        .filter((s) => s.value > 0)
        .map((s) => (
          <i key={s.label} style={{ width: `${(100 * s.value) / t}%`, background: s.color }} />
        ))}
    </span>
  );
}

/** A legend row: dot + word (+ a value). */
export function Legend({ items }: { items: { color: string; label: ReactNode }[] }) {
  return (
    <span className="ui-legend">
      {items.map((it, i) => (
        <span key={i}>
          <i style={{ background: it.color }} />
          {it.label}
        </span>
      ))}
    </span>
  );
}

export interface TreemapItem {
  key: string;
  label: string;
  value: number;
  sub?: string;
  color: string;
  onClick?: () => void;
}
interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
  it: TreemapItem;
}
/** Squarified treemap (Bruls et al.), in a w x h box. */
function squarify(items: TreemapItem[], x: number, y: number, w: number, h: number): Rect[] {
  const out: Rect[] = [];
  const total = items.reduce((a, b) => a + b.value, 0);
  if (!total || !items.length) return out;
  const scale = (w * h) / total;
  const rest = items.map((it) => ({ it, a: it.value * scale }));
  let box = { x, y, w, h };
  while (rest.length) {
    const short = Math.min(box.w, box.h);
    const row: typeof rest = [];
    let worst = Infinity;
    while (rest.length) {
      const next = [...row, rest[0]];
      const s = next.reduce((a, b) => a + b.a, 0);
      const mx = Math.max(...next.map((r) => r.a));
      const mn = Math.min(...next.map((r) => r.a));
      const wst = Math.max((short * short * mx) / (s * s), (s * s) / (short * short * mn));
      if (wst > worst) break;
      worst = wst;
      row.push(rest.shift()!);
    }
    const s = row.reduce((a, b) => a + b.a, 0);
    const thick = s / short;
    let off = 0;
    for (const r of row) {
      const len = r.a / thick;
      if (box.w >= box.h) out.push({ x: box.x, y: box.y + off, w: thick, h: len, it: r.it });
      else out.push({ x: box.x + off, y: box.y, w: len, h: thick, it: r.it });
      off += len;
    }
    box = box.w >= box.h ? { x: box.x + thick, y: box.y, w: box.w - thick, h: box.h } : { x: box.x, y: box.y + thick, w: box.w, h: box.h - thick };
  }
  return out;
}
/** "What's taking space": a squarified treemap with labels inside the tiles (tiles under 64 x 40 px merge into Other). */
export function Treemap({ items, height = 150, otherColor = 'var(--viz-8)' }: { items: TreemapItem[]; height?: number; otherColor?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const sorted = [...items].filter((i) => i.value > 0).sort((a, b) => b.value - a.value);
  const total = sorted.reduce((a, b) => a + b.value, 0);
  // Merge the small tail into Other until every tile can hold a label.
  let shown = sorted;
  if (w && total) {
    const area = w * height;
    const min = 64 * 40;
    const keep = sorted.filter((i) => (i.value / total) * area >= min);
    const tail = sorted.filter((i) => !keep.includes(i));
    shown = tail.length ? [...keep, { key: '__other', label: 'Other', value: tail.reduce((a, b) => a + b.value, 0), color: otherColor }] : keep;
  }
  const gap = 3;
  const rects = w ? squarify(shown, 0, 0, w + gap, height + gap) : [];
  return (
    <div className="ui-treemap" ref={ref} style={{ height }}>
      <ul className="ui-sr">
        {sorted.map((i) => (
          <li key={i.key}>
            {i.label}: {i.sub}
          </li>
        ))}
      </ul>
      {rects.map((r) => {
        const big = r.w >= 70 && r.h >= 40;
        const Tag = r.it.onClick ? 'button' : 'div';
        return (
          <Tag
            key={r.it.key}
            className="tm"
            style={{ left: r.x, top: r.y, width: Math.max(0, r.w - gap), height: Math.max(0, r.h - gap), background: `color-mix(in oklab, ${r.it.color} 72%, black)` }}
            onClick={r.it.onClick}
            title={`${r.it.label}${r.it.sub ? ` · ${r.it.sub}` : ''}`}
            aria-hidden={r.it.onClick ? undefined : true}
            tabIndex={r.it.onClick ? 0 : undefined}
            aria-label={r.it.onClick && !big ? `${r.it.label} ${r.it.sub ?? ''}`.trim() : undefined}
          >
            {big && (
              <>
                <b>{r.it.label}</b> {r.it.sub && <span>{r.it.sub}</span>}
              </>
            )}
          </Tag>
        );
      })}
    </div>
  );
}

/** A bar sparkline: 7 bars, the last (today) in accent-9, the others viz-1; day initials under; no axis. */
export function BarSpark({ values, labels, height = 64, label }: { values: number[]; labels?: string[]; height?: number; label: string }) {
  const max = Math.max(1, ...values);
  return (
    <div className="ui-spark" role="img" aria-label={`${label}: ${values.map((v, i) => `${labels?.[i] ?? i + 1} ${v}`).join(', ')}`}>
      <div className="bars" style={{ height }}>
        {values.map((v, i) => (
          <i key={i} className={i === values.length - 1 ? 'today' : ''} style={{ height: `${Math.max(4, (100 * v) / max)}%` }} />
        ))}
      </div>
      {labels && (
        <div className="lbls" aria-hidden="true">
          {labels.map((l, i) => (
            <span key={i}>{l}</span>
          ))}
        </div>
      )}
    </div>
  );
}

/** A ring meter (GPU memory, a stage's progress): 44 px, 6 px stroke. */
export function RingMeter({ value, size = 44, stroke = 6, tone = 'accent', label, children }: { value: number; size?: number; stroke?: number; tone?: 'accent' | 'claude' | 'ok'; label: string; children?: ReactNode }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const v = Math.max(0, Math.min(1, value));
  return (
    <span className={'ui-ringm ' + (tone === 'claude' ? 'clay' : tone)} style={{ width: size, height: size }} role="img" aria-label={label}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} className="tr" strokeWidth={stroke} fill="none" />
        <circle cx={size / 2} cy={size / 2} r={r} className="fg" strokeWidth={stroke} fill="none" strokeDasharray={c} strokeDashoffset={c * (1 - v)} strokeLinecap="round" transform={`rotate(-90 ${size / 2} ${size / 2})`} />
      </svg>
      {children && <span className="in">{children}</span>}
    </span>
  );
}

// ------------------------------------------------------------------ loading, empty, errors

/** Skeletons appear only after 300 ms (a fast answer never flashes), then sweep. */
export function Skeleton({ kind = 'row', count = 1, delay = 300 }: { kind?: 'row' | 'tile' | 'card' | 'line'; count?: number; delay?: number }) {
  const [show, setShow] = useState(delay === 0);
  useEffect(() => {
    if (delay === 0) return;
    const t = setTimeout(() => setShow(true), delay);
    return () => clearTimeout(t);
  }, [delay]);
  if (!show) return null;
  return (
    <div className={'ui-skeletons ' + kind} aria-hidden="true">
      {Array.from({ length: count }, (_, i) =>
        kind === 'row' ? (
          <div key={i} className="sk-row">
            <i className="ui-skel g" />
            <i className="ui-skel b" style={{ width: `${60 + ((i * 37) % 30)}%` }} />
          </div>
        ) : kind === 'tile' ? (
          <div key={i} className="sk-tile">
            <i className="ui-skel v" />
            <i className="ui-skel b" />
            <i className="ui-skel b s" />
          </div>
        ) : kind === 'card' ? (
          <div key={i} className="sk-card">
            <i className="ui-skel b" style={{ width: '40%' }} />
            <i className="ui-skel b" />
            <i className="ui-skel b" />
            <i className="ui-skel b" style={{ width: '70%' }} />
          </div>
        ) : (
          <i key={i} className="ui-skel b" style={{ width: `${70 + ((i * 23) % 25)}%` }} />
        ),
      )}
    </div>
  );
}

/** An empty state: the "pool" illustration (a duotone icon in a teal wash, a clay spark tile when Claude can help),
 * a title, one sentence and one action. */
export function EmptyState({ icon, title, children, action, claude, compact }: { icon: string; title: ReactNode; children?: ReactNode; action?: ReactNode; claude?: boolean; compact?: boolean }) {
  return (
    <div className={'ui-empty' + (compact ? ' compact' : '')}>
      <span className="pool" aria-hidden="true">
        <Icon name={icon} size={compact ? 24 : 30} weight="duotone" />
        {claude && (
          <span className="spark">
            <ClaudeMark size={12} />
          </span>
        )}
      </span>
      <b>{title}</b>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

/** An inline banner at the top of the affected region: what (bold), why, and an action. Never a modal. */
export function Banner({ tone = 'warn', title, children, action, icon }: { tone?: 'warn' | 'danger' | 'info' | 'ok'; title: ReactNode; children?: ReactNode; action?: ReactNode; icon?: string }) {
  return (
    <div className={'ui-banner ' + tone} role={tone === 'danger' ? 'alert' : 'status'}>
      <Icon name={icon ?? (tone === 'info' ? 'info' : tone === 'ok' ? 'circleCheck' : 'alert')} size={16} />
      <span className="tx">
        <b>{title}</b>
        {children && <> {children}</>}
      </span>
      {action}
    </div>
  );
}

// ------------------------------------------------------------------ Claude's work: the step list

export interface Step {
  state: 'done' | 'run' | 'wait' | 'fail' | 'todo';
  text: ReactNode;
  time?: string;
}
/** The dynamic checklist (COMPONENTS §13): ✓ done, a spinner while running (its dot pulses, the only loop), ? clay
 * when waiting for you, ⚠ when it failed (naming the service), a hollow circle for what's next. */
export function StepList({ steps }: { steps: Step[] }) {
  return (
    <ol className="ui-steps">
      {steps.map((s, i) => (
        <li key={i} className={'stp ' + s.state}>
          <span className="ic" aria-hidden="true">
            {s.state === 'done' ? <Icon name="check" size={14} /> : s.state === 'run' ? <span className="ui-spin" /> : s.state === 'wait' ? <Icon name="question" size={14} /> : s.state === 'fail' ? <Icon name="alert" size={14} /> : <span className="todo" />}
          </span>
          <span className="tx">
            {s.text}
            <span className="ui-sr">{s.state === 'done' ? ' (done)' : s.state === 'run' ? ' (working)' : s.state === 'wait' ? ' (waiting for you)' : s.state === 'fail' ? ' (failed)' : ' (next)'}</span>
          </span>
          {s.time && <span className="tm ui-num">{s.time}</span>}
        </li>
      ))}
    </ol>
  );
}

/** An object chip inside a step or a message: a folder or a file, place-relative (the full path in the tooltip). */
export function ObjChip({ icon = 'folder', children, title, onClick }: { icon?: string; children: ReactNode; title?: string; onClick?: () => void }) {
  const C = onClick ? 'button' : 'span';
  return (
    <C className="ui-obj" title={title} onClick={onClick} type={onClick ? 'button' : undefined}>
      <Icon name={icon} size={12} />
      {children}
    </C>
  );
}

// ------------------------------------------------------------------ thumbnails

/** A thumbnail with the kind glyph as its fallback; the picture cross-fades in when it arrives (never pops). Images get
 * the server's thumbnail; other kinds show the glyph (first-page thumbnails of PDF and Word files need the server). */
export function Thumb({ path, kind, ext, mtime, size = 22, fit = 'cover', px = 256, className, glyph }: { path: string; kind: Kind | string; ext?: string; mtime?: number | null; size?: number; fit?: 'cover' | 'contain'; px?: number; className?: string; glyph?: number }) {
  const [ok, setOk] = useState<null | boolean>(null);
  const img = kind === 'image';
  return (
    <span className={'ui-thumb' + (className ? ' ' + className : '') + (ok ? ' has' : '')} style={{ width: size, height: size }}>
      {(!img || !ok) && <KindGlyph kind={kind} ext={ext} size={glyph ?? size} />}
      {img && ok !== false && (
        <img src={thumbUrl(path, mtime, px)} alt="" loading="lazy" decoding="async" style={{ objectFit: fit }} onLoad={() => setOk(true)} onError={() => setOk(false)} className={ok ? 'in' : ''} />
      )}
    </span>
  );
}

// ------------------------------------------------------------------ dialog

/** A confirmation dialog (only for what can't be undone, and the synced-folder confirmation): 440 px, a focus trap,
 * Esc cancels, the verb on the right. */
export function Dialog({ open, title, children, actions, onClose, danger }: { open: boolean; title: ReactNode; children?: ReactNode; actions: ReactNode; onClose: () => void; danger?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const el = ref.current;
    const first = el?.querySelector<HTMLElement>('[data-autofocus]') ?? el?.querySelector<HTMLElement>('button, [href], input, textarea, select');
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
      if (e.key === 'Tab' && el) {
        const f = [...el.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input, textarea, select')];
        if (!f.length) return;
        const i = f.indexOf(document.activeElement as HTMLElement);
        if (e.shiftKey && i <= 0) {
          e.preventDefault();
          f[f.length - 1].focus();
        } else if (!e.shiftKey && i === f.length - 1) {
          e.preventDefault();
          f[0].focus();
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      prev?.focus?.();
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="ui-dialog-layer" onMouseDown={onClose}>
      <div className={'ui-dialog' + (danger ? ' danger' : '')} role="alertdialog" aria-modal="true" aria-labelledby={id} ref={ref} onMouseDown={(e) => e.stopPropagation()}>
        <h2 id={id}>{title}</h2>
        {children && <div className="body">{children}</div>}
        <div className="acts">{actions}</div>
      </div>
    </div>
  );
}
