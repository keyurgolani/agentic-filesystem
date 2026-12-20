import { useEffect, useRef } from 'react';
import type React from 'react';
import type { Entry } from '../api';
import { endDrag, startDrag } from '../dnd';
import { Icon } from '../icons';
import { longPress } from '../menu';
import { commitRename, getState, navigate, openEntry, selectClick, selectOnly, set } from '../store';
import { parentOf } from '../util';

const coarse = typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;

let lastLong = 0;

/** Mouse, drag and context-menu behaviour shared by rows, tiles and column cells. A long press opens the menu on every
 * touch device (the app's own, so iOS Safari, which sends no contextmenu event, gets it too). */
export function itemHandlers(e: Entry, order: () => string[]) {
  const openAt = (x: number, y: number) => {
    lastLong = Date.now();
    if (!getState().selection.has(e.path)) selectOnly(e.path);
    const paths = [...getState().selection];
    set({ menu: { x, y, paths, folder: e.type === 'dir' ? e.path : parentOf(e.path), background: false } });
  };
  return {
    ...longPress(openAt),
    draggable: true,
    onMouseDown(ev: React.MouseEvent) {
      if (ev.button !== 0) return;
      const s = getState();
      if (s.renaming === e.path) return;
      const mod = ev.shiftKey || ev.metaKey || ev.ctrlKey;
      if (ev.shiftKey) ev.preventDefault(); // no text selection on shift-click
      // A plain press on an already-selected item waits for the click, so the
      // whole selection can be dragged.
      if (mod || !s.selection.has(e.path)) selectClick(e.path, ev, order());
    },
    onClick(ev: React.MouseEvent) {
      const s = getState();
      const mod = ev.shiftKey || ev.metaKey || ev.ctrlKey;
      if (mod || s.renaming === e.path) return;
      if (Date.now() - lastLong < 800) return; // the click that ends a long press: the menu stays open
      if (coarse && e.type === 'dir') return navigate(e.path);
      if (s.selection.size > 1 && s.selection.has(e.path)) selectOnly(e.path);
    },
    onDoubleClick(ev: React.MouseEvent) {
      if (ev.shiftKey || ev.metaKey || ev.ctrlKey) return;
      openEntry(e);
    },
    onContextMenu(ev: React.MouseEvent) {
      ev.preventDefault();
      ev.stopPropagation();
      if (Date.now() - lastLong < 1000) return; // Android's own long-press event after ours
      if (!getState().selection.has(e.path)) selectOnly(e.path);
      const paths = [...getState().selection];
      set({ menu: { x: ev.clientX, y: ev.clientY, paths, folder: e.type === 'dir' ? e.path : parentOf(e.path), background: false } });
    },
    onDragStart(ev: React.DragEvent) {
      if (getState().renaming === e.path) return ev.preventDefault();
      startDrag(ev, e.path);
    },
    onDragEnd: endDrag,
  };
}

export function RenameInput({ entry, className }: { entry: Entry; className?: string }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    const dot = entry.type === 'dir' ? -1 : entry.name.lastIndexOf('.');
    el.setSelectionRange(0, dot > 0 ? dot : entry.name.length);
  }, [entry]);
  return (
    <input
      ref={ref}
      className={'rename-input ' + (className ?? '')}
      defaultValue={entry.name}
      spellCheck={false}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          void commitRename(entry.path, (e.target as HTMLInputElement).value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          set({ renaming: null });
        }
      }}
      onBlur={() => getState().renaming === entry.path && set({ renaming: null })}
      aria-label={`New name for ${entry.name}`}
    />
  );
}

export function PendingBadge({ compact }: { compact?: boolean }) {
  return (
    <span className={'pending-badge' + (compact ? ' compact' : '')} title="Waiting for Claude">
      <Icon name="clock" size={11} />
      {!compact && <span>Waiting for Claude</span>}
    </span>
  );
}

export const specialOf = (e: Entry) => (e.type === 'dir' && e.name === '#recycle' ? ('recycle' as const) : null);
