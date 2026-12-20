// Clarify (WP-Q1, PRODUCT.md §4.3 and §7, mockups 06 and 18): the questions saved while reading, asked together on
// one page, best first and at most seven; the rest are assumptions with Change. Each card has its evidence (photos,
// or the files it is about), the options with their keys, Claude's recommendation, Type a different name, Not sure
// and Skip. On the right, "The proposal so far" updates as each answer lands, with a line saying what the last answer
// changed. Keys: 1-9 pick, S skip, Z undo the last answer. "Show me the proposal" uses the defaults for the rest.
// On a phone the cards are a swipe deck (Deck.tsx).
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { Icon } from '../../icons';
import { Button, ByClaude, Kbd, Pill } from '../../ui';
import { bouncy, fade, gentle, useReduced } from '../../motion';
import type { StageFrameProps } from '../../shell/registry';
import { go, orgAction, useV2, type Organization } from '../../shell/v2store';
import { act, fmtBytes, invalidate, jobOf, plural, postJ, setOrg, thumb, useResource, useShared, type Assumption, type ClarifySet, type Proposal, type Question, type TreeN } from './api';
import { propUrl, runOf, TAG_WORD, type FProposal } from './files';
import { HeadSlot, useBar } from './slots';
import { Deck } from './Deck';
import { MiniTree } from './MiniTree';
import { EvidenceList, hasTextEvidence } from './Evidence';
import { useTidy } from './Tidy';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export const optLabel = (q: Question, v: unknown) => q.options.find((o) => same(o.value, v))?.label ?? (typeof v === 'string' ? v : JSON.stringify(v));

