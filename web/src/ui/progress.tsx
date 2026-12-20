import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { m } from 'motion/react';
import { Icon } from '../icons';
import { bouncy, isReduced, snappy } from '../motion';
import { Spring } from '../springs';

/**
 * A progress bar that never runs ahead of the data: the fill moves to the last reported value (0..1) and
 * the shimmer runs only while items or bytes are flowing. Without a value it is indeterminate; callers must
 * replace that with a reason after 2 s (MOTION.md §3, "Progress").
 */
export function ProgressBar({
  value,
  flowing,
  tone,
  thin,
  label,
  valueText,
  className,
}: {
  value: number | null;
  flowing?: boolean;
  tone?: 'claude' | 'warn' | 'danger';
  thin?: boolean;
  label: string;
  valueText?: string;
  className?: string;
}) {
  const v = value == null ? null : Math.max(0, Math.min(1, value));
  // While items flow the filled part waves (Material 3 Expressive); it flattens when the work pauses or ends.
  const wavy = !!flowing && v != null && v > 0.02 && v < 1 && !thin;
  return (
    <div
      className={['ui-bar', thin && 'thin', tone === 'claude' ? 'clay' : tone, v == null && 'indeterminate', wavy && 'wavy', className].filter(Boolean).join(' ')}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={v == null ? undefined : Math.round(v * 100)}
      aria-valuetext={valueText}
    >
      <i
        className={flowing && v != null && v < 1 ? 'flowing' : undefined}
        style={v == null ? undefined : { clipPath: `inset(0 ${((1 - v) * 100).toFixed(2)}% 0 0 round 999px)`, transition: 'clip-path 600ms linear' }}
      />
    </div>
  );
}

/** A small (16 px) or big ring. `value` 0..1; null shows a spinner instead. */
export function ProgressRing({ value, tone, size = 16, label, children }: { value: number | null; tone?: 'claude' | 'ok'; size?: number; label: string; children?: ReactNode }) {
  if (value == null) return <span className={'ui-spin' + (size >= 40 ? ' big' : '') + (tone === 'claude' ? ' clay' : '')} style={{ width: size - 2, height: size - 2 }} role="status" aria-label={label} />;
  const v = Math.max(0, Math.min(1, value));
  return (
    <span
      className={'ui-ring' + (tone ? ' ' + (tone === 'claude' ? 'clay' : tone) : '') + (size >= 48 ? ' big' : '')}
      style={{ ['--p' as string]: v, width: size, height: size, position: 'relative' }}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(v * 100)}
    >
      {children && <span className="ui-ring-label">{children}</span>}
    </span>
  );
}

/** A number that follows its value with a snappy spring (tabular figures); big jumps ease out in 400 ms. */
export function CountUp({ value, format = (n) => n.toLocaleString() }: { value: number; format?: (n: number) => string }) {
  const [shown, setShown] = useState(value);
  const s = useRef<Spring | null>(null);
  const raf = useRef(0);
  useEffect(() => {
    if (isReduced() || typeof requestAnimationFrame !== 'function') {
      setShown(value);
      return;
    }
    const from = s.current?.x ?? value;
    if (Math.abs(value - from) > 1000) {
      const t0 = performance.now();
      cancelAnimationFrame(raf.current);
      const tick = (now: number) => {
        const k = Math.min(1, (now - t0) / 400);
        const e = 1 - Math.pow(1 - k, 3);
        const x = from + (value - from) * e;
        s.current = new Spring(x, 'snappy');
        setShown(x);
        if (k < 1) raf.current = requestAnimationFrame(tick);
      };
      raf.current = requestAnimationFrame(tick);
      return () => cancelAnimationFrame(raf.current);
    }
    if (!s.current) s.current = new Spring(value, 'snappy');
    s.current.to(value);
    let last = 0;
    cancelAnimationFrame(raf.current);
    const tick = (now: number) => {
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60;
      last = now;
      s.current!.step(dt);
      setShown(s.current!.x);
      if (!s.current!.rest) raf.current = requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf.current);
  }, [value]);
  return <span className="ui-num">{format(Math.round(shown))}</span>;
}

export interface StepDef<K extends string> {
  key: K;
  label: string;
  /** A clay count (questions waiting). */
  count?: number;
}

/**
 * The organize stepper: checks on finished stages, the current stage as a pill (it slides to the next stage),
 * a clay count. A nav with aria-current="step"; finished stages can be reopened (arrow keys move between them).
 */
export function Stepper<K extends string>({
  steps,
  current,
  doneUpTo,
  onSelect,
  label = 'Stages',
}: {
  steps: StepDef<K>[];
  current: K;
  /** Index of the last finished stage (-1: none). */
  doneUpTo: number;
  onSelect?: (k: K) => void;
  label?: string;
}) {
  const ci = steps.findIndex((s) => s.key === current);
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const btns = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])')];
    const i = btns.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    btns[(i + (e.key === 'ArrowRight' ? 1 : -1) + btns.length) % btns.length]?.focus();
  };
  return (
    <nav aria-label={label} onKeyDown={onKey}>
      <ol className="ui-stepper">
        {steps.map((s, i) => {
          const done = i <= doneUpTo && i !== ci;
          const on = i === ci;
          const reachable = !!onSelect && (done || on || i <= doneUpTo + 1);
          return (
            <li key={s.key} style={{ display: 'flex', alignItems: 'center' }}>
              {i > 0 && (
                <span className="ui-step-line" aria-hidden="true">
                  <m.i initial={false} animate={{ scaleX: i - 1 <= doneUpTo ? 1 : 0 }} transition={snappy} />
                </span>
              )}
              <button
                type="button"
                className={'ui-step' + (done ? ' done' : '') + (on ? ' on' : '') + (reachable && !on ? ' reachable' : '')}
                aria-current={on ? 'step' : undefined}
                disabled={!reachable}
                onClick={() => reachable && onSelect?.(s.key)}
              >
                {on && <m.span layoutId={`stepper-${label}`} className="ui-step-bg" transition={snappy} />}
                <span className="n">
                  {done ? (
                    <m.span initial={{ scale: 0.6 }} animate={{ scale: 1 }} transition={bouncy} style={{ display: 'grid' }}>
                      <Icon name="check" size={12} strokeWidth={2.4} />
                    </m.span>
                  ) : (
                    i + 1
                  )}
                </span>
                <span>{s.label}</span>
                {!!s.count && (
                  <m.span key={s.count} className="q" initial={{ scale: 0.6 }} animate={{ scale: 1 }} transition={bouncy} aria-label={`${s.count} waiting`}>
                    {s.count}
                  </m.span>
                )}
                {done && <span className="ui-sr">(done)</span>}
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
