// Columns (Lagoon 2, COMPONENTS §6; ported from the previous design's ColumnsView, same behaviour): one column per
// level, the selected item of each ancestor column highlighted (teal in the focused column), and a preview column at
// the end for the selected file or folder (a large preview, the name, kind and size, Claude's note, the details and
// Open, Quick Look, Ask). The view scrolls to keep the focused column in sight; the first column is never clipped.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { thumbUrl, type Entry } from '../api';
import { dropProps } from '../dnd';
import { Icon, KindGlyph } from '../icons';
import { ancestors, askClaude, entryMap, getState, loadListing, nav, openEntry, set, setCwdQuiet, useStore } from '../store';
import { fmtBytes, fmtDate, kindLabel, parentOf, placePath, plural, sortEntries } from '../util';
import { itemHandlers, PendingBadge, RenameInput, specialOf } from '../components/items';
import { useAnnotationIndex } from '../components/Annotations';
import { Button, ClaudeTag } from '../ui';
import { isPhoto, NoteInline } from './common';
import { FolderPeek, PageThumb } from './common';

export function ColumnView() {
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
    nav.vstep = undefined;
  }, [order]);

  const single = selection.size === 1 ? entryMap.get([...selection][0]) : undefined;
  const preview = single && (parentOf(single.path) === cwd || single.path === cwd) ? single : undefined;

  // Keep the focused column (and the preview) in sight, without clipping the first column.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const target = el.querySelector<HTMLElement>(preview ? '.cv-preview' : '.cv-col.active') ?? el.lastElementChild as HTMLElement | null;
    if (!target) return;
    const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
    const right = target.offsetLeft + target.offsetWidth;
    if (right > el.scrollLeft + el.clientWidth) el.scrollTo({ left: right - el.clientWidth + 8, behavior: smooth ? 'smooth' : 'auto' });
    else if (target.offsetLeft < el.scrollLeft) el.scrollTo({ left: Math.max(0, target.offsetLeft - 8), behavior: smooth ? 'smooth' : 'auto' });
  }, [cols.length, selection, preview]);

  return (
    <div className="v2-cv" ref={scroller}>
      {cols.map((c, i) => (
        <Column key={c} dir={c} next={cols[i + 1]} active={c === activeCol} />
      ))}
      {preview && <Preview e={preview} />}
      <div className="cv-filler" />
    </div>
  );
}

const Column = memo(function Column({ dir, next, active }: { dir: string; next?: string; active: boolean }) {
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
  const v = useVirtualizer({ count: entries.length, getScrollElement: () => ref.current, estimateSize: () => 28, overscan: 10 });

  useEffect(() => {
    const target = focus && parentOf(focus) === dir ? focus : next;
    if (!target) return;
    const i = order.indexOf(target);
    if (i >= 0) v.scrollToIndex(i, { align: 'auto' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, next, order.length]);

  return (
    <div
      className={'cv-col' + (active ? ' active' : '') + (dropTarget === dir ? ' drop-bg' : '')}
      ref={ref}
      role="listbox"
      aria-label={dir.split('/').pop() || dir}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('cv-spacer')) {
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
        <div className="cv-note">
          <span className="ui-spin" />
        </div>
      )}
      {listing?.error && <div className="cv-note err">{listing.error}</div>}
      {listing?.data && !entries.length && <div className="cv-note">Empty</div>}
      <div className="cv-spacer" style={{ height: v.getTotalSize() }}>
        {v.getVirtualItems().map((vi) => {
          const e = entries[vi.index];
          return (
            <Item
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

const Item = memo(function Item({ e, top, selected, onPath, focused, pending, renaming, dropping, getOrder }: ItemProps) {
  const isDir = e.type === 'dir';
  return (
    <div
      className={'cv-item' + (selected ? ' sel' : '') + (onPath && !selected ? ' path' : '') + (focused ? ' focus' : '') + (dropping ? ' drop' : '')}
      style={{ transform: `translateY(${top}px)` }}
      data-path={e.path}
      role="option"
      aria-selected={selected}
      {...itemHandlers(e, getOrder)}
      {...(isDir ? dropProps(e.path) : {})}
    >
      <KindGlyph kind={e.kind} ext={e.ext} size={16} isLink={e.isLink} special={specialOf(e)} />
      {renaming ? <RenameInput entry={e} /> : <span className="nm">{e.name}</span>}
      {pending && <PendingBadge compact />}
      {isDir && <Icon name="chevron" size={12} className="chev" />}
    </div>
  );
});

function Preview({ e }: { e: Entry }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [e.path]);
  const anns = useAnnotationIndex().get(e.path);
  const isDir = e.type === 'dir';
  const photo = !isDir && isPhoto(e) && !failed;
  const docLike = !isDir && !photo && /^(pdf|docx?|xlsx?|pptx?|odt|ods|csv|txt|md|rtf|epub)$/i.test(e.ext);
  const count = useStore((s) => s.listings[e.path]?.data?.entries.length);
  return (
    <aside className="cv-preview" aria-label={`Preview of ${e.name}`}>
      <div className="pv">
        {isDir ? (
          <FolderPeek path={e.path} w={150} special={specialOf(e)} count={count} />
        ) : photo ? (
          <img src={thumbUrl(e.path, e.mtime, 512)} alt="" onError={() => setFailed(true)} draggable={false} />
        ) : docLike ? (
          <PageThumb e={e} h={168} />
        ) : (
          <KindGlyph kind={e.kind} ext={e.ext} size={96} isLink={e.isLink} />
        )}
      </div>
      <h3 className="ui-ell" title={e.name}>
        {e.name}
      </h3>
      <p className="ui-muted ui-num">
        {isDir ? `Folder${count != null ? ` · ${plural(count, 'item')}` : ''}${e.totalSize != null ? ` · ${fmtBytes(e.totalSize)}` : ''}` : `${kindLabel(e)} · ${fmtBytes(e.size)}`}
      </p>
      {anns?.length ? (
        <div className="cv-note-line">
          <NoteInline list={anns} />
        </div>
      ) : null}
      <dl className="v2-kv">
        <dt>Where</dt>
        <dd className="ui-ell" title={e.path}>
          {placePath(parentOf(e.path))}
        </dd>
        <dt>Modified</dt>
        <dd className="ui-num">{fmtDate(e.mtime)}</dd>
      </dl>
      <div className="cv-acts">
        <Button size="sm" icon="open" onClick={() => openEntry(e)}>
          Open
        </Button>
        <Button size="sm" icon="eye" onClick={() => set({ quickLook: e.path })}>
          Quick Look
        </Button>
        <Button size="sm" variant="claude" icon="spark" onClick={() => askClaude([e.path])}>
          Ask
        </Button>
      </div>
      {anns?.some((a) => a.author === 'claude') && <ClaudeTag>Claude has notes on this</ClaudeTag>}
    </aside>
  );
}
