// Shared Photos pieces: folder chips, photo tiles, a virtual grid, small formatters.
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type React from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Icon } from '../icons';
import { thumbSrc, type PCategory, type PPhoto, type PThumb } from './papi';
import { ctxProps, type MGroups } from '../menu';
import { reveal, setFeature, toast } from '../store';
import { copyText } from '../util';
import { assign, getP, notDuplicate } from './pstore';

/** Right-click (or long-press) on a photo: open, file it (1-9), show it in Files, or say it is not a duplicate. */
function tileMenu(p: PPhoto, onOpen: (p: PPhoto) => void): MGroups {
  const s = getP();
  const ids = s.selected.has(p.id) && s.selected.size > 1 ? [...s.selected] : [p.id];
  const many = ids.length > 1 ? ` ${ids.length} photos` : '';
  const cats = s.categories.filter((c) => c.key !== p.assigned).slice(0, 12);
  const g: MGroups = [
    [
      { label: 'Open', icon: 'eye', run: () => onOpen(p) },
      { label: 'Show in Files', icon: 'open', run: () => (setFeature('files'), reveal(p.path)) },
      { label: 'Copy path', icon: 'clipboard', run: () => toast(copyText(p.path) ? 'Path copied' : 'Could not copy', { tone: 'ok', ms: 2000 }) },
    ],
    cats.map((c) => ({ label: `Move${many} to ${c.name}`, icon: 'move', hint: c.hotkey != null ? String(c.hotkey) : undefined, run: () => void assign(ids, c.key, 'move') })),
  ];
  if (p.dup === 'extra' || (p.assigned === 'duplicates' && !p.dup))
    g.push([{ label: p.dup === 'extra' ? 'Not a duplicate: keep this copy' : 'Not a duplicate: bring it back', icon: 'undo', run: () => void notDuplicate(p) }]);
  if (p.labelled) g.push([{ label: 'Remove my label', icon: 'x', run: () => void assign([p.id], null) }]);
  return g;
}

export const UNSURE = 'unsure';
export const DUPLICATES = 'duplicates';

export const SPECIAL: Record<string, { name: string; color: string; description: string }> = {
  unsure: { name: 'Unsure', color: 'var(--cat-unsure)', description: 'Below the confidence threshold. Review them to teach the classifier.' },
  duplicates: { name: 'Duplicates', color: 'var(--cat-dup)', description: 'Spare copies: exact and near-identical. The best copy stays in its folder.' },
};

export function catName(key: string, cats: PCategory[]): string {
  return cats.find((c) => c.key === key)?.name ?? SPECIAL[key]?.name ?? key;
}
export function catColor(key: string, cats: PCategory[]): string {
  return cats.find((c) => c.key === key)?.color ?? SPECIAL[key]?.color ?? 'var(--text-3)';
}

export const pct = (x: number) => `${Math.round(x * 100)}%`;
export const plural = (n: number, w: string, ws = w + 's') => `${n.toLocaleString()} ${n === 1 ? w : ws}`;

export function CatChip({ k, cats, small, hotkey }: { k: string; cats: PCategory[]; small?: boolean; hotkey?: boolean }) {
  const c = cats.find((x) => x.key === k);
  return (
    <span className={'cat-chip' + (small ? ' sm' : '')} style={{ '--c': catColor(k, cats) } as React.CSSProperties}>
      <i />
      {catName(k, cats)}
      {hotkey && c?.hotkey != null && <kbd>{c.hotkey}</kbd>}
    </span>
  );
}

/** A thumbnail that fades in when loaded. */
export const Thumb = memo(function Thumb({ p, className }: { p: PThumb; className?: string }) {
  const [ready, setReady] = useState(false);
  return (
    <img
      className={'p-thumb' + (ready ? ' ready' : '') + (className ? ' ' + className : '')}
      src={thumbSrc(p.sha1)}
      alt=""
      loading="lazy"
      decoding="async"
      draggable={false}
      onLoad={() => setReady(true)}
    />
  );
});

const SOURCE: Record<string, { icon: string; label: string }> = {
  rule: { icon: 'check', label: 'Rule' },
  screen: { icon: 'sparkle', label: 'Screen check' },
  'zero-shot': { icon: 'sparkle', label: 'Zero-shot' },
  head: { icon: 'target', label: 'Trained classifier' },
  label: { icon: 'pencil', label: 'Your label' },
};

export interface TileProps {
  p: PPhoto;
  cats: PCategory[];
  selected: boolean;
  focused: boolean;
  showSuggestion?: boolean;
  onPointer: (e: React.MouseEvent, p: PPhoto) => void;
  onOpen: (p: PPhoto) => void;
  onDragStart?: (e: React.DragEvent, p: PPhoto) => void;
}

