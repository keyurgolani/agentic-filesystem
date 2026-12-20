// The board: summary strip, the heap that streams photos into folder cards, and the search dock.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import { Icon } from '../icons';
import { useStore } from '../store';
import { fmtBytes, modKey } from '../util';
import { thumbSrc, type PFolder, type PRecent, type PThumb } from './papi';
import { assign, control, getP, isActive, mergeFolder, setP, setSearch, setView, startVision, takeFlights, useP } from './pstore';
import { ctxProps } from '../menu';
import { AnimatedNumber, catColor, DUPLICATES, plural, SPECIAL, Thumb, UNSURE } from './ui';
import { FinishCard } from './Plan';

const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function Board() {
  const board = useP((s) => s.board);
  const err = useP((s) => s.boardError);
  const finish = useP((s) => s.finish);
  const job = board?.job;
  const active = isActive(job);
  const flights = useP((s) => s.flights.length);
  // Live counts while analysing: the board as it was when the run started, plus every
  // result that has landed since. Afterwards the board's own counts.
  const [live, setLive] = useState<Record<string, number>>({});
  const base = useRef<Record<string, number> | null>(null);
  useEffect(() => {
    if (!board) return;
    const counts: Record<string, number> = { [UNSURE]: board.unsure.count, [DUPLICATES]: board.duplicates.count };
    for (const f of board.folders) counts[f.key] = f.count;
    if (active) {
      if (!base.current) {
        base.current = counts;
        setLive(counts);
      }
    } else {
      base.current = null;
      setLive(counts);
    }
  }, [board, active]);

  const land = (key: string) => {
    setLive((cur) => ({ ...cur, [key]: (cur[key] ?? 0) + 1 }));
    const el = document.querySelector<HTMLElement>(`[data-fold="${CSS.escape(key)}"]`);
    if (el) {
      el.classList.remove('gulp');
      void el.offsetWidth;
      el.classList.add('gulp');
    }
  };

  if (!board)
    return (
      <div className="p-board">
        {err ? (
          <div className="list-empty is-error">{err}</div>
        ) : (
          <div className="list-empty">
            <span className="spinner" /> Loading the board…
          </div>
        )}
      </div>
    );

  const showHeap = active || flights > 0;
  return (
    <div className={'p-board' + (showHeap ? ' with-heap' : '')}>
      <SummaryStrip live={live} />
      <div className="p-stage">
        {showHeap && <Heap onLand={land} />}
        <FolderCards live={live} />
      </div>
      <ReviewHint />
      <SearchDock />
      {finish && <FinishCard />}
    </div>
  );
}

// ------------------------------------------------------------------ summary strip

