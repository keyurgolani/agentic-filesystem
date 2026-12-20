// Apply and Done (WP-A1, PRODUCT.md §4.3, mockups 13 and 14). Apply shows what the applier's journal says, as it
// happens: k of n changes, the rate and the time left (only once steady), each kind's own done of total, the latest
// changes, every skipped item with its reason in plain words, and the folders filling up. "Stop after this file" lets
// the current file finish and keeps everything done (undoable); Resume carries on from the journal. Done is a
// restrained finish (a check that pops once with two soft rings; numbers count up; nothing loops; reduced motion shows
// a static check): the truthful totals, before and after side by side, Undo all of it, the skipped items, About undo
// and What I learned.
import { useEffect, useState } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { Icon } from '../../icons';
import { Button, CountUp, ProgressBar, Switch } from '../../ui';
import { bouncy, fade, snappy, useReduced } from '../../motion';
import { toast } from '../../store';
import type { StageFrameProps } from '../../shell/registry';
import { browse, orgAction, type Organization } from '../../shell/v2store';
import { act, eta, fmtBytes, plural, useResource, type TreeN } from './api';
import { shareOf } from '../../util';
import { HeadSlot } from './slots';
import { NarrativeCard, RulesCard } from './Explain';
import { HowItWent, LeftInPlace } from './HowItWent';
import './files.css';

interface PlanApply {
  id: string;
  section: string;
  state: string;
  total: number;
  done: number;
  kinds: { mkdir: number; move: number; rename: number; recycle: number };
  counts: Record<string, number>;
  live: Record<string, number> | null;
  folders: { name: string; key: string; total: number; done: number }[];
  recent: { op: string; src: string; dst?: string | null; status: string; code?: string }[];
  skipped: { op: string; src: string; code: string; reason: string }[];
  problems: string[];
  started_at: number | null;
  rate: number | null;
  eta_s: number | null;
  stop_requested: boolean;
  approved_at: number | null;
  applied_at: number | null;
}
interface ApplyRes {
  plans: PlanApply[];
  applier_online: boolean | null;
}
interface RevTree {
  revision: { n: number };
  trees: { section: string; tree: TreeN & { tag?: string }; before: TreeN | null; totals: Record<string, number> | null; approved: boolean }[];
}

const base = (p: string) => p.split('/').pop() || p;
const rel = (p: string, root: string) => (p.startsWith(root + '/') ? p.slice(root.length + 1) : p);
const SKIP_WORDS: Record<string, string> = {
  changed: 'changed after the plan was made, so I left it where it is',
  gone: 'was no longer there',
  taken: 'its new name was taken by something else meanwhile, so it stayed',
  blocked: 'is in use by another app right now, so it stayed',
  keeper: 'was the last copy left, so it stayed',
  cross: 'is on another disk (a rename never copies), so it stayed',
  error: 'could not be moved',
};

function sum(plans: PlanApply[], f: (p: PlanApply) => number) {
  return plans.reduce((a, p) => a + f(p), 0);
}
const stopped = (o: Organization) => o.state === 'paused' && o.stage === 'apply';

