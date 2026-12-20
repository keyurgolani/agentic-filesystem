// The file list (Lagoon 2, COMPONENTS §3): group headers instead of a Kind column, Claude's one-line note after the
// name, a share-of-folder bar for folders, hover actions (Quick Look, Ask Claude, ⋯), thumbnails for photos and kind
// glyphs for the rest. Keeps the list's behaviour: virtualised rows, disclosure to expand folders in place, selection
// by click, ⌘-click, ⇧-click and the keyboard (App.handleKey), inline rename, drag and drop, the item menu, long press.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Annotation, Entry } from '../api';
import { dropProps } from '../dnd';
import { Icon, KindGlyph } from '../icons';
import { clearSelection, loadListing, nav, set, setSort, toggleExpand, useStore, type State } from '../store';
import { fmtBytes, fmtDate, kindLabel, lsGet, lsSet, placePath, plural, sortEntries, type SortKey } from '../util';
import { itemHandlers, PendingBadge, RenameInput, specialOf } from '../components/items';
import { useAnnotationIndex } from '../components/Annotations';
import { openMenu } from '../menu';
import { Banner, Button, EmptyState, Skeleton, Thumb } from '../ui';
import { GROUP_LABEL, GROUP_ORDER, groupOf, isPhoto, NoteInline, RowActions, usePhone, useRowHeight, type Group } from './common';

type Item =
  | { t: 'row'; key: string; entry: Entry; depth: number }
  | { t: 'group'; key: string; group: Group; count: number }
  | { t: 'ph'; key: string; depth: number; placeholder: 'loading' | 'empty' | 'error'; message?: string };

const GROUP_H = 34;

/** Rows for the open folder: its entries in kind groups (sorted inside each group), expanded folders under their row. */
function buildItems(s: Pick<State, 'cwd' | 'listings' | 'expanded' | 'sort'>, filter?: (e: Entry) => boolean): Item[] {
  const out: Item[] = [];
  const walk = (dir: string, depth: number) => {
    const l = s.listings[dir];
    if (!l?.data) {
      if (depth > 0) out.push({ t: 'ph', key: dir + '/\u0000ph', depth, placeholder: l?.error ? 'error' : 'loading', message: l?.error });
      return;
    }
    let list = sortEntries(l.data.entries, s.sort.key, s.sort.dir);
    if (filter) list = list.filter(filter);
    if (!list.length && depth > 0) out.push({ t: 'ph', key: dir + '/\u0000empty', depth, placeholder: 'empty' });
    const push = (e: Entry) => {
      out.push({ t: 'row', key: e.path, entry: e, depth });
      if (e.type === 'dir' && s.expanded.has(e.path)) walk(e.path, depth + 1);
    };
    if (depth > 0) return list.forEach(push);
    const groups = new Map<Group, Entry[]>();
    for (const e of list) {
      const g = groupOf(e);
      groups.set(g, [...(groups.get(g) ?? []), e]);
    }
    for (const g of GROUP_ORDER) {
      const es = groups.get(g);
      if (!es?.length) continue;
      out.push({ t: 'group', key: '\u0000g-' + g, group: g, count: es.length });
      es.forEach(push);
    }
  };
  walk(s.cwd, 0);
  return out;
}

interface Cols {
  share: boolean;
  kind: boolean;
}
const COLS_KEY = 'afs.v2.cols';

