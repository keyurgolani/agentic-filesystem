// The plan preview dialog (one dialog for every organizer's plan) and the finish moment.
import { useEffect, useMemo, useRef, useState } from 'react';
import { SafetyFacts } from '../components/SafetyFacts';
import type React from 'react';
import { ApiError } from '../api';
import { ClaudeMark, Icon } from '../icons';
import { openThread, planToast, set as setMain, toast, useStore } from '../store';
import { baseName, fmtBytes, modKey, shortPath } from '../util';
import { papi, type PlanOptions, type PPlan } from './papi';
import { analyse, getP, loadPlans, setP, useP } from './pstore';
import { plural, SPECIAL } from './ui';

const DEFAULTS: PlanOptions = { dest: 'inside', dest_folder: null, group_by_year: false, duplicates: 'folder', unsure: 'leave' };

export function PlanDialog() {
  const open = useP((s) => s.planOpen);
  if (!open) return null;
  return <PlanInner />;
}

function PlanInner() {
  const jobId = useP((s) => s.jobId)!;
  const job = useP((s) => s.board?.job);
  const cats = useP((s) => s.categories);
  const online = useStore((s) => s.agentOnline);
  const applierMode = useStore((s) => s.applierMode);
  const applierOnline = useStore((s) => s.applierOnline);
  const openId = useStore((s) => s.openThread);
  const openTitle = useStore((s) => s.threads.find((t) => t.id === s.openThread)?.title);
  const [opts, setOpts] = useState<PlanOptions>(() => ({ ...DEFAULTS, dest_folder: job?.folder ?? null }));
  const [plan, setPlan] = useState<PPlan | null>(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);
  const [note, setNote] = useState('');
  const [target, setTarget] = useState<'new' | 'continue'>('new');
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    const t = setTimeout(() => {
      papi.plan(jobId, opts).then(
        (r) => {
          if (!alive) return;
          setPlan(r.plan);
          setErr('');
          setLoading(false);
        },
        (e: unknown) => {
          if (!alive) return;
          setErr(e instanceof ApiError ? e.message : 'Could not build the plan');
          setLoading(false);
        },
      );
    }, 220);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [jobId, opts]);

  useEffect(() => ref.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus(), []);

  const close = () => setP({ planOpen: false });
  const s = plan?.summary;
  const send = async () => {
    if (!plan || busy || !s?.moves) return;
    setBusy(true);
    try {
      const r = await papi.send(jobId, opts, note.trim(), openId && target === 'continue' ? openId : null);
      setP({ planOpen: false });
      setMain((m) => ({ threads: [r.thread, ...m.threads.filter((t) => t.id !== r.thread.id)] }));
      void loadPlans();
      // A toast, not the chat: "Sorted: moved 722 items · Undo · Details" once the applier is done.
      if (applierMode === 'auto') planToast(r.plan.id, r.thread.id, `Sorting ${plural(r.plan.summary.moves, 'file')}…`, null, `plan ${r.plan.id}`, 'Sorted')
      else
        toast(online ? 'Plan sent to Claude' : 'Plan queued for Claude', {
          tone: 'ok',
          detail: `${plural(r.plan.summary.moves, 'move')} · plan ${r.plan.id}`,
          actions: [{ label: 'Details', run: () => openThread(r.thread.id) }],
        });
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Could not send the plan', { tone: 'warn' });
    } finally {
      setBusy(false);
    }
  };

  const colorOf = (name: string) => {
    const c = cats.find((x) => x.name === name);
    if (c) return c.color;
    return name === 'Duplicates' ? SPECIAL.duplicates.color : SPECIAL.unsure.color;
  };
  const other = opts.dest === 'other';

  return (
    <div className="sheet-layer" onMouseDown={close}>
      <div
        className="sheet p-plan"
        ref={ref}
        role="dialog"
        aria-label="Sort plan"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') close();
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send();
        }}
      >
        <div className="sheet-head">
          <span className="sheet-icon p-plan-icon">
            <Icon name="sparkle" size={15} />
          </span>
          <div className="sheet-title">
            <strong>Sort {job ? baseName(job.folder) : 'photos'}</strong>
            <span className="sheet-sub">A preview of every move. Nothing changes until you approve it.</span>
          </div>
          <button className="icon-btn sm" onClick={close} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>

        <div className="p-plan-body">
          <div className="p-plan-opts">
            <fieldset className="p-opt">
              <legend>Destination</legend>
              <label className={'p-radio' + (!other ? ' on' : '')}>
                <input type="radio" checked={!other} onChange={() => setOpts({ ...opts, dest: 'inside' })} data-autofocus />
                <span>
                  <b>Folders inside {job ? baseName(job.folder) : 'this folder'}</b>
                  <small className="mono">{job ? shortPath(job.folder, 2) : ''}/Food, /Travel, …</small>
                </span>
              </label>
              <label className={'p-radio' + (other ? ' on' : '')}>
                <input type="radio" checked={other} onChange={() => setOpts({ ...opts, dest: 'other' })} />
                <span>
                  <b>Another folder</b>
                  <small>On the same share</small>
                </span>
              </label>
              {other && (
                <input
                  className="text-input mono p-dest-input"
                  value={opts.dest_folder ?? ''}
                  onChange={(e) => setOpts({ ...opts, dest_folder: e.target.value })}
                  placeholder="/srv/media/Photos"
                  spellCheck={false}
                />
              )}
            </fieldset>
            <label className="p-switch">
              <input type="checkbox" checked={opts.group_by_year} onChange={(e) => setOpts({ ...opts, group_by_year: e.target.checked })} />
              <span className="p-switch-ui" />
              <span>
                <b>Group by year inside each folder</b>
                <small>Food/2023, Food/2024, … from the capture date</small>
              </span>
            </label>
            <div className="p-opt">
              <span className="p-opt-label">Duplicates</span>
              <div className="seg sm">
                {(
                  [
                    ['folder', 'Duplicates folder'],
                    ['recycle', 'Recycle Bin'],
                    ['leave', 'Leave'],
                  ] as const
                ).map(([v, l]) => (
                  <button key={v} className={opts.duplicates === v ? 'on' : ''} onClick={() => setOpts({ ...opts, duplicates: v })}>
                    {l}
                  </button>
                ))}
              </div>
            </div>
            <div className="p-opt">
              <span className="p-opt-label">Unsure</span>
              <div className="seg sm">
                {(
                  [
                    ['leave', 'Leave in place'],
                    ['folder', 'Unsure folder'],
                  ] as const
                ).map(([v, l]) => (
                  <button key={v} className={opts.unsure === v ? 'on' : ''} onClick={() => setOpts({ ...opts, unsure: v })}>
                    {l}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className={'p-plan-preview' + (loading ? ' loading' : '')}>
            {err && (
              <div className="sheet-warn">
                <Icon name="alert" size={13} /> {err}
              </div>
            )}
            {s && (
              <>
                <div className="p-plan-total">
                  <span>
                    <b>{s.moves.toLocaleString()}</b> moves
                  </span>
                  <span>
                    <b>{s.photos.toLocaleString()}</b> photos
                  </span>
                  <span>
                    <b>{s.folders}</b> folders
                  </span>
                  {s.duplicates.files > 0 && (
                    <span>
                      <b>{fmtBytes(s.duplicates.bytes)}</b> {s.duplicates.to === 'recycle' ? 'to the Recycle Bin' : 'set aside'}
                    </span>
                  )}
                  {loading && <span className="spinner" />}
                </div>
                <ul className="p-plan-dests">
                  {s.destinations.map((d) => (
                    <li key={d.name} className={expanded === d.name ? 'open' : ''}>
                      <button className="p-plan-dest" onClick={() => setExpanded(expanded === d.name ? null : d.name)}>
                        <span className="p-dot" style={{ '--c': colorOf(d.name) } as React.CSSProperties} />
                        <b>{d.name}</b>
                        <span className="p-plan-n mono">{d.files.toLocaleString()}</span>
                        <span className="p-plan-b mono">{fmtBytes(d.bytes)}</span>
                        <span className="p-plan-dir mono" title={d.dir}>
                          {shortPath(d.dir, 3)}
                        </span>
                        <Icon name="chevron" size={11} className={expanded === d.name ? 'rot' : ''} />
                      </button>
                      {expanded === d.name && (
                        <div className="p-plan-samples">
                          {d.samples.map((x) => (
                            <div key={x.src} className="mono">
                              <span title={x.src}>{shortPath(x.src, 2)}</span>
                              <Icon name="arrowRight" size={11} />
                              <span title={x.dst}>{shortPath(x.dst, 2)}</span>
                            </div>
                          ))}
                          {d.bundles.map((b, i) => (
                            <div key={i} className="p-plan-bundle">
                              <Icon name="link" size={11} /> {b.join(' + ')} <small>move together</small>
                            </div>
                          ))}
                        </div>
                      )}
                    </li>
                  ))}
                  {s.destinations.length === 0 && <li className="p-muted">Nothing to move with these options.</li>}
                </ul>
                <div className="p-plan-notes">
                  {s.bundled_files > 0 && (
                    <span>
                      <Icon name="link" size={12} /> {plural(s.bundles, 'bundle')} ({s.bundled_files} files: Live Photos, edits, sidecars) move together
                    </span>
                  )}
                  {s.renamed > 0 && (
                    <span>
                      <Icon name="pencil" size={12} /> {s.renamed === 1 ? "1 name gets" : `${s.renamed} names get`} “ (2)” to avoid a clash
                    </span>
                  )}
                  {s.in_place > 0 && (
                    <span>
                      <Icon name="check" size={12} /> {s.in_place.toLocaleString()} already in place
                    </span>
                  )}
                  {s.unsure_left > 0 && (
                    <span>
                      <Icon name="target" size={12} /> {s.unsure_left.toLocaleString()} unsure stay where they are
                    </span>
                  )}
                </div>
                {s.warnings.map((w) => (
                  <div key={w} className="sheet-warn">
                    <Icon name="alert" size={13} /> {w}
                  </div>
                ))}
                <AlreadyIn jobId={jobId} />
                <SafetyFacts ops={s.destinations.flatMap((d) => d.samples.map((x) => ({ op: d.name === 'Duplicates' && s.duplicates.to === 'recycle' ? 'recycle' : 'move', src: x.src, dst: x.dst })))} admin={false} />
              </>
            )}
            {!s && !err && (
              <div className="list-empty">
                <span className="spinner" /> Building the plan…
              </div>
            )}
          </div>
        </div>

        <textarea className="text-input note" rows={2} placeholder="Add a note for Claude (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
        {openId && (
          <div className="sheet-row">
            <div className="seg sm">
              <button className={target === 'new' ? 'on' : ''} onClick={() => setTarget('new')}>
                New conversation
              </button>
              <button className={target === 'continue' ? 'on' : ''} onClick={() => setTarget('continue')} title={openTitle}>
                Continue this one
              </button>
            </div>
          </div>
        )}
        <div className="sheet-actions">
          <span className="sheet-hint">
            {applierMode === 'auto'
              ? applierOnline
                ? 'The applier moves the files now; a note shows the result, with Undo.'
                : 'The applier service is not running: the plan waits until it starts.'
              : online
                ? 'Claude applies it with afs-apply and replies in the chat.'
                : 'Claude is offline: the plan waits in the queue.'}
          </span>
          <button className="btn ghost" onClick={close}>
            Cancel
          </button>
          <button className="btn primary" disabled={!s?.moves || busy || loading || !!err} onClick={() => void send()}>
            {applierMode === 'auto' ? 'Apply' : <><ClaudeMark size={13} /> Send to Claude</>} <kbd>{modKey}↵</kbd>
          </button>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ the finish moment

export function FinishCard() {
  const f = useP((s) => s.finish)!;
  const job = useP((s) => s.board?.job);
  const cats = useP((s) => s.categories);
  const [go, setGo] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setGo(true), 30);
    document.querySelectorAll<HTMLElement>('.p-fold').forEach((el, i) => {
      el.style.setProperty('--seal-delay', `${i * 55}ms`);
      el.classList.add('sealed');
    });
    return () => {
      clearTimeout(t);
      document.querySelectorAll<HTMLElement>('.p-fold.sealed').forEach((el) => el.classList.remove('sealed'));
    };
  }, []);
  const confetti = useMemo(
    () =>
      Array.from({ length: 28 }, (_, i) => ({
        x: Math.cos((i / 28) * Math.PI * 2) * (90 + (i % 5) * 18),
        y: Math.sin((i / 28) * Math.PI * 2) * (60 + (i % 4) * 16) - 30,
        c: cats[i % Math.max(1, cats.length)]?.color ?? 'var(--accent)',
        d: (i % 7) * 30,
      })),
    [cats],
  );
  const max = Math.max(1, ...f.destinations.map((d) => d.files));
  const close = () => setP({ finish: null });
  return (
    <div className="p-finish-layer" onMouseDown={close}>
      <div className={'p-finish' + (go ? ' in' : '')} role="dialog" aria-label="Sorted" onMouseDown={(e) => e.stopPropagation()}>
        <div className="p-confetti" aria-hidden="true">
          {confetti.map((p, i) => (
            <i key={i} style={{ '--x': `${p.x}px`, '--y': `${p.y}px`, '--c': p.c, '--d': `${p.d}ms` } as React.CSSProperties} />
          ))}
        </div>
        <div className="p-finish-stamp">
          <Icon name="check" size={28} />
        </div>
        <h2>Sorted</h2>
        <p className="p-finish-line">
          <b>{f.files.toLocaleString()}</b> files <Icon name="arrowRight" size={14} /> <b>{f.folders}</b> folders
        </p>
        {f.dupFiles > 0 && (
          <p className="p-finish-sub">
            {plural(f.dupFiles, 'duplicate')} set aside · <b>{fmtBytes(f.dupBytes)}</b> {f.dupTo === 'recycle' ? 'freed to the Recycle Bin' : 'ready to free in Duplicates'}
          </p>
        )}
        <ul className="p-finish-bars">
          {f.destinations.map((d) => (
            <li key={d.name}>
              <span>{d.name}</span>
              <span className="p-finish-bar">
                <span style={{ width: `${(d.files / max) * 100}%`, background: cats.find((c) => c.name === d.name)?.color ?? 'var(--cat-dup)' }} />
              </span>
              <span className="mono">{d.files.toLocaleString()}</span>
            </li>
          ))}
        </ul>
        <div className="p-finish-actions">
          <button className="btn ghost" onClick={() => openThread(f.threadId)}>
            <ClaudeMark size={12} /> Claude's reply
          </button>
          {job && (
            <button
              className="btn"
              onClick={() => {
                close();
                void analyse(job.folder, getP().board?.job.paths);
              }}
            >
              <Icon name="refresh" size={13} /> Re-scan the folder
            </button>
          )}
          <button className="btn primary" onClick={close}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

/** "Already in Immich" (the Immich integration, by SHA-1): a badge only; it never counts as a kept copy. */
function AlreadyIn({ jobId }: { jobId: number | null | undefined }) {
  const [n, setN] = useState<{ count: number; checked?: number } | null>(null);
  useEffect(() => {
    if (jobId == null) return;
    papi.alreadyIn(jobId).then((r) => setN(r.enabled ? r : null), () => setN(null));
  }, [jobId]);
  if (!n || !n.count) return null;
  return (
    <div className="p-muted">
      <Icon name="check" size={12} /> {n.count.toLocaleString()} of {(n.checked ?? n.count).toLocaleString()} photos are already in Immich. They still move with the plan;
      Immich’s copy never counts as the one kept.
    </div>
  );
}