export function ClarifyFrame({ org }: StageFrameProps) {
  const narrow = useV2((s) => s.narrow);
  const tidy = useTidy();
  const qs = useResource<ClarifySet>(`/api/v1/organizations/${org.id}/questions`, [org.questions_open, org.answers.length]);
  const job = jobOf(org);
  const prop = useShared<Proposal>(job ? `/api/photos/jobs/${job}/proposal` : null);
  const [flash, setFlash] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<number | null>(null);
  const before = useRef<Proposal | null>(null);
  const reduced = useReduced();
  const data = qs.data;
  const open = data?.questions ?? [];
  const answered = data?.answered ?? [];
  const active = open.find((q) => q.id === activeId) ?? open[0] ?? null;
  const total = open.length + answered.length;

  // What the last answer changed, from the proposal before and after it.
  useEffect(() => {
    if (!prop.data || !before.current) return;
    const msg = describeChange(before.current, prop.data);
    before.current = null;
    if (msg) setFlash(msg);
  }, [prop.data]);

  async function answer(q: Question, value: unknown, state: 'answered' | 'skipped' | 'unsure' = 'answered') {
    before.current = prop.data;
    const r = await act(() => postJ<{ organization: Organization }>(`/api/v1/organizations/${org.id}/answer`, { question: q.id, value, state }), 'Couldn’t save the answer');
    if (r) {
      setOrg(r.organization);
      setActiveId(null);
      void qs.reload();
    }
  }
  async function undo(q: Question) {
    const r = await act(() => postJ<{ organization: Organization }>(`/api/v1/organizations/${org.id}/answer`, { question: q.id, state: 'undo' }), 'Couldn’t take the answer back');
    if (r) {
      setOrg(r.organization);
      setActiveId(q.id);
      void qs.reload();
    }
  }
  // Show me the proposal: the questions left use their defaults; once they're all answered it's simply the next stage.
  const canShow = org.state === 'clarifying' || ['propose', 'refine'].includes(org.stage) || org.state === 'proposing';
  const showProposal = () =>
    org.state === 'clarifying'
      ? void orgAction(org.id, 'continue').then((r) => {
          if (r) go({ view: 'org', id: org.id, stage: 'propose' }, { replace: true });
        })
      : go({ view: 'org', id: org.id, stage: 'propose' }, { replace: true });

  // Keys: 1-9 pick an option of the active card, S skips it, Z takes the last answer back.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea, [contenteditable="true"]') || e.metaKey || e.ctrlKey || e.altKey) return;
      if (!active) {
        if (e.key.toLowerCase() === 'z' && answered.length) void undo(answered[answered.length - 1]);
        return;
      }
      const opts = active.options.filter((o) => !o.disabled);
      if (/^[1-9]$/.test(e.key) && opts[Number(e.key) - 1]) {
        e.preventDefault();
        void answer(active, opts[Number(e.key) - 1].value);
      } else if (e.key.toLowerCase() === 's') {
        e.preventDefault();
        void answer(active, null, 'skipped');
      } else if (e.key.toLowerCase() === 'z' && answered.length) {
        e.preventDefault();
        void undo(answered[answered.length - 1]);
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  });

  useBar({ main: showProposal }, [org.id]);

  // In the tidy's tray: the files the active question decides light up in the folder above.
  const litKey = tidy.inTray && active ? active.about.map((a) => a.path).join('\n') : '';
  useEffect(() => {
    if (!tidy.inTray) return;
    tidy.setLit(litKey ? litKey.split('\n') : []);
    return () => tidy.setLit([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [litKey, tidy.inTray]);

  if (narrow)
    return (
      <Deck
        org={org}
        questions={open}
        answered={answered}
        onAnswer={answer}
        onUndo={undo}
        proposal={prop.data}
        onShow={showProposal}
      />
    );

  if (tidy.inTray)
    return (
      <TrayQuestions
        org={org}
        data={data}
        active={active}
        answered={answered}
        total={total}
        flash={flash}
        prop={prop.data}
        onAnswer={answer}
        onUndo={undo}
        onShow={showProposal}
        canShow={canShow}
      />
    );

  return (
    <div className="ws-split">
      <HeadSlot>
        <span className="ui-muted ws-headnote">
          {answered.length} of {total} answered · skip any and I’ll use the default
        </span>
      </HeadSlot>
      <div className="ws-main" role="region" aria-label="Questions" tabIndex={0}>
        <div className="ws-qs">
          <div className="ws-intro">
            <h2>{open.length || answered.length ? 'A few questions before I propose' : 'No questions'}</h2>
            <p>
              Each answer changes the proposal on the right straight away. Keys: <Kbd>1</Kbd>–<Kbd>{Math.max(2, Math.min(9, active?.options.length ?? 3))}</Kbd> to pick, <Kbd>S</Kbd> to skip, <Kbd>Z</Kbd> to undo.
            </p>
          </div>
          {!data && <div className="ui-skel" style={{ height: 200, borderRadius: 14 }} />}
          {answered.map((q) => (
            <AnsweredCard key={q.id} q={q} onChange={() => void undo(q)} />
          ))}
          <AnimatePresence initial={false}>
            {open.map((q, i) => (
              <m.div key={q.id} layout={!reduced} initial={reduced ? { opacity: 0 } : { opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.97 }} transition={reduced ? fade : gentle}>
                <QuestionCard q={q} n={answered.length + i + 1} active={q === active} onFocus={() => setActiveId(q.id)} onAnswer={answer} />
              </m.div>
            ))}
          </AnimatePresence>
          {data && data.assumed.length > 0 && (
            <p className="ui-muted" style={{ fontSize: 12.5 }}>
              {plural(data.assumed.length, 'smaller question')} use{data.assumed.length === 1 ? 's' : ''} {data.assumed.length === 1 ? 'its' : 'their'} default: see What I’m assuming.
            </p>
          )}
        </div>
      </div>
      <aside className="ws-rail" aria-label="The proposal so far">
        <div className="ws-rail-h big">
          <h3>The proposal so far</h3>
          <span style={{ flex: 1 }} />
          <Pill tone="run" icon={null}>
            live
          </Pill>
        </div>
        {prop.data ? <MiniTree tree={prop.data.tree} events={prop.data.events} /> : <SoFarFiles org={org} />}
        <AnimatePresence>
          {flash && (
            <m.div key={flash} className="ws-flash" role="status" initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0 }} transition={reduced ? fade : bouncy}>
              <span className="ws-up" aria-hidden="true"><Icon name="arrowRight" size={14} /></span>
              {flash}
            </m.div>
          )}
        </AnimatePresence>
        <Assuming job={job} assumptions={prop.data?.assumptions ?? []} assumed={data?.assumed ?? []} onAnswer={answer} />
        <div className="ws-rail-foot">
          <Button variant="primary" block iconRight="arrowRight" onClick={showProposal} disabled={!canShow}>
            Show me the proposal
          </Button>
          <span className="ui-muted">Unanswered questions use the defaults shown</span>
        </div>
      </aside>
    </div>
  );
}

