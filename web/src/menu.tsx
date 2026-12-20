// One context menu for every element: right-click, long press on phones, keyboard navigation (Lagoon 2, COMPONENTS §9):
// an optional title row, sections, shortcuts, submenus (opened after a short hover or →, with a grace period so a
// diagonal move doesn't close them), type-ahead, and the highlighted row in solid teal.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type React from 'react';
import { Icon } from './icons';
import { getState, set, useStore } from './store';

export interface MItem {
  label: string;
  icon?: string;
  /** A shortcut shown on the right (Space, F2, ⌘J). */
  hint?: string;
  danger?: boolean;
  /** Claude's own action (clay text and spark). */
  claude?: boolean;
  disabled?: boolean;
  /** Why it is disabled (a tooltip). */
  why?: string;
  checked?: boolean;
  /** A small tag after the label ("Suggested"). */
  tag?: string;
  run: () => void;
  /** A submenu instead of an action. */
  sub?: MGroups;
  /** A heading for the submenu ("Organize Trip photos 2019"). */
  subTitle?: string;
  /** Fine print at the bottom of the submenu. */
  subNote?: string;
}
export type MGroups = (MItem | null | false | undefined)[][];

export interface CtxMenu {
  x: number;
  y: number;
  title?: string;
  /** A title row with a thumbnail, the name and "kind · count" (file and folder menus). */
  head?: { thumb?: ReactNode; name: string; meta?: string };
  groups: MItem[][];
}

const clean = (g: MGroups): MItem[][] => g.map((x) => x.filter((i): i is MItem => !!i)).filter((x) => x.length);

/** Open a menu at a point (a mouse event or coordinates). */
export function openMenu(at: { clientX: number; clientY: number } | { x: number; y: number }, groups: MGroups, title?: string) {
  const x = 'clientX' in at ? at.clientX : at.x;
  const y = 'clientY' in at ? at.clientY : at.y;
  const g = clean(groups);
  if (!g.length) return;
  set({ ctx: { x, y, title, groups: g }, menu: null });
}
export const closeMenu = () => getState().ctx && set({ ctx: null });

/** Long press (touch) after 480 ms without moving: calls back with the press point. */
export function longPress(on: (x: number, y: number) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let start: { x: number; y: number } | null = null;
  return {
    onTouchStart(e: React.TouchEvent) {
      const t = e.touches[0];
      start = { x: t.clientX, y: t.clientY };
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (start) {
          navigator.vibrate?.(8);
          on(start.x, start.y);
        }
        start = null;
      }, 480);
    },
    onTouchMove(e: React.TouchEvent) {
      const t = e.touches[0];
      if (start && Math.hypot(t.clientX - start.x, t.clientY - start.y) > 10) {
        clearTimeout(timer);
        start = null;
      }
    },
    onTouchEnd() {
      clearTimeout(timer);
      start = null;
    },
  };
}

/** Props that give an element a context menu (right-click and long press). */
export function ctxProps(build: () => MGroups, title?: string | (() => string | undefined)) {
  const t = () => (typeof title === 'function' ? title() : title);
  return {
    onContextMenu(e: React.MouseEvent) {
      e.preventDefault();
      e.stopPropagation();
      openMenu(e, build(), t());
    },
    ...longPress((x, y) => openMenu({ x, y }, build(), t())),
  };
}

let menuSeq = 0;

/** One panel: the root menu or a submenu. Keyboard: ↑↓ Home End, Enter or Space runs, → opens a submenu, ← or Esc
 * closes it (Esc on the root closes the menu), type-ahead jumps to the next item starting with the letter. */
