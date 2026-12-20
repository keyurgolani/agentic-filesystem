import { useState } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { ClaudeMark, Icon } from '../icons';
import { gentle, snappy } from '../motion';

export interface ToastAction {
  label: string;
  run: () => void;
  keep?: boolean;
}
export interface ToastItem {
  id: number;
  text: string;
  detail?: string;
  tone?: 'info' | 'ok' | 'warn' | 'claude';
  busy?: boolean;
  action?: ToastAction;
  actions?: ToastAction[];
  /** How long it stays (ms): drives the Undo countdown ring. */
  total?: number;
  /** Changes when the timer restarts (the ring starts over). */
  timerKey?: number;
}

const MAX = 3;

/**
 * Toasts, bottom centre (Sonner-style): at most three, stacked behind the newest with an 8 px offset and 0.05 scale per
 * level; hover or focus expands the stack and pauses every timer (and the Undo ring). Enter 16 px from below, leave
 * 12 px down (exit is faster). Never carries questions; role=status so screen readers hear it, and Undo is reachable by
 * Tab and ⌘Z.
 */
export function Toaster({ toasts, onDismiss, onPause, onResume }: { toasts: ToastItem[]; onDismiss: (id: number) => void; onPause?: () => void; onResume?: () => void }) {
  const shown = toasts.slice(-MAX);
  const [open, setOpen] = useState(false);
  const expand = (v: boolean) => {
    setOpen(v);
    if (v) onPause?.();
    else onResume?.();
  };
  return (
    <div
      className={'ui-toasts ui-root' + (open ? ' open' : '')}
      role="region"
      aria-label="Notifications"
      onMouseEnter={() => expand(true)}
      onMouseLeave={() => expand(false)}
      onFocus={() => expand(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && expand(false)}
    >
      <AnimatePresence initial={false}>
        {shown.map((t, i) => {
          const depth = shown.length - 1 - i;
          return (
            <m.div
              key={t.id}
              layout="position"
              className="ui-toast-slot"
              style={{ zIndex: MAX - depth }}
              initial={{ opacity: 0, y: 16, scale: 1 }}
              animate={open ? { opacity: 1, y: 0, scale: 1 } : { opacity: depth > 1 ? 0.7 : 1, y: depth * 44, scale: 1 - depth * 0.05 }}
              exit={{ opacity: 0, y: 12, transition: { duration: 0.12 } }}
              transition={snappy}
            >
              <ToastView t={t} front={depth === 0} onDismiss={() => onDismiss(t.id)} />
            </m.div>
          );
        })}
      </AnimatePresence>
    </div>
  );
}

function ToastView({ t, front, onDismiss }: { t: ToastItem; front: boolean; onDismiss: () => void }) {
  const actions = [...(t.action ? [t.action] : []), ...(t.actions ?? [])];
  const icon = t.busy ? (
    <span className="ui-spin" aria-hidden="true" />
  ) : t.tone === 'claude' ? (
    <span className="ui-toast-ic">
      <ClaudeMark size={16} />
    </span>
  ) : (
    <Icon name={t.tone === 'warn' ? 'alert' : t.tone === 'info' ? 'info' : 'check'} />
  );
  return (
    <m.div className={'ui-toast ' + (t.tone === 'claude' ? 'clay' : t.tone ?? 'ok')} role="status" aria-live="polite" aria-hidden={!front || undefined} layout="size" transition={gentle}>
      {icon}
      <div className="ui-toast-text">
        <div>{t.text}</div>
        {t.detail && <div className="t-sub">{t.detail}</div>}
      </div>
      {actions.map((a) => {
        const undo = /^undo$/i.test(a.label);
        return (
          <button
            key={a.label}
            type="button"
            className={'tbtn' + (undo ? '' : ' ghost')}
            tabIndex={front ? 0 : -1}
            onClick={() => {
              a.run();
              if (!a.keep) onDismiss();
            }}
          >
            {undo && t.total ? <span key={t.timerKey} className="cd ui-cd-run" style={{ animationDuration: `${t.total}ms` }} aria-hidden="true" /> : undo && <Icon name="undo" size={14} />}
            {a.label}
          </button>
        );
      })}
      <button type="button" className="ui-ibtn xs x" aria-label="Dismiss" tabIndex={front ? 0 : -1} onClick={onDismiss}>
        <Icon name="x" size={13} />
      </button>
    </m.div>
  );
}
