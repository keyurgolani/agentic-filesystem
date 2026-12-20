import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AnnFor } from './Annotations';
import type React from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { thumbUrl, type Entry } from '../api';
import { dropProps } from '../dnd';
import { KindIcon } from '../icons';
import { getState, nav, set, useStore } from '../store';
import { fmtBytes, fmtCount, sortEntries } from '../util';
import { itemHandlers, PendingBadge, RenameInput, specialOf } from './items';

const TW = 112;
const TH = 128;
const GAP = 8;
const PAD = 14;
const THUMB_EXT = new Set('jpg jpeg png gif webp avif tif tiff heic heif jxl svg'.split(' '));

export function IconsView() {
  const cwd = useStore((s) => s.cwd);
  const listing = useStore((s) => s.listings[s.cwd]);
  const sort = useStore((s) => s.sort);
  const selection = useStore((s) => s.selection);
  const focus = useStore((s) => s.focus);
  const pending = useStore((s) => s.pending);
  const renaming = useStore((s) => s.renaming);
  const dropTarget = useStore((s) => s.dropTarget);
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);
  const [band, setBand] = useState<{ x: number; y: number; w: number; h: number } | null>(null);

  const entries = useMemo(() => (listing?.data ? sortEntries(listing.data.entries, sort.key, sort.dir) : []), [listing?.data, sort]);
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

  const cols = Math.max(1, Math.floor((width - PAD * 2 + GAP) / (TW + GAP)));
  const rowsCount = Math.ceil(entries.length / cols);
  useEffect(() => {
    nav.order = order;
    nav.cols = cols;
  }, [order, cols]);

  const v = useVirtualizer({
    count: rowsCount,
    getScrollElement: () => ref.current,
    estimateSize: () => TH + GAP,
    overscan: 4,
    paddingStart: PAD,
    paddingEnd: PAD,
  });

  useEffect(() => {
    if (!focus) return;
    const i = order.indexOf(focus);
    if (i >= 0) v.scrollToIndex(Math.floor(i / cols), { align: 'auto' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);

  // Rubber-band selection, computed from grid geometry (works with virtualisation).
  const onMouseDown = (ev: React.MouseEvent) => {
    if (ev.button !== 0) return;
    const t = ev.target as HTMLElement;
    if (t.closest('.tile')) return;
    const el = ref.current!;
    const rect = el.getBoundingClientRect();
    const sx = ev.clientX - rect.left + el.scrollLeft;
    const sy = ev.clientY - rect.top + el.scrollTop;
    const additive = ev.shiftKey || ev.metaKey || ev.ctrlKey;
    const base = additive ? new Set(getState().selection) : new Set<string>();
    if (!additive) set({ selection: new Set(), anchor: null, renaming: null });
    let moved = false;
    ev.preventDefault();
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
      const r0 = Math.max(0, Math.floor((y0 - PAD) / (TH + GAP)));
      const r1 = Math.min(rowsCount - 1, Math.floor((y1 - PAD) / (TH + GAP)));
      for (let r = r0; r <= r1; r++) {
        for (let c = 0; c < cols; c++) {
          const i = r * cols + c;
          if (i >= entries.length) break;
          const tx = PAD + c * (TW + GAP);
          const ty = PAD + r * (TH + GAP);
          if (tx < x1 && tx + TW > x0 && ty < y1 && ty + TH > y0) sel.add(entries[i].path);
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

  const drop = dropProps(cwd);

  return (
    <div
      className={'iconsview' + (dropTarget === cwd ? ' drop-bg' : '')}
      ref={ref}
      onMouseDown={onMouseDown}
      onContextMenu={(e) => {
        e.preventDefault();
        set({ menu: { x: e.clientX, y: e.clientY, paths: [cwd], folder: cwd, background: true } });
      }}
      {...drop}
      role="listbox"
      aria-label="Files and folders"
      tabIndex={0}
      aria-multiselectable="true"
    >
      <div className="icons-spacer" style={{ height: v.getTotalSize() }}>
        {v.getVirtualItems().map((vr) => (
          <div key={vr.key} className="icons-row" style={{ transform: `translateY(${vr.start}px)`, paddingLeft: PAD, gap: GAP }}>
            {entries.slice(vr.index * cols, vr.index * cols + cols).map((e) => (
              <Tile
                key={e.path}
                e={e}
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
      {listing?.data && entries.length === 0 && <div className="list-empty">This folder is empty</div>}
      {!listing?.data && <div className="list-empty"><span className="spinner" /> Reading folder…</div>}
    </div>
  );
}

interface TileProps {
  e: Entry;
  selected: boolean;
  focused: boolean;
  pending: boolean;
  renaming: boolean;
  dropping: boolean;
  getOrder: () => string[];
}

const Tile = memo(function Tile({ e, selected, focused, pending, renaming, dropping, getOrder }: TileProps) {
  const [thumbFailed, setThumbFailed] = useState(false);
  const [thumbReady, setThumbReady] = useState(false);
  const isDir = e.type === 'dir';
  const thumb = !isDir && !thumbFailed && THUMB_EXT.has(e.ext);
  const handlers = itemHandlers(e, getOrder);
  const drop = isDir ? dropProps(e.path) : {};
  const meta = isDir ? (e.fileCount != null ? `${fmtCount(e.fileCount)} files` : '') : fmtBytes(e.size);
  return (
    <div
      className={'tile' + (selected ? ' selected' : '') + (focused ? ' focused' : '') + (dropping ? ' drop-target' : '')}
      style={{ width: TW, height: TH }}
      data-path={e.path}
      role="option"
      aria-selected={selected}
      title={e.name}
      {...handlers}
      {...drop}
    >
      <div className={'tile-visual' + (thumb ? ' has-thumb' : '')}>
        {(!thumb || !thumbReady) && <KindIcon kind={e.kind} size={58} isLink={e.isLink} special={specialOf(e)} />}
        {thumb && (
          <img
            className={thumbReady ? 'ready' : ''}
            src={thumbUrl(e.path, e.mtime)}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            onLoad={() => setThumbReady(true)}
            onError={() => setThumbFailed(true)}
          />
        )}
        {pending && <PendingBadge compact />}
      </div>
      {renaming ? <RenameInput entry={e} className="tile-rename" /> : <div className="tile-name">{e.name}</div>}
      <span className="tile-ann">
        <AnnFor path={e.path} compact />
      </span>
      <div className="tile-meta mono">{meta}</div>
    </div>
  );
});