function Panel({
  groups,
  x,
  y,
  title,
  head,
  subTitle,
  subNote,
  onRun,
  onClose,
  onBack,
  anchorLeft,
  level,
}: {
  groups: MItem[][];
  x: number;
  y: number;
  title?: string;
  head?: CtxMenu['head'];
  subTitle?: string;
  subNote?: string;
  onRun: (it: MItem) => void;
  onClose: () => void;
  onBack?: () => void;
  /** For a submenu: the parent's left edge, so it can open to the left when there is no room on the right. */
  anchorLeft?: number;
  level: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [active, setActive] = useState(level > 0 ? 0 : -1);
  const [sub, setSub] = useState<{ i: number; x: number; y: number; left: number } | null>(null);
  const [id] = useState(() => ++menuSeq);
  const openT = useRef<ReturnType<typeof setTimeout>>(undefined);
  const closeT = useRef<ReturnType<typeof setTimeout>>(undefined);
  const flat = groups.flat();

  useLayoutEffect(() => {
    if (!ref.current) return;
    const r = ref.current.getBoundingClientRect();
    let nx = x;
    if (nx + r.width > window.innerWidth - 8) nx = anchorLeft != null ? Math.max(8, anchorLeft - r.width + 4) : window.innerWidth - r.width - 8;
    const ny = y + r.height > window.innerHeight - 8 ? Math.max(8, level ? window.innerHeight - r.height - 8 : y - r.height) : y;
    setPos({ x: Math.max(8, nx), y: ny });
  }, [x, y, anchorLeft, level, groups]);
  const placed = !!pos;
  useLayoutEffect(() => {
    if (placed) ref.current?.focus({ preventScroll: true });
  }, [placed]);
  useEffect(() => () => (clearTimeout(openT.current), clearTimeout(closeT.current)), []);

  const openSub = (i: number, focus: boolean) => {
    const el = ref.current?.querySelector<HTMLElement>(`#mi-${id}-${i}`);
    const r = el?.getBoundingClientRect();
    const pr = ref.current?.getBoundingClientRect();
    if (!r || !pr) return;
    setSub({ i, x: pr.right - 4, y: r.top - 6, left: pr.left });
    if (!focus) return;
  };
  const enter = (i: number) => {
    setActive(i);
    clearTimeout(openT.current);
    clearTimeout(closeT.current);
    const it = flat[i];
    if (it?.sub && !it.disabled) openT.current = setTimeout(() => openSub(i, false), 120);
    else if (sub && sub.i !== i) closeT.current = setTimeout(() => setSub(null), 260);
  };
  const activate = (i: number) => {
    const it = flat[i];
    if (!it || it.disabled) return;
    if (it.sub) return openSub(i, true);
    onRun(it);
  };

  let k = -1;
  return (
    <>
      <div
        className={'menu' + (level ? ' sub' : '') + (head ? ' has-head' : '')}
        ref={ref}
        role="menu"
        aria-label={subTitle ?? head?.name ?? title ?? 'Menu'}
        aria-activedescendant={active >= 0 ? `mi-${id}-${active}` : undefined}
        tabIndex={-1}
        style={{ left: pos?.x ?? x, top: pos?.y ?? y, visibility: pos ? 'visible' : 'hidden' }}
        onMouseDown={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
        onMouseEnter={() => clearTimeout(closeT.current)}
        onKeyDown={(e) => {
          if (sub) return; // the submenu has the keys
          const next = (d: number) => {
            let i = active;
            for (let n = 0; n < flat.length; n++) {
              i = (i + d + flat.length) % flat.length;
              if (!flat[i].disabled) return setActive(i);
            }
          };
          if (e.key === 'ArrowDown') next(1);
          else if (e.key === 'ArrowUp') next(-1);
          else if (e.key === 'Home') setActive(0);
          else if (e.key === 'End') setActive(flat.length - 1);
          else if (e.key === 'Enter' || e.key === ' ') activate(active);
          else if (e.key === 'ArrowRight' && flat[active]?.sub) openSub(active, true);
          else if ((e.key === 'ArrowLeft' || e.key === 'Escape') && onBack) onBack();
          else if (e.key === 'Escape' || e.key === 'Tab') onClose();
          else {
            const ch = e.key.length === 1 ? e.key.toLowerCase() : '';
            const i = ch ? flat.findIndex((it, j) => j > active && it.label.toLowerCase().startsWith(ch)) : -1;
            const j = i >= 0 ? i : ch ? flat.findIndex((it) => it.label.toLowerCase().startsWith(ch)) : -1;
            if (j < 0) return;
            setActive(j);
          }
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        {head && (
          <div className="menu-head">
            {head.thumb && <span className="th">{head.thumb}</span>}
            <span className="tx">
              <b>{head.name}</b>
              {head.meta && <small>{head.meta}</small>}
            </span>
          </div>
        )}
        {!head && title && level === 0 && <div className="menu-title">{title}</div>}
        {subTitle && <div className="menu-h">{subTitle}</div>}
        {groups.map((g, gi) => (
          <div key={gi} className="menu-group" role="group">
            {g.map((it) => {
              k++;
              const idx = k;
              return (
                <button
                  key={it.label + idx}
                  id={`mi-${id}-${idx}`}
                  tabIndex={-1}
                  role={it.checked != null ? 'menuitemcheckbox' : 'menuitem'}
                  aria-checked={it.checked ?? undefined}
                  aria-disabled={it.disabled || undefined}
                  aria-haspopup={it.sub ? 'menu' : undefined}
                  aria-expanded={it.sub ? sub?.i === idx : undefined}
                  title={it.disabled ? it.why : undefined}
                  className={'menu-item' + (it.danger ? ' danger' : '') + (it.claude ? ' clay' : '') + (active === idx ? ' active' : '') + (it.disabled ? ' disabled' : '') + (sub?.i === idx ? ' open' : '')}
                  onMouseEnter={() => enter(idx)}
                  onClick={() => activate(idx)}
                >
                  {it.checked != null ? <Icon name={it.checked ? 'check' : 'blank'} size={16} /> : <Icon name={it.icon ?? 'blank'} size={16} />}
                  <span className="lb">{it.label}</span>
                  {it.tag && <span className="tg">{it.tag}</span>}
                  {it.sub ? <Icon name="chevron" size={12} className="chev" /> : it.hint && <kbd>{it.hint}</kbd>}
                </button>
              );
            })}
          </div>
        ))}
        {subNote && <p className="menu-note">{subNote}</p>}
      </div>
      {sub && flat[sub.i]?.sub && (
        <Panel
          groups={clean(flat[sub.i].sub!)}
          x={sub.x}
          y={sub.y}
          anchorLeft={sub.left}
          subTitle={flat[sub.i].subTitle}
          subNote={flat[sub.i].subNote}
          onRun={onRun}
          onClose={onClose}
          onBack={() => {
            const i = sub.i;
            setSub(null);
            setActive(i);
            ref.current?.focus({ preventScroll: true });
          }}
          level={level + 1}
        />
      )}
    </>
  );
}

/** The renderer every menu shares. */
export function MenuView({ m, onClose }: { m: CtxMenu; onClose: () => void }) {
  const layer = useRef<HTMLDivElement>(null);
  // A long press opens the menu under the finger; the browser's compatibility mouse events when the finger lifts
  // land on the layer. They must not close the menu that just opened.
  const opened = useRef(Date.now());
  useEffect(() => {
    opened.current = Date.now();
  }, [m]);
  const outside = () => {
    if (Date.now() - opened.current < 900) return;
    onClose();
  };
  // Focus goes back where it was when the menu closes (Esc, Tab, a click outside), unless an item moved it on purpose.
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const el = layer.current;
    return () => {
      const now = document.activeElement;
      if (prev && prev !== document.body && (!now || now === document.body || el?.contains(now))) prev.focus?.({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const run = (it: MItem) => {
    if (it.disabled) return;
    onClose();
    it.run();
  };
  return (
    <div
      className="menu-layer"
      ref={layer}
      role="dialog"
      aria-label={m.head?.name ?? m.title ?? 'Menu'}
      onMouseDown={outside}
      onContextMenu={(e) => (e.preventDefault(), outside())}
      onTouchStart={(e) => e.target === e.currentTarget && outside()}
    >
      <Panel key={`${m.x},${m.y}`} groups={m.groups} x={m.x} y={m.y} title={m.title} head={m.head} onRun={run} onClose={onClose} level={0} />
    </div>
  );
}

/** The layer for generic menus (file menus render through MenuView too). */
export function MenuLayer() {
  const m = useStore((s) => s.ctx);
  if (!m) return null;
  return <MenuView m={m} onClose={() => set({ ctx: null })} />;
}