export function ApplyFrame({ org }: StageFrameProps) {
  const reduced = useReduced();
  const running = ['approved', 'applying'].includes(org.state);
  const { data } = useResource<ApplyRes>(`/api/v1/organizations/${org.id}/apply`, [org.state, org.progress?.done], running ? 1000 : 0);
  const [stopping, setStopping] = useState(false);
  useEffect(() => {
    if (!running) setStopping(false);
  }, [running]);
  const plans = data?.plans ?? [];
  const total = sum(plans, (p) => p.total) || org.plans.reduce((a, p) => a + (p.ops ?? 0), 0);
  const done = sum(plans, (p) => p.done);
  const live = (k: string) => sum(plans, (p) => (p.live ?? p.counts)[k] ?? 0);
  const kinds = [
    { k: 'mkdir', c: 'created', icon: 'check', label: 'Folders created' },
    { k: 'move', c: 'moved', icon: 'arrowRight', label: 'Moved' },
    { k: 'rename', c: 'renamed', icon: 'pencil', label: 'Renamed' },
    { k: 'recycle', c: 'recycled', icon: 'trash', label: 'To the Recycle Bin' },
  ].map((x) => ({ ...x, total: sum(plans, (p) => p.kinds[x.k as keyof PlanApply['kinds']]), done: live(x.c) }));
  const rate = plans.find((p) => p.rate)?.rate ?? null;
  const left = plans.find((p) => p.eta_s != null)?.eta_s ?? null;
  const started = plans.map((p) => p.started_at).filter(Boolean).sort()[0] ?? null;
  const skipped = plans.flatMap((p) => p.skipped);
  // Newest first; the oldest fades at the bottom (mockup 13).
  const recent = plans.flatMap((p) => p.recent).slice(-7).reverse();
  const root = org.scope.folders[0];
  const folders = plans.flatMap((p) => p.folders).map((f) => (f.key === '' ? { ...f, name: base(root) } : f));
  const where = base(shareOf(root));
  const isStopped = stopped(org);
  const stop = async () => {
    setStopping(true);
    const r = await orgAction(org.id, 'stop', {});
    if (r) toast('Stopping after this file', { tone: 'info', detail: 'What is done stays, and Undo can put it back.' });
    else setStopping(false);
  };
  return (
    <div className="ws-split">
      <HeadSlot>
        {running && <span className="ui-muted ws-headnote">You can leave this page; you’ll get a note when it’s done.</span>}
        {running && (
          <Button variant="ghost" icon={stopping ? undefined : 'pause'} busy={stopping} disabled={stopping} onClick={() => void stop()}>
            {stopping ? 'Stopping after this file…' : 'Stop after this file'}
          </Button>
        )}
        {isStopped && (
          <>
            <Button icon="undo" onClick={() => void orgAction(org.id, 'undo')}>
              Undo what’s done
            </Button>
            <Button variant="primary" icon="play" onClick={() => void orgAction(org.id, 'stop', { resume: true })}>
              Resume
            </Button>
          </>
        )}
      </HeadSlot>
      <div className="ws-main" role="region" aria-label="Applying" tabIndex={0}>
        <div className="ws-intro">
          <h2>{org.state === 'approved' ? 'Waiting for the applier' : isStopped ? 'Stopped' : running ? 'Applying your plan' : 'Applied'}</h2>
          <p>
            {org.state === 'approved'
              ? data?.applier_online === false
                ? 'The applier service isn’t connected yet; the plan waits for it, approved. Nothing has changed so far.'
                : 'It picks the plan up within seconds. You can leave this page; a note tells you when it’s done.'
              : isStopped
                ? `Stopped after ${plural(done, 'change')} of ${total.toLocaleString()}. What’s done stays, and can be undone; Resume carries on where it stopped.`
                : `Moving files into place on ${where}.${started ? ` Started ${new Date(started).toLocaleTimeString()}.` : ''}`}
          </p>
        </div>
        <div className="ws-applynum">
          <b className="ui-num">
            <CountUp value={done} />
          </b>
          <span>of {plural(total, 'change')}</span>
          <span style={{ flex: 1 }} />
          {running && rate ? (
            <span className="ui-muted ui-num">
              {left != null ? `${eta(left)} left · ` : ''}
              {rate < 10 ? rate.toFixed(1) : Math.round(rate)} a second
            </span>
          ) : null}
        </div>
        <ProgressBar value={total ? Math.min(1, done / total) : org.state === 'approved' ? null : 1} flowing={org.state === 'applying' && !isStopped} label="Applying" valueText={`${done} of ${total}`} />
        <div className="ws-kinds">
          {kinds.map((x) => (
            <div key={x.k} className={'ws-kind' + (x.total && x.done >= x.total ? ' full' : '')}>
              <span>
                <Icon name={x.icon} size={13} /> {x.label}
              </span>
              <b className="ui-num">
                {x.done.toLocaleString()}
                <span className="ui-muted"> / {x.total.toLocaleString()}</span>
              </b>
              <ProgressBar value={x.total ? Math.min(1, x.done / x.total) : 0} thin label={x.label} />
            </div>
          ))}
        </div>
        {recent.length > 0 && (
          <ol className="ws-log" aria-label="The latest changes" aria-live="off">
            <AnimatePresence initial={false}>
              {recent.map((r, i) => (
                <m.li
                  key={`${r.src}:${r.status}:${i}`}
                  className={r.status}
                  initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={reduced ? fade : snappy}
                >
                  <Icon name={i === 0 && running ? 'arrowRight' : r.status === 'done' || r.status === 'already' ? 'check' : r.status === 'skipped' ? 'alert' : 'arrowRight'} size={12} />
                  <span className="ui-mono ui-ell">
                    {base(r.src)}
                    {r.op === 'recycle' ? ' → Recycle Bin' : r.dst ? ` → ${rel(r.dst.slice(0, r.dst.lastIndexOf('/')), root) || base(root)}/` : ''}
                    {r.op === 'mkdir' ? ' (new folder)' : ''}
                  </span>
                </m.li>
              ))}
            </AnimatePresence>
          </ol>
        )}
        {skipped.length > 0 && (
          <div className="ws-skipped" role="status">
            <Icon name="alert" size={15} />
            <div>
              <b>{plural(skipped.length, 'skipped', 'skipped')} so far:</b>{' '}
              {skipped.slice(0, 3).map((s, i) => (
                <span key={i}>
                  <code>{base(s.src)}</code> {SKIP_WORDS[s.code] ?? s.reason}
                  {i < Math.min(2, skipped.length - 1) ? '; ' : '. '}
                </span>
              ))}
              {skipped.length > 3 && `And ${skipped.length - 3} more. `}
              Everything else carries on.
            </div>
          </div>
        )}
        <div className="ws-promises">
          <span><Icon name="shieldCheck" size={13} /> Renames only, on one disk</span>
          <span><Icon name="doc" size={13} /> Every step written to a journal</span>
          <span><Icon name="undo" size={13} /> Stopping keeps what’s done, and it can be undone</span>
        </div>
      </div>
      <aside className="ws-rail" aria-label="Folders filling up">
        <div className="ws-rail-h big">
          <h3>{running || isStopped ? 'Folders filling up' : 'Folders filled'}</h3>
        </div>
        <ul className="ws-filling ws-fill2">
          {folders.map((f) => (
            <li key={f.key} className={f.done >= f.total ? 'full' : ''}>
              <span className="ui-ell">
                <Icon name={f.key === '#recycle' ? 'trash' : 'folder'} size={14} /> {f.name}
              </span>
              <span className="ui-num">
                {f.done >= f.total && <PopCheck />}
                {f.done.toLocaleString()} / {f.total.toLocaleString()}
              </span>
              <ProgressBar value={f.total ? Math.min(1, f.done / f.total) : 0} thin label={f.name} />
            </li>
          ))}
          {!folders.length && <li className="ui-muted">The folders appear here as the plan runs.</li>}
        </ul>
      </aside>
    </div>
  );
}