export function FileTable({ mode }: { mode: 'tree' | 'search' }) {
  const cwd = useStore((s) => s.cwd);
  const listings = useStore((s) => s.listings);
  const expanded = useStore((s) => s.expanded);
  const sort = useStore((s) => s.sort);
  const results = useStore((s) => s.searchResults);
  const searching = useStore((s) => s.searchLoading);
  const selection = useStore((s) => s.selection);
  const focus = useStore((s) => s.focus);
  const pending = useStore((s) => s.pending);
  const renaming = useStore((s) => s.renaming);
  const dropTarget = useStore((s) => s.dropTarget);
  const annShow = useStore((s) => s.annShow);
  const annOnly = useStore((s) => s.annOnly);
  const annIdx = useAnnotationIndex();
  const phone = usePhone();
  const rowH = useRowHeight();
  const [cols, setCols] = useState<Cols>(() => lsGet(COLS_KEY, { share: true, kind: false }));
  const parentRef = useRef<HTMLDivElement>(null);

  const items = useMemo<Item[]>(() => {
    if (mode === 'search') return (results ?? []).map((e) => ({ t: 'row' as const, key: e.path, entry: e, depth: 0 }));
    const only = annShow && annOnly ? (e: Entry) => annIdx.has(e.path) : undefined;
    return buildItems({ cwd, listings, expanded, sort }, only);
  }, [mode, results, cwd, listings, expanded, sort, annShow, annOnly, annIdx]);

  const order = useMemo(() => items.filter((r): r is Extract<Item, { t: 'row' }> => r.t === 'row').map((r) => r.entry.path), [items]);
  useEffect(() => {
    nav.order = order;
    nav.cols = 1;
    nav.vstep = undefined;
  }, [order]);
  const getOrder = useCallback(() => order, [order]);

  // Share of folder: each folder's size against the largest in this folder.
  const maxDir = useMemo(() => {
    let m = 0;
    for (const r of items) if (r.t === 'row' && r.entry.type === 'dir' && r.depth === 0) m = Math.max(m, r.entry.totalSize ?? 0);
    return m;
  }, [items]);

  const v = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (i) => (items[i]?.t === 'group' ? GROUP_H : rowH),
    overscan: 14,
    getItemKey: (i) => items[i].key,
  });
  useEffect(() => v.measure(), [rowH, items, v]);

  useEffect(() => {
    if (!focus) return;
    const i = items.findIndex((r) => r.t === 'row' && r.entry.path === focus);
    if (i >= 0) v.scrollToIndex(i, { align: 'auto' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);

  const showShare = mode === 'tree' && cols.share && !phone;
  const showKind = cols.kind && !phone;
  const grid = phone ? 'minmax(0, 1fr)' : ['minmax(0, 1fr)', mode === 'search' && 'minmax(120px, 0.6fr)', showShare && '96px', showKind && '120px', '84px', '132px'].filter(Boolean).join(' ');
  const setCol = (k: keyof Cols) => {
    const next = { ...cols, [k]: !cols[k] };
    setCols(next);
    lsSet(COLS_KEY, next);
  };
  const columnMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    openMenu(
      e,
      [
        [
          { label: 'Share of folder', checked: cols.share, run: () => setCol('share') },
          { label: 'Kind', checked: cols.kind, run: () => setCol('kind') },
        ],
      ],
      'Columns',
    );
  };

  const bgDrop = mode === 'tree' ? dropProps(cwd) : {};
  const listing = listings[cwd];
  const loading = mode === 'tree' ? !listing?.data && !listing?.error : !results && searching;

  return (
    <div className={'v2-ft' + (phone ? ' phone' : '') + (mode === 'search' ? ' is-search' : '')} role="grid" aria-multiselectable="true" aria-rowcount={order.length} aria-label={mode === 'search' ? 'Search results' : 'Files and folders'} style={{ ['--ft-cols' as string]: grid }}>
      {!phone && (
        <div className="ft-head" role="row" onContextMenu={columnMenu}>
          <HeadCell k="name" label="Name" sort={sort} />
          {mode === 'search' && (
            <div className="ft-hc" role="columnheader">
              Location
            </div>
          )}
          {showShare && (
            <div className="ft-hc" role="columnheader" title="Each folder's size against the largest here">
              Share of folder
            </div>
          )}
          {showKind && <HeadCell k="kind" label="Kind" sort={sort} />}
          <HeadCell k="size" label="Size" sort={sort} align="end" />
          <HeadCell k="mtime" label="Modified" sort={sort} extra={
            <button type="button" className="ft-colbtn" aria-label="Choose columns" title="Columns" onClick={(e) => (e.stopPropagation(), columnMenu(e))} onKeyDown={(e) => e.stopPropagation()}>
              <Icon name="sliders" size={14} />
            </button>
          } />
        </div>
      )}
      <div
        className={'ft-body' + (dropTarget === cwd && mode === 'tree' ? ' drop-bg' : '')}
        role="rowgroup"
        tabIndex={0}
        ref={parentRef}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('ft-spacer')) clearSelection();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          set({ menu: { x: e.clientX, y: e.clientY, paths: [cwd], folder: cwd, background: true } });
        }}
        {...bgDrop}
      >
        <div className="ft-spacer" style={{ height: v.getTotalSize() }}>
          {v.getVirtualItems().map((vi) => {
            const r = items[vi.index];
            const style = { transform: `translateY(${vi.start}px)`, height: vi.size };
            if (r.t === 'group')
              return (
                <div key={vi.key} className="ft-grp" style={style} role="row">
                  <span role="rowheader" aria-colspan={9}>
                    {GROUP_LABEL[r.group]} <span className="c ui-num">{r.count.toLocaleString()}</span>
                  </span>
                </div>
              );
            if (r.t === 'ph')
              return (
                <div key={vi.key} className={'ft-row ph ph-' + r.placeholder} style={style} role="row">
                  <span className="ft-name" role="gridcell" style={{ paddingLeft: 24 + r.depth * 20 }}>
                    {r.placeholder === 'loading' ? <span className="ui-spin" /> : null}
                    {r.placeholder === 'loading' ? 'Reading…' : r.placeholder === 'empty' ? 'Empty folder' : r.message || 'Couldn’t read this folder'}
                  </span>
                </div>
              );
            const e = r.entry;
            return (
              <FileRow
                key={vi.key}
                e={e}
                depth={r.depth}
                top={vi.start}
                h={vi.size}
                mode={mode}
                phone={phone}
                showShare={showShare}
                showKind={showKind}
                share={e.type === 'dir' && maxDir > 0 ? (e.totalSize ?? 0) / maxDir : null}
                selected={selection.has(e.path)}
                focused={focus === e.path}
                expanded={expanded.has(e.path)}
                pending={!!pending[e.path]}
                renaming={renaming === e.path}
                dropping={dropTarget === e.path}
                getOrder={getOrder}
                anns={annShow ? annIdx.get(e.path) : undefined}
              />
            );
          })}
        </div>
        {loading && <Skeleton kind="row" count={8} />}
        {!loading && items.length === 0 && <Empty mode={mode} filtered={annShow && annOnly && !!listing?.data?.entries.length} />}
      </div>
    </div>
  );
}

