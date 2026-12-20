import { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Annotation, Entry } from '../api';
import { AnnChip, useAnnotationIndex } from './Annotations';
import { dropProps } from '../dnd';
import { Icon, KindIcon } from '../icons';
import { clearSelection, loadListing, nav, set, setSort, toggleExpand, useStore, type State } from '../store';
import { fmtBytes, fmtDate, kindLabel, shortPath, sortEntries, type SortKey } from '../util';
import { itemHandlers, PendingBadge, RenameInput, specialOf } from './items';

export interface Row {
  key: string;
  entry?: Entry;
  depth: number;
  placeholder?: 'loading' | 'empty' | 'error';
  message?: string;
}

// Taller rows on a phone (touch targets of at least 44 px; PRODUCT.md §12): 48 px, 58 px with a note line.
const PHONE = typeof window !== 'undefined' && window.matchMedia('(max-width: 760px)').matches;
const ROW_H = PHONE ? 48 : 30;
const ROW_H2 = PHONE ? 58 : 46;

export function buildTreeRows(s: Pick<State, 'cwd' | 'listings' | 'expanded' | 'sort'>): Row[] {
  const rows: Row[] = [];
  const walk = (dir: string, depth: number) => {
    const l = s.listings[dir];
    if (!l?.data) {
      if (depth > 0) {
        rows.push({
          key: dir + '/\u0000ph',
          depth,
          placeholder: l?.error ? 'error' : 'loading',
          message: l?.error,
        });
      }
      return;
    }
    const list = sortEntries(l.data.entries, s.sort.key, s.sort.dir);
    if (!list.length && depth > 0) rows.push({ key: dir + '/\u0000empty', depth, placeholder: 'empty' });
    for (const e of list) {
      rows.push({ key: e.path, entry: e, depth });
      if (e.type === 'dir' && s.expanded.has(e.path)) walk(e.path, depth + 1);
    }
  };
  walk(s.cwd, 0);
  return rows;
}

export function ListView({ rows: allRows, mode }: { rows: Row[]; mode: 'tree' | 'search' }) {
  let rows = allRows;
  const sort = useStore((s) => s.sort);
  const selection = useStore((s) => s.selection);
  const focus = useStore((s) => s.focus);
  const expanded = useStore((s) => s.expanded);
  const pending = useStore((s) => s.pending);
  const renaming = useStore((s) => s.renaming);
  const dropTarget = useStore((s) => s.dropTarget);
  const cwd = useStore((s) => s.cwd);
  const annShow = useStore((s) => s.annShow);
  const annLine = useStore((s) => s.annLine);
  const annOnly = useStore((s) => s.annOnly);
  const annIdx = useAnnotationIndex();
  const parentRef = useRef<HTMLDivElement>(null);
  if (annShow && annOnly) rows = rows.filter((r) => r.entry && annIdx.has(r.entry.path));
  const rowH = annShow && annLine ? ROW_H2 : ROW_H;

  const order = useMemo(() => rows.filter((r) => r.entry).map((r) => r.entry!.path), [rows]);
  useEffect(() => {
    nav.order = order;
    nav.cols = 1;
  }, [order]);
  const getOrder = useCallback(() => order, [order]);

  const v = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => rowH,
    overscan: 14,
    getItemKey: (i) => rows[i].key,
  });
  useEffect(() => v.measure(), [rowH, v]);

  useEffect(() => {
    if (!focus) return;
    const i = rows.findIndex((r) => r.entry?.path === focus);
    if (i >= 0) v.scrollToIndex(i, { align: 'auto' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);

  const bgDrop = mode === 'tree' ? dropProps(cwd) : {};

  return (
    <div className={'listview' + (mode === 'search' ? ' is-search' : '')} role="grid" aria-multiselectable="true">
      <div className="list-head" role="row">
        <HeadCell k="name" label="Name" sort={sort} />
        {mode === 'search' && <div className="hc hc-loc" role="columnheader">Location</div>}
        <HeadCell k="size" label="Size" sort={sort} align="end" />
        <HeadCell k="kind" label="Kind" sort={sort} className="hc-kind" />
        <HeadCell k="mtime" label="Modified" sort={sort} className="hc-mtime" />
      </div>
      <div
        className={'list-body' + (dropTarget === cwd && mode === 'tree' ? ' drop-bg' : '')}
        role="rowgroup"
        tabIndex={0}
        ref={parentRef}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('list-spacer')) clearSelection();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          set({ menu: { x: e.clientX, y: e.clientY, paths: [cwd], folder: cwd, background: true } });
        }}
        {...bgDrop}
      >
        <div className="list-spacer" style={{ height: v.getTotalSize() }}>
          {v.getVirtualItems().map((vi) => {
            const r = rows[vi.index];
            const style = { transform: `translateY(${vi.start}px)` };
            if (!r.entry)
              return (
                <div key={vi.key} className={'row row-ph ph-' + r.placeholder} style={style} role="row">
                  <span className="cell-name" role="gridcell" style={{ paddingLeft: 12 + r.depth * 18 + 22 }}>
                    {r.placeholder === 'loading' ? <span className="spinner" /> : null}
                    {r.placeholder === 'loading' ? 'Loading…' : r.placeholder === 'empty' ? 'Empty folder' : r.message || 'Could not read folder'}
                  </span>
                </div>
              );
            const e = r.entry;
            return (
              <ListRow
                key={vi.key}
                e={e}
                depth={r.depth}
                top={vi.start}
                mode={mode}
                selected={selection.has(e.path)}
                focused={focus === e.path}
                expanded={expanded.has(e.path)}
                pending={!!pending[e.path]}
                renaming={renaming === e.path}
                dropping={dropTarget === e.path}
                getOrder={getOrder}
                index={vi.index}
                anns={annShow ? annIdx.get(e.path) : undefined}
                line={annShow && annLine}
              />
            );
          })}
        </div>
        {rows.length === 0 && mode === 'tree' && (annShow && annOnly && allRows.length ? <div className="list-empty">No annotated items in this folder</div> : <EmptyFolder />)}
      </div>
    </div>
  );
}

