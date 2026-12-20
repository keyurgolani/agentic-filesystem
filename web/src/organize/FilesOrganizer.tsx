// "Organize files here": suggestion cards for one folder; accepted cards become one plan.
import { useEffect, useMemo, useState } from 'react';
import { SafetyFacts } from '../components/SafetyFacts';
import type React from 'react';
import { ApiError } from '../api';
import { ClaudeMark, Icon, KindIcon } from '../icons';
import { ctxProps, type MGroups } from '../menu';
import { openThread, planToast, sendMessage, set as setMain, toast, useStore } from '../store';
import { baseName, fmtBytes, modKey, shortPath } from '../util';
import { ClaudeButton } from '../components/Chrome';
import { withCode, QuestionsButton } from '../questions/QuestionStack';
import { forgetRule } from '../questions/qstore';
import { backToFolder, getF, oreq, openFilesOrganizerImpl, previewCard, setCard, setF, useF, type OrgCard, type OrgPlan } from './fstore';

const TYPE_COLOR: Record<string, string> = {
  duplicates: 'var(--cat-dup)',
  dupfolders: '#c2477a',
  contained: '#b0559b',
  archive: '#6b7f3a',
  wrappers: '#7c52c8',
  junk: '#8a6d3b',
  empty: '#5b6f86',
  devjunk: '#a0683a',
  loose: '#2f86d6',
  versions: '#2f9a5c',
  structure: '#d9971e',
  related: '#3a8f8f',
};

