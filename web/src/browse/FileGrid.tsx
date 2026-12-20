// The grid (Lagoon 2, COMPONENTS §4): photos as thumbnails, documents as a page with a coloured label, folders that
// show the first photos inside them and how many items they hold; filter chips (All, Folders, Documents, Photos,
// Archives) and the sort above; the icon size in the status bar. Keeps the grid's behaviour: virtualised rows,
// rubber-band selection, 2-D arrow keys, inline rename, drag and drop, the item menu, long press.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { thumbUrl, type Entry } from '../api';
import { dropProps } from '../dnd';
import { Icon, KindGlyph } from '../icons';
import { getState, nav, set, setSort, useStore } from '../store';
import { fmtBytes, fmtDate, plural, sortEntries, type SortKey } from '../util';
import { itemHandlers, PendingBadge, RenameInput, specialOf } from '../components/items';
import { openMenu } from '../menu';
import { EmptyState, FilterChip, Skeleton } from '../ui';
import { useDensity } from '../shellpref';
import { FILTERS, FolderPeek, PageThumb, groupOf, isPhoto, useFolderPeek, usePhone, useTileSize, type Group } from './common';

const GAP_X = 14;
const GAP_Y = 14;
const PAD = 18;

export function FileGrid() {
  const cwd = useStore((s) => s.cwd);
  const listing = useStore((s) => s.listings[s.cwd]);
  const sort = useStore((s) => s.sort);
  const selection = useStore((s) => s.selection);
  const focus = useStore((s) => s.focus);
  const pending = useStore((s) => s.pending);
  const renaming = useStore((s) => s.renaming);
  const dropTarget = useStore((s) => s.dropTarget);
  const density = useDensity();
  const phone = usePhone();
  const size = useTileSize();
  const [filter, setFilter] = useState<'all' | Group>('all');
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);
  const [band, setBand] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  useEffect(() => setFilter('all'), [cwd]);

  const all = useMemo(() => (listing?.data ? sortEntries(listing.data.entries, sort.key, sort.dir) : []), [listing?.data, sort]);
  const entries = useMemo(() => (filter === 'all' ? all : all.filter((e) => groupOf(e) === filter)), [all, filter]);
  const counts = useMemo(() => {
    const c: Partial<Record<Group, number>> = {};
    for (const e of all) c[groupOf(e)] = (c[groupOf(e)] ?? 0) + 1;
    return c;
  }, [all]);
  const order = useMemo(() => entries.map((e) => e.path), [entries]);
  const getOrder = useCallback(() => order, [order]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const minW = phone ? Math.floor((width - PAD * 2 - GAP_X * 2) / 3) : density === 'compact' ? Math.round(size * 0.82) : size;
  const cols = Math.max(1, Math.floor((width - PAD * 2 + GAP_X) / (minW + GAP_X)));
  const tw = Math.floor((width - PAD * 2 - GAP_X * (cols - 1)) / cols);
  const vis = Math.round(Math.min(tw - 12, minW * 0.76));
  const th = vis + 62;
  const rowsCount = Math.ceil(entries.length / cols);
  useEffect(() => {
    nav.order = order;
    nav.cols = cols;
    nav.vstep = undefined;
  }, [order, cols]);

  const v = useVirtualizer({
    count: rowsCount,
    getScrollElement: () => ref.current,
    estimateSize: () => th + GAP_Y,
    overscan: 3,
    paddingStart: 8,
    paddingEnd: PAD,
  });
  useEffect(() => v.measure(), [th, v]);

  useEffect(() => {
    if (!focus) return;
    const i = order.indexOf(focus);
    if (i >= 0) v.scrollToIndex(Math.floor(i / cols), { align: 'auto' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);

  // Rubber-band selection from the grid's geometry (works with virtualisation).
  const onMouseDown = (ev: React.MouseEvent) => {
    if (ev.button !== 0) return;
    const t = ev.target as HTMLElement;
    if (t.closest('.gt, .fg-chips')) return;
    const el = ref.current!;
    const rect = el.getBoundingClientRect();
    const sx = ev.clientX - rect.left + el.scrollLeft;
    const sy = ev.clientY - rect.top + el.scrollTop;
    const additive = ev.shiftKey || ev.metaKey || ev.ctrlKey;
    const base = additive ? new Set(getState().selection) : new Set<string>();
    if (!additive) set({ selection: new Set(), anchor: null, renaming: null });
    let moved = false;
    ev.preventDefault();
    const top0 = 8;
    const move = (e: MouseEvent) => {
      const cx = e.clientX - rect.left + el.scrollLeft;
      const cy = e.clientY - rect.top + el.scrollTop;
      if (!moved && Math.abs(cx - sx) + Math.abs(cy - sy) < 4) return;
      moved = true;
      if (e.clientY > rect.bottom - 20) el.scrollTop += 14;
      else if (e.clientY < rect.top + 20) el.scrollTop -= 14;
      const x0 = Math.min(sx, cx);
      const y0 = Math.min(sy, cy);
      const x1 = Math.max(sx, cx);
      const y1 = Math.max(sy, cy);
      setBand({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
      const sel = new Set(base);
      const r0 = Math.max(0, Math.floor((y0 - top0) / (th + GAP_Y)));
      const r1 = Math.min(rowsCount - 1, Math.floor((y1 - top0) / (th + GAP_Y)));
      for (let r = r0; r <= r1; r++) {
        for (let c = 0; c < cols; c++) {
          const i = r * cols + c;
          if (i >= entries.length) break;
          const tx = PAD + c * (tw + GAP_X);
          const ty = top0 + r * (th + GAP_Y);
          if (tx < x1 && tx + tw > x0 && ty < y1 && ty + th > y0) sel.add(entries[i].path);
        }
      }
      const last = [...sel].pop() ?? null;
      set({ selection: sel, focus: last, anchor: getState().anchor ?? last });
    };
    const upH = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', upH);
      setBand(null);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', upH);
  };

  const SORTS: [SortKey, string][] = [
    ['name', 'Name'],
    ['kind', 'Kind'],
    ['size', 'Size'],
    ['mtime', 'Modified'],
  ];
  const sortLabel = SORTS.find(([k]) => k === sort.key)?.[1] ?? 'Name';

  return (
    <div className="v2-fg">
      {!phone && listing?.data && all.length > 0 && (
        <div className="fg-chips" role="toolbar" aria-label="Filter and sort">
          {FILTERS.filter((f) => f.key === 'all' || counts[f.key as Group]).map((f) => (
            <FilterChip key={f.key} on={filter === f.key} icon={f.icon} onClick={() => setFilter(f.key)}>
              {f.label}
            </FilterChip>
          ))}
          <span className="sp" />
          <button
            type="button"
            className="fg-sort"
            aria-haspopup="menu"
            onClick={(e) => {
              const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
              openMenu({ x: r.left, y: r.bottom + 4 }, [SORTS.map(([k, l]) => ({ label: l, checked: sort.key === k, run: () => setSort(k) }))], 'Sort by');
            }}
          >
            <span className="ui-muted">Sort</span> {sortLabel}
            <Icon name="chevronDown" size={12} />
          </button>
        </div>
      )}
      <div
        className={'fg-body' + (dropTarget === cwd ? ' drop-bg' : '')}
        ref={ref}
        onMouseDown={onMouseDown}
        onContextMenu={(e) => {
          e.preventDefault();
          set({ menu: { x: e.clientX, y: e.clientY, paths: [cwd], folder: cwd, background: true } });
        }}
        {...dropProps(cwd)}
        role="listbox"
        aria-label="Files and folders"
        tabIndex={0}
        aria-multiselectable="true"
      >
        <div className="fg-spacer" style={{ height: v.getTotalSize() }}>
          {v.getVirtualItems().map((vr) => (
            <div key={vr.key} className="fg-row" style={{ transform: `translateY(${vr.start}px)`, paddingLeft: PAD, gap: GAP_X }}>
              {entries.slice(vr.index * cols, vr.index * cols + cols).map((e) => (
                <Tile
                  key={e.path}
                  e={e}
                  w={tw}
                  h={th}
                  vis={vis}
                  selected={selection.has(e.path)}
                  focused={focus === e.path}
                  pending={!!pending[e.path]}
                  renaming={renaming === e.path}
                  dropping={dropTarget === e.path}
                  getOrder={getOrder}
                />
              ))}
            </div>
          ))}
        </div>
        {band && <div className="rubber-band" style={{ left: band.x, top: band.y, width: band.w, height: band.h }} />}
        {listing?.data && entries.length === 0 && <EmptyState icon={filter === 'all' ? 'folder' : 'filter'} title={filter === 'all' ? 'This folder is empty' : 'Nothing of this kind here'} />}
        {!listing?.data && !listing?.error && <Skeleton kind="tile" count={12} />}
      </div>
    </div>
  );
}

interface TileProps {
  e: Entry;
  w: number;
  h: number;
  vis: number;
  selected: boolean;
  focused: boolean;
  pending: boolean;
  renaming: boolean;
  dropping: boolean;
  getOrder: () => string[];
}

const Tile = memo(function Tile({ e, w, h, vis, selected, focused, pending, renaming, dropping, getOrder }: TileProps) {
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const isDir = e.type === 'dir';
  const photo = !isDir && !failed && isPhoto(e);
  const handlers = itemHandlers(e, getOrder);
  const drop = isDir ? dropProps(e.path) : {};
  const peek = useFolderPeek(e.path, isDir && !specialOf(e));
  const meta = isDir ? (peek ? plural(peek.count, 'item') : e.fileCount != null ? plural(e.fileCount, 'file') : '') : photo ? fmtBytes(e.size) : fmtDate(e.mtime).replace(/, \d{1,2}:\d{2}.*$/, '');
  const docLike = !isDir && !photo && ['doc', 'code', 'subtitle', 'other', 'archive'].includes(e.kind) && /^(pdf|docx?|xlsx?|pptx?|odt|ods|odp|csv|txt|md|rtf|pages|numbers|key|epub)$/i.test(e.ext);
  return (
    <div
      className={'gt' + (selected ? ' sel' : '') + (focused ? ' focus' : '') + (dropping ? ' drop' : '')}
      style={{ width: w, height: h }}
      data-path={e.path}
      role="option"
      aria-selected={selected}
      title={e.name}
      {...handlers}
      {...drop}
    >
      <span className="gt-check" aria-hidden="true">
        {selected && <Icon name="check" size={12} />}
      </span>
      <div className={'gt-vis' + (photo ? ' photo' : '')} style={{ height: vis }}>
        {isDir ? (
          specialOf(e) ? (
            <KindGlyph kind="folder" special={specialOf(e)} size={Math.round(vis * 0.8)} />
          ) : (
            <FolderPeek path={e.path} w={Math.round(Math.min(vis * 1.08, w - 24))} />
          )
        ) : photo ? (
          <>
            {!ready && <KindGlyph kind={e.kind} ext={e.ext} size={Math.round(vis * 0.6)} />}
            <img
              className={'photo-thumb' + (ready ? ' in' : '')}
              src={thumbUrl(e.path, e.mtime)}
              alt=""
              loading="lazy"
              decoding="async"
              draggable={false}
              onLoad={() => setReady(true)}
              onError={() => setFailed(true)}
            />
          </>
        ) : docLike ? (
          <PageThumb e={e} h={Math.round(vis * 0.92)} />
        ) : (
          <KindGlyph kind={e.kind} ext={e.ext} size={Math.round(vis * 0.6)} isLink={e.isLink} />
        )}
        {pending && <PendingBadge compact />}
      </div>
      {renaming ? <RenameInput entry={e} className="gt-rename" /> : <div className="gt-nm">{e.name}</div>}
      <div className="gt-mt ui-num">{meta}</div>
    </div>
  );
});