/** Clarify in the tidy's tray: one question at a time ("Question 2 of 4"), its evidence and choices, Back and Skip,
 * a line under it with the plan as it grows, and after the last answer the end card with "Review it side by side".
 * Answered questions stay below the end card, each with Change. */
function TrayQuestions({ org, data, active, answered, total, flash, prop, onAnswer, onUndo, onShow, canShow }: {
  org: Organization;
  data: ClarifySet | null;
  active: Question | null;
  answered: Question[];
  total: number;
  flash: string | null;
  prop: Proposal | null;
  onAnswer: (q: Question, v: unknown, s?: 'answered' | 'skipped' | 'unsure') => Promise<void>;
  onUndo: (q: Question) => Promise<void>;
  onShow: () => void;
  canShow: boolean;
}) {
  const reduced = useReduced();
  const review = ['clarify', 'understand'].includes(org.stage) || org.state === 'clarifying' || org.state === 'proposing';
  if (!data) return <div className="ui-skel" style={{ height: 160, borderRadius: 14 }} />;
  const last = answered[answered.length - 1];
  const defaults = (data.questions?.length ?? 0) - (active ? 1 : 0);
  return (
    <div className="tidy-qs">
      {active ? (
        <>
          <div className="tidy-qs-top">
            <span className="tidy-count">
              Question {answered.length + 1} of {Math.max(total, answered.length + 1)}
            </span>
            <span style={{ flex: 1 }} />
            {last && (
              <button type="button" className="ws-link" onClick={() => void onUndo(last)}>
                <Icon name="undo" size={13} /> Back
              </button>
            )}
            <button type="button" className="ws-link" onClick={onShow} disabled={!canShow}>
              That’s all, show me the plan
            </button>
          </div>
          <AnimatePresence mode="popLayout" initial={false}>
            <m.div key={active.id} initial={reduced ? { opacity: 0 } : { opacity: 0, x: 24 }} animate={{ opacity: 1, x: 0 }} exit={reduced ? { opacity: 0 } : { opacity: 0, x: -24 }} transition={reduced ? fade : gentle}>
              <QuestionCard q={active} n={answered.length + 1} active onFocus={() => {}} onAnswer={onAnswer} />
            </m.div>
          </AnimatePresence>
        </>
      ) : (
        <div className="tidy-end" role="status">
          <span className="tidy-end-ic" aria-hidden="true">
            <Icon name="check" size={18} strokeWidth={2.4} />
          </span>
          <div style={{ minWidth: 0, flex: 1 }}>
            <h3>{total ? `All ${plural(total, 'question')} answered. Here’s your plan` : 'No questions. Here’s your plan'}</h3>
            <p>
              <SoFarLine org={org} prop={prop} /> Nothing changes until you approve.
              {defaults > 0 ? ` ${plural(defaults, 'question')} use the recommended answer.` : ''}
            </p>
          </div>
          {review && (
            <Button variant="primary" iconRight="arrowRight" onClick={onShow} disabled={!canShow}>
              Review it side by side
            </Button>
          )}
        </div>
      )}
      <div className="tidy-sofar" aria-live="polite">
        {flash ? (
          <span className="tidy-flash">
            <Icon name="arrowRight" size={13} /> {flash}
          </span>
        ) : (
          active && <span><b>The plan so far:</b> <SoFarLine org={org} prop={prop} /></span>
        )}
      </div>
      {answered.length > 0 && (
        <div className="tidy-answered" aria-label="Answered">
          {answered.map((q) => (
            <AnsweredCard key={q.id} q={q} onChange={() => void onUndo(q)} />
          ))}
        </div>
      )}
    </div>
  );
}