export function FilesOrganizer() {
  const folder = useF((s) => s.folder);
  const run = useF((s) => s.run);
  const error = useF((s) => s.error);
  const isMobile = useStore((s) => s.isMobile);
  const readOnlyPlace = useStore((s) => {
    const r = s.roots.filter((x) => folder && (folder === x.path || folder.startsWith(x.path + '/'))).sort((a, b) => b.path.length - a.path.length)[0];
    return !!r && r.writable === false;
  });
  const res = run?.result;
  const cards = res?.cards ?? [];
  const live = cards.filter((c) => c.state !== 'dismissed');
  const dismissed = cards.filter((c) => c.state === 'dismissed');
  const accepted = cards.filter((c) => c.state === 'accepted');
  const [showDismissed, setShowDismissed] = useState(false);
  const busy = run && (run.status === 'queued' || run.status === 'running');
  const dev = !!run?.options?.dev;
  const structure = !!run?.options?.structure;
  const [unitsOpen, setUnitsOpen] = useState(false);
  const units = res?.units ?? [];
  const unitKinds = useMemo(() => {
    const m = new Map<string, number>();
    for (const u of units) m.set(u.kind, (m.get(u.kind) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [units]);
  const totals = useMemo(() => ({ ops: accepted.reduce((n, c) => n + c.ops_count, 0), bytes: accepted.reduce((n, c) => n + (c.bytes || 0), 0) }), [accepted]);
  return (
    <>
      <header className="toolbar p-toolbar">
        {isMobile && (
          <button className="icon-btn" title="Menu" onClick={() => setMain({ sidebarOpen: true })}>
            <Icon name="menu" />
          </button>
        )}
        <button className="p-back" onClick={backToFolder} title={folder ? `Back to ${folder}` : 'Back'}>
          <Icon name="back" size={14} />
          <KindIcon kind="folder" size={16} />
          <span>{folder ? baseName(folder) : 'Files'}</span>
        </button>
        <div className="p-crumbs">
          <span className="p-org-title">
            <span className="org-badge files">
              <Icon name="folders" size={12} />
            </span>
            <span className="hide-sm">Files organizer</span>
          </span>
          {busy && <span className="spinner xs" />}
        </div>
        {folder && <QuestionsButton ctx={{ organizer: 'files', folder }} />}
        <button className="btn sm ghost" disabled={!!busy || !folder} onClick={() => folder && void openFilesOrganizerImpl(folder, true)} title="Analyse the folder again">
          <Icon name="refresh" size={13} /> <span className="hide-sm">Re-analyse</span>
        </button>
        <ClaudeButton />
      </header>
      <div className="p-area o-area">
        <div className="o-board">
          <section className="o-head">
            <div>
              <h2>Tidy {folder ? baseName(folder) : ''}</h2>
              <p className="mono">{folder}</p>
            </div>
            {res && (
              <div className="o-stats">
                <span>
                  <b>{res.stats.files.toLocaleString()}</b> files
                </span>
                <span>
                  <b>{res.stats.dirs.toLocaleString()}</b> folders
                </span>
                <span>
                  <b>{fmtBytes(res.stats.bytes)}</b>
                </span>
                {res.seconds != null && <span className="p-muted">analysed in {res.seconds} s</span>}
              </div>
            )}
          </section>
          {error && <div className="sheet-warn">{error}</div>}
          {readOnlyPlace && (
            <div className="o-warn" role="note">
              <Icon name="info" size={14} />
              <span>
                <b>Read-only place.</b> You can look at the suggestions, but plans only change the writable volumes (AFS_WRITABLE_VOLUMES).
              </span>
            </div>
          )}
          {res?.scope?.value === 'frozen' ? (
            // Only the restricting answer needs a banner ("still in use" changes nothing); plain words, no jargon.
            <div className="o-rule-banner" role="note">
              <Icon name="info" size={14} />
              <span>
                <b>Kept as it is.</b> You said this backup stays as it is, so only exact copies and junk are suggested here.
              </span>
              <button className="link-btn" onClick={() => void forgetRule(res.scope!.id)}>
                Forget
              </button>
            </div>
          ) : null}
          {res?.syncthing?.length ? (
            <div className="o-warn" role="note">
              <Icon name="sync" size={14} />
              <span>
                <b>Syncthing folder.</b> Changes here sync to your other devices ({res.syncthing.map((p) => shortPath(p, 2)).join(', ')}). Its <code>.stfolder</code> marker is never touched.
              </span>
            </div>
          ) : null}
          {res && (
            <div className="o-meta">
              <label className="o-toggle" title="Also look for rebuildable node_modules, .venv, __pycache__, build output…">
                <input type="checkbox" checked={dev} disabled={!!busy || !folder} onChange={(e) => folder && void openFilesOrganizerImpl(folder, true, e.target.checked)} />
                <span>Look for developer artefacts</span>
              </label>
              <label className="o-toggle" title="Group loose files that read alike into folders you name (needs a local embedding model; asks you to name each group)">
                <input type="checkbox" checked={structure} disabled={!!busy || !folder} onChange={(e) => folder && void openFilesOrganizerImpl(folder, true, dev, e.target.checked)} />
                <span>Suggest a structure</span>
              </label>
              {units.length > 0 && (
                <button className="link-btn" onClick={() => setUnitsOpen(!unitsOpen)} aria-expanded={unitsOpen}>
                  Left alone: {unitKinds.map(([k, n]) => `${n} ${k}${n === 1 ? '' : 's'}`).join(', ')}
                </button>
              )}
              {res.stats.unhashed > 0 && <span className="p-muted">{res.stats.unhashed.toLocaleString()} files over the hashing budget were not compared</span>}
            </div>
          )}
          {unitsOpen && units.length > 0 && (
            <ul className="o-units">
              {units.slice(0, 80).map((u) => (
                <li key={u.path}>
                  <span className="mono">{shortPath(u.path, 3)}</span> <span className="p-muted">{u.kind}</span>
                </li>
              ))}
              {units.length > 80 && <li className="p-muted">and {units.length - 80} more</li>}
            </ul>
          )}
          {busy && run && <Progress run={run} />}
          {run?.status === 'error' && <div className="sheet-warn">Analysis failed: {run.error}</div>}
          {res && live.length === 0 && (
            <div className="p-empty">
              <span className="p-empty-icon">
                <Icon name="check" size={22} />
              </span>
              <strong>Nothing to tidy here</strong>
              <div className="p-empty-body">No duplicates, wrapper folders, junk or clutter found.</div>
            </div>
          )}
          <div className="o-cards">
            {live.map((c) => (
              <Card key={c.id} c={c} />
            ))}
          </div>
          {dismissed.length > 0 && (
            <div className="o-dismissed">
              <button className="link-btn" onClick={() => setShowDismissed(!showDismissed)}>
                {showDismissed ? 'Hide' : 'Show'} {dismissed.length} dismissed
              </button>
              {showDismissed &&
                dismissed.map((c) => (
                  <div key={c.id} className="o-dismissed-row">
                    <Icon name={c.icon} size={13} /> {c.title}
                    <button className="btn sm ghost" onClick={() => void setCard(c, { state: 'open' })}>
                      Restore
                    </button>
                  </div>
                ))}
            </div>
          )}
        </div>
        {accepted.length > 0 && (
          <div className="o-footer">
            <span>
              <b>{accepted.length}</b> accepted · <b>{totals.ops.toLocaleString()}</b> ops{totals.bytes ? <> · frees <b>{fmtBytes(totals.bytes)}</b></> : null}
            </span>
            <button className="btn primary" onClick={() => setF({ planOpen: true })}>
              Review the plan <Icon name="arrowRight" size={14} />
            </button>
          </div>
        )}
      </div>
    </>
  );
}

const STAGES: { key: string; label: string }[] = [
  { key: 'protections', label: 'Checking which folders other apps manage' },
  { key: 'scanning', label: 'Scanning folders and finding projects, repos and albums' },
  { key: 'hashing', label: 'Comparing same-size files for duplicates' },
  { key: 'suggestions', label: 'Building suggestions' },
];
const STEP_LABEL: Record<string, string> = {
  duplicates: 'duplicates', archive: 'archives and their extracted folders', wrappers: 'wrapper folders', versions: 'file versions',
  loose: 'loose files', related: 'related folders', structure: 'a structure', junk: 'junk and empty folders',
};

/** The analysis as it runs: each stage with what it found so far (all of it read-only). */
function Progress({ run }: { run: NonNullable<ReturnType<typeof getF>['run']> }) {
  const p = run.progress;
  const phase = run.status === 'queued' || !p ? 'queued' : p.phase === 'comparing' ? 'hashing' : p.phase;
  const at = STAGES.findIndex((s) => s.key === phase);
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const since = run.status === 'running' ? Math.max(0, Math.round((Date.now() - run.updated_at) / 1000)) : 0;
  const detail = (key: string): string => {
    if (!p) return '';
    if (key === 'scanning')
      return `${(p.files ?? 0).toLocaleString()} files in ${(p.dirs ?? 0).toLocaleString()} folders${p.units ? ` · ${p.units.toLocaleString()} kept whole` : ''}`;
    if (key === 'hashing' && p.total != null) return `${(p.done ?? 0).toLocaleString()} of ${p.total.toLocaleString()} files${p.hashed ? ` · ${fmtBytes(p.hashed)} read in full` : ''}`;
    if (key === 'suggestions' && p.step) return `looking at ${STEP_LABEL[p.step] ?? p.step}`;
    return '';
  };
  return (
    <div className="o-busy o-progress" role="status" aria-live="polite">
      {phase === 'queued' ? (
        <div className="o-stage on">
          <span className="spinner xs" /> Waiting for its turn (one analysis runs at a time)…
        </div>
      ) : (
        STAGES.map((s, i) => (
          <div key={s.key} className={'o-stage' + (i < at ? ' done' : i === at ? ' on' : '')}>
            {i < at ? <Icon name="check" size={12} /> : i === at ? <span className="spinner xs" /> : <span className="o-stage-dot" />}
            <span>{s.label}</span>
            {i <= at && detail(s.key) && <span className="p-muted mono">{detail(s.key)}</span>}
          </div>
        ))
      )}
      <div className="p-muted small">Read-only: nothing changes until you accept suggestions and apply the plan.{since > 4 ? ` Running for ${since} s.` : ''}</div>
    </div>
  );
}

function cardMenu(c: OrgCard): MGroups {
  return [
    [
      { label: c.state === 'accepted' ? 'Undo accept' : 'Accept', icon: 'check', run: () => void setCard(c, { state: c.state === 'accepted' ? 'open' : 'accepted' }) },
      { label: 'Dismiss', icon: 'x', run: () => void setCard(c, { state: 'dismissed' }) },
      { label: 'Preview', icon: 'eye', run: () => void previewCard(c) },
    ],
    [{ label: 'Explain (ask Claude)', icon: 'chat', run: () => void explain(c) }],
  ];
}

async function explain(c: OrgCard) {
  const f = getF().folder;
  await sendMessage(`The Files organizer suggests “${c.title}” (${c.effect}) in ${f}. ${c.why} Is this safe, and is anything here I should keep?`, { type: 'chat' }, { mode: 'new', selection: f ? [f] : [] });
}

function itemLine(c: OrgCard, it: unknown): React.ReactNode {
  if (typeof it === 'string') return <span className="mono">{shortPath(it, 3)}</span>;
  const o = it as Record<string, unknown>;
  if (c.type === 'duplicates')
    return (
      <span className="mono">
        keep {shortPath(String(o.keep), 2)} · {(o.extras as string[]).length} cop{(o.extras as string[]).length === 1 ? 'y' : 'ies'} · {fmtBytes(Number(o.size))}
      </span>
    );
  if (c.type === 'dupfolders')
    return (
      <span className="mono">
        keep {shortPath(String(o.keep), 2)} · {(o.extras as string[]).length} cop{(o.extras as string[]).length === 1 ? 'y' : 'ies'} · {Number(o.files).toLocaleString()} files · {fmtBytes(Number(o.size))}
      </span>
    );
  if (c.type === 'contained')
    return (
      <span>
        <span className="mono">{shortPath(String(o.folder), 2)}</span>{' '}
        <span className="p-muted">
          is {String(o.pct)} % inside {baseName(String(o.inside))}; {Number(o.extra)} extra file{Number(o.extra) === 1 ? '' : 's'} move in
        </span>
      </span>
    );
  if (c.type === 'archive')
    return (
      <span>
        <span className="mono">{baseName(String(o.zip))}</span>{' '}
        <span className="p-muted">
          = {baseName(String(o.folder))}/ · {Number(o.files).toLocaleString()} files · zip {fmtBytes(Number(o.zip_size))}, folder {fmtBytes(Number(o.folder_size))}
        </span>
      </span>
    );
  if (c.type === 'wrappers')
    return (
      <span>
        <span className="mono">{shortPath(String(o.folder), 2)}</span> <span className="p-muted">({String(o.why)}) → {o.into ? shortPath(String(o.into), 2) : 'Recycle Bin'}</span>
      </span>
    );
  if (c.type === 'devjunk')
    return (
      <span className="mono">
        {shortPath(String(o.path), 3)} · {fmtBytes(Number(o.bytes))}
      </span>
    );
  if (c.type === 'loose')
    return (
      <span>
        <b>{String(o.folder)}</b> <span className="p-muted">{String(o.files)} files · {(o.examples as string[]).join(', ')}</span>
      </span>
    );
  if (c.type === 'versions')
    return (
      <span>
        keep <b>{String(o.newest)}</b> <span className="p-muted">· {(o.older as string[]).join(', ')}</span>
      </span>
    );
  return <span className="mono">{JSON.stringify(o).slice(0, 80)}</span>;
}

function Card({ c }: { c: OrgCard }) {
  const on = c.state === 'accepted';
  return (
    <article className={'o-card' + (on ? ' accepted' : '')} style={{ '--c': TYPE_COLOR[c.type] ?? 'var(--accent)' } as React.CSSProperties} {...ctxProps(() => cardMenu(c), c.title)}>
      {c.dismissed_before ? <div className="o-note">You dismissed this before; it came back with new items.</div> : null}
      <header>
        <span className="o-card-icon">
          <Icon name={c.icon} size={16} />
        </span>
        <div className="o-card-title">
          <strong>{c.title}</strong>
          <span className="o-effect">{c.effect}</span>
          {c.usual && <span className="o-usual">usually accepted</span>}
        </div>
        <button className="icon-btn sm" title="Dismiss" onClick={() => void setCard(c, { state: 'dismissed' })}>
          <Icon name="x" />
        </button>
      </header>
      <p className="o-why">{withCode(c.why)}</p>
      {c.rules?.length ? (
        <ul className="o-rules">
          {c.rules.map((r) => (
            <li key={r.id}>
              <Icon name="sliders" size={11} />
              <span>
                {r.provenance === 'inferred' ? 'Learned: ' : 'Your rule: '}
                {withCode(r.text)}
              </span>
              <button className="link-btn" onClick={() => void forgetRule(r.id)}>
                Forget
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <ul className="o-items">
        {c.items.slice(0, 4).map((it, i) => (
          <li key={i}>{itemLine(c, it)}</li>
        ))}
        {c.items.length > 4 && <li className="p-muted">and {(c.count - 4).toLocaleString()} more</li>}
      </ul>
      {c.clash_count ? <div className="o-clash">{c.clash_count} name clash{c.clash_count === 1 ? '' : 'es'}: choose below</div> : null}
      {c.choices && (
        <div className="o-choices" role="radiogroup">
          {c.choices.options.map(([v, label]) => {
            const off = c.choices!.disabled?.includes(v);
            return (
            <label key={v} className={'o-choice' + (c.choices!.value === v ? ' on' : '') + (off ? ' off' : '')}>
              <input type="radio" disabled={off} checked={c.choices!.value === v} onChange={() => void setCard(c, { choice: v })} />
              <span>{label}</span>
            </label>
            );
          })}
        </div>
      )}
      <footer>
        <button className="btn sm ghost" onClick={() => void previewCard(c)}>
          <Icon name="eye" size={13} /> Preview {c.ops_count.toLocaleString()} ops
        </button>
        <button className={'btn sm ' + (on ? 'o-accepted' : 'primary')} onClick={() => void setCard(c, { state: on ? 'open' : 'accepted' })}>
          <Icon name="check" size={13} /> {on ? 'Accepted' : 'Accept'}
        </button>
      </footer>
    </article>
  );
}

const OP_ICON: Record<string, string> = { move: 'move', rename: 'pencil', recycle: 'trash', mkdir: 'folderPlus' };

export function OpList({ ops }: { ops: { op: string; src?: string; dst?: string; path?: string; size?: number }[] }) {
  return (
    <ul className="o-ops">
      {ops.map((o, i) => (
        <li key={i} className={'op-' + o.op}>
          <Icon name={OP_ICON[o.op] ?? 'move'} size={12} />
          {o.op === 'mkdir' ? (
            <span className="mono">{shortPath(o.path ?? '', 3)}</span>
          ) : (
            <>
              <span className="mono" title={o.src}>
                {shortPath(o.src ?? '', 3)}
              </span>
              <Icon name="arrowRight" size={11} />
              <span className="mono" title={o.dst}>
                {o.op === 'recycle' ? 'Recycle Bin' : shortPath(o.dst ?? '', 3)}
              </span>
            </>
          )}
          {o.size ? <span className="o-op-size mono">{fmtBytes(o.size)}</span> : null}
        </li>
      ))}
    </ul>
  );
}

export function FilesOverlays() {
  const preview = useF((s) => s.preview);
  const planOpen = useF((s) => s.planOpen);
  return (
    <>
      {preview && (
        <div className="sheet-layer" onMouseDown={() => setF({ preview: null })}>
          <div className="sheet o-preview" role="dialog" aria-label={preview.title} onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === 'Escape' && setF({ preview: null })}>
            <div className="sheet-head">
              <span className="sheet-icon" style={{ background: TYPE_COLOR[preview.type], color: '#fff' }}>
                <Icon name={preview.icon} size={15} />
              </span>
              <div className="sheet-title">
                <strong>{preview.title}</strong>
                <span className="sheet-sub">
                  {preview.effect} · {preview.ops_count.toLocaleString()} ops
                </span>
              </div>
              <button className="icon-btn sm" onClick={() => setF({ preview: null })} aria-label="Close">
                <Icon name="x" />
              </button>
            </div>
            <div className="o-preview-body">
              {preview.clashes?.length ? (
                <div className="o-clash-list">
                  <b>Name clashes</b>
                  {preview.clashes.slice(0, 20).map((c) => (
                    <div key={c.src} className="mono">
                      {shortPath(c.src, 3)} <Icon name="arrowRight" size={11} /> {shortPath(c.dst, 3)} <span className="p-muted">(exists, different content)</span>
                    </div>
                  ))}
                </div>
              ) : null}
              <OpList ops={(preview.ops ?? []).slice(0, 600)} />
              {(preview.ops?.length ?? 0) > 600 && <div className="p-muted">… and {(preview.ops!.length - 600).toLocaleString()} more</div>}
            </div>
            <div className="sheet-actions">
              <button className="btn ghost" onClick={() => void setCard(preview, { state: 'dismissed' }).then(() => setF({ preview: null }))}>
                Dismiss
              </button>
              <button className="btn primary" onClick={() => void setCard(preview, { state: 'accepted' }).then(() => setF({ preview: null }))}>
                <Icon name="check" size={13} /> Accept
              </button>
            </div>
          </div>
        </div>
      )}
      {planOpen && <FilesPlanDialog />}
    </>
  );
}

function FilesPlanDialog() {
  const applierMode = useStore((st) => st.applierMode);
  const run = useF((s) => s.run);
  const online = useStore((s) => s.agentOnline);
  const [plan, setPlan] = useState<OrgPlan | null>(null);
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!run) return;
    oreq<{ plan: OrgPlan }>('POST', `/api/organize/runs/${run.id}/plan`, { commit: false }).then(
      (r) => setPlan(r.plan),
      (e) => setErr(e instanceof ApiError ? e.message : 'Could not build the plan'),
    );
  }, [run]);
  const close = () => setF({ planOpen: false });
  const send = async () => {
    if (!run || busy) return;
    setBusy(true);
    try {
      const r = await oreq<{ thread: { id: number }; plan: { id: string; summary?: { moves?: number; recycled?: number } } }>('POST', `/api/organize/runs/${run.id}/send`, { note });
      close();
      // A toast, not the chat: "Tidied: moved 4 items, recycled 12 · Undo · Details" once the applier is done.
      if (applierMode === 'auto') planToast(r.plan.id, r.thread.id, 'Tidying…', null, `plan ${r.plan.id}`, 'Tidied');
      else toast(online ? 'Plan sent to Claude' : 'Plan queued for Claude', { tone: 'ok', actions: [{ label: 'Details', run: () => openThread(r.thread.id) }] });
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Could not send', { tone: 'warn' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="sheet-layer" onMouseDown={close}>
      <div className="sheet p-plan" role="dialog" aria-label="Plan" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => (e.key === 'Escape' ? close() : e.key === 'Enter' && (e.metaKey || e.ctrlKey) ? void send() : null)}>
        <div className="sheet-head">
          <span className="sheet-icon p-plan-icon">
            <Icon name="folders" size={15} />
          </span>
          <div className="sheet-title">
            <strong>{plan?.title ?? 'Organize files'}</strong>
            <span className="sheet-sub">A preview of every change. Nothing changes until you approve it.</span>
          </div>
          <button className="icon-btn sm" onClick={close} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        <div className="p-plan-body">
          <div className="p-plan-opts">
            {plan?.summary.cards.map((c) => (
              <div key={c.id} className="o-plan-card">
                <b>{c.title}</b>
                <span>
                  {c.effect} · {c.ops} ops
                </span>
              </div>
            ))}
          </div>
          <div className="p-plan-preview">
            {err && <div className="sheet-warn">{err}</div>}
            {plan && (
              <>
                <div className="p-plan-total">
                  <span>
                    <b>{plan.summary.moves.toLocaleString()}</b> moves
                  </span>
                  <span>
                    <b>{plan.summary.recycled.toLocaleString()}</b> to the Recycle Bin
                  </span>
                  <span>
                    <b>{fmtBytes(plan.summary.freed)}</b> freed
                  </span>
                  <span>
                    <b>{plan.summary.mkdirs}</b> new folders
                  </span>
                </div>
                {plan.summary.warnings?.map((w) => (
                  <div key={w} className="o-warn">
                    <Icon name="sync" size={14} />
                    <span>{w}</span>
                  </div>
                ))}
                <SafetyFacts ops={plan.ops_preview} admin={false} />
                <OpList ops={plan.ops_preview} />
              </>
            )}
            {!plan && !err && (
              <div className="list-empty">
                <span className="spinner" /> Building the plan…
              </div>
            )}
          </div>
        </div>
        <textarea className="text-input note" rows={2} placeholder="Add a note for Claude (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
        <div className="sheet-actions">
          <span className="sheet-hint">
            {applierMode === 'auto' ? 'The applier makes these changes now.' : 'Claude applies these changes.'} Recycled items go to the volume’s recycle bin; Undo on the
            note that follows puts everything back.
          </span>
          <button className="btn ghost" onClick={close}>
            Cancel
          </button>
          <button className="btn primary" disabled={!plan || busy} onClick={() => void send()}>
            {applierMode === 'auto' ? 'Apply' : <><ClaudeMark size={13} /> Send to Claude</>} <kbd>{modKey}↵</kbd>
          </button>
        </div>
      </div>
    </div>
  );
}
