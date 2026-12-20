import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { thumbUrl, type Entry } from '../api';
import { dropProps } from '../dnd';
import { Icon, KindIcon } from '../icons';
import { ancestors, entryMap, getState, loadListing, nav, set, setCwdQuiet, useStore } from '../store';
import { fmtBytes, fmtDate, kindLabel, parentOf, sortEntries } from '../util';
import { itemHandlers, PendingBadge, RenameInput, specialOf } from './items';
import { AnnFor } from './Annotations';

const ITEM_H = 28;
const THUMB_EXT = new Set('jpg jpeg png gif webp avif tif tiff heic heif jxl svg'.split(' '));

export function ColumnsView() {
  const cwd = useStore((s) => s.cwd);
  const selection = useStore((s) => s.selection);
  const focus = useStore((s) => s.focus);
  const sort = useStore((s) => s.sort);
  const listings = useStore((s) => s.listings);
  const cols = useMemo(() => ancestors(cwd), [cwd]);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    cols.forEach((c) => void loadListing(c));
  }, [cols]);

  // The selection drives which columns are open.
  useEffect(() => {
    if (!selection.size) return;
    if (selection.size === 1) {
      const p = [...selection][0];
      const e = entryMap.get(p);
      const want = e?.type === 'dir' ? p : parentOf(p);
      if (want !== getState().cwd) setCwdQuiet(want);
    } else if (focus) {
      const want = parentOf(focus);
      if (want !== getState().cwd) setCwdQuiet(want);
    }
  }, [selection, focus]);

  // Arrow keys move within the focused item's column.
  const activeCol = focus && cols.includes(parentOf(focus)) ? parentOf(focus) : cwd;
  const activeEntries = listings[activeCol]?.data?.entries;
  const order = useMemo(() => (activeEntries ? sortEntries(activeEntries, sort.key, sort.dir).map((e) => e.path) : []), [activeEntries, sort]);
  useEffect(() => {
    nav.order = order;
    nav.cols = 1;
  }, [order]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTo({ left: el.scrollWidth, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }, [cols.length, selection]);

  const single = selection.size === 1 ? entryMap.get([...selection][0]) : undefined;
  const preview = single && single.type !== 'dir' && parentOf(single.path) === cwd ? single : undefined;

  return (
    <div className="columnsview" ref={scroller}>
      {cols.map((c, i) => (
        <Column key={c} dir={c} next={cols[i + 1]} />
      ))}
      {preview && <PreviewColumn e={preview} />}
      <div className="column-filler" />
    </div>
  );
}

const Column = memo(function Column({ dir, next }: { dir: string; next?: string }) {
  const listing = useStore((s) => s.listings[dir]);
  const sort = useStore((s) => s.sort);
  const selection = useStore((s) => s.selection);
  const focus = useStore((s) => s.focus);
  const pending = useStore((s) => s.pending);
  const renaming = useStore((s) => s.renaming);
  const dropTarget = useStore((s) => s.dropTarget);
  const ref = useRef<HTMLDivElement>(null);
  const entries = useMemo(() => (listing?.data ? sortEntries(listing.data.entries, sort.key, sort.dir) : []), [listing?.data, sort]);
  const order = useMemo(() => entries.map((e) => e.path), [entries]);
  const getOrder = useCallback(() => order, [order]);
  const v = useVirtualizer({ count: entries.length, getScrollElement: () => ref.current, estimateSize: () => ITEM_H, overscan: 10 });

  useEffect(() => {
    const target = focus && parentOf(focus) === dir ? focus : next;
    if (!target) return;
    const i = order.indexOf(target);
    if (i >= 0) v.scrollToIndex(i, { align: 'auto' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, next, order.length]);

  return (
    <div
      className={'column' + (dropTarget === dir ? ' drop-bg' : '')}
      ref={ref}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('column-spacer')) {
          set({ selection: new Set(), anchor: null });
          setCwdQuiet(dir);
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        set({ menu: { x: e.clientX, y: e.clientY, paths: [dir], folder: dir, background: true } });
      }}
      {...dropProps(dir)}
    >
      {!listing?.data && !listing?.error && (
        <div className="column-note">
          <span className="spinner" />
        </div>
      )}
      {listing?.error && <div className="column-note is-error">{listing.error}</div>}
      {listing?.data && !entries.length && <div className="column-note">Empty</div>}
      <div className="column-spacer" style={{ height: v.getTotalSize() }}>
        {v.getVirtualItems().map((vi) => {
          const e = entries[vi.index];
          return (
            <ColumnItem
              key={e.path}
              e={e}
              top={vi.start}
              selected={selection.has(e.path)}
              onPath={e.path === next}
              focused={focus === e.path}
              pending={!!pending[e.path]}
              renaming={renaming === e.path}
              dropping={dropTarget === e.path}
              getOrder={getOrder}
            />
          );
        })}
      </div>
    </div>
  );
});

interface ItemProps {
  e: Entry;
  top: number;
  selected: boolean;
  onPath: boolean;
  focused: boolean;
  pending: boolean;
  renaming: boolean;
  dropping: boolean;
  getOrder: () => string[];
}

const ColumnItem = memo(function ColumnItem({ e, top, selected, onPath, focused, pending, renaming, dropping, getOrder }: ItemProps) {
  const isDir = e.type === 'dir';
  return (
    <div
      className={
        'citem' + (selected ? ' selected' : '') + (onPath && !selected ? ' on-path' : '') + (focused ? ' focused' : '') + (dropping ? ' drop-target' : '')
      }
      style={{ transform: `translateY(${top}px)` }}
      data-path={e.path}
      {...itemHandlers(e, getOrder)}
      {...(isDir ? dropProps(e.path) : {})}
    >
      <KindIcon kind={e.kind} size={16} isLink={e.isLink} special={specialOf(e)} />
      {renaming ? <RenameInput entry={e} /> : <span className="name-text">{e.name}</span>}
      <AnnFor path={e.path} compact />
      {pending && <PendingBadge compact />}
      {isDir && <Icon name="chevron" size={11} className="citem-chevron" />}
    </div>
  );
});

function PreviewColumn({ e }: { e: Entry }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [e.path]);
  const thumb = THUMB_EXT.has(e.ext) && !failed;
  return (
    <div className="column column-preview">
      <div className="preview-visual">
        {thumb ? (
          <img src={thumbUrl(e.path, e.mtime)} alt="" onError={() => setFailed(true)} draggable={false} />
        ) : (
          <KindIcon kind={e.kind} size={96} isLink={e.isLink} />
        )}
      </div>
      <div className="preview-name">{e.name}</div>
      <div className="preview-kind">{kindLabel(e)} · {fmtBytes(e.size)}</div>
      <dl className="preview-meta">
        <dt>Modified</dt>
        <dd className="mono">{fmtDate(e.mtime)}</dd>
      </dl>
      <button className="btn sm" onClick={() => set({ quickLook: e.path })}>
        <Icon name="eye" size={14} /> Quick Look
      </button>
    </div>
  );
}