/** "1,840 moves · 46 new folders · 148 to the Recycle Bin", from the live proposal (photos) or the files proposal. */
function SoFarLine({ org, prop }: { org: Organization; prop: Proposal | null }) {
  const run = runOf(org);
  const { data } = useShared<{ proposal: FProposal }>(prop ? null : propUrl(run));
  const t = prop?.totals;
  if (t) return <span className="ui-num">{[plural(t.moves, 'move'), plural(t.new_folders, 'new folder'), t.recycle ? `${t.recycle.toLocaleString()} to the Recycle Bin` : null].filter(Boolean).join(' · ')}.</span>;
  const f = data?.proposal?.totals;
  if (f) return <span className="ui-num">{[plural(f.changes, 'change'), f.recycle ? `${f.recycle.toLocaleString()} to the Recycle Bin` : null].filter(Boolean).join(' · ')}.</span>;
  return <span>It takes shape as you answer.</span>;
}

/** Files: the top of the one proposal (WP-F2), live as answers land. */
function SoFarFiles({ org }: { org: Organization }) {
  const run = runOf(org);
  const { data } = useShared<{ proposal: FProposal }>(propUrl(run));
  const p = data?.proposal;
  const n = org.sections.reduce((a, s) => a + (s.pending || 0), 0);
  if (!p) return <p className="ui-muted" style={{ fontSize: 12.5, margin: '0 16px' }}>{n ? `${plural(n, 'suggestion')} so far. Each answer reshapes them.` : 'The proposal takes shape as you answer.'}</p>;
  const top = (p.tree.children ?? []).filter((c) => c.kind !== 'more');
  return (
    <div className="ws-mt">
      {top.slice(0, 12).map((c) => (
        <div key={c.id} className="ws-mt-r">
          <Icon name={c.kind === 'recycle' ? 'recycle' : c.kind === 'file' ? 'doc' : c.kind === 'unit' ? 'box' : 'folder'} size={14} />
          <span className="ui-ell" style={{ flex: 1 }}>{c.name}</span>
          {c.tag && c.tag !== 'kept' && <span className={'ui-change ' + c.tag}>{TAG_WORD[c.tag]}</span>}
          <span className="ui-num ui-muted">{c.kind === 'recycle' ? `${c.count} · ${fmtBytes(c.bytes ?? 0)}` : c.count ? c.count.toLocaleString() : ''}</span>
        </div>
      ))}
      {top.length > 12 && <div className="ws-mt-r ui-muted">… {top.length - 12} more</div>}
      <p className="ui-muted" style={{ fontSize: 12, margin: '6px 4px 0' }}>{plural(p.totals.changes, 'change')} so far · each answer reshapes them.</p>
    </div>
  );
}

const unitOf = (q: Question) => (q.organizer === 'files' ? 'file' : 'photo');
/** `name` in a question as code (the generators quote names with backticks). */
export function codeText(s: string) {
  const parts = s.split('`');
  return parts.map((x, i) => (i % 2 ? <code key={i}>{x}</code> : x));
}

/** "Your last answer moved 212 photos into “Lake Tahoe · Jul 2024”", from the trees before and after. */
export function describeChange(a: Proposal, b: Proposal): string | null {
  const flat = (t: TreeN, out = new Map<string, TreeN>()) => {
    out.set(t.id, t);
    (t.children ?? []).forEach((c) => flat(c, out));
    return out;
  };
  const A = flat(a.tree);
  const B = flat(b.tree);
  let best: [TreeN, number] | null = null;
  for (const [id, n] of B) {
    if (['root', 'year', 'events'].includes(n.kind)) continue;
    const d = n.count - (A.get(id)?.count ?? 0);
    if (d > 0 && (!best || d > best[1] || (d === best[1] && n.kind === 'event'))) best = [n, d];
  }
  if (best) return `Your last answer moved ${plural(best[1], 'photo')} into “${best[0].name}”`;
  if (b.totals.recycle !== a.totals.recycle) return `Your last answer changed what goes to the Recycle Bin: ${b.totals.recycle.toLocaleString()} now`;
  return null;
}

function AnsweredCard({ q, onChange }: { q: Question; onChange: () => void }) {
  const a = q.answer;
  const label = a?.state === 'skipped' ? `Default: ${optLabel(q, q.proposed)}` : a?.state === 'unsure' ? 'Not sure: the default stays' : optLabel(q, a?.value);
  return (
    <div className="ws-q answered">
      <div className="ws-q-h">
        <span className="n ok" aria-hidden="true">
          <Icon name="check" size={13} strokeWidth={2.4} />
        </span>
        <h3>{codeText(q.prompt)}</h3>
        <span className="imp">{plural(q.n, unitOf(q))}</span>
      </div>
      <div className="ws-q-ans">
        <Thumbs q={q} n={4} w={42} h={32} />
        <span className="ui-chip accent">
          <Icon name={q.type === 'name' ? 'edit' : 'check'} size={12} />
          {label}
        </span>
        <span className="ui-muted ws-q-meta">{metaLine(q)}</span>
        <span style={{ flex: 1 }} />
        <Button size="xs" variant="ghost" onClick={onChange}>
          Change
        </Button>
      </div>
    </div>
  );
}