export const PhotoTile = memo(function PhotoTile({ p, cats, selected, focused, showSuggestion, onPointer, onOpen, onDragStart }: TileProps) {
  const src = SOURCE[p.source] ?? SOURCE['zero-shot'];
  const sugg = p.vlm?.folder_key || p.suggestion;
  return (
    <div
      className={'p-tile' + (selected ? ' selected' : '') + (focused ? ' focused' : '')}
      data-id={p.id}
      role="gridcell"
      aria-selected={selected}
      draggable={!!onDragStart}
      onDragStart={onDragStart ? (e) => onDragStart(e, p) : undefined}
      onMouseDown={(e) => onPointer(e, p)}
      onDoubleClick={() => onOpen(p)}
      title={p.path}
      {...ctxProps(() => tileMenu(p, onOpen), p.name)}
    >
      <div className="p-tile-img">
        <Thumb p={p} />
        <div className="p-tile-badges">
          {p.dup === 'extra' && <span className="p-badge dup">Copy</span>}
          {p.stack > 1 && (
            <span className={'p-badge stack' + (p.stack_top ? ' top' : '')} title={p.stack_top ? 'Top pick of a stack of similar shots' : 'Similar shots'}>
              <Icon name={p.stack_top ? 'star' : 'layers'} size={10} fill={p.stack_top} /> {p.stack}
            </span>
          )}
        </div>
        <button className="p-tile-open" aria-label="Open" onMouseDown={(e) => e.stopPropagation()} onClick={() => onOpen(p)}>
          <Icon name="eye" size={13} />
        </button>
      </div>
      <div className="p-tile-meta">
        {showSuggestion ? (
          <span className="p-tile-sugg" style={{ '--c': catColor(sugg, cats) } as React.CSSProperties}>
            <i />
            {catName(sugg, cats)}
            <b>{pct(p.confidence)}</b>
          </span>
        ) : (
          <span className="p-tile-conf" title={`${src.label} · ${pct(p.confidence)} confident`}>
            <Icon name={src.icon} size={10} />
            <span className="p-conf-bar">
              <span style={{ width: pct(Math.max(0.04, p.confidence)) }} />
            </span>
            <b>{pct(p.confidence)}</b>
          </span>
        )}
        <span className="p-tile-tags">{(p.vlm?.tags?.length ? p.vlm.tags : p.tags).slice(0, 3).join(' · ')}</span>
      </div>
    </div>
  );
});

