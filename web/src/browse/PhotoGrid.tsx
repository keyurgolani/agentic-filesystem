// The photo view (Lagoon 2, COMPONENTS §5): a justified grid (Flickr's layout: fill a row at native aspect ratios,
// seal it when it drops under the target height, scale it to the width), one header per day, a date scrubber on the
// right, no captions; a check circle on hover, selected photos shrink inside their cell, and a floating glass bar acts
// on the selection. Aspect ratios come from the thumbnails as they load (3:2 until then); the scroll position stays.
// Only the rows on screen are rendered. Browse opens a folder that is 60 % or more photos in this view.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { thumbUrl, type Entry } from '../api';
import { Icon, KindGlyph } from '../icons';
import { askClaude, clearSelection, getState, nav, selectClick, set, useStore } from '../store';
import { fmtBytes, plural, sortEntries } from '../util';
import { itemHandlers } from '../components/items';
import { Button, EmptyState, Skeleton } from '../ui';
import { browse, go, useV2 } from '../shell/v2store';
import { useDensity } from '../shellpref';
import { usePhone } from './common';


// Aspect ratios learnt from thumbnails (width / height), shared by every photo view in this page.
const ratios = new Map<string, number>();
const DEFAULT_AR = 3 / 2;

interface Cell {
  e: Entry;
  x: number;
  w: number;
}
interface Line {
  kind: 'day' | 'row';
  top: number;
  h: number;
  day?: { label: string; count: number; key: string; at: number };
  cells?: Cell[];
}

const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
const dayFmtY = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const monFmt = new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric' });
const monShort = new Intl.DateTimeFormat(undefined, { month: 'short' });
const monLong = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });

