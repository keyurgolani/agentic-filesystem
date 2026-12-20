// A tidy inside Files (the agentic surface): the organization works in the real folder instead of taking over the
// screen. Understand and Clarify are a conversation in a tray at the foot of the folder, one question at a time,
// with the files a question decides lit in the list above. "Review it side by side" folds the tray into the floating
// bar and the folder turns into the before-and-after split (Propose, Refine, Apply, Done). The bar opens back into
// the tray, shrunk or full width, at any step; Esc folds it again. Desktop only: a phone keeps its sheets and deck.
//   TidyCtx     a frame knows it is in the tray (Clarify asks one question at a time there)
//   TidyFolder  the real folder (its list, icons or photos view), kept on the organization's folder
//   LitRows     the rows a question is about, lit in the folder
//   Tray        the material: shrunk (about 720 px, centred) or full width (about 60% of the height)
//   FloatingBar the tray's collapsed form: status, the totals, the next step, and Open the tray
import { isWorking } from '../../shell/TidyBar';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { m } from 'motion/react';
import { ClaudeMark, Icon } from '../../icons';
import { Button, IconButton } from '../../ui';
import { gentle, fade, useReduced } from '../../motion';
import { getState as getMain, subscribeMain, navigate, set as setMain } from '../../store';
import { lsGet, lsSet } from '../../util';
import { BrowseBody } from '../../shell/Browse';
import { browse, type Organization } from '../../shell/v2store';

export type TraySize = 'shrunk' | 'full' | 'bar';
export interface Tidy {
  inTray: boolean;
  size: TraySize;
  setSize: (s: TraySize) => void;
  /** The paths the active question is about (lit in the folder). */
  setLit: (paths: string[]) => void;
}
export const TidyCtx = createContext<Tidy>({ inTray: false, size: 'bar', setSize: () => {}, setLit: () => {} });
export const useTidy = () => useContext(TidyCtx);

/** The organization's folder, as Browse shows it. Opening another folder from here leaves for Browse, where the
 * floating bar follows (shell/TidyBar.tsx). */
export function TidyFolder({ org }: { org: Organization }) {
  const folder = org.scope.folders[0];
  useEffect(() => {
    const keep = location.hash;
    setMain({ feature: 'files' });
    if (getMain().cwd !== folder || !getMain().listings[folder]) navigate(folder, { push: false });
    // The store keeps the folder in the address; the organization's address stays.
    history.replaceState(null, '', keep);
    const un = subscribeMain(() => {
      const c = getMain().cwd;
      if (c && c !== folder) browse(c);
    });
    return () => void un();
  }, [folder]);
  return (
    <div className="tidy-folder view-area" aria-label={`The folder ${folder.split('/').pop()}`}>
      <BrowseBody search={false} />
    </div>
  );
}

/** Light the rows of the active question (any view: list rows, tiles and photos all carry data-path), and bring the
 * first into view above the tray. */