/** Columns for a container width. */
export function useColumns(el: HTMLElement | null, min = 168) {
  const [w, setW] = useState(800);
  useLayoutEffect(() => {
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, [el]);
  const cols = Math.max(2, Math.floor((w - 24) / min));
  return { cols, width: w };
}

/**
 * A virtualised grid of photos fetched in pages. `fetchPage(offset, limit)` returns the total and
 * the items; rows are rendered only when visible.
 */
export function usePagedPhotos(key: string, fetchPage: (offset: number, limit: number) => Promise<{ total: number; items: PPhoto[] }>) {
  const [total, setTotal] = useState<number | null>(null);
  const [items, setItems] = useState<(PPhoto | undefined)[]>([]);
  const loading = useRef(new Set<number>());
  const gen = useRef(0);
  useEffect(() => {
    gen.current++;
    loading.current = new Set();
    setTotal(null);
    setItems([]);
    const g = gen.current;
    void fetchPage(0, 120).then((r) => {
      if (g !== gen.current) return;
      setTotal(r.total);
      const arr: (PPhoto | undefined)[] = new Array(r.total);
      r.items.forEach((it, i) => (arr[i] = it));
      setItems(arr);
    }, () => g === gen.current && setTotal(0));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const ensure = (from: number, to: number) => {
    const page = 120;
    for (let start = Math.floor(from / page) * page; start <= to; start += page) {
      if (loading.current.has(start)) continue;
      if (items.slice(start, Math.min(start + page, to + 1)).every(Boolean)) continue;
      loading.current.add(start);
      const g = gen.current;
      void fetchPage(start, page).then((r) => {
        if (g !== gen.current) return;
        setItems((cur) => {
          const next = cur.slice();
          r.items.forEach((it, i) => (next[start + i] = it));
          return next;
        });
      });
    }
  };
  return { total, items, ensure, setItems };
}

export function VirtualGrid({
  items,
  total,
  ensure,
  render,
  min = 168,
  rowExtra = 46,
  scrollRef,
  onScrollTo,
}: {
  items: (PPhoto | undefined)[];
  total: number;
  ensure: (from: number, to: number) => void;
  render: (p: PPhoto, index: number) => React.ReactNode;
  min?: number;
  rowExtra?: number;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  onScrollTo?: (fn: (index: number) => void, cols: number) => void;
}) {
  // The scroll container can mount in the same commit as this grid, before its ref is set:
  // find it from the grid's own element instead.
  const self = useRef<HTMLDivElement>(null);
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => setEl(scrollRef.current ?? self.current?.closest<HTMLDivElement>('.p-scroll') ?? null), [scrollRef]);
  const { cols, width } = useColumns(el, min);
  const tile = Math.floor((width - 24 - (cols - 1) * 10) / cols);
  const rows = Math.ceil(total / cols);
  const v = useVirtualizer({ count: rows, getScrollElement: () => el, estimateSize: () => tile + rowExtra + 10, overscan: 3 });
  const vis = v.getVirtualItems();
  useEffect(() => {
    if (!vis.length) return;
    ensure(vis[0].index * cols, Math.min(total - 1, (vis[vis.length - 1].index + 1) * cols - 1));
  });
  useEffect(() => {
    onScrollTo?.((i) => v.scrollToIndex(Math.floor(i / cols), { align: 'auto' }), cols);
  }, [cols, onScrollTo, v]);
  return (
    <div className="p-vgrid" ref={self} style={{ height: v.getTotalSize() }} role="grid">
      {vis.map((r) => (
        <div key={r.key} className="p-vrow" style={{ transform: `translateY(${r.start}px)`, gridTemplateColumns: `repeat(${cols}, ${tile}px)` }}>
          {Array.from({ length: cols }, (_, c) => {
            const i = r.index * cols + c;
            if (i >= total) return null;
            const p = items[i];
            return p ? <div key={p.id} style={{ height: tile + rowExtra }}>{render(p, i)}</div> : <div key={'ph' + i} className="p-tile ph" style={{ height: tile + rowExtra }} />;
          })}
        </div>
      ))}
    </div>
  );
}

/** Folder rail: drop targets and buttons for moving the selection. */
export function FolderRail({
  cats,
  current,
  onAssign,
  disabled,
}: {
  cats: PCategory[];
  current?: string | null;
  onAssign: (key: string, ids?: number[]) => void;
  disabled?: boolean;
}) {
  const [over, setOver] = useState<string | null>(null);
  return (
    <div className="p-rail" aria-label="Move to folder">
      <span className="p-rail-label">Move to</span>
      {cats.map((c) => (
        <button
          key={c.key}
          className={'p-rail-item' + (over === c.key ? ' over' : '') + (current === c.key ? ' current' : '')}
          style={{ '--c': c.color } as React.CSSProperties}
          disabled={disabled}
          onClick={() => onAssign(c.key)}
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes('application/x-afs-worker')) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            setOver(c.key);
          }}
          onDragLeave={() => setOver((o) => (o === c.key ? null : o))}
          onDrop={(e) => {
            e.preventDefault();
            setOver(null);
            try {
              const ids = JSON.parse(e.dataTransfer.getData('application/x-afs-worker')) as number[];
              if (ids.length) onAssign(c.key, ids);
            } catch {
              /* not ours */
            }
          }}
          title={`${c.name}${c.hotkey != null ? ` (key ${c.hotkey})` : ''}`}
        >
          <i />
          <span>{c.name}</span>
          {c.hotkey != null && <kbd>{c.hotkey}</kbd>}
        </button>
      ))}
    </div>
  );
}

const dragGhost = (() => {
  let el: HTMLDivElement | null = null;
  return () => {
    if (!el) {
      el = document.createElement('div');
      el.className = 'p-drag-ghost';
      document.body.appendChild(el);
    }
    return el;
  };
})();

export function startPhotoDrag(e: React.DragEvent, ids: number[], first: PThumb) {
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('application/x-afs-worker', JSON.stringify(ids));
  const g = dragGhost();
  g.innerHTML = '';
  const img = document.createElement('img');
  img.src = thumbSrc(first.sha1);
  g.appendChild(img);
  if (ids.length > 1) {
    const b = document.createElement('b');
    b.textContent = String(ids.length);
    g.appendChild(b);
  }
  e.dataTransfer.setDragImage(g, 30, 30);
}

/** Number keys 1-9, 0 -> the folder with that hotkey. */
export function keyToFolder(key: string, cats: PCategory[]): string | null {
  if (!/^[0-9]$/.test(key)) return null;
  const n = Number(key);
  return cats.find((c) => c.hotkey === n)?.key ?? null;
}

export function AnimatedNumber({ value, format = (n: number) => n.toLocaleString() }: { value: number; format?: (n: number) => string }) {
  const [shown, setShown] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce || from.current === value) {
      from.current = value;
      setShown(value);
      return;
    }
    const a = from.current;
    const t0 = performance.now();
    let raf = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 450);
      const e = 1 - Math.pow(1 - k, 3);
      setShown(Math.round(a + (value - a) * e));
      if (k < 1) raf = requestAnimationFrame(step);
      else from.current = value;
    };
    raf = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(raf);
      from.current = value;
    };
  }, [value]);
  return <>{format(shown)}</>;
}

export function Empty({ icon, title, children }: { icon: string; title: string; children?: React.ReactNode }) {
  return (
    <div className="p-empty">
      <span className="p-empty-icon">
        <Icon name={icon} size={22} />
      </span>
      <strong>{title}</strong>
      {children && <div className="p-empty-body">{children}</div>}
    </div>
  );
}
