import type React from 'react';
import { entryMap, getState, openSheet, set, toast } from './store';
import { baseName, parentOf } from './util';

const MIME = 'application/x-nasb-paths';

/** The NAS items being dragged right now (dataTransfer is unreadable during dragover). */
export const drag = { paths: [] as string[], active: false };

let ghost: HTMLDivElement | null = null;
function ghostEl(): HTMLDivElement {
  if (ghost) return ghost;
  ghost = document.createElement('div');
  ghost.className = 'drag-ghost';
  document.body.appendChild(ghost);
  return ghost;
}

export function startDrag(e: React.DragEvent, path: string) {
  const s = getState();
  const paths = s.selection.has(path) ? [...s.selection] : [path];
  drag.paths = paths;
  drag.active = true;
  e.dataTransfer.effectAllowed = 'copyMove';
  e.dataTransfer.setData(MIME, JSON.stringify(paths));
  e.dataTransfer.setData('text/plain', paths.join('\n'));
  const g = ghostEl();
  const dirs = paths.filter((p) => entryMap.get(p)?.type === 'dir').length;
  const label = paths.length === 1 ? baseName(paths[0]) : `${paths.length} items`;
  g.innerHTML = '';
  const stack = document.createElement('span');
  stack.className = 'drag-ghost-stack' + (paths.length > 1 ? ' multi' : '') + (dirs === paths.length ? ' dirs' : '');
  const text = document.createElement('span');
  text.className = 'drag-ghost-label';
  text.textContent = label;
  g.append(stack, text);
  if (paths.length > 1) {
    const badge = document.createElement('span');
    badge.className = 'drag-ghost-badge';
    badge.textContent = String(paths.length);
    g.append(badge);
  }
  e.dataTransfer.setDragImage(g, 14, 14);
}

export function endDrag() {
  drag.active = false;
  drag.paths = [];
  if (getState().dropTarget) set({ dropTarget: null });
}

export function canDrop(dest: string, paths: string[], copy: boolean): boolean {
  if (!paths.length) return false;
  for (const p of paths) if (dest === p || dest.startsWith(p + '/')) return false;
  if (!copy && paths.every((p) => parentOf(p) === dest)) return false;
  return true;
}

const isExternal = (e: React.DragEvent | DragEvent) => !drag.active && !!e.dataTransfer?.types.includes('Files');

let springTimer: ReturnType<typeof setTimeout> | undefined;
let springPath: string | null = null;

/** Props that make an element a drop target for `dest`. `spring` runs after hovering a while. */
export function dropProps(dest: string, spring?: () => void) {
  return {
    onDragOver(e: React.DragEvent) {
      if (isExternal(e)) return; // the window handler shows the hint
      if (!drag.active) return;
      const copy = e.altKey;
      if (!canDrop(dest, drag.paths, copy)) {
        e.dataTransfer.dropEffect = 'none';
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = copy ? 'copy' : 'move';
      if (getState().dropTarget !== dest) set({ dropTarget: dest });
      if (spring && springPath !== dest) {
        clearTimeout(springTimer);
        springPath = dest;
        springTimer = setTimeout(() => {
          if (getState().dropTarget === dest) spring();
        }, 750);
      }
    },
    onDragLeave(e: React.DragEvent) {
      const rel = e.relatedTarget as Node | null;
      if (rel && (e.currentTarget as Node).contains(rel)) return;
      if (getState().dropTarget === dest) set({ dropTarget: null });
      if (springPath === dest) {
        clearTimeout(springTimer);
        springPath = null;
      }
    },
    onDrop(e: React.DragEvent) {
      if (isExternal(e)) return;
      e.preventDefault();
      e.stopPropagation();
      clearTimeout(springTimer);
      springPath = null;
      const paths = drag.paths.length ? drag.paths : safeParse(e.dataTransfer.getData(MIME));
      const copy = e.altKey;
      set({ dropTarget: null });
      drag.active = false;
      if (!canDrop(dest, paths, copy)) return;
      openSheet({ action: { type: copy ? 'copy' : 'move', sources: paths, dest }, x: e.clientX, y: e.clientY });
    },
  };
}

function safeParse(s: string): string[] {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Window-level: files dragged in from the OS get a gentle hint instead of opening in the tab. */
export function installExternalDropGuard() {
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  window.addEventListener('dragover', (e) => {
    if (!isExternal(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
    if (!getState().externalDrag) set({ externalDrag: true });
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => set({ externalDrag: false }), 400);
  });
  window.addEventListener('drop', (e) => {
    if (!isExternal(e)) return;
    e.preventDefault();
    set({ externalDrag: false });
    toast('Only items from this browser can be dropped here', { tone: 'info' });
  });
  window.addEventListener('dragend', endDrag);
}