function PopCheck() {
  const reduced = useReduced();
  return (
    <m.span className="ws-popcheck" initial={reduced ? false : { scale: 0.6 }} animate={{ scale: 1 }} transition={bouncy} aria-hidden="true">
      <Icon name="check" size={12} strokeWidth={2.4} />
    </m.span>
  );
}

// ------------------------------------------------------------------ Done

function topOf(t: (TreeN & { tag?: string }) | null | undefined) {
  return (t?.children ?? []).filter((c) => !['recycle', 'stay', 'more'].includes(c.kind));
}

export function DoneFrame({ org }: StageFrameProps) {
  const reduced = useReduced();
  const files = org.lenses.length === 1 && org.lenses[0] === 'files';
  const nothing = org.detail === 'nothing';
  const undone = org.state === 'undone';
  const undoing = org.state === 'undoing';
  const n = org.plans.length ? org.revisions.at(-1)?.n : null;
  const { data } = useResource<RevTree>(n ? `/api/v1/organizations/${org.id}/revisions/${n}` : null, [n, org.state]);
  const { data: ap } = useResource<ApplyRes>(org.plans.length ? `/api/v1/organizations/${org.id}/apply` : null, [org.state]);
  const [confirm, setConfirm] = useState(false);
  const t = data?.trees.find((x) => x.section === (files ? 'files' : 'photos')) ?? data?.trees[0];
  const before = topOf(t?.before);
  const after = topOf(t?.tree);
  const plans = ap?.plans ?? [];
  const counts = plans.reduce<Record<string, number>>((a, p) => {
    for (const [k, v] of Object.entries(p.counts ?? {})) a[k] = (a[k] ?? 0) + (typeof v === 'number' ? v : 0);
    return a;
  }, {});
  const changes = (counts.done ?? 0) + (counts.already ?? 0);
  const skipped = (counts.skipped ?? 0) + (counts.errors ?? 0);
  const skippedItems = plans.flatMap((p) => p.skipped);
  const tot = (t?.totals ?? {}) as Record<string, number>;
  const took = plans.length && plans[0].started_at && plans[0].applied_at ? Math.max(1, Math.round((plans[0].applied_at - plans[0].started_at) / 1000)) : null;
  return (
    <div className="ws-split">
      <HeadSlot>
        {took && !undone ? (
          <span className="ui-pill ok">
            <Icon name="check" size={12} /> Finished in {took < 90 ? `${took} s` : `${Math.floor(took / 60)} min ${took % 60} s`}
          </span>
        ) : null}
      </HeadSlot>
      <div className="ws-main" role="region" aria-label="The result" tabIndex={0}>
        <section className="ws-done">
          <m.span className={'ws-badge-done' + (undone ? ' undone' : '')} initial={reduced ? false : { scale: 0.6 }} animate={{ scale: 1 }} transition={bouncy} aria-hidden="true">
            {!reduced && !undone && <i className="ring r1" />}
            {!reduced && !undone && <i className="ring r2" />}
            <Icon name={undone ? 'undo' : 'check'} size={30} strokeWidth={2.4} />
          </m.span>
          <div>
            <h1>{undone ? 'Everything is back where it was' : undoing ? 'Putting everything back…' : nothing ? `${org.title} is already tidy` : `${org.title} is tidy`}</h1>
            <p>
              {undone
                ? 'Undo put every file back and took things out of the Recycle Bin.'
                : nothing
                  ? 'I found nothing worth changing.'
                  : `${plural(changes, 'change')} made.${skipped ? ` ${plural(skipped, 'file')} ${skipped === 1 ? 'was' : 'were'} skipped because ${skipped === 1 ? 'it' : 'they'} changed while I worked; ${skipped === 1 ? 'it’s' : 'they’re'} still where ${skipped === 1 ? 'it was' : 'they were'}.` : ''}`}
            </p>
          </div>
        </section>
        {!nothing && !undone && (
          <>
            <div className="ws-dstats">
              {files ? (
                <>
                  <Stat label="Items at the top" from={tot.top_before ?? (before.length || null)} to={tot.top_after ?? (after.length || null)} />
                  <Stat label="Loose files" from={tot.loose_before ?? null} to={tot.loose_after ?? null} />
                  <Stat label="Duplicates" from={tot.dupes_before ?? null} to={tot.dupes_after ?? null} />
                  <Stat label="In the Recycle Bin" to={counts.recycled ?? null} accent={tot.recycle_bytes ? fmtBytes(tot.recycle_bytes) : undefined} />
                </>
              ) : (
                <>
                  <Stat label="Folders at the top" from={before.length || null} to={after.length || null} />
                  <Stat label="Loose photos" from={t?.before?.loose ?? null} to={0} />
                  <Stat label="Moved" to={counts.moved ?? null} />
                  <Stat label="In the Recycle Bin" to={counts.recycled ?? null} accent={tot.recycle_bytes ? fmtBytes(tot.recycle_bytes) : undefined} />
                </>
              )}
            </div>
            {after.length > 0 && (
              <div className="ws-ba">
                <div className="ws-ba-col before">
                  <div className="h">
                    <Icon name="history" size={14} /> Before
                  </div>
                  {before.slice(0, 10).map((x) => (
                    <div key={x.id} className="r">
                      <Icon name={x.kind === 'file' ? 'doc' : 'folder'} size={14} /> <span className="ui-ell">{x.name}</span>
                    </div>
                  ))}
                  {before.length > 10 && <div className="r ui-muted">… {before.length - 10} more</div>}
                </div>
                <Icon name="arrowRight" size={20} className="ws-ba-arrow" />
                <div className="ws-ba-col after">
                  <div className="h">
                    <Icon name="sparkles" size={14} /> After
                  </div>
                  {after.slice(0, 10).map((x) => (
                    <div key={x.id} className="r">
                      <Icon name={x.kind === 'events' ? 'calendar' : x.kind === 'file' ? 'doc' : x.kind === 'unit' ? 'box' : 'folder'} size={14} /> <b className="ui-ell">{x.name}</b>
                      <span className="ui-muted ui-num">{afterNote(x)}</span>
                    </div>
                  ))}
                  {after.length > 10 && <div className="r ui-muted">… {after.length - 10} more</div>}
                </div>
              </div>
            )}
          </>
        )}
        {!undone && <HowItWent org={org} />}
        {!undone && <LeftInPlace org={org} />}
        <div className="ws-done-acts">
          <Button variant="primary" icon="folderOpen" onClick={() => browse(org.scope.folders[0])}>
            Open {org.title}
          </Button>
          {org.status.undo && !confirm && (
            <Button icon="undo" onClick={() => setConfirm(true)}>
              Undo all of it…
            </Button>
          )}
          {confirm && (
            <span className="ws-confirm" role="group" aria-label="Undo all of it?">
              <Button variant="danger" icon="undo" onClick={() => (setConfirm(false), void orgAction(org.id, 'undo'))}>
                Put all {plural(changes, 'change')} back
              </Button>
              <Button variant="ghost" onClick={() => setConfirm(false)}>
                Keep it
              </Button>
            </span>
          )}
          {skippedItems.length > 0 && !undone && (
            <Button variant="ghost" onClick={() => browse(skippedItems[0].src.slice(0, skippedItems[0].src.lastIndexOf('/')) || org.scope.folders[0])}>
              Review the skipped {skippedItems.length === 1 ? 'file' : 'files'}
            </Button>
          )}
          <span style={{ flex: 1 }} />
          <span className="ui-muted" style={{ fontSize: 12 }}>Saved to Activity → History</span>
        </div>
        {skippedItems.length > 0 && !undone && (
          <ul className="ws-skiplist" aria-label="Skipped">
            {skippedItems.slice(0, 8).map((s, i) => (
              <li key={i}>
                <code>{rel(s.src, org.scope.folders[0])}</code> {SKIP_WORDS[s.code] ?? s.reason}
              </li>
            ))}
          </ul>
        )}
      </div>
      <aside className="ws-rail" aria-label="About undo and what I learned">
        {!undone && !nothing && (
          <div className="ws-card-note">
            <div className="h">
              <Icon name="undo" size={14} /> About undo
            </div>
            <p>Undo puts every file back where it was, and takes things out of the Recycle Bin. It works as long as you haven’t emptied the bin or moved those files again; anything that has changed since stays put, and I’ll list it.</p>
          </div>
        )}
        <NarrativeCard org={org} />
        <Learned org={org} />
        <RulesCard org={org} />
        <div className="ws-card-note muted">
          <Icon name="trash" size={14} />
          <p>The Recycle Bin is never emptied for you. Open it from the place’s menu when you’re sure.</p>
        </div>
      </aside>
    </div>
  );
}