const metaLine = (q: Question) => [q.meta.dates as string | undefined, q.meta.where as string | undefined].filter(Boolean).join(' · ');

function Thumbs({ q, n = 6, w = 58, h = 44, from = 0 }: { q: Question; n?: number; w?: number; h?: number; from?: number }) {
  const ps = q.about.filter((a) => a.sha1).slice(from, from + n);
  if (!ps.length) return null;
  return (
    <div className="ws-thumbs" style={{ ['--tw' as string]: `${w}px`, ['--th' as string]: `${h}px` }}>
      {ps.map((a) => (
        <img key={a.sha1} src={thumb(a.sha1!)} alt={a.label ?? a.path.split('/').pop() ?? ''} loading="lazy" />
      ))}
    </div>
  );
}

function Evidence({ q }: { q: Question }) {
  const parts = q.meta.parts as { day?: string; hours?: string; count: number; people?: number }[] | undefined;
  if (q.template === 'P6' && parts?.length === 2) {
    const half = Math.ceil(q.about.length / 2);
    return (
      <div className="ws-ev">
        {parts.map((p, i) => (
          <div key={i} className="ws-evrow">
            <div className="meta">
              <b>{p.day}</b>
              {p.hours} · {plural(p.count, 'photo')}
              {p.people ? ` · people in ${Math.round(p.people * 100)} %` : ''}
            </div>
            <Thumbs q={q} n={6} from={i ? half : 0} />
          </div>
        ))}
      </div>
    );
  }
  const photos = q.about.filter((a) => a.sha1);
  // Claude's evidence (WP-C10): redacted snippets of documents, folders and projects by name, with the photos.
  if (hasTextEvidence(q))
    return (
      <>
        {photos.length > 0 && <Thumbs q={q} n={6} />}
        <EvidenceList q={q} />
      </>
    );
  if (photos.length) return <Thumbs q={q} n={q.template === 'P7' ? 5 : 8} w={q.template === 'P7' ? 34 : 58} h={q.template === 'P7' ? 52 : 44} />;
  if (q.meta?.evidence) return <EvidenceList q={q} />;
  if (q.about.length)
    return (
      <ul className="ws-snips">
        {q.about.slice(0, 6).map((a) => (
          <li key={a.path} className="ui-mono">
            <Icon name="file" size={13} />
            <span className="ui-ell">{a.label ?? a.path.split('/').slice(-2).join('/')}</span>
          </li>
        ))}
      </ul>
    );
  return null;
}

