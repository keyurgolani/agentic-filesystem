// The organization workspace frame (PRODUCT.md §4, mockups 05-14): the header (back, title, scope, Saved, Ask
// Claude), the stepper (Understand · Clarify · Propose · Refine · Apply · Done, with a clay count while questions
// wait; finished stages reopen), the stage body and the bottom bar with the totals and the next step.
//
// Wave 1 ships a working frame for every stage on top of today's organizers; WP-O2 and later replace stage bodies
// with registerStageFrame() (registry.ts) without touching this file. The state always comes from the server's
// organization (v2store), never from a local busy flag.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../icons';
import { Button, ByClaude, Card, Chip, ClaudeSay, IconButton, Pill, ProgressBar, ProgressRing, Stepper, type StepDef } from '../ui';
import { getState as getMain, set as setMain, toast } from '../store';
import { baseName, shortPath } from '../util';
import { openFilesOrganizerImpl } from '../organize/fstore';
import { FilesOrganizer } from '../organize/FilesOrganizer';
import { PhotosMain } from '../photos/PhotosMain';
import { ensurePolling, openJob } from '../photos/pstore';
import { openQuestions } from '../questions/qstore';
import { frameFor, type StageFrameProps } from './registry';
import { AskClaude } from './TopBar';
import { lensIcon } from './Sidebar';
import { browse, getV2, go, orgAction, routeHash, setV2, useV2, type Organization, type StageKey } from './v2store';

