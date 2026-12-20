// Review Unsure: a page at a time, sorted by confidence. Number keys file a photo, "accept this
// page" takes every suggestion; each answer becomes a label that trains the classifier head.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type React from 'react';
import { Icon } from '../icons';
import { fmtLong } from '../util';
import { papi, type PHead, type PPhoto } from './papi';
import { acceptPage, assign, getP, setP, setView, startVision, trainHead, useP } from './pstore';
import { catColor, catName, Empty, FolderRail, keyToFolder, PhotoTile, pct, plural, startPhotoDrag } from './ui';
import { openViewer } from './FolderSheet';

const PAGE = 24;

export function Review() {
  const jobId = useP((s) => s.jobId)!;
  const rev = useP((s) => s.rev);
  const cats = useP((s) => s.categories);
  const head = useP((s) => s.head);
  const selected = useP((s) => s.selected);
  const focus = useP((s) => s.focus);
  const [order, setOrder] = useState<'confidence' | 'least'>('confidence');
  const [page, setPage] = useState(0);
  const [data, setData] = useState<{ total: number; items: PPhoto[] } | null>(null);
  const [gone, setGone] = useState<Set<number>>(new Set());
  const [showHead, setShowHead] = useState(true);

  const load = useCallback(() => {
    papi.photos(jobId, 'unsure', page * PAGE, PAGE, order).then(
      (r) => {
        setData(r);
        setGone(new Set());
        if (r.items.length && !r.items.some((p) => p.id === getP().focus)) setP({ focus: r.items[0].id, selected: new Set() });
      },
      () => setData({ total: 0, items: [] }),
    );
  }, [jobId, page, order]);
  useEffect(load, [load, rev]);
  // Whether the vision pass ran for this job: the banner below says so from the start.
  useEffect(() => {
    papi.job(jobId).then((r) => setP({ vision: r.vision }), () => {});
  }, [jobId]);

  const items = useMemo(() => (data?.items ?? []).filter((p) => !gone.has(p.id)), [data, gone]);
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE));

  const file = useCallback(
    async (ids: number[], key: string) => {
      const idx = items.findIndex((p) => p.id === getP().focus);
      setGone((g) => new Set([...g, ...ids]));
      const rest = items.filter((p) => !ids.includes(p.id));
      setP({ focus: rest[Math.min(Math.max(idx, 0), rest.length - 1)]?.id ?? null, selected: new Set() });
      await assign(ids, key, 'review');
    },
    [items],
  );

  const acceptAll = useCallback(async () => {
    const ids = items.map((p) => p.id);
    if (!ids.length) return;
    setGone((g) => new Set([...g, ...ids]));
    await acceptPage(ids);
  }, [items]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea, select')) return;
      const s = getP();
      if (s.viewer || s.planOpen || s.manageOpen) return;
      const i = items.findIndex((p) => p.id === s.focus);
      const p = i >= 0 ? items[i] : undefined;
      const go = (d: number) => {
        e.preventDefault();
        const n = items[Math.max(0, Math.min(items.length - 1, (i < 0 ? 0 : i + d)))];
        if (n) setP({ focus: n.id, selected: e.shiftKey ? new Set([...s.selected, n.id]) : new Set() });
      };
      const cols = Math.max(1, Math.round((document.querySelector('.p-review-grid')?.clientWidth ?? 800) / 180));
      if (e.key === 'ArrowRight') return go(1);
      if (e.key === 'ArrowLeft') return go(-1);
      if (e.key === 'ArrowDown') return go(cols);
      if (e.key === 'ArrowUp') return go(-cols);
      if (e.key === 'Enter' && e.shiftKey) {
        e.preventDefault();
        return void acceptAll();
      }
      if ((e.key === 'Enter' || e.key === ' ') && p) {
        e.preventDefault();
        return openViewer(items, i);
      }
      if ((e.key === 'a' || e.key === 'A') && !e.metaKey && !e.ctrlKey && p) {
        e.preventDefault();
        const k = p.vlm?.folder_key || p.suggestion;
        return void file(s.selected.size ? [...s.selected] : [p.id], k);
      }
      if (e.key === 'PageDown' || (e.key === ']' && !e.metaKey)) {
        e.preventDefault();
        return setPage((x) => Math.min(pages - 1, x + 1));
      }
      if (e.key === 'PageUp' || (e.key === '[' && !e.metaKey)) {
        e.preventDefault();
        return setPage((x) => Math.max(0, x - 1));
      }
      if (e.key === 'Escape') return s.selected.size ? setP({ selected: new Set() }) : setView('board');
      const key = !e.metaKey && !e.ctrlKey && !e.altKey ? keyToFolder(e.key, s.categories) : null;
      if (key && (p || s.selected.size)) {
        e.preventDefault();
        void file(s.selected.size ? [...s.selected] : [p!.id], key);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [items, file, acceptAll, pages]);

  const pointer = (e: React.MouseEvent, p: PPhoto) => {
    if (e.button !== 0) return;
    const s = getP();
    if (e.metaKey || e.ctrlKey || e.shiftKey) {
      const next = new Set(s.selected);
      if (next.has(p.id)) next.delete(p.id);
      else next.add(p.id);
      setP({ selected: next, focus: p.id });
    } else setP({ focus: p.id, selected: new Set() });
  };

  return (
    <div className={'p-review' + (showHead ? ' with-head' : '')}>
      <div className="p-review-main">
        <header className="p-sheet-head">
          <button className="icon-btn" title="Back to the board (Esc)" onClick={() => setView('board')}>
            <Icon name="back" />
          </button>
          <span className="p-sheet-swatch unsure">
            <Icon name="target" size={14} />
          </span>
          <div className="p-sheet-title">
            <h2>Review unsure photos</h2>
            <span>
              {plural(total, 'photo')} below the confidence threshold · page {page + 1} of {pages}
            </span>
          </div>
          <div className="seg sm">
            <button className={order === 'confidence' ? 'on' : ''} onClick={() => (setOrder('confidence'), setPage(0))}>
              Most likely first
            </button>
            <button className={order === 'least' ? 'on' : ''} onClick={() => (setOrder('least'), setPage(0))}>
              Hardest first
            </button>
          </div>
          <button className="btn primary sm" disabled={!items.length} onClick={() => void acceptAll()} title="Accept every suggestion on this page (Shift+Enter)">
            <Icon name="check" size={13} /> Accept this page <kbd>⇧↵</kbd>
          </button>
          <button className={'icon-btn' + (showHead ? ' on' : '')} title="Classifier" onClick={() => setShowHead(!showHead)}>
            <Icon name="target" />
          </button>
        </header>
        {total > 0 && <VisionBanner total={total} />}
        <div className="p-selbar hint">
          <Icon name="keyboard" size={13} /> <kbd>1</kbd>–<kbd>0</kbd> file the focused photo · <kbd>A</kbd> accepts its suggestion · arrows move ·{' '}
          <kbd>Space</kbd> enlarges · <kbd>[</kbd> <kbd>]</kbd> pages
        </div>
        <div className="p-scroll">
          {data && total === 0 ? (
            <Empty icon="check" title="Nothing left to review">
              Every photo is filed with enough confidence.
            </Empty>
          ) : (
            <div className="p-review-grid" role="grid">
              {items.map((p, i) => (
                <PhotoTile
                  key={p.id}
                  p={p}
                  cats={cats}
                  selected={selected.has(p.id)}
                  focused={focus === p.id}
                  showSuggestion
                  onPointer={pointer}
                  onOpen={() => openViewer(items, i)}
                  onDragStart={(e, p0) => startPhotoDrag(e, selected.has(p0.id) ? [...selected] : [p0.id], p0)}
                />
              ))}
              {!data && Array.from({ length: 12 }, (_, i) => <div key={i} className="p-tile ph" />)}
            </div>
          )}
          {pages > 1 && (
            <div className="p-pager">
              <button className="btn sm" disabled={page === 0} onClick={() => setPage(page - 1)}>
                <Icon name="back" size={12} /> Previous
              </button>
              <span className="mono">
                {page + 1} / {pages}
              </span>
              <button className="btn sm" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>
                Next <Icon name="forward" size={12} />
              </button>
            </div>
          )}
        </div>
        <FolderRail cats={cats} onAssign={(k, ids) => {
          const s = getP();
          const target = ids ?? (s.selected.size ? [...s.selected] : s.focus != null ? [s.focus] : []);
          if (target.length) void file(target, k);
        }} />
      </div>
      {showHead && (
        <aside className="p-headpanel">
          <HeadPanel head={head} />
        </aside>
      )}
    </div>
  );
}