export function LitRows({ paths }: { paths: string[] }) {
  const key = paths.slice(0, 400).join('\n');
  useEffect(() => {
    if (!paths.length) return;
    const t = setTimeout(() => {
      const el = document.querySelector(`.tidy-folder [data-path="${CSS.escape(paths[0])}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    }, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  if (!paths.length) return null;
  const sel = paths
    .slice(0, 400)
    .map((p) => `.tidy-folder [data-path="${CSS.escape(p)}"]`)
    .join(',\n');
  // Lit rows take Claude's tint with a clay edge, and a light sweeps across them once as they light up.
  return (
    <style>{`${sel} { background: linear-gradient(100deg, transparent 30%, color-mix(in oklab, var(--glow-2) 30%, transparent) 50%, transparent 70%) 120% 0 / 250% 100% no-repeat, color-mix(in oklab, var(--claude-3) 75%, transparent) !important; box-shadow: inset 3px 0 0 var(--claude-9), 0 0 0 1px color-mix(in oklab, var(--claude-6) 60%, transparent); animation: tidy-lit 1.1s var(--spring-effects) both; }`}</style>
  );
}

const TRAY_LABEL: Record<TraySize, string> = { shrunk: 'Shrunk tray', full: 'Full-width tray', bar: 'Floating bar' };

export function Tray({ org, size, setSize, title, status, children, foot }: { org: Organization; size: Exclude<TraySize, 'bar'>; setSize: (s: TraySize) => void; title: ReactNode; status?: ReactNode; children: ReactNode; foot?: ReactNode }) {
  const reduced = useReduced();
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea, [contenteditable="true"], [role="menu"], [role="dialog"]')) return;
      if (document.querySelector('.menu, .ui-layer [role="dialog"]')) return;
      e.preventDefault();
      setSize('bar');
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [setSize]);
  return (
    <m.section
      ref={ref}
      layoutId={`tidy-${org.id}`}
      className={'tidy-tray ' + size + (isWorking(org) ? ' working' : '')}
      role="region"
      aria-label={TRAY_LABEL[size]}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 24, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={reduced ? fade : gentle}
    >
      <header className="tidy-tray-h">
        <span className="tidy-spark" aria-hidden="true">
          <ClaudeMark size={14} />
        </span>
        <div className="tidy-tray-t">
          <b className="ui-ell">{title}</b>
          {status && <span className="ui-ell">{status}</span>}
        </div>
        <span className="tidy-tray-kind">{TRAY_LABEL[size]}</span>
        <Button size="sm" variant="ghost" onClick={() => setSize(size === 'full' ? 'shrunk' : 'full')}>
          {size === 'full' ? 'Shrink' : 'Full width'}
        </Button>
        <IconButton icon="chevronDown" size="sm" label="Collapse to the bar (Esc)" onClick={() => setSize('bar')} />
      </header>
      <div className="tidy-tray-b">{children}</div>
      {foot && <footer className="tidy-tray-f">{foot}</footer>}
    </m.section>
  );
}

/** The tray folded: one bar nobody can miss, centred above the foot of the folder. It rises in once and pulses once
 * when something new needs you; it never opens the tray by itself. */
export function FloatingBar({ org, children, onOpen, openLabel = 'Open the tray' }: { org: Organization; children: ReactNode; onOpen: () => void; openLabel?: string }) {
  const reduced = useReduced();
  const needs = org.status.needs_you ? `${org.state}:${org.questions_open}:${org.revisions.length}` : '';
  const [pulse, setPulse] = useState(false);
  const last = useRef(needs);
  useEffect(() => {
    if (needs && needs !== last.current) {
      setPulse(true);
      const t = setTimeout(() => setPulse(false), 1400);
      last.current = needs;
      return () => clearTimeout(t);
    }
    last.current = needs;
  }, [needs]);
  const [hint, setHint] = useState(() => !lsGet<boolean>('afs.tidy.hint', false));
  return (
    <m.div
      layoutId={`tidy-${org.id}`}
      className={'tidy-bar' + (pulse ? ' pulse' : '') + (org.status.needs_you ? ' needs' : '') + (isWorking(org) ? ' working' : '')}
      role="region"
      aria-label="Floating bar"
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 18 }}
      animate={{ opacity: 1, y: 0 }}
      transition={reduced ? fade : gentle}
    >
      <button type="button" className="tidy-bar-open" onClick={onOpen} aria-label={openLabel} title={openLabel}>
        <span className="tidy-spark" aria-hidden="true">
          <ClaudeMark size={14} />
        </span>
        <Icon name="chevronUp" size={14} />
      </button>
      <div className="tidy-bar-in">{children}</div>
      {hint && (
        <div className="tidy-hint" role="status">
          The tray is here. Open it any time.
          <button
            type="button"
            className="ws-link"
            onClick={() => {
              lsSet('afs.tidy.hint', true);
              setHint(false);
            }}
          >
            Got it
          </button>
        </div>
      )}
    </m.div>
  );
}