function EmptyFolder() {
  const cwd = useStore((s) => s.cwd);
  const l = useStore((s) => s.listings[s.cwd]);
  if (!l || (l.loading && !l.data)) return <div className="list-empty"><span className="spinner" /> Reading folder…</div>;
  if (l.error)
    return (
      <div className="list-empty is-error">
        <Icon name="alert" /> {l.status === 404 ? 'This folder no longer exists.' : l.error}
        <button className="btn sm" onClick={() => void loadListing(cwd, { force: true })}>Retry</button>
      </div>
    );
  return <div className="list-empty">This folder is empty</div>;
}

function HeadCell({ k, label, sort, align, className }: { k: SortKey; label: string; sort: State['sort']; align?: 'end'; className?: string }) {
  const active = sort.key === k;
  // A column header of the grid (a button can't be one): focusable, Enter or Space sorts by it.
  return (
    <div
      role="columnheader"
      tabIndex={0}
      className={`hc hc-${k} ${className ?? ''}${active ? ' active' : ''}${align === 'end' ? ' end' : ''}`}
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
      {active && <Icon name={sort.dir === 1 ? 'chevronDown' : 'chevronDown'} size={11} className={sort.dir === 1 ? '' : 'flip'} />}
    </div>
  );
}

interface RowProps {
  e: Entry;
  depth: number;
  top: number;
  mode: 'tree' | 'search';
  selected: boolean;
  focused: boolean;
  expanded: boolean;
  pending: boolean;
  renaming: boolean;
  dropping: boolean;
  getOrder: () => string[];
  index: number;
  anns?: Annotation[];
  line?: boolean;
}

const ListRow = memo(function ListRow({ e, depth, top, mode, selected, focused, expanded, pending, renaming, dropping, getOrder, index, anns, line }: RowProps) {
  const isDir = e.type === 'dir';
  const handlers = itemHandlers(e, getOrder);
  const drop = isDir ? dropProps(e.path, () => mode === 'tree' && toggleExpand(e.path, true)) : {};
  const size = isDir ? e.totalSize : e.size;
  return (
    <div
      className={
        'row' +
        (selected ? ' selected' : '') +
        (focused ? ' focused' : '') +
        (dropping ? ' drop-target' : '') +
        (index % 2 ? ' odd' : '') +
        (line ? ' two-line' : '')
      }
      style={{ transform: `translateY(${top}px)` }}
      role="row"
      aria-selected={selected}
      data-path={e.path}
      {...handlers}
      {...drop}
    >
      <span className="cell-name" role="gridcell" style={{ paddingLeft: 8 + depth * 18 }}>
        {mode === 'tree' && isDir ? (
          <button
            className={'disclosure' + (expanded ? ' open' : '')}
            tabIndex={-1}
            onMouseDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => {
              ev.stopPropagation();
              toggleExpand(e.path);
            }}
            aria-label={expanded ? 'Collapse' : 'Expand'}
          >
            <Icon name="chevron" size={12} />
          </button>
        ) : (
          <span className="disclosure-space" />
        )}
        <KindIcon kind={e.kind} size={18} isLink={e.isLink} special={specialOf(e)} />
        {line ? (
          <span className="name-stack">
            {renaming ? <RenameInput entry={e} /> : <span className="name-text">{e.name}</span>}
            <span className={'name-ann' + (anns?.length ? '' : ' none')}>{anns?.length ? <AnnChip list={anns} /> : null}</span>
          </span>
        ) : renaming ? (
          <RenameInput entry={e} />
        ) : (
          <span className="name-text">{e.name}</span>
        )}
        {!line && anns?.length ? <AnnChip list={anns} /> : null}
        {pending && <PendingBadge />}
      </span>
      {mode === 'search' && (
        <span className="cell-loc mono" role="gridcell" title={e.parent}>
          {shortPath(e.parent ?? '', 3)}
        </span>
      )}
      <span role="gridcell" className={'cell-size mono' + (isDir ? ' muted' : '')} title={isDir && e.fileCount != null ? `${e.fileCount.toLocaleString()} files` : undefined}>
        {isDir ? (size != null ? fmtBytes(size) : '—') : fmtBytes(size)}
      </span>
      <span className="cell-kind" role="gridcell">{kindLabel(e)}</span>
      <span className="cell-mtime mono" role="gridcell">{fmtDate(e.mtime)}</span>
    </div>
  );
});