/** At the top of Review from the start: the vision model can describe the unsure photos before you file them. */
function VisionBanner({ total }: { total: number }) {
  const vision = useP((s) => s.vision);
  const busy = vision?.state === 'running' || vision?.state === 'waiting';
  const done = vision?.state === 'done';
  return (
    <div className={'p-hint p-vision-banner' + (done ? ' done' : '')} role="note">
      <span className="p-hint-icon">
        <Icon name="eyeScan" size={15} />
      </span>
      <span className="p-hint-text">
        {busy ? (
          <>
            Describing unsure photos: {vision!.done.toLocaleString()} of {vision!.total.toLocaleString()}
            {vision!.state === 'waiting' ? ' (waiting while another large model uses the GPU)' : ''}. Tags and a folder guess appear on each tile.
          </>
        ) : done ? (
          <>Vision tags are on the tiles: three tags and a folder guess per photo{vision?.errors ? ` (${vision.errors} could not be described)` : ''}.</>
        ) : (
          <>
            <b>Recommended first:</b> let the local vision model (Ollama) describe these {plural(total, 'unsure photo')}. Each tile gets three tags and a folder
            guess, which makes filing them quicker. It runs on this machine.
          </>
        )}
        {vision?.note && <span className="p-muted"> {vision.note}</span>}
      </span>
      <button className={'btn sm' + (busy || done ? ' ghost' : ' primary')} onClick={() => void startVision(busy)}>
        <Icon name="eyeScan" size={13} /> {busy ? 'Stop' : done ? 'Run again' : 'Describe unsure photos'}
      </button>
    </div>
  );
}