export const STAGES: StageKey[] = ['understand', 'clarify', 'propose', 'refine', 'apply', 'done'];
const LABEL: Record<StageKey, string> = { understand: 'Understand', clarify: 'Clarify', propose: 'Propose', refine: 'Refine', apply: 'Apply', done: 'Done' };
const eta = (s?: number | null) => (s == null || !Number.isFinite(s) ? null : s < 90 ? `About ${Math.max(1, Math.round(s))} seconds left` : s < 5400 ? `About ${Math.round(s / 60)} minutes left` : `About ${Math.round(s / 3600)} hours left`);
const fmtClock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export function OrgView({ id, stage: wanted }: { id: string; stage?: StageKey }) {
  const org = useV2((s) => s.orgs.find((o) => o.id === id) ?? null);
  const loaded = useV2((s) => s.orgsLoaded);
  useEffect(() => {
    if (loaded && !org)
      void fetch(`/api/v1/organizations/${id}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d?.organization && setV2((s) => ({ orgs: [...s.orgs.filter((o) => o.id !== id), d.organization] })));
  }, [loaded, org, id]);
  if (!org)
    return (
      <div className="v2-obody">
        <div className="v2-frame">{loaded ? <p className="ui-muted">This organization was archived or does not exist.</p> : <div className="ui-skel" style={{ height: 120 }} />}</div>
      </div>
    );
  const cur = STAGES.indexOf(org.stage);
  const done = ['done', 'done_with_skips', 'undone'].includes(org.state);
  const view = wanted && STAGES.indexOf(wanted) <= cur ? wanted : org.stage;
  const steps: StepDef<StageKey>[] = STAGES.map((k) => ({ key: k, label: LABEL[k], count: k === 'clarify' && org.state === 'clarifying' ? org.questions_open : undefined }));
  const Frame = frameFor(view, org.lenses) ?? DEFAULT_FRAMES[view];
  const files = org.sections.reduce((a, s) => a + (s.pending || 0), 0);
  return (
    <>
      <header className="v2-ohead">
        <div className="r1">
          <Button variant="subtle" size="sm" icon="back" onClick={() => (history.length > 1 ? history.back() : go({ view: 'home' }))}>
            <span className="v2-hide-narrow">Back</span>
          </Button>
          <span className="ui-fic" style={{ ['--kc' as string]: org.lenses[0] === 'photos' ? 'var(--k-image)' : 'var(--k-folder)' }} aria-hidden="true">
            <Icon name={lensIcon(org)} />
          </span>
          <div style={{ minWidth: 0, flex: 1, display: 'flex', alignItems: 'baseline', gap: 10 }}>
            <h2 className="ui-ell">Organize {org.title}</h2>
            <span className="scope v2-hide-narrow">
              {org.scope.folders.map((f) => shortPath(f, 2)).join(', ')} · {done ? 'changed with your approval' : 'read-only until you approve'}
            </span>
          </div>
          <span className="v2-saved v2-hide-narrow">
            <Icon name="check" size={13} />
            Saved
          </span>
          <AskClaude />
          <OrgMenu org={org} />
        </div>
        <div className="r2">
          <Stepper steps={steps} current={view} doneUpTo={done ? STAGES.length - 1 : cur - 1} onSelect={(k) => go({ view: 'org', id: org.id, stage: k }, { replace: true })} label="Organize stages" />
          <span style={{ flex: 1 }} />
          <span className="ui-muted v2-hide-narrow" style={{ fontSize: 12, maxWidth: 360 }}>
            {org.status.running ? 'You can leave this page. It keeps going, and the sidebar shows how far it got.' : null}
          </span>
          {org.state === 'understanding' && org.sections.some((s) => s.source?.kind === 'photos_job') && (
            <Button size="sm" variant="ghost" icon="pause" onClick={() => void orgAction(org.id, 'pause')}>
              Pause
            </Button>
          )}
          {org.state === 'paused' && (
            <Button size="sm" icon="play" onClick={() => void orgAction(org.id, 'resume')}>
              Resume
            </Button>
          )}
        </div>
      </header>
      <div className="v2-obody" id="v2-main-content">
        <Frame org={org} stage={view} reopened={view !== org.stage} />
      </div>
      <BottomBar org={org} pending={files} />
    </>
  );
}

function OrgMenu({ org }: { org: Organization }) {
  const ref = useRef<HTMLButtonElement>(null);
  const canLook = ['stale', 'ready', 'clarifying', 'failed', 'undone', 'done', 'done_with_skips', 'paused'].includes(org.state);
  const canArchive = !['approved', 'applying', 'undoing'].includes(org.state);
  return (
    <span style={{ display: 'flex', gap: 2 }}>
      {canLook && <IconButton ref={ref} icon="refresh" label="Look again (keeps your answers and notes)" size="sm" onClick={() => void orgAction(org.id, 'look-again')} />}
      {canArchive && (
        <IconButton
          icon="archive"
          label="Archive (it leaves the sidebar; History keeps it)"
          size="sm"
          onClick={() => void orgAction(org.id, 'archive').then((r) => r && (go({ view: 'home' }), toast(`Archived “${org.title}”`, { tone: 'info' })))}
        />
      )}
    </span>
  );
}

function BottomBar({ org, pending }: { org: Organization; pending: number }) {
  const facts: ReactNode[] = [];
  const counts = org.plans.reduce<Record<string, number>>((a, p) => {
    for (const [k, v] of Object.entries(p.counts ?? {})) a[k] = (a[k] ?? 0) + (typeof v === 'number' ? v : 0);
    return a;
  }, {});
  if (org.state === 'ready' || org.state === 'stale') facts.push(<span key="p"><b className="ui-num">{pending.toLocaleString()}</b> {org.lenses[0] === 'photos' ? 'photos to file' : 'suggestions'}</span>);
  if (counts.moved) facts.push(<span key="m"><b className="ui-num">{counts.moved.toLocaleString()}</b> moved</span>);
  if (counts.recycled) facts.push(<span key="r"><b className="ui-num">{counts.recycled.toLocaleString()}</b> to the Recycle Bin</span>);
  facts.push(
    <span key="safe" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <Icon name="shieldCheck" size={14} /> nothing deleted, undo anytime
    </span>,
  );
  let actions: ReactNode = null;
  if (org.state === 'ready' || org.state === 'stale')
    actions = (
      <>
        {org.state === 'stale' && (
          <Button icon="refresh" onClick={() => void orgAction(org.id, 'look-again')}>
            Look again
          </Button>
        )}
        <Button variant="primary" icon="check" disabled={!pending && !org.revisions.at(-1)?.plan_id} onClick={() => void orgAction(org.id, 'approve')}>
          Approve and apply
        </Button>
      </>
    );
  else if (org.state === 'done' || org.state === 'done_with_skips')
    actions = (
      <>
        <Button icon="folderOpen" onClick={() => browse(org.scope.folders[0])}>
          Open the folder
        </Button>
        {org.status.undo && (
          <Button icon="undo" onClick={() => void orgAction(org.id, 'undo')}>
            Undo all of it
          </Button>
        )}
      </>
    );
  else if (org.state === 'failed' || org.state === 'undone')
    actions = (
      <Button icon="refresh" onClick={() => void orgAction(org.id, 'look-again')}>
        Look again
      </Button>
    );
  else if (org.status.since)
    actions = (
      <Button icon="refresh" onClick={() => void orgAction(org.id, 'look-again')}>
        Retry
      </Button>
    );
  return (
    <footer className="v2-obar">
      <div className="facts">{facts}</div>
      <span className="sp" />
      <span className="ui-muted" style={{ fontSize: 12.5 }}>
        {org.status.since ? `Not responding since ${fmtClock(org.status.since)}` : org.status.text}
      </span>
      {actions}
    </footer>
  );
}

// ------------------------------------------------------------------ the wave 1 stage frames

function UnderstandFrame({ org }: StageFrameProps) {
  const p = org.progress;
  const frac = p?.total ? (p.done ?? 0) / p.total : org.state === 'understanding' ? null : 1;
  const silent = org.status.since;
  return (
    <div className="v2-frame">
      <section className="v2-hero" aria-live="polite">
        <ProgressRing value={frac} size={76} label="Reading">
          {frac != null ? `${Math.round(frac * 100)}%` : null}
        </ProgressRing>
        <div style={{ minWidth: 0 }}>
          <h3>{org.state === 'understanding' ? (org.lenses[0] === 'photos' ? 'Reading your photos' : 'Reading your files') : org.state === 'failed' ? 'Reading stopped' : 'Read'}</h3>
          <p>
            {silent
              ? `It hasn’t reported since ${fmtClock(silent)}. The worker may have stopped: Look again restarts it and keeps everything.`
              : org.state === 'failed'
                ? org.error ?? 'It stopped.'
                : [eta(p?.eta_s), 'Nothing is moved or changed: I’m only looking.'].filter(Boolean).join('. ')}
          </p>
        </div>
      </section>
      <div className="v2-steps">
        {org.sections.map((s) => {
          const sp = s.progress;
          const f = sp?.total ? (sp.done ?? 0) / sp.total : s.phase === 'understanding' ? null : 1;
          return (
            <div key={`${s.lens}:${s.folder}`} className="v2-step-row">
              {s.phase === 'understanding' ? <ProgressRing value={f} size={22} label={s.detail ?? 'Reading'} /> : <ProgressRing value={1} tone="ok" size={22} label="Done" />}
              <div className="grow">
                <div className="t">{s.lens === 'photos' ? 'Photos' : 'Files'} in {baseName(s.folder)}</div>
                <div className="s">{s.detail ?? (s.phase === 'understanding' ? 'Reading' : 'Done')}</div>
                {s.phase === 'understanding' && <ProgressBar value={f} flowing={!!sp?.rate} thin label={`${s.lens} in ${baseName(s.folder)}`} />}
              </div>
              {sp?.total ? (
                <span className="ui-num" style={{ fontSize: 12.5 }}>
                  <b>{(sp.done ?? 0).toLocaleString()}</b> / {sp.total.toLocaleString()}
                  {sp.rate ? ` · ${sp.rate.toFixed(sp.rate < 10 ? 1 : 0)} a second` : ''}
                </span>
              ) : null}
            </div>
          );
        })}
      </div>
      <ClaudeSay>
        <ByClaude>What happens next</ByClaude>
        <p style={{ margin: '6px 0 0', color: 'var(--text-2)' }}>
          I collect questions while I read and ask them together, with examples, when reading is done. Until you approve a proposal, nothing on your disks changes.
        </p>
      </ClaudeSay>
    </div>
  );
}

interface Q {
  id: number;
  prompt: string;
  why?: string | null;
  options?: { value: unknown; label: string }[];
  proposed?: unknown;
}
function ClarifyFrame({ org }: StageFrameProps) {
  const n = org.questions_open;
  const [qs, setQs] = useState<Q[]>([]);
  useEffect(() => {
    let live = true;
    const s = org.sections.find((x) => x.questions > 0) ?? org.sections[0];
    if (!s) return;
    const q = s.lens === 'photos' && s.source ? `organizer=photos&job=${s.source.id}` : `organizer=files&folder=${encodeURIComponent(s.folder)}`;
    fetch(`/api/questions?${q}&limit=7`)
      .then((r) => r.json())
      .then((d) => live && setQs((d.questions ?? []).slice(0, 7)))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [org.id, n]);
  return (
    <div className="v2-frame">
      <section className="v2-hero clay">
        <span className="ui-cav lg" aria-hidden="true">
          <Icon name="question" size={22} />
        </span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h3>{n ? `${n} question${n === 1 ? '' : 's'} before I can propose` : 'No questions left'}</h3>
          <p>Each answer becomes a rule and changes the proposal at once. Skipped ones use a default you can see.</p>
        </div>
        {n > 0 && (
          <Button
            variant="claude"
            icon="question"
            onClick={() => {
              const s = org.sections.find((x) => x.questions > 0) ?? org.sections[0];
              void openQuestions(s.lens === 'photos' && s.source ? { organizer: 'photos', job: s.source.id } : { organizer: 'files', folder: s.folder });
            }}
          >
            Answer them
          </Button>
        )}
      </section>
      {qs.length > 0 && (
        <div className="v2-qlist">
          {qs.map((q) => (
            <Card key={q.id} className="v2-q">
              <div className="p">{q.prompt}</div>
              {q.why && (
                <div className="why">
                  <ByClaude>{q.why}</ByClaude>
                </div>
              )}
              {!!q.options?.length && (
                <div className="opts">
                  {q.options.slice(0, 6).map((o) => (
                    <Chip key={String(o.label)} tone={JSON.stringify(o.value) === JSON.stringify(q.proposed) ? 'accent' : undefined} outline={JSON.stringify(o.value) !== JSON.stringify(q.proposed)}>
                      {o.label}
                    </Chip>
                  ))}
                </div>
              )}
            </Card>
          ))}
        </div>
      )}
      {org.answers.length > 0 && (
        <div className="ui-well pad">
          <div className="ui-section-t" style={{ marginBottom: 6 }}>
            Answered
          </div>
          {org.answers.slice(-6).map((a) => (
            <div key={a.at} style={{ fontSize: 12.5 }}>
              <Icon name="check" size={12} /> {String(a.value ?? a.state)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Propose and Refine in wave 1: today's organizer for the run (cards for files, the board for photos), inside the frame. */
function ProposeFrame({ org }: StageFrameProps) {
  const s = org.sections.find((x) => x.lens === (org.lenses.includes('photos') ? 'photos' : 'files')) ?? org.sections[0];
  const key = s ? `${s.lens}:${s.source?.id}` : '';
  useEffect(() => {
    if (!s?.source) return;
    const keep = routeHash({ view: 'org', id: org.id, stage: getMainStage() });
    if (s.lens === 'files') void openFilesOrganizerImpl(s.folder).then(() => history.replaceState(null, '', keep));
    else {
      setMain({ feature: 'photos' });
      openJob(s.source.id);
      ensurePolling();
    }
    history.replaceState(null, '', keep);
    return () => {
      if (getMain().feature !== 'files') setMain({ feature: 'files' });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  if (!s) return <p className="ui-muted">Nothing to propose.</p>;
  return (
    <div className="v2-frame" style={{ maxWidth: 'none' }}>
      {org.revisions.length > 1 && (
        <ClaudeSay>
          <ByClaude>Revision {org.revisions.at(-1)!.n}</ByClaude>
          <p style={{ margin: '6px 0 0' }}>{org.revisions.at(-1)!.summary ?? 'A new revision is ready.'}</p>
        </ClaudeSay>
      )}
      <div className="v2-embed">{s.lens === 'files' ? <FilesOrganizer /> : <PhotosMain />}</div>
    </div>
  );
}
const getMainStage = (): StageKey | undefined => (location.hash.startsWith('#!org/') ? (location.hash.split('/')[2] as StageKey) || undefined : undefined);

function ApplyFrame({ org }: StageFrameProps) {
  const total = org.plans.reduce((a, p) => a + (p.ops ?? 0), 0);
  const done = org.plans.reduce((a, p) => a + (p.counts?.done ?? 0), 0);
  const frac = org.progress?.total ? (org.progress.done ?? 0) / org.progress.total : total && done ? done / total : null;
  return (
    <div className="v2-frame">
      <section className="v2-hero" aria-live="polite">
        <ProgressRing value={frac} size={76} label="Applying">
          {frac != null ? `${Math.round(frac * 100)}%` : null}
        </ProgressRing>
        <div>
          <h3>{org.state === 'approved' ? 'Waiting for the applier' : org.state === 'applying' ? 'Applying your plan' : 'Applied'}</h3>
          <p>
            {total ? `${total.toLocaleString()} changes. ` : ''}Renames only; anything that changed since the plan was made is skipped, never overwritten. You can leave: a note at the bottom tells you when it’s done.
          </p>
        </div>
      </section>
      <div className="v2-steps">
        {org.plans.map((p) => (
          <div key={p.id} className="v2-step-row">
            <Pill tone={p.state === 'applied' ? 'ok' : p.state === 'partial' ? 'warn' : p.state === 'refused' ? 'danger' : 'run'} icon={p.state === 'applying' || p.state === 'approved' ? 'spin' : undefined}>
              {p.state === 'approved' ? 'Waiting' : p.state[0].toUpperCase() + p.state.slice(1)}
            </Pill>
            <div className="grow">
              <div className="t">{p.section === 'photos' ? 'Photos' : p.section === 'claude' ? 'Claude’s revision' : 'Files'}</div>
              <div className="s ui-mono">{p.id}</div>
            </div>
            {p.counts?.skipped ? <span className="ui-muted">{p.counts.skipped} skipped</span> : null}
          </div>
        ))}
      </div>
    </div>
  );
}

function DoneFrame({ org }: StageFrameProps) {
  const counts = org.plans.reduce<Record<string, number>>((a, p) => {
    for (const [k, v] of Object.entries(p.counts ?? {})) a[k] = (a[k] ?? 0) + (typeof v === 'number' ? v : 0);
    return a;
  }, {});
  const nothing = org.detail === 'nothing';
  return (
    <div className="v2-frame">
      <section className="v2-hero" style={{ background: org.state === 'undone' ? 'var(--surface-2)' : 'var(--ok-soft)', boxShadow: 'none' }}>
        <span className="v2-act-ic ok" style={{ width: 48, height: 48, borderRadius: 14 }} aria-hidden="true">
          <Icon name={org.state === 'undone' ? 'undo' : 'check'} size={24} />
        </span>
        <div>
          <h3>{org.state === 'undone' ? 'Everything is back where it was' : nothing ? `${org.title} is already tidy` : `${org.title} is tidy`}</h3>
          <p>
            {org.state === 'undone'
              ? 'Undo put every file back and restored what went to the Recycle Bin.'
              : nothing
                ? 'I found nothing worth changing.'
                : [counts.moved && `${counts.moved.toLocaleString()} moved`, counts.created && `${counts.created.toLocaleString()} new folders`, counts.recycled && `${counts.recycled.toLocaleString()} to the Recycle Bin`, counts.skipped && `${counts.skipped} skipped`]
                    .filter(Boolean)
                    .join(' · ') || 'Applied.'}
          </p>
        </div>
      </section>
      {!nothing && org.state !== 'undone' && (
        <div className="ui-well pad" style={{ fontSize: 12.5, color: 'var(--text-2)' }}>
          <b>About undo:</b> it puts every file back and restores from the Recycle Bin, as long as the bin wasn’t emptied and the files weren’t moved again; anything changed since is listed, never overwritten. The Recycle Bin is never emptied for you.
        </div>
      )}
    </div>
  );
}

const DEFAULT_FRAMES: Record<StageKey, (p: StageFrameProps) => ReactNode> = {
  understand: UnderstandFrame,
  clarify: ClarifyFrame,
  propose: ProposeFrame,
  refine: ProposeFrame,
  apply: ApplyFrame,
  done: DoneFrame,
};

/** Resolve a legacy deep link (#photos/<job>, #organize/<folder>) to its organization. */
export function orgForLegacyHash(h: string): Organization | null {
  const pm = h.match(/^#photos\/(\d+)/);
  const orgs = getV2().orgs;
  if (pm) return orgs.find((o) => o.sections.some((s) => s.source?.kind === 'photos_job' && s.source.id === Number(pm[1]))) ?? null;
  if (h.startsWith('#organize/')) {
    const f = decodeURI(h.slice('#organize'.length));
    return orgs.find((o) => o.scope.folders.includes(f)) ?? null;
  }
  return null;
}