function afterNote(x: TreeN & { tag?: string; why?: string }) {
  if (x.kind === 'events') return plural((x.children ?? []).reduce((a, y) => a + (y.children?.length ?? 0), 0), 'event');
  if (x.tag === 'asis') return 'kept as-is';
  if (x.tag === 'photos') return 'organized as photos';
  if (x.tag === 'kept') return x.kind === 'unit' ? 'kept whole' : 'untouched';
  return x.count ? x.count.toLocaleString() : '';
}

function Stat({ label, from, to, accent }: { label: string; from?: number | null; to: number | null; accent?: string }) {
  return (
    <div className="ws-dstat">
      <span>{label}</span>
      <b className="ui-num">
        {from != null && <s>{from.toLocaleString()}</s>}
        {from != null && ' → '}
        {accent ?? (to != null ? <CountUp value={to} /> : '—')}
      </b>
    </div>
  );
}

interface Rule {
  id: number;
  text: string;
  folder: string | null;
  scope: string;
  key: string;
}
function Learned({ org }: { org: Organization }) {
  const lens = org.lenses.includes('photos') ? 'photos' : 'files';
  const { data, reload } = useResource<{ rules: Rule[] }>(`/api/rules?organizer=${lens}`, [org.id]);
  const [off, setOff] = useState<Set<number>>(new Set());
  const mine = (data?.rules ?? []).filter((r) => r.scope === 'folder' && r.folder && org.scope.folders.some((f) => r.folder === f || r.folder!.startsWith(f + '/'))).slice(0, 8);
  if (!mine.length) return null;
  return (
    <div className="ws-card-note">
      <div className="h">
        <span className="ui-cav sm" aria-hidden="true">
          <Icon name="spark" size={12} />
        </span>
        What I learned
      </div>
      {mine.map((r) => (
        <Switch
          key={r.id}
          checked={!off.has(r.id)}
          label={<span className="ws-rule">{r.text.replace(/`/g, '')}</span>}
          onChange={(v) => {
            if (!v)
              void act(() => fetch(`/api/rules/${r.id}`, { method: 'DELETE' }).then((x) => (x.ok ? x.json() : Promise.reject(new Error('HTTP ' + x.status)))), 'Couldn’t forget that').then(() => {
                setOff(new Set([...off, r.id]));
                void reload();
              });
          }}
        />
      ))}
      <p className="ui-muted" style={{ fontSize: 12, margin: '6px 0 0' }}>I’ll use these next time. Switch one off to forget it.</p>
    </div>
  );
}