export function HeadPanel({ head }: { head: PHead | null }) {
  const cats = useP((s) => s.categories);
  const [busy, setBusy] = useState(false);
  if (!head) return null;
  const need = head.min_labels;
  const frac = Math.min(1, head.labels / need);
  const rep = head.report;
  return (
    <div className="p-head">
      <h4>
        <Icon name="target" size={13} /> Your classifier
      </h4>
      <div className="p-head-labels">
        <div className="p-progress-bar small">
          <span style={{ width: `${Math.max(3, frac * 100)}%` }} />
        </div>
        <span>
          <b>{head.labels}</b> labels{head.labels < need ? ` · ${need - head.labels} more to train` : ''}
        </span>
      </div>
      <button
        className="btn primary sm"
        disabled={busy || head.labels < need}
        onClick={async () => {
          setBusy(true);
          await trainHead();
          setBusy(false);
        }}
      >
        {busy ? <span className="spinner" /> : <Icon name="sparkle" size={13} />} {head.active ? 'Retrain' : 'Train'} on my labels
      </button>
      {head.stale && <div className="sheet-warn">The folders changed since training. Retrain to use the head again.</div>}
      {rep && (
        <>
          <p className="p-muted small">
            Trained {head.trained_at ? fmtLong(head.trained_at) : ''} on {rep.n} labels. Held-out (5-fold) accuracy {pct(rep.accuracy)}; temperature{' '}
            {rep.temperature.toFixed(2)}. Each folder files a photo on its own only above the threshold that keeps held-out precision at{' '}
            {pct(head.target_precision)}.
          </p>
          <table className="p-headtable">
            <thead>
              <tr>
                <th>Folder</th>
                <th title="Held-out precision at the threshold">Precision</th>
                <th title="Labels in this folder">Labels</th>
                <th title="Confidence needed to file without review">Threshold</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(rep.folders).map(([k, f]) => (
                <tr key={k}>
                  <td>
                    <span className="p-dot" style={{ '--c': catColor(k, cats) } as React.CSSProperties} /> {catName(k, cats)}
                  </td>
                  <td>
                    {f.precision != null ? (
                      <span className="p-prec">
                        <span className="p-prec-bar">
                          <span style={{ width: pct(f.precision), background: f.precision >= head.target_precision ? 'var(--st-done-fg)' : 'var(--st-needs-fg)' }} />
                        </span>
                        {pct(f.precision)}
                      </span>
                    ) : (
                      <span className="p-muted">–</span>
                    )}
                  </td>
                  <td className="mono">{f.support}</td>
                  <td className="mono" title={f.note ?? (f.threshold == null ? 'Too few labels: the zero-shot threshold applies' : undefined)}>
                    {f.threshold == null ? '–' : f.threshold >= 1 ? 'review' : f.threshold.toFixed(2)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}