function Empty({ mode, filtered }: { mode: 'tree' | 'search'; filtered: boolean }) {
  const cwd = useStore((s) => s.cwd);
  const l = useStore((s) => s.listings[s.cwd]);
  const q = useStore((s) => s.searchQ);
  if (mode === 'search')
    return (
      <EmptyState icon="search" title={`Nothing named “${q}” here`} compact>
        Search looks in this folder and the folders inside it. Try fewer letters, or ask Claude to look inside the files.
      </EmptyState>
    );
  if (l?.error)
    return (
      <div style={{ padding: 16 }}>
        <Banner tone="danger" title={l.status === 404 ? 'This folder no longer exists.' : 'Couldn’t read this folder.'} action={<Button size="sm" variant="ghost" onClick={() => void loadListing(cwd, { force: true })}>Retry</Button>}>
          {l.status === 404 ? 'It may have been moved or renamed.' : l.error}
        </Banner>
      </div>
    );
  if (filtered)
    return (
      <EmptyState icon="comment" title="No notes in this folder" compact>
        Turn off “Only items with notes” in the notes menu to see everything.
      </EmptyState>
    );
  return <EmptyState icon="folder" title="This folder is empty" />;
}

function HeadCell({ k, label, sort, align, extra }: { k: SortKey; label: string; sort: State['sort']; align?: 'end'; extra?: React.ReactNode }) {
  const active = sort.key === k;
  return (
    <div
      role="columnheader"
      tabIndex={0}
      className={'ft-hc sortable' + (active ? ' on' : '') + (align === 'end' ? ' end' : '')}
      onClick={() => setSort(k)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          setSort(k);
        }
      }}
      aria-sort={active ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}
    >
      <span>{label}</span>
      {active && <Icon name={sort.dir === 1 ? 'chevronDown' : 'chevronUp'} size={12} />}
      {extra}
    </div>
  );
}

interface RowProps {
  e: Entry;
  depth: number;
  top: number;
  h: number;
  mode: 'tree' | 'search';
  phone: boolean;
  showShare: boolean;
  showKind: boolean;
  share: number | null;
  selected: boolean;
  focused: boolean;
  expanded: boolean;
  pending: boolean;
  renaming: boolean;
  dropping: boolean;
  getOrder: () => string[];
  anns?: Annotation[];
}

