// The organize workspace (WP-O2, PRODUCT.md §4, mockups 05-14): one frame for every organization and both lenses.
//   header   back to the folder, "Organize <title>", the scope ("4,120 photos · read-only until you approve"),
//            Saved (or Saving…), Ask Claude, the ⋯ menu (Look again, Pause, Archive)
//   stepper  Understand · Clarify · Propose · Refine · Apply · Done: checks, the sliding pill, the clay count; a
//            finished stage reopens without losing anything (answers, edits and notes are rules on the server)
//   slot     the stage's own controls on the right of the stepper (Before/After, the Propose tabs, Stop, ...)
//   body     the stage frame (registerStageFrame; photos frames win for a photos organization), sliding on change
//   bar      the totals ("2,986 moves · 46 new folders · 312 to the Recycle Bin · nothing deleted, undo anytime")
//            with the next step; a frame can put its own facts and actions there (useBar).
// ⌘↵ (Ctrl+Enter) takes the bar's main action. The state always comes from the server's organization.
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { Icon } from '../../icons';
import { Button, CountUp, IconButton, Segmented, Sheet, Stepper, type StepDef } from '../../ui';
import { gentle, fade, useReduced } from '../../motion';
import { toast } from '../../store';
import { lsGet, lsSet } from '../../util';
import { openMenu } from '../../menu';
import { frameFor, type StageFrameProps } from '../../shell/registry';
import { AskClaude } from '../../shell/TopBar';
import { lensIcon } from '../../shell/Sidebar';
import { browse, go, orgAction, setV2, useV2, type Organization, type StageKey } from '../../shell/v2store';
import { fmtBytes, jobOf, plural, useSaving, useShared, type Proposal } from './api';
import { FALLBACK } from './fallbacks';
import { SlotCtx, type Slots } from './slots';
import { NotesRail } from './Notes';
import { FloatingBar, LitRows, TidyCtx, TidyFolder, Tray, type Tidy, type TraySize } from './Tidy';
import './workspace.css';

export { HeadSlot, useBar } from './slots';

export const STAGES: StageKey[] = ['understand', 'clarify', 'propose', 'refine', 'apply', 'done'];
const LABEL: Record<StageKey, string> = { understand: 'Understand', clarify: 'Clarify', propose: 'Propose', refine: 'Refine', apply: 'Apply', done: 'Done' };
const DONE = ['done', 'done_with_skips', 'undone'];

// ------------------------------------------------------------------ the workspace

export default function Workspace({ route }: { route: Record<string, unknown> }) {
  const id = String(route.id);
  const wanted = route.stage as StageKey | undefined;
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
  return <Inner key={org.id} org={org} wanted={wanted} />;
}

