// A folder's photos (and search results): a grid with tags and confidence; move photos by
// drag onto the rail or with the number keys.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import { Icon } from '../icons';
import { fmtBytes, modKey } from '../util';
import { papi, type PPhoto } from './papi';
import { assign, getP, setP, setView, useP } from './pstore';
import { catColor, CatChip, Empty, FolderRail, keyToFolder, PhotoTile, plural, startPhotoDrag, usePagedPhotos, VirtualGrid } from './ui';

/** Selection, focus and keyboard for a grid of photos. */
export function useGridKeys(
  items: (PPhoto | undefined)[],
  total: number,
  opts: { onAssign: (ids: number[], key: string) => void; onOpen: (p: PPhoto, i: number) => void; extra?: (e: KeyboardEvent, focused: PPhoto | undefined, index: number) => boolean },
) {
  const selected = useP((s) => s.selected);
  const focus = useP((s) => s.focus);
  const cats = useP((s) => s.categories);
  const cols = useRef(4);
  const scrollTo = useRef<(i: number) => void>(() => {});
  const anchor = useRef<number | null>(null);
  const order = useMemo(() => items.map((p) => p?.id), [items]);
  const indexOf = (id: number | null) => (id == null ? -1 : order.indexOf(id));

  const pointer = useCallback(
    (e: React.MouseEvent, p: PPhoto) => {
      if (e.button !== 0) return;
      const s = getP();
      const i = order.indexOf(p.id);
      if (e.shiftKey && anchor.current != null) {
        const a = order.indexOf(anchor.current);
        const range = order.slice(Math.min(a, i), Math.max(a, i) + 1).filter((x): x is number => x != null);
        setP({ selected: new Set(e.metaKey || e.ctrlKey ? [...s.selected, ...range] : range), focus: p.id });
        e.preventDefault();
      } else if (e.metaKey || e.ctrlKey) {
        const next = new Set(s.selected);
        if (next.has(p.id)) next.delete(p.id);
        else next.add(p.id);
        anchor.current = p.id;
        setP({ selected: next, focus: p.id });
      } else if (!s.selected.has(p.id)) {
        anchor.current = p.id;
        setP({ selected: new Set([p.id]), focus: p.id });
      } else setP({ focus: p.id });
    },
    [order],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea, select, [contenteditable="true"]')) return;
      const s = getP();
      if (s.viewer || s.planOpen || s.manageOpen) return;
      const fi = indexOf(s.focus);
      const focused = fi >= 0 ? items[fi] : undefined;
      if (opts.extra?.(e, focused, fi)) return;
      const move = (d: number) => {
        e.preventDefault();
        const next = Math.max(0, Math.min(total - 1, (fi < 0 ? 0 : fi + d)));
        const id = order[next];
        if (id == null) return;
        if (e.shiftKey) {
          const a = anchor.current != null ? order.indexOf(anchor.current) : next;
          setP({ selected: new Set(order.slice(Math.min(a, next), Math.max(a, next) + 1).filter((x): x is number => x != null)), focus: id });
        } else {
          anchor.current = id;
          setP({ selected: new Set([id]), focus: id });
        }
        scrollTo.current(next);
      };
      if (e.key === 'ArrowRight') return move(1);
      if (e.key === 'ArrowLeft') return move(-1);
      if (e.key === 'ArrowDown') return move(cols.current);
      if (e.key === 'ArrowUp') return move(-cols.current);
      if ((e.key === 'Enter' || e.key === ' ') && focused) {
        e.preventDefault();
        return opts.onOpen(focused, fi);
      }
      if (e.key === 'Escape') {
        if (s.selected.size) return setP({ selected: new Set() });
        return setView('board');
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        return setP({ selected: new Set(order.filter((x): x is number => x != null)) });
      }
      const key = !e.metaKey && !e.ctrlKey && !e.altKey ? keyToFolder(e.key, cats) : null;
      if (key) {
        const ids = s.selected.size ? [...s.selected] : focused ? [focused.id] : [];
        if (ids.length) {
          e.preventDefault();
          opts.onAssign(ids, key);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return {
    selected,
    focus,
    pointer,
    onScrollTo: useCallback((fn: (i: number) => void, c: number) => {
      scrollTo.current = fn;
      cols.current = c;
    }, []),
  };
}

export function openViewer(items: (PPhoto | undefined)[], index: number) {
  const list = items.filter((x): x is PPhoto => !!x);
  const p = items[index];
  setP({ viewer: { items: list, index: Math.max(0, p ? list.indexOf(p) : 0) } });
}

export function FolderSheet() {
  const jobId = useP((s) => s.jobId)!;
  const key = useP((s) => s.folderKey)!;
  const rev = useP((s) => s.rev);
  const cats = useP((s) => s.categories);
  const board = useP((s) => s.board);
  const folder = board?.folders.find((f) => f.key === key);
  const [order, setOrder] = useState<'confidence' | 'least' | 'date'>('confidence');
  const fetchPage = useCallback((o: number, l: number) => papi.photos(jobId, key, o, l, order), [jobId, key, order]);
  const { total, items, ensure, setItems } = usePagedPhotos(`${jobId}|${key}|${order}|${rev}`, fetchPage);
  const scrollRef = useRef<HTMLDivElement>(null);

  const move = useCallback(
    async (ids: number[], to: string) => {
      if (to === key) {
        // The folder's own key confirms the photos: they become labels and stay put.
        const ok = await assign(ids, to, 'review');
        if (ok) setItems((cur) => cur.map((p) => (p && ids.includes(p.id) ? { ...p, labelled: true, source: 'label', confidence: 1 } : p)));
        return;
      }
      const ok = await assign(ids, to, 'move');
      if (ok) setItems((cur) => cur.map((p) => (p && ids.includes(p.id) ? undefined : p)));
    },
    [key, setItems],
  );
  const grid = useGridKeys(items, total ?? 0, { onAssign: (ids, k) => void move(ids, k), onOpen: (_p, i) => openViewer(items, i) });

  return (
    <div className="p-sheet" style={{ '--c': catColor(key, cats) } as React.CSSProperties}>
      <header className="p-sheet-head">
        <button className="icon-btn" title="Back to the board (Esc)" onClick={() => setView('board')}>
          <Icon name="back" />
        </button>
        <span className="p-sheet-swatch" />
        <div className="p-sheet-title">
          <h2>{folder?.name ?? key}</h2>
          <span>
            {total != null ? plural(total, 'photo') : '…'}
            {folder ? ` · ${fmtBytes(folder.bytes)}` : ''} · {folder?.description}
          </span>
        </div>
        <div className="seg sm">
          {(
            [
              ['confidence', 'Most sure'],
              ['least', 'Least sure'],
              ['date', 'Date'],
            ] as const
          ).map(([o, l]) => (
            <button key={o} className={order === o ? 'on' : ''} onClick={() => setOrder(o)}>
              {l}
            </button>
          ))}
        </div>
        <button className="btn sm ghost hide-sm" onClick={() => setP({ manageOpen: true })} title="Rename or describe folders">
          <Icon name="sliders" size={13} /> Edit
        </button>
      </header>
      <SelectionBar total={total ?? 0} onMove={(k) => void move([...grid.selected], k)} />
      <div className="p-scroll" ref={scrollRef}>
        {total === 0 && <Empty icon="photo" title="No photos here" />}
        {total != null && total > 0 && (
          <VirtualGrid
            items={items}
            total={total}
            ensure={ensure}
            scrollRef={scrollRef}
            onScrollTo={grid.onScrollTo}
            render={(p, i) => (
              <PhotoTile
                p={p}
                cats={cats}
                selected={grid.selected.has(p.id)}
                focused={grid.focus === p.id}
                onPointer={grid.pointer}
                onOpen={() => openViewer(items, i)}
                onDragStart={(e, p0) => {
                  const sel = getP().selected;
                  startPhotoDrag(e, sel.has(p0.id) ? [...sel] : [p0.id], p0);
                }}
              />
            )}
          />
        )}
      </div>
      <FolderRail cats={cats} current={key} onAssign={(k, ids) => void move(ids ?? [...grid.selected], k)} />
    </div>
  );
}

function SelectionBar({ total, onMove }: { total: number; onMove: (key: string) => void }) {
  const selected = useP((s) => s.selected);
  const cats = useP((s) => s.categories);
  if (!selected.size)
    return (
      <div className="p-selbar hint">
        <Icon name="keyboard" size={13} /> Click, Shift-click or {modKey}-click to select · arrows move · <kbd>1</kbd>–<kbd>0</kbd> files the selection (this
        folder's own key confirms it) · drag onto a folder below
      </div>
    );
  return (
    <div className="p-selbar">
      <b>{selected.size.toLocaleString()}</b> of {total.toLocaleString()} selected
      <span className="p-selbar-cats">
        {cats.slice(0, 10).map((c) => (
          <button key={c.key} className="p-selbar-cat" onClick={() => onMove(c.key)} title={`Move to ${c.name}`}>
            <CatChip k={c.key} cats={cats} small hotkey />
          </button>
        ))}
      </span>
      <button className="btn sm ghost" onClick={() => setP({ selected: new Set() })}>
        Clear
      </button>
    </div>
  );
}

// ------------------------------------------------------------------ search results

export function SearchResults() {
  const items = useP((s) => s.searchItems);
  const q = useP((s) => s.searchQ);
  const used = useP((s) => s.searchUsed);
  const loading = useP((s) => s.searchLoading);
  const cats = useP((s) => s.categories);
  const scrollRef = useRef<HTMLDivElement>(null);
  const list = items ?? [];
  const grid = useGridKeys(list, list.length, {
    onAssign: (ids, k) => void assign(ids, k, 'move'),
    onOpen: (_p, i) => openViewer(list, i),
  });
  return (
    <div className="p-sheet p-search-sheet">
      <header className="p-sheet-head">
        <button className="icon-btn" title="Back to the board" onClick={() => setView('board')}>
          <Icon name="back" />
        </button>
        <span className="p-sheet-swatch srch">
          <Icon name="search" size={14} />
        </span>
        <div className="p-sheet-title">
          <h2>“{q}”</h2>
          <span>
            {loading ? 'Searching…' : `${plural(list.length, 'match', 'matches')} · ${used === 'meaning' ? 'by meaning (image vectors)' : 'by tag'}`}
          </span>
        </div>
      </header>
      <div className="p-scroll" ref={scrollRef}>
        {!loading && list.length === 0 && (
          <Empty icon="search" title="Nothing matched">
            Try other words, or switch to Meaning to search by what is in the photo.
          </Empty>
        )}
        {list.length > 0 && (
          <VirtualGrid
            items={list}
            total={list.length}
            ensure={() => {}}
            scrollRef={scrollRef}
            onScrollTo={grid.onScrollTo}
            render={(p, i) => (
              <PhotoTile
                p={p}
                cats={cats}
                selected={grid.selected.has(p.id)}
                focused={grid.focus === p.id}
                showSuggestion
                onPointer={grid.pointer}
                onOpen={() => openViewer(list, i)}
                onDragStart={(e, p0) => {
                  const sel = getP().selected;
                  startPhotoDrag(e, sel.has(p0.id) ? [...sel] : [p0.id], p0);
                }}
              />
            )}
          />
        )}
      </div>
      <FolderRail cats={cats} onAssign={(k, ids) => void assign(ids ?? [...getP().selected], k, 'move')} disabled={!grid.selected.size} />
    </div>
  );
}