function layout(photos: Entry[], width: number, target: number, gap: number, headH: number): { lines: Line[]; height: number } {
  const lines: Line[] = [];
  let y = 0;
  const now = new Date().getFullYear();
  // Days, newest first (the photos arrive sorted by date). When days hold only a photo or two each (a scattered
  // folder), months read better: one header per month.
  const group = (byMonth: boolean) => {
    const m = new Map<string, Entry[]>();
    for (const e of photos) {
      const d = new Date(e.mtime ?? 0);
      const k = byMonth ? `${d.getFullYear()}-${d.getMonth()}` : `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      m.set(k, [...(m.get(k) ?? []), e]);
    }
    return m;
  };
  let days = group(false);
  const byMonth = days.size > 6 && photos.length / days.size < 3;
  if (byMonth) days = group(true);
  for (const [k, es] of days) {
    const d = new Date(es[0].mtime ?? 0);
    const label = byMonth ? monLong.format(d) : d.getFullYear() === now ? dayFmt.format(d) : dayFmtY.format(d);
    lines.push({ kind: 'day', top: y, h: headH, day: { key: k, label, count: es.length, at: es[0].mtime ?? 0 } });
    y += headH;
    let cur: { e: Entry; ar: number }[] = [];
    let sum = 0;
    const seal = (h: number, last: boolean) => {
      let x = 0;
      const cells = cur.map((c, i) => {
        const w = i === cur.length - 1 && !last ? width - x : Math.round(c.ar * h);
        const cell = { e: c.e, x, w };
        x += w + gap;
        return cell;
      });
      lines.push({ kind: 'row', top: y, h: Math.round(h), cells });
      y += Math.round(h) + gap;
      cur = [];
      sum = 0;
    };
    for (const e of es) {
      const ar = Math.max(0.4, Math.min(3, ratios.get(e.path) ?? DEFAULT_AR));
      cur.push({ e, ar });
      sum += ar;
      const h = (width - gap * (cur.length - 1)) / sum;
      if (h < target) seal(h, false);
    }
    if (cur.length) seal(target, true);
  }
  return { lines, height: y + 24 };
}

export function PhotoGrid() {
  const cwd = useStore((s) => s.cwd);
  const listing = useStore((s) => s.listings[s.cwd]);
  const selection = useStore((s) => s.selection);
  const focus = useStore((s) => s.focus);
  const renaming = useStore((s) => s.renaming);
  const orgs = useV2((s) => s.orgs);
  const density = useDensity();
  const phone = usePhone();
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [viewH, setViewH] = useState(800);
  const [scroll, setScroll] = useState(0);
  const [learnt, setLearnt] = useState(0);
  const [scrubbing, setScrubbing] = useState(false);
  const pad = phone ? 0 : 20;
  const gap = phone ? 2 : 4;
  const target = phone ? 120 : density === 'compact' ? 140 : 180;

  const entries = listing?.data?.entries ?? [];
  const dirs = useMemo(() => sortEntries(entries.filter((e) => e.type === 'dir'), 'name', 1), [entries]);
  const photos = useMemo(() => entries.filter((e) => e.type === 'file' && (e.kind === 'image' || e.kind === 'video')).sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0)), [entries]);
  const others = entries.length - dirs.length - photos.length;
  const videos = photos.filter((e) => e.kind === 'video').length;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setWidth(el.clientWidth);
      setViewH(el.clientHeight);
    });
    ro.observe(el);
    setWidth(el.clientWidth);
    setViewH(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  // Ratios arrive as thumbnails load: re-lay out at most every 200 ms.
  const pendingLearn = useRef<ReturnType<typeof setTimeout>>(undefined);
  const learn = useCallback((path: string, ar: number) => {
    if (Math.abs((ratios.get(path) ?? 0) - ar) < 0.01) return;
    ratios.set(path, ar);
    if (!pendingLearn.current) pendingLearn.current = setTimeout(() => ((pendingLearn.current = undefined), setLearnt((n) => n + 1)), 200);
  }, []);
  useEffect(() => () => clearTimeout(pendingLearn.current), []);

  const inner = Math.max(0, width - pad * 2 - (phone ? 0 : 56));
  const headH = phone ? 40 : 52;
  const { lines, height } = useMemo(() => (inner ? layout(photos, inner, target, gap, headH) : { lines: [], height: 0 }), [photos, inner, target, gap, headH, learnt]); // eslint-disable-line react-hooks/exhaustive-deps

  const order = useMemo(() => lines.flatMap((l) => l.cells?.map((c) => c.e.path) ?? []), [lines]);
  const getOrder = useCallback(() => order, [order]);
  // Row-aware up and down: the photo under the focused one's centre in the next or previous row.
  useEffect(() => {
    nav.order = order;
    nav.cols = 1;
    nav.vstep = (f, dir) => {
      const rows = lines.filter((l) => l.kind === 'row');
      const ri = rows.findIndex((r) => r.cells!.some((c) => c.e.path === f));
      if (ri < 0) return dir;
      const cell = rows[ri].cells!.find((c) => c.e.path === f)!;
      const next = rows[ri + dir];
      if (!next) return 0;
      const mid = cell.x + cell.w / 2;
      const to = next.cells!.reduce((best, c) => (Math.abs(c.x + c.w / 2 - mid) < Math.abs(best.x + best.w / 2 - mid) ? c : best), next.cells![0]);
      return order.indexOf(to.e.path) - order.indexOf(f!);
    };
    return () => {
      nav.vstep = undefined;
    };
  }, [order, lines]);

  // Keep the focused photo on screen.
  useEffect(() => {
    if (!focus || !ref.current) return;
    const l = lines.find((x) => x.cells?.some((c) => c.e.path === focus));
    if (!l) return;
    const el = ref.current;
    if (l.top < el.scrollTop) el.scrollTop = l.top - headH;
    else if (l.top + l.h > el.scrollTop + el.clientHeight) el.scrollTop = l.top + l.h - el.clientHeight + 16;
  }, [focus]); // eslint-disable-line react-hooks/exhaustive-deps

  const lo = scroll - 600;
  const hi = scroll + viewH + 600;
  const visible = lines.filter((l) => l.top + l.h >= lo && l.top <= hi);
  const selMode = selection.size > 0 && [...selection].some((p) => order.includes(p));
  // The day header that is pinned at the top while scrolling.
  const days = lines.filter((l) => l.kind === 'day');
  const curDay = [...days].reverse().find((d) => d.top <= scroll + 4) ?? days[0];

  // Scrubber marks: months (years when the span is long), placed at their first section.
  const marks = useMemo(() => {
    if (!height || !days.length) return [] as { label: string; top: number; at: number }[];
    const out: { label: string; top: number; at: number }[] = [];
    const span = (days[0].day!.at - days[days.length - 1].day!.at) / 86_400_000;
    let last = '';
    for (const d of days) {
      const dt = new Date(d.day!.at);
      const key = span > 400 ? String(dt.getFullYear()) : `${dt.getFullYear()}-${dt.getMonth()}`;
      if (key === last) continue;
      last = key;
      out.push({ label: span > 400 ? String(dt.getFullYear()) : monShort.format(dt), top: d.top / height, at: d.day!.at });
    }
    return out.slice(0, 40);
  }, [days, height]);
  const scrubTo = (clientY: number) => {
    const el = ref.current;
    const bar = el?.parentElement?.querySelector<HTMLElement>('.pg-scrub');
    if (!el || !bar) return;
    const r = bar.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientY - r.top) / r.height));
    el.scrollTop = f * (height - el.clientHeight);
  };

  const org = orgs.find((o) => o.scope.folders.includes(cwd) && o.lenses.includes('photos') && !['done', 'done_with_skips', 'undone'].includes(o.state));

  if (!listing?.data)
    return (
      <div className="v2-pg">
        <Skeleton kind="tile" count={12} />
      </div>
    );

  return (
    <div className={'v2-pg' + (phone ? ' phone' : '') + (selMode ? ' selecting' : '')}>
      <div className="pg-bar">
        {dirs.length > 0 && (
          <span className="pg-dirs">
            {dirs.slice(0, 8).map((d) => (
              <button key={d.path} type="button" className="ui-fchip" onClick={() => browse(d.path)} title={d.name}>
                <KindGlyph kind="folder" size={14} />
                <span className="ui-ell">{d.name}</span>
              </button>
            ))}
            {dirs.length > 8 && <span className="ui-muted">+{dirs.length - 8}</span>}
          </span>
        )}
        {org && !phone && (
          <span className="pg-facets">
            {[
              ['image', 'Events', 'propose'],
              ['copy', 'Duplicates', 'propose'],
            ].map(([ic, l, st]) => (
              <button key={l} type="button" className="ui-fchip" onClick={() => go({ view: 'org', id: org.id, stage: st as 'propose' })}>
                <Icon name={ic} size={14} />
                {l}
              </button>
            ))}
          </span>
        )}
        <span className="sp" />
        <span className="pg-count ui-num">
          {plural(photos.length - videos, 'photo')}
          {videos ? ` · ${plural(videos, 'video')}` : ''}
          {others > 0 ? ` · ${plural(others, 'other file')}` : ''}
        </span>
      </div>
      <div
        className="pg-scroll"
        ref={ref}
        onScroll={(e) => setScroll((e.target as HTMLElement).scrollTop)}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('pg-spacer')) clearSelection();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          set({ menu: { x: e.clientX, y: e.clientY, paths: [cwd], folder: cwd, background: true } });
        }}
        role="listbox"
        aria-label="Photos"
        aria-multiselectable="true"
        tabIndex={0}
      >
        {photos.length === 0 && <EmptyState icon="image" title="No photos in this folder" action={<Button size="sm" onClick={() => set({ view: 'list' })}>Show as a list</Button>} />}
        <div className="pg-spacer" style={{ height, marginLeft: pad, width: inner }}>
          {visible.map((l) =>
            l.kind === 'day' ? (
              <div key={'d' + l.day!.key} className="pg-day" style={{ top: l.top, height: l.h }}>
                <b>{l.day!.label}</b>
                <span className="ui-muted ui-num">{plural(l.day!.count, 'photo')}</span>
                {/* Selecting a whole day is a pointer shortcut (keyboard: Shift with the arrows, or Ctrl+A); a button here
                    would be a control inside the listbox, which only holds options. */}
                <span
                  className="pg-dayck"
                  aria-hidden="true"
                  title={`Select ${l.day!.label}`}
                  onClick={() => {
                    const ps = lines.filter((x) => x.kind === 'row' && x.top > l.top && (days[days.indexOf(l) + 1]?.top ?? Infinity) > x.top).flatMap((x) => x.cells!.map((c) => c.e.path));
                    set({ selection: new Set([...getState().selection, ...ps]), anchor: ps[0] ?? null, focus: ps[ps.length - 1] ?? null });
                  }}
                />
              </div>
            ) : (
              <div key={'r' + l.top} className="pg-row" style={{ top: l.top, height: l.h }}>
                {l.cells!.map((c) => (
                  <Photo key={c.e.path} e={c.e} x={c.x} w={c.w} h={l.h} sel={selection.has(c.e.path)} focused={focus === c.e.path} selMode={selMode} renaming={renaming === c.e.path} getOrder={getOrder} learn={learn} />
                ))}
              </div>
            ),
          )}
        </div>
      </div>
      {!phone && curDay && (
        <div
          className={'pg-scrub' + (scrubbing ? ' on' : '')}
          aria-hidden="true"
          onMouseDown={(e) => {
            setScrubbing(true);
            scrubTo(e.clientY);
            const mv = (ev: MouseEvent) => scrubTo(ev.clientY);
            const up = () => {
              setScrubbing(false);
              window.removeEventListener('mousemove', mv);
              window.removeEventListener('mouseup', up);
            };
            window.addEventListener('mousemove', mv);
            window.addEventListener('mouseup', up);
          }}
        >
          {marks.map((m, i) => (
            <span key={i} className="mk" style={{ top: `${m.top * 100}%` }}>
              {m.label}
            </span>
          ))}
          <span className="now" style={{ top: `${height ? (scroll / height) * 100 : 0}%` }}>
            <span className="lbl">{monFmt.format(new Date(curDay.day!.at))}</span>
          </span>
        </div>
      )}
      {selMode && <PhotoSelBar />}
    </div>
  );
}

const Photo = memo(function Photo({ e, x, w, h, sel, focused, selMode, renaming, getOrder, learn }: { e: Entry; x: number; w: number; h: number; sel: boolean; focused: boolean; selMode: boolean; renaming: boolean; getOrder: () => string[]; learn: (p: string, ar: number) => void }) {
  const [ok, setOk] = useState<boolean | null>(null);
  const handlers = itemHandlers(e, getOrder);
  const video = e.kind === 'video';
  return (
    <div
      className={'ph' + (sel ? ' sel' : '') + (focused ? ' focus' : '') + (renaming ? ' renaming' : '')}
      style={{ left: x, width: w, height: h }}
      data-path={e.path}
      role="option"
      aria-selected={sel}
      aria-label={e.name}
      title={`${e.name} · ${fmtBytes(e.size)}`}
      {...handlers}
    >
      {ok !== true && <span className="ph-glyph"><KindGlyph kind={e.kind} ext={e.ext} size={Math.min(40, h / 3)} /></span>}
      {!video && ok !== false && (
        <img
          src={thumbUrl(e.path, e.mtime, h > 200 ? 512 : 256)}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          className={ok ? 'in' : ''}
          onLoad={(ev) => {
            const im = ev.currentTarget;
            if (im.naturalWidth && im.naturalHeight) learn(e.path, im.naturalWidth / im.naturalHeight);
            setOk(true);
          }}
          onError={() => setOk(false)}
        />
      )}
      {video && <span className="badge-v">Video</span>}
      {/* The tick is a pointer shortcut (add to the selection); keyboard and screen readers select the option itself
          (Space), so it is not a second control inside the option. */}
      <span
        className={'ck' + (sel ? ' on' : '') + (selMode ? ' shown' : '')}
        aria-hidden="true"
        onMouseDown={(ev) => ev.stopPropagation()}
        onClick={(ev) => {
          ev.stopPropagation();
          selectClick(e.path, { shiftKey: ev.shiftKey, metaKey: true, ctrlKey: false }, getOrder());
        }}
      >
        {sel && <Icon name="check" size={12} />}
      </span>
    </div>
  );
});

/** The floating glass bar for the selected photos: Move to…, Quick Look, Ask, Recycle. */
function PhotoSelBar() {
  const selection = useStore((s) => s.selection);
  const paths = [...selection];
  return (
    <div className="pg-selbar ui-glass" role="toolbar" aria-label="Selected photos">
      <b className="ui-num">{paths.length.toLocaleString()} selected</b>
      <Button size="sm" variant="ghost" icon="move" onClick={() => set({ dialog: { kind: 'picker', sources: paths } })}>
        Move to…
      </Button>
      <Button size="sm" variant="ghost" icon="eye" onClick={() => set({ quickLook: getState().focus ?? paths[0] })}>
        Quick Look
      </Button>
      <Button size="sm" variant="ghost" icon="spark" className="clayish" onClick={() => askClaude(paths)}>
        Ask
      </Button>
      <Button size="sm" variant="ghost" icon="trash" className="dangerish" onClick={() => set({ sheet: { action: { type: 'trash', sources: paths } } })}>
        Recycle
      </Button>
      <button type="button" className="ui-ibtn sm" aria-label="Clear the selection" onClick={() => clearSelection()}>
        <Icon name="x" size={16} />
      </button>
    </div>
  );
}