/** Relative within a week ("Today, 4:05 AM", "Yesterday"), absolute after. */
function when(ms: number | null) {
  if (!ms) return '—';
  const days = (Date.now() - ms) / 86_400_000;
  const s = fmtDate(ms);
  return days < 7 ? s.replace(/^(Today|Yesterday) /, '$1, ') : s.replace(/, \d{1,2}:\d{2}.*$/, '');
}

const FileRow = memo(function FileRow({ e, depth, top, h, mode, phone, showShare, showKind, share, selected, focused, expanded, pending, renaming, dropping, getOrder, anns }: RowProps) {
  const isDir = e.type === 'dir';
  const handlers = itemHandlers(e, getOrder);
  const drop = isDir ? dropProps(e.path, () => mode === 'tree' && toggleExpand(e.path, true)) : {};
  const size = isDir ? e.totalSize : e.size;
  const sizeText = isDir ? (size != null ? fmtBytes(size) : '—') : fmtBytes(size);
  const glyph = isPhoto(e) ? (
    <Thumb path={e.path} kind={e.kind} ext={e.ext} mtime={e.mtime} size={phone ? 32 : 22} glyph={phone ? 28 : 20} px={128} />
  ) : (
    <KindGlyph kind={e.kind} ext={e.ext} size={phone ? 28 : 20} special={specialOf(e)} isLink={e.isLink} project={isDir && /project|repo|src|code/i.test(anns?.[0]?.title ?? '')} />
  );
  return (
    <div
      className={'ft-row' + (selected ? ' sel' : '') + (focused ? ' focus' : '') + (dropping ? ' drop' : '')}
      style={{ transform: `translateY(${top}px)`, height: h }}
      role="row"
      aria-selected={selected}
      data-path={e.path}
      {...handlers}
      {...drop}
    >
      <span className="ft-name" role="gridcell" style={{ paddingLeft: 6 + depth * 20 }}>
        {mode === 'tree' && !phone ? (
          isDir ? (
            <button
              className={'ft-disc' + (expanded ? ' open' : '')}
              tabIndex={-1}
              onMouseDown={(ev) => ev.stopPropagation()}
              onClick={(ev) => {
                ev.stopPropagation();
                toggleExpand(e.path);
              }}
              aria-label={expanded ? `Collapse ${e.name}` : `Expand ${e.name}`}
            >
              <Icon name="chevron" size={12} />
            </button>
          ) : (
            <span className="ft-disc" />
          )
        ) : null}
        {glyph}
        {phone ? (
          <span className="ft-two">
            {renaming ? <RenameInput entry={e} /> : <span className="nm">{e.name}</span>}
            <span className="meta">
              {anns?.length ? <NoteInline list={anns} /> : `${isDir ? 'Folder' : kindLabel(e)} · ${sizeText} · ${when(e.mtime)}`}
            </span>
          </span>
        ) : renaming ? (
          <RenameInput entry={e} />
        ) : (
          <>
            <span className="nm">{e.name}</span>
            {anns?.length ? <NoteInline list={anns} /> : null}
          </>
        )}
        {pending && <PendingBadge />}
        {!renaming && <RowActions e={e} />}
      </span>
      {!phone && mode === 'search' && (
        <span className="ft-c c3 ui-ell" role="gridcell" title={e.parent}>
          {placePath(e.parent ?? '')}
        </span>
      )}
      {!phone && showShare && (
        <span className="ft-c" role="gridcell" aria-label={share != null ? `${Math.round(share * 100)}% of the largest folder` : undefined}>
          {share != null && (
            <span className="szbar" aria-hidden="true">
              <i style={{ width: `${Math.max(2, Math.round(share * 100))}%` }} />
            </span>
          )}
        </span>
      )}
      {!phone && showKind && (
        <span className="ft-c c3" role="gridcell">
          {kindLabel(e)}
        </span>
      )}
      {!phone && (
        <span className="ft-c r ui-num" role="gridcell" title={isDir && e.fileCount != null ? plural(e.fileCount, 'file') : undefined}>
          {sizeText}
        </span>
      )}
      {!phone && (
        <span className="ft-c c3 ui-num" role="gridcell">
          {when(e.mtime)}
        </span>
      )}
    </div>
  );
});