function Inner({ org, wanted }: { org: Organization; wanted?: StageKey }) {
  const narrow = useV2((s) => s.narrow);
  const reduced = useReduced();
  const cur = STAGES.indexOf(org.stage);
  const done = DONE.includes(org.state);
  const view: StageKey = wanted && STAGES.indexOf(wanted) <= Math.max(cur, done ? 5 : cur) ? wanted : org.stage;
  const [head, setHead] = useState<HTMLElement | null>(null);
  const [bar, setBar] = useState<Slots['bar']>(null);
  // Both lenses (a folder organized as files and as photos at once): one part at a time, the same frames as a
  // single-lens organization (the files lens and the photos lens), never the old organizer.
  const both = org.lenses.length > 1;
  const [lens, setLensState] = useState<'files' | 'photos'>(() => {
    const v = lsGet<string>(`afs.ws.lens.${org.id}`, org.lenses[0]);
    return v === 'photos' && org.lenses.includes('photos') ? 'photos' : org.lenses.includes('files') ? 'files' : 'photos';
  });
  const setLens = (l: 'files' | 'photos') => {
    setLensState(l);
    lsSet(`afs.ws.lens.${org.id}`, l);
  };
  const shown: ('files' | 'photos')[] = both ? [lens] : org.lenses;
  const slots = useMemo(() => ({ head, bar, setBar, lens: both ? lens : undefined, setLens: both ? setLens : undefined }), [head, bar, both, lens]); // eslint-disable-line react-hooks/exhaustive-deps
  const job = jobOf(org);
  const photos = shown.length === 1 && shown[0] === 'photos';
  const prop = useShared<Proposal>(photos && job && ['ready', 'stale', 'clarifying', 'proposing', 'refining', 'approved', 'applying', 'done', 'done_with_skips'].includes(org.state) ? `/api/photos/jobs/${job}/proposal` : null);
  const Frame = (frameFor(view, shown) ?? FALLBACK[view]) as (p: StageFrameProps) => ReactNode;
  const lensSwitch = both && ['understand', 'propose', 'refine'].includes(view) ? (
    <Segmented
      label="Which part of this organization"
      value={lens}
      onChange={setLens}
      className="ws-lens"
      options={[
        { value: 'files', label: 'Files', icon: 'folders' },
        { value: 'photos', label: 'Photos', icon: 'photo' },
      ]}
    />
  ) : null;
  const dir = useRef<{ last: StageKey; d: number }>({ last: view, d: 1 });
  if (dir.current.last !== view) dir.current = { last: view, d: STAGES.indexOf(view) >= STAGES.indexOf(dir.current.last) ? 1 : -1 };
  const d = dir.current.d;

  // Follow the organization forward (Understand → Clarify, Propose → Apply → Done) when the page shows the stage it
  // just left; a stage reopened on purpose stays put. Clarify stays too once its last question is answered: the page
  // says so, with Undo the last answer and Show me the proposal, so the last answer can still be taken back.
  const lastStage = useRef(org.stage);
  useEffect(() => {
    if (lastStage.current === org.stage) return;
    const same = (a?: string, b?: string) => a === b || (['propose', 'refine'].includes(a ?? '') && ['propose', 'refine'].includes(b ?? ''));
    if (wanted && wanted !== 'clarify' && same(wanted, lastStage.current)) go({ view: 'org', id: org.id, stage: org.stage }, { replace: true });
    lastStage.current = org.stage;
  }, [org.stage, org.id, wanted]);

  // ⌘↵ / Ctrl+↵: the bar's main action (continue to the next stage).
  const mainRef = useRef<(() => void) | undefined>(undefined);
  mainRef.current = bar?.main ?? defaultMain(org);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        mainRef.current?.();
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

  // The tidy inside Files (Tidy.tsx), on a desktop: Understand and Clarify talk in the tray over the real folder;
  // from Propose on the stage is the before-and-after split and the tray folds into the floating bar.
  const tidy = !narrow;
  const early = view === 'understand' || view === 'clarify';
  const [tray, setTray] = useState<TraySize>(early ? 'shrunk' : 'bar');
  const [lit, setLit] = useState<string[]>([]);
  const lastEarly = useRef(early);
  useEffect(() => {
    if (lastEarly.current && !early) setTray('bar'); // the hand-off: the tray folds into the bar
    else if (!lastEarly.current && early) setTray('shrunk');
    lastEarly.current = early;
  }, [early]);
  const tidyCtx = useMemo<Tidy>(() => ({ inTray: true, size: tray, setSize: setTray, setLit }), [tray]);
  const [tab, setTab] = useState<'questions' | 'notes'>('questions');

  const steps: StepDef<StageKey>[] = STAGES.map((k) => ({ key: k, label: LABEL[k], count: k === 'clarify' && org.state === 'clarifying' ? org.questions_open : undefined }));
  const scope = scopeLine(org, prop.data);
  const frameEl = <Frame key={shown.join()} org={org} stage={view} reopened={view !== org.stage} />;
  const status = org.status.since ? `Not responding since ${new Date(org.status.since).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : org.status.text;
  const trayBody = early ? (
    <TidyCtx.Provider value={tidyCtx}>{frameEl}</TidyCtx.Provider>
  ) : (
    <div className="tidy-tabs">
      <Segmented
        label="What the tray shows"
        value={tab}
        onChange={setTab}
        options={[
          { value: 'questions', label: `Questions${org.answers.length ? ` (${org.answers.length})` : ''}`, icon: 'question' },
          { value: 'notes', label: `Notes for Claude${org.comments.filter((c) => c.state === 'pending').length ? ` (${org.comments.filter((c) => c.state === 'pending').length})` : ''}`, icon: 'comment' },
        ]}
      />
      <div className="tidy-tab">
        {tab === 'notes' ? (
          <NotesRail org={org} focusKey={tray === 'bar' ? 0 : 1} />
        ) : (
          <TidyCtx.Provider value={tidyCtx}>
            {(() => {
              const Q = (frameFor('clarify', shown) ?? FALLBACK.clarify) as (p: StageFrameProps) => ReactNode;
              return <Q org={org} stage="clarify" reopened />;
            })()}
          </TidyCtx.Provider>
        )}
      </div>
    </div>
  );
  return (
    <SlotCtx.Provider value={slots}>
      <header className="v2-ohead ws-head">
        <div className="r1">
          {narrow ? (
            <IconButton icon="chevronLeft" label={`Open ${baseOf(org.scope.folders[0])}`} onClick={() => browse(org.scope.folders[0])} />
          ) : (
            <Button variant="subtle" size="sm" icon="chevronLeft" className="ws-back" onClick={() => browse(org.scope.folders[0])} title="Open the folder">
              <span className="ui-ell" style={{ maxWidth: 160 }}>{baseOf(org.scope.folders[0])}</span>
            </Button>
          )}
          {!narrow && (
            <span className="ui-fic ws-fic" style={{ ['--kc' as string]: org.lenses[0] === 'photos' ? 'var(--k-image)' : 'var(--k-folder)' }} aria-hidden="true">
              <Icon name={lensIcon(org)} />
            </span>
          )}
          <div className="ws-title">
            <h2 className="ui-ell">{narrow ? org.title : `Organize ${org.title}`}</h2>
            {!narrow && <span className="scope">{scope}</span>}
          </div>
          {!narrow && lensSwitch}
          {!narrow && <Saved />}
          <AskClaude compact={narrow} />
          <IconButton icon="more" label="More: Look again, Pause, Archive" size="sm" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); openMenu({ x: r.right - 220, y: r.bottom + 4 }, orgMenu(org)); }} />
        </div>
        <div className="r2">
          {narrow ? (
            <>
              <PhoneSteps org={org} view={view} />
              {lensSwitch && <div className="ws-plens">{lensSwitch}</div>}
            </>
          ) : (
            <Stepper steps={steps} current={view} doneUpTo={done ? STAGES.length - 1 : cur - 1} onSelect={(k) => go({ view: 'org', id: org.id, stage: k }, { replace: true })} label="Organize stages" />
          )}
          <span style={{ flex: 1 }} />
          <div className="ws-headslot" ref={setHead} />
        </div>
      </header>
      <div className={'ws-stage' + (tidy ? ' tidy ' + (early ? 'early' : 'late') + ' tray-' + tray : '')} id="v2-main-content" tabIndex={-1}>
        {tidy && early ? (
          <>
            <TidyFolder org={org} />
            <LitRows paths={tray === 'bar' ? [] : lit} />
          </>
        ) : (
        <AnimatePresence mode="popLayout" initial={false} custom={d}>
          <m.div
            key={view}
            className="ws-stage-in"
            custom={d}
            initial={reduced ? { opacity: 0 } : { opacity: 0, x: 32 * d }}
            animate={{ opacity: 1, x: 0 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, x: -32 * d }}
            transition={reduced ? fade : gentle}
          >
            {frameEl}
          </m.div>
        </AnimatePresence>
        )}
        {tidy && tray !== 'bar' && (
          <Tray org={org} size={tray} setSize={setTray} title={early ? (view === 'clarify' ? `A few questions about ${org.title}` : `Reading ${org.title}`) : `Organizing ${org.title}`} status={status}>
            {trayBody}
          </Tray>
        )}
        {tidy && tray === 'bar' && (
          <FloatingBar org={org} onOpen={() => setTray('shrunk')} openLabel={early ? 'Open the tray: the questions and what I read' : 'Open the tray: questions and notes for Claude'}>
            <Totals
              org={org}
              view={view}
              prop={prop.data}
              floating
              onTray={(t) => {
                if (t) setTab(t);
                setTray('shrunk');
              }}
            />
          </FloatingBar>
        )}
      </div>
      {!tidy && (['propose', 'refine'].includes(view) || bar?.facts || bar?.actions) && <Totals org={org} view={view} prop={prop.data} />}
    </SlotCtx.Provider>
  );
}

const baseOf = (p: string) => p.replace(/\/+$/, '').split('/').pop() || p;

function scopeLine(org: Organization, p: Proposal | null) {
  const done = DONE.includes(org.state);
  const parts: string[] = [];
  if (p) parts.push(plural(p.photos, 'photo'));
  else {
    const t = org.sections.reduce((a, s) => a + (s.progress?.total ?? 0), 0);
    if (t) parts.push(plural(t, org.lenses[0] === 'photos' ? 'photo' : 'file'));
  }
  const rev = org.revisions.at(-1);
  if (rev && ['propose', 'refine'].includes(org.stage)) parts.push(rev.by === 'claude' ? `revision ${rev.n}` : `proposal ${rev.n}`);
  parts.push(
    done
      ? 'changed with your approval'
      : org.state === 'approved' || org.state === 'applying'
        ? 'approved'
        : org.state === 'paused' && org.stage === 'apply'
          ? 'stopped part way · undo anytime'
          : 'read-only until you approve',
  );
  return parts.join(' · ');
}

function Saved() {
  const saving = useSaving();
  return (
    <span className="v2-saved" aria-live="polite">
      {saving ? <span className="ui-spin" style={{ width: 11, height: 11, borderWidth: 1.5 }} aria-hidden="true" /> : <Icon name="check" size={13} />}
      {saving ? 'Saving…' : 'Saved'}
    </span>
  );
}

function orgMenu(o: Organization) {
  const canLook = ['stale', 'ready', 'clarifying', 'failed', 'undone', 'done', 'done_with_skips', 'paused'].includes(o.state);
  const canArchive = !['approved', 'applying', 'undoing'].includes(o.state);
  const photos = o.sections.some((s) => s.source?.kind === 'photos_job');
  return [
    [
      canLook && { label: 'Look again', hint: 'keeps your answers and edits', icon: 'refresh', run: () => void orgAction(o.id, 'look-again') },
      photos && o.state === 'understanding' && { label: 'Pause', icon: 'pause', run: () => void orgAction(o.id, 'pause') },
      o.state === 'paused' && { label: 'Resume', icon: 'play', run: () => void orgAction(o.id, 'resume') },
      { label: 'Open the folder', icon: 'folderOpen', run: () => browse(o.scope.folders[0]) },
    ],
    [canArchive && { label: 'Archive', hint: 'History keeps it', icon: 'archive', run: () => void orgAction(o.id, 'archive').then((r) => r && (go({ view: 'home' }), toast(`Archived “${o.title}”`, { tone: 'info' }))) }],
  ];
}

/** The phone stepper: "Step 2 of 6 · Clarify" and six segments. The line is a button: its menu reopens any finished
 * stage (nothing is lost), the twin of tapping a stage on the desktop stepper. */
function PhoneSteps({ org, view }: { org: Organization; view: StageKey }) {
  const i = STAGES.indexOf(view);
  const cur = STAGES.indexOf(org.stage);
  const reach = DONE.includes(org.state) ? STAGES.length - 1 : cur;
  return (
    <nav className="ws-psteps" aria-label="Organize stages">
      <button
        type="button"
        className="ws-psteps-t"
        aria-haspopup="menu"
        aria-label={`Step ${i + 1} of 6: ${LABEL[view]}. Go to another stage`}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          openMenu(
            { x: r.left, y: r.bottom + 4 },
            [STAGES.map((k, n) => ({ label: `${n + 1}. ${LABEL[k]}`, checked: k === view, disabled: n > reach, hint: n < cur || DONE.includes(org.state) ? 'done' : n === cur ? 'now' : undefined, run: () => go({ view: 'org', id: org.id, stage: k }, { replace: true }) }))],
            'Stages',
          );
        }}
      >
        Step {i + 1} of 6 · {LABEL[view]}
        <Icon name="chevronDown" size={14} />
      </button>
      <span className="ws-psegs" aria-hidden="true">
        {STAGES.map((k, n) => (
          <i key={k} className={n < cur || DONE.includes(org.state) ? 'done' : n === i ? 'on' : ''} />
        ))}
      </span>
    </nav>
  );
}

function defaultMain(org: Organization): (() => void) | undefined {
  if (org.state === 'clarifying') return () => void orgAction(org.id, 'continue');
  if (org.state === 'ready' || org.state === 'stale') return () => void orgAction(org.id, 'approve');
  return undefined;
}

// ------------------------------------------------------------------ the totals bar

function Totals({ org, view, prop, floating, onTray }: { org: Organization; view: StageKey; prop: Proposal | null; floating?: boolean; onTray?: (tab?: 'questions' | 'notes') => void }) {
  const { bar } = useContext(SlotCtx);
  const narrow = useV2((s) => s.narrow);
  const [notes, setNotes] = useState(false);
  const facts: ReactNode[] = [];
  const t = prop?.totals;
  const live = ['ready', 'stale', 'clarifying', 'proposing', 'refining'].includes(org.state);
  if (bar?.facts) facts.push(<span key="own" className="ws-facts-own">{bar.facts}</span>);
  else if (t && live) {
    facts.push(
      <span key="m">
        {!narrow && <Icon name="arrowRight" size={14} />} <b><CountUp value={t.moves} /></b> moves
      </span>,
    );
    if (!narrow)
      facts.push(
        <span key="f" className="f-folders">
          <Icon name="folderPlus" size={14} /> <b><CountUp value={t.new_folders} /></b> new folders
        </span>,
      );
    if (t.recycle)
      facts.push(
        <span key="r">
          {!narrow && <Icon name="recycle" size={14} />} <b><CountUp value={t.recycle} /></b> {narrow || floating ? 'to the bin' : 'to the Recycle Bin'} · {fmtBytes(t.recycle_bytes)}
        </span>,
      );
  } else {
    const counts = org.plans.reduce<Record<string, number>>((a, p) => {
      for (const [k, v] of Object.entries(p.counts ?? {})) a[k] = (a[k] ?? 0) + (typeof v === 'number' ? v : 0);
      return a;
    }, {});
    if (counts.moved) facts.push(<span key="mv"><b><CountUp value={counts.moved} /></b> moved</span>);
    if (counts.recycled) facts.push(<span key="rc"><b><CountUp value={counts.recycled} /></b> to the Recycle Bin</span>);
    if (!counts.moved && (org.state === 'ready' || org.state === 'stale') && !prop) {
      const pending = org.sections.reduce((a, s) => a + (s.pending || 0), 0);
      facts.push(<span key="p"><b className="ui-num">{pending.toLocaleString()}</b> {org.lenses[0] === 'photos' ? 'photos to file' : 'suggestions'}</span>);
    }
  }
  if (!bar?.facts)
    facts.push(
      <span key="safe" className="ws-safe">
        <Icon name="undo" size={14} /> {narrow ? 'undoable' : 'Nothing deleted · undo anytime'}
      </span>,
    );
  let actions: ReactNode = bar?.actions ?? null;
  if (!actions) {
    if (org.state === 'ready' || org.state === 'stale' || org.state === 'refining')
      actions = (
        <>
          {org.state === 'stale' && (
            <Button icon="refresh" onClick={() => void orgAction(org.id, 'look-again')}>
              Look again
            </Button>
          )}
          {['propose', 'refine'].includes(view) && (
            <Button variant="claude" icon="comment" className="ws-suggest" onClick={() => (onTray ? onTray('notes') : setNotes(true))}>
              {org.state === 'refining' ? 'Claude is revising…' : 'Suggest changes'}
              {org.comments.some((c) => c.state === 'pending') ? ` (${org.comments.filter((c) => c.state === 'pending').length})` : ''}
            </Button>
          )}
          <Button variant="primary" icon="check" size={narrow ? 'md' : undefined} className="ws-approve" disabled={org.state === 'refining'} onClick={() => void orgAction(org.id, 'approve')} title={org.lenses.length > 1 ? 'Approves the files part and the photos part together' : undefined}>
            {narrow ? 'Approve' : org.revisions.at(-1)?.by === 'claude' ? `Approve revision ${org.revisions.at(-1)!.n} and apply` : org.lenses.length > 1 ? 'Approve both parts and apply' : 'Approve and apply'}
          </Button>
        </>
      );
    else if (org.state === 'clarifying' && view === 'clarify' && onTray)
      actions = (
        <Button variant="claude" icon="question" onClick={() => onTray('questions')}>
          Answer {plural(org.questions_open, 'question')}
        </Button>
      );
    else if (org.state === 'clarifying' && view !== 'clarify')
      actions = (
        <Button variant="claude" icon="question" onClick={() => go({ view: 'org', id: org.id, stage: 'clarify' }, { replace: true })}>
          {plural(org.questions_open, 'question')} waiting
        </Button>
      );
    else if (org.state === 'failed' || org.state === 'undone' || org.status.since)
      actions = (
        <Button icon="refresh" onClick={() => void orgAction(org.id, 'look-again')}>
          {org.status.since ? 'Retry' : 'Look again'}
        </Button>
      );
  }
  const status = org.status.since ? `Not responding since ${new Date(org.status.since).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : org.status.text;
  if (floating) {
    // The bar is one line: the status with the safety note under it, then the totals and the actions.
    // A frame's own facts may carry the safety note too (FilesPropose); the bar shows it once, under the status.
    const rest = facts.filter((f) => (f as { key?: string } | null)?.key !== 'safe');
    return (
      <div className="tidy-bar-row ws-bar" aria-label="Totals">
        <span className={'tidy-state t-' + org.status.tone}>
          <i aria-hidden="true" />
          <span className="tidy-state-t">
            <b className="ui-ell">{status}</b>
            <small className="ws-safe">Nothing deleted · undo anytime</small>
          </span>
        </span>
        {rest.length > 0 && <div className="facts">{rest}</div>}
        <span className="sp" />
        {actions}
      </div>
    );
  }
  return (
    <footer className="v2-obar ws-bar" aria-label="Totals">
      <div className="facts">{facts}</div>
      <span className="sp" />
      {!narrow && !actions && <span className="ui-muted ws-status">{status}</span>}
      {actions}
      <Sheet open={notes} onClose={() => setNotes(false)} title="Notes for Claude" width={420}>
        <NotesRail org={org} focusKey={notes ? 1 : 0} />
      </Sheet>
    </footer>
  );
}