function SummaryStrip({ live }: { live: Record<string, number> }) {
  const board = useP((s) => s.board)!;
  const job = board.job;
  const t = board.totals;
  const active = isActive(job);
  const c = job.counts;
  const photosTotal = Math.max(0, (c.photos ?? 0) - (c.small ?? 0));
  const done = c.done ?? 0;
  const frac = photosTotal ? Math.min(1, done / photosTotal) : 0;
  const sumLive = (keys: string[]) => keys.reduce((n, k) => n + (live[k] ?? 0), 0);
  const photoKeys = board.folders.filter((f) => !['screenshots', 'memes', 'docs'].includes(f.key)).map((f) => f.key);
  const stats: [string, React.ReactNode, string?][] = [
    ['Files', <AnimatedNumber value={Math.max(t.files, c.files ?? 0)} />, `${plural(t.videos, 'video')}, ${plural(t.sidecars, 'sidecar')}`],
    ['Photos', <AnimatedNumber value={active ? sumLive(photoKeys) : t.photos} />, 'camera shots'],
    ['Screenshots & more', <AnimatedNumber value={active ? sumLive(['screenshots', 'memes', 'docs']) : t.more} />, 'screens, forwards, docs'],
    ['Folders', <AnimatedNumber value={t.folders} />, t.unsure ? `${t.unsure.toLocaleString()} unsure` : 'all sure'],
  ];
  return (
    <section className="p-summary" aria-label="Summary">
      <div className="p-stats">
        {stats.map(([label, value, sub]) => (
          <div key={label} className="p-stat">
            <span className="p-stat-v">{value}</span>
            <span className="p-stat-l">{label}</span>
            {sub && <span className="p-stat-s">{sub}</span>}
          </div>
        ))}
        <button className="p-stat dup" onClick={() => setView('duplicates')} title="Exact and near-identical copies">
          <span className="p-stat-v">
            <AnimatedNumber value={t.duplicates} />
          </span>
          <span className="p-stat-l">Duplicates</span>
          <span className="p-stat-s">
            <b>{fmtBytes(t.free_bytes)}</b> to free
          </span>
        </button>
      </div>
      <div className="p-sortbox">
        <button className="p-sort" disabled={active || !t.analysed} onClick={() => setP({ planOpen: true })} title={active ? 'Wait for the analysis to finish' : 'Preview the plan'}>
          <span className="p-sort-icon">
            <Icon name="sparkle" size={18} />
          </span>
          <span className="p-sort-text">
            <b>Sort</b>
            <small>{active ? 'after the analysis' : `${plural(t.analysed, 'photo')} into folders`}</small>
          </span>
          <Icon name="arrowRight" size={16} />
        </button>
      </div>
      {(active || job.status === 'paused' || job.status === 'error' || job.status === 'cancelled') && (
        <div className={'p-progress st-' + job.status}>
          <div className="p-progress-bar" role="progressbar" aria-valuenow={Math.round(frac * 100)} aria-valuemin={0} aria-valuemax={100}>
            <span style={{ width: `${Math.max(2, frac * 100)}%` }} />
          </div>
          <span className="p-progress-text">
            {job.status === 'scanning' || (job.status === 'queued' && !c.files) ? (
              <>Finding photos… {c.files ? <span className="mono">{c.files.toLocaleString()}</span> : null}</>
            ) : job.status === 'paused' ? (
              <>Paused at {done.toLocaleString()} of {photosTotal.toLocaleString()}</>
            ) : job.status === 'error' ? (
              <>Stopped: {job.error}</>
            ) : job.status === 'cancelled' ? (
              <>Cancelled at {done.toLocaleString()} of {photosTotal.toLocaleString()}</>
            ) : (
              <>
                Reading <span className="mono">{done.toLocaleString()}</span> of <span className="mono">{photosTotal.toLocaleString()}</span>
                {job.rate ? (
                  <>
                    {' '}
                    · <span className="mono">{job.rate.toFixed(1)}</span>/s
                  </>
                ) : null}
                {job.eta_s ? <> · about {fmtEta(job.eta_s)} left</> : null}
                {(c.cached ?? 0) > 0 && <span className="p-muted"> · {c.cached!.toLocaleString()} from cache</span>}
              </>
            )}
          </span>
          <span className="p-progress-actions">
            {active && (
              <button className="btn sm ghost" onClick={() => void control('pause')}>
                <Icon name="pause" size={12} /> Pause
              </button>
            )}
            {(job.status === 'paused' || job.status === 'cancelled' || job.status === 'error') && (
              <button className="btn sm" onClick={() => void control('resume')}>
                <Icon name="play" size={12} /> Resume
              </button>
            )}
            {(active || job.status === 'paused') && (
              <button className="btn sm ghost" onClick={() => void control('cancel')}>
                <Icon name="stop" size={12} /> Cancel
              </button>
            )}
          </span>
        </div>
      )}
      {job.warning && (
        <div className="sheet-warn p-warn">
          <Icon name="alert" size={13} /> {job.warning}
        </div>
      )}
    </section>
  );
}