function QuestionCard({ q, n, active, onFocus, onAnswer }: { q: Question; n: number; active: boolean; onFocus: () => void; onAnswer: (q: Question, v: unknown, s?: 'answered' | 'skipped' | 'unsure') => Promise<void> }) {
  const { inTray } = useTidy();
  const [typing, setTyping] = useState(false);
  const [name, setName] = useState('');
  const opts = q.options.filter((o) => !o.disabled);
  if (!active)
    return (
      <button type="button" className="ws-q upcoming" onClick={onFocus}>
        <div className="ws-q-h">
          <span className="n">{n}</span>
          <h3>{codeText(q.prompt)}</h3>
          <span className="imp">{plural(q.n, unitOf(q))}</span>
        </div>
      </button>
    );
  return (
    <section className="ws-q active" aria-label={q.prompt}>
      <div className="ws-q-h">
        <span className="n">{n}</span>
        <h3>{codeText(q.prompt)}</h3>
        <span className="imp">
          decides {plural(q.n, unitOf(q))}
          {inTray && q.about.length > 0 && !q.about.some((x) => x.sha1) ? ' · lit in the folder above' : ''}
        </span>
      </div>
      <div className="ws-q-body">
        <Evidence q={q} />
        <div className="ws-opts" style={{ gridTemplateColumns: `repeat(${Math.min(3, q.options.length)}, 1fr)` }}>
          {q.options.map((o) => {
            const k = opts.indexOf(o) + 1;
            const on = same(o.value, q.proposed);
            return (
              <button key={String(o.label)} type="button" className={'ws-opt' + (on ? ' rec' : '')} disabled={!!o.disabled} onClick={() => void onAnswer(q, o.value)}>
                {k > 0 && <Kbd>{k}</Kbd>}
                <span className="t">{o.label}</span>
                {(o.hint || on) && <span className="h">{o.hint ?? 'Recommended'}</span>}
              </button>
            );
          })}
        </div>
        {(typing || q.type === 'text') && (
          <form
            className="ws-typename"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim()) void onAnswer(q, name.trim());
            }}
          >
            <input className="ui-input" autoFocus={typing} value={name} onChange={(e) => setName(e.target.value)} placeholder={q.type === 'text' ? 'Your answer' : 'A name for the folder'} maxLength={q.type === 'text' ? 600 : 80} aria-label={q.type === 'text' ? 'Your answer' : 'A different name'} />
            <Button type="submit" size="sm" variant="primary" disabled={!name.trim()}>
              {q.type === 'text' ? 'Send' : 'Use this name'}
            </Button>
          </form>
        )}
        <div className="ws-q-foot">
          {q.type === 'name' && !typing && (
            <button type="button" className="ws-link" onClick={() => setTyping(true)}>
              <Icon name="edit" size={13} /> Type a different name
            </button>
          )}
          <button type="button" className="ws-link muted" onClick={() => void onAnswer(q, null, 'unsure')}>
            Not sure
          </button>
          <button type="button" className="ws-link muted" onClick={() => void onAnswer(q, null, 'skipped')}>
            Skip
          </button>
          <span style={{ flex: 1 }} />
          {q.why && <ByClaude>{q.why}</ByClaude>}
        </div>
      </div>
    </section>
  );
}

function Assuming({ job, assumptions, assumed, onAnswer }: { job: number | null; assumptions: Assumption[]; assumed: Question[]; onAnswer: (q: Question, v: unknown) => Promise<void> }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!assumptions.length && !assumed.length) return null;
  return (
    <div className="ws-assume">
      <div className="ws-rail-h">What I’m assuming</div>
      {assumed.map((q) => (
        <div key={'q' + q.id} className="ws-a">
          <Icon name="question" size={14} />
          <span>
            {q.prompt} <b>{optLabel(q, q.proposed)}</b>
          </span>
          <button type="button" className="ws-link" onClick={() => setOpen(open === 'q' + q.id ? null : 'q' + q.id)} aria-expanded={open === 'q' + q.id}>
            Change
          </button>
          {open === 'q' + q.id && (
            <div className="ws-a-opts">
              {q.options.filter((o) => !o.disabled).map((o) => (
                <Button key={String(o.label)} size="xs" variant={same(o.value, q.proposed) ? 'primary' : 'secondary'} onClick={() => void onAnswer(q, o.value).then(() => setOpen(null))}>
                  {o.label}
                </Button>
              ))}
            </div>
          )}
        </div>
      ))}
      {assumptions.map((a) => (
        <AssumptionRow key={a.key} a={a} job={job} open={open === a.key} onToggle={() => setOpen(open === a.key ? null : a.key)} />
      ))}
    </div>
  );
}

export function AssumptionRow({ a, job, open, onToggle }: { a: Assumption; job: number | null; open: boolean; onToggle: () => void }) {
  return (
    <div className="ws-a">
      <Icon name={a.icon} size={14} />
      <span>{a.text}</span>
      {a.options.length > 0 && job && (
        <button type="button" className="ws-link" onClick={onToggle} aria-expanded={open}>
          Change
        </button>
      )}
      {open && job && (
        <div className="ws-a-opts">
          {a.options.map(([v, label]) => (
            <Button key={String(v)} size="xs" variant={same(v, a.value) ? 'primary' : 'secondary'} onClick={() => void act(() => postJ(`/api/photos/jobs/${job}/assume`, { key: a.key, value: v }), 'Couldn’t change that').then(() => (invalidate(), onToggle()))}>
              {label}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <div className="ws-rail-h">{title}</div>
      {children}
    </div>
  );
}