function fmtEta(s: number) {
  if (s < 60) return `${Math.max(1, Math.round(s))} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

// ------------------------------------------------------------------ the heap

/** A pile of real thumbnails; each new result flies from it into its folder card. */
function Heap({ onLand }: { onLand: (key: string) => void }) {
  const pileRef = useRef<HTMLDivElement>(null);
  const [pile, setPile] = useState<PRecent[]>([]);
  const [left, setLeft] = useState(0);
  const board = useP((s) => s.board);
  const cats = useP((s) => s.categories);
  const job = board?.job;
  const remaining = Math.max(0, (job?.counts.photos ?? 0) - (job?.counts.small ?? 0) - (job?.counts.done ?? 0));
  const landRef = useRef(onLand);
  landRef.current = onLand;

  useEffect(() => {
    let alive = true;
    let inflight = 0;
    let timer: ReturnType<typeof setTimeout>;
    const layer = document.createElement('div');
    layer.className = 'p-flylayer';
    document.body.appendChild(layer);

    const launch = (f: PRecent) => {
      const reduce = reduceMotion();
      const target = document.querySelector<HTMLElement>(`[data-fold="${CSS.escape(f.category)}"] .p-fold-drop`);
      const pileEl = pileRef.current;
      if (reduce || !target || !pileEl) {
        landRef.current(f.category);
        return;
      }
      const a = pileEl.getBoundingClientRect();
      const b = target.getBoundingClientRect();
      if (!b.width || b.bottom < 0 || b.top > window.innerHeight) {
        landRef.current(f.category);
        return;
      }
      inflight++;
      const card = document.createElement('div');
      card.className = 'p-flyer';
      card.style.setProperty('--c', catColor(f.category, getP().categories));
      const img = document.createElement('img');
      img.src = thumbSrc(f.sha1);
      img.alt = '';
      card.appendChild(img);
      layer.appendChild(card);
      const size = 76;
      const x0 = a.left + a.width / 2 - size / 2 + (Math.random() * 20 - 10);
      const y0 = a.top + a.height / 2 - size / 2 + (Math.random() * 12 - 6);
      const x1 = b.left + b.width / 2 - size / 2;
      const y1 = b.top + b.height / 2 - size / 2;
      const r0 = Math.random() * 24 - 12;
      const lift = Math.min(160, 60 + Math.abs(x1 - x0) * 0.18);
      const mx = x0 + (x1 - x0) * 0.42;
      const my = Math.min(y0, y1) - lift;
      const dur = 620 + Math.min(380, Math.hypot(x1 - x0, y1 - y0) * 0.35);
      const go = () => {
        const anim = card.animate(
          [
            { transform: `translate(${x0}px, ${y0}px) rotate(${r0}deg) scale(1)`, opacity: 1 },
            { transform: `translate(${x0}px, ${y0 - 14}px) rotate(${r0 * 0.6}deg) scale(1.1)`, opacity: 1, offset: 0.12 },
            { transform: `translate(${mx}px, ${my}px) rotate(${-r0 * 0.4}deg) scale(1.04)`, opacity: 1, offset: 0.55 },
            { transform: `translate(${x1}px, ${y1}px) rotate(0deg) scale(0.42)`, opacity: 0.9, offset: 0.92 },
            { transform: `translate(${x1}px, ${y1 + 4}px) rotate(0deg) scale(0.3)`, opacity: 0 },
          ],
          { duration: dur, easing: 'cubic-bezier(.45,.05,.35,1)', fill: 'forwards' },
        );
        anim.onfinish = () => {
          card.remove();
          inflight--;
          landRef.current(f.category);
        };
      };
      img.decode().then(go, go);
    };

    const tick = () => {
      if (!alive) return;
      const queue = getP().flights;
      // Results can arrive faster than cards can fly: keep the newest few, let counts catch up.
      if (queue.length > 48) {
        const skipped = takeFlights(queue.length - 24);
        skipped.forEach((f) => landRef.current(f.category));
      }
      const reduce = reduceMotion();
      const slots = reduce ? 6 : 4 - inflight;
      for (let i = 0; i < Math.max(0, slots); i++) {
        const [f] = takeFlights(1);
        if (!f) break;
        launch(f);
        if (!reduce) break; // one launch per tick keeps a rhythm
      }
      const q = getP().flights;
      setPile(q.slice(0, 7));
      setLeft(q.length);
      timer = setTimeout(tick, reduce ? 200 : Math.max(90, 220 - q.length * 4));
    };
    timer = setTimeout(tick, 120);
    return () => {
      alive = false;
      clearTimeout(timer);
      layer.remove();
    };
  }, []);

  const busyNoCards = pile.length === 0;
  return (
    <div className="p-heap" aria-label="Photos being sorted">
      <div className={'p-pile' + (busyNoCards ? ' idle' : '')} ref={pileRef}>
        {busyNoCards
          ? [0, 1, 2, 3].map((i) => <span key={i} className={'p-pile-card blank b' + i} />)
          : pile
              .slice()
              .reverse()
              .map((f, i) => (
                <span
                  key={f.seq}
                  className="p-pile-card"
                  style={{ '--r': `${((f.seq * 37) % 26) - 13}deg`, '--dx': `${((f.seq * 53) % 22) - 11}px`, '--dy': `${-i * 2}px`, '--c': catColor(f.category, cats) } as React.CSSProperties}
                >
                  <img src={thumbSrc(f.sha1)} alt="" />
                </span>
              ))}
      </div>
      <div className="p-heap-label">
        {job?.status === 'scanning' ? (
          <>Finding photos…</>
        ) : remaining > 0 || left > 0 ? (
          <>
            <b className="mono">{(remaining + left).toLocaleString()}</b> to go
          </>
        ) : (
          <>Sorting the last few…</>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ folder cards

function FolderCards({ live }: { live: Record<string, number> }) {
  const board = useP((s) => s.board)!;
  const cats = useP((s) => s.categories);
  const active = isActive(board.job);
  const folders = board.folders;
  return (
    <div className="p-cards">
      {folders.map((f) => (
        <FolderCard key={f.key} f={f} count={live[f.key] ?? f.count} active={active} />
      ))}
      <SpecialCard k={UNSURE} count={live[UNSURE] ?? board.unsure.count} bytes={board.unsure.bytes} samples={board.unsure.samples} cats={cats} />
      <SpecialCard k={DUPLICATES} count={live[DUPLICATES] ?? board.duplicates.count} bytes={board.duplicates.bytes} samples={board.duplicates.samples} cats={cats} />
    </div>
  );
}

function Fan({ samples }: { samples: PThumb[] }) {
  const shown = samples.slice(0, 5);
  return (
    <span className="p-fold-strip p-fold-drop">
      {shown.length === 0 && <span className="p-fan-empty" />}
      {shown.map((s, i) => (
        <span key={s.id} className="p-fan" style={{ '--i': i, '--n': shown.length } as React.CSSProperties}>
          <Thumb p={s} />
        </span>
      ))}
    </span>
  );
}

function FolderCard({ f, count, active }: { f: PFolder; count: number; active: boolean }) {
  const [over, setOver] = useState(false);
  return (
    <button
      className={'p-fold' + (count === 0 ? ' empty' : '') + (over ? ' over' : '')}
      data-fold={f.key}
      style={{ '--c': f.color } as React.CSSProperties}
      onClick={() => setView('folder', f.key)}
      title={f.description}
      {...ctxProps(
        () => [
          [
            { label: 'Open', icon: 'open', run: () => setView('folder', f.key) },
            { label: 'Rename or describe…', icon: 'pencil', run: () => setP({ manageOpen: true }) },
          ],
          getP()
            .categories.filter((c) => c.key !== f.key)
            .slice(0, 12)
            .map((c) => ({ label: `Merge into ${c.name}`, icon: 'move', disabled: count === 0, run: () => void mergeFolder(f.key, c.key) })),
        ],
        f.name,
      )}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('application/x-afs-worker')) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        try {
          const ids = JSON.parse(e.dataTransfer.getData('application/x-afs-worker')) as number[];
          void assign(ids, f.key, 'move');
        } catch {
          /* ignore */
        }
      }}
    >
      <span className="p-fold-tab" aria-hidden="true" />
      <span className="p-fold-head">
        <span className="p-fold-name">{f.name}</span>
        {f.hotkey != null && <kbd>{f.hotkey}</kbd>}
      </span>
      <span className="p-fold-count mono">
        <AnimatedNumber value={count} />
      </span>
      <Fan samples={f.samples} />
      <span className="p-fold-foot">
        <span>{count ? fmtBytes(f.bytes) : active ? 'waiting…' : 'empty'}</span>
        {f.labels > 0 && <span title="Photos you labelled for this folder">{f.labels} labelled</span>}
      </span>
    </button>
  );
}

function SpecialCard({ k, count, bytes, samples }: { k: string; count: number; bytes: number; samples: PThumb[]; cats: unknown }) {
  const sp = SPECIAL[k];
  const isDup = k === DUPLICATES;
  return (
    <button
      className={'p-fold special ' + k + (count === 0 ? ' empty' : '')}
      data-fold={k}
      style={{ '--c': sp.color } as React.CSSProperties}
      onClick={() => setView(isDup ? 'duplicates' : 'review')}
      title={sp.description}
    >
      <span className="p-fold-tab" aria-hidden="true" />
      <span className="p-fold-head">
        <span className="p-fold-name">{sp.name}</span>
        <Icon name={isDup ? 'copy' : 'target'} size={13} />
      </span>
      <span className="p-fold-count mono">
        <AnimatedNumber value={count} />
      </span>
      <Fan samples={samples} />
      <span className="p-fold-foot">
        <span>{isDup ? (count ? `${fmtBytes(bytes)} to free` : 'none found') : count ? 'Review →' : 'nothing to review'}</span>
      </span>
    </button>
  );
}

// ------------------------------------------------------------------ review hint

function ReviewHint() {
  const board = useP((s) => s.board)!;
  const head = useP((s) => s.head);
  const vision = useP((s) => s.vision);
  if (isActive(board.job)) return null;
  const n = board.totals.unsure;
  const labels = head?.labels ?? 0;
  const need = head?.min_labels ?? 30;
  return (
    <div className="p-hint">
      <span className="p-hint-icon">
        <Icon name={head?.active ? 'target' : 'sparkle'} size={15} />
      </span>
      <span className="p-hint-text">
        {head?.active ? (
          <>
            Sorted by your trained classifier ({head.report?.n} labels, held-out accuracy {Math.round((head.report?.accuracy ?? 0) * 100)} %).
          </>
        ) : labels >= need ? (
          <>You have {labels} labels: enough to train the classifier on your own photos.</>
        ) : (
          <>
            Sorted zero-shot. Label {need - labels} more {need - labels === 1 ? 'photo' : 'photos'} in Review to train a classifier on your choices.
          </>
        )}
        {n > 0 && <> {plural(n, 'photo is', 'photos are')} unsure.</>}
      </span>
      {n > 0 && (
        <button className="btn sm" onClick={() => setView('review')}>
          Review {n.toLocaleString()}
        </button>
      )}
      {n > 0 && (
        <button
          className="btn sm ghost"
          onClick={() => void startVision(vision?.state === 'running' || vision?.state === 'waiting')}
          title="Ask the local vision model (Ollama) for tags and a folder for unsure photos and one photo per stack"
        >
          <Icon name="eyeScan" size={13} />
          {vision?.state === 'running' || vision?.state === 'waiting'
            ? `Describing ${vision.done}/${vision.total}${vision.state === 'waiting' ? ' (waiting for the GPU)' : ''} · Stop`
            : vision?.state === 'done'
              ? 'Described'
              : 'Describe with the vision model'}
        </button>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ search dock

export function SearchDock() {
  const q = useP((s) => s.searchQ);
  const mode = useP((s) => s.searchMode);
  const loading = useP((s) => s.searchLoading);
  const tags = useP((s) => s.board?.top_tags ?? []);
  const isMobile = useStore((s) => s.isMobile);
  const ref = useRef<HTMLInputElement>(null);
  const [focus, setFocus] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key === '/' && !t.closest('input, textarea')) {
        e.preventDefault();
        ref.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const shownTags = useMemo(() => tags.slice(0, isMobile ? 8 : 14), [tags, isMobile]);
  return (
    <div className={'p-dock' + (focus || q ? ' open' : '')}>
      {(focus || q) && shownTags.length > 0 && (
        <div className="p-dock-tags" onMouseDown={(e) => e.preventDefault()}>
          {shownTags.map((t) => (
            <button key={t.tag} className={'p-tagchip' + (q === t.tag ? ' on' : '')} onClick={() => setSearch(t.tag, 'tags', true)}>
              {t.tag} <small>{t.count}</small>
            </button>
          ))}
        </div>
      )}
      <label className="p-dock-bar">
        {loading ? <span className="spinner" /> : <Icon name="search" size={15} />}
        <input
          ref={ref}
          value={q}
          placeholder={isMobile ? 'Search tags or describe…' : 'Search tags, or describe a photo: "dog at the beach"'}
          onChange={(e) => setSearch(e.target.value)}
          onFocus={() => setFocus(true)}
          onBlur={() => setFocus(false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') setSearch(q, mode, true);
            if (e.key === 'Escape') {
              setSearch('');
              (e.target as HTMLInputElement).blur();
            }
          }}
          aria-label="Search photos"
          spellCheck={false}
        />
        <span className="seg sm p-dock-mode" onMouseDown={(e) => e.preventDefault()}>
          {(['auto', 'tags', 'meaning'] as const).map((m) => (
            <button key={m} className={mode === m ? 'on' : ''} onClick={() => setSearch(q, m, true)} title={m === 'meaning' ? 'Search by meaning (text against image vectors)' : m === 'tags' ? 'Match tags' : 'Tags first, then meaning'}>
              {m === 'auto' ? 'Auto' : m === 'tags' ? 'Tags' : 'Meaning'}
            </button>
          ))}
        </span>
        {!q && !isMobile && <kbd>/</kbd>}
      </label>
    </div>
  );
}

export function useHotkeysHint() {
  return `${modKey}`;
}

// Re-measure fanned strips when the window changes size (keeps flight targets right).
export function useResizeTick() {
  const [, setT] = useState(0);
  useLayoutEffect(() => {
    const on = () => setT((t) => t + 1);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
}
