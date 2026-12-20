// The question stack: one card at a time. Swipe right for the proposed answer, left for no, up to
// skip; keys Y / N / S, U for "not sure", 1-9 for an option, Z to undo. Auto-advances.
import { useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import { Icon } from '../icons';
import { useStore } from '../store';
import { shortPath } from '../util';
import { answer, closeQuestions, keepGoing, openQuestions, primeJob, qHooks, sessionCount, SESSION_CAP, skip, undoLast, unsure, useQ, type QContext, type Question } from './qstore';

const TEMPLATE: Record<string, string> = {
  F1: 'Scope',
  F2: 'Grouping',
  F3: 'Wrapper folder',
  F4: 'Naming pattern',
  F5: 'Which copy stays',
  F6: 'Versions',
  F8: 'Archive',
  infer: 'A habit',
  P1: 'Photo label',
  P4: 'Burst',
  P5: 'Which copy stays',
  agent: 'From Claude',
};
const NEGATIVE = ['no', 'leave', 'all', 'different', 'working', 'ask', 'both', 'just'];

export function withCode(text: string): React.ReactNode {
  return text.split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part));
}

/** The value a right swipe (or Y) picks, and the one a left swipe (or N) picks. */
function poles(q: Question): { yes: string | null; no: string | null } {
  const live = q.options.filter((o) => !o.disabled).map((o) => o.value);
  if (q.type === 'text' || q.type === 'multi') return { yes: null, no: null };
  if (q.type === 'name') return { yes: q.proposed && live.includes(q.proposed) ? q.proposed : null, no: live.includes('__none') ? '__none' : null };
  if (q.type === 'yesno') return { yes: live[0] ?? null, no: live[1] ?? null };
  const yes = q.proposed && live.includes(q.proposed) ? q.proposed : null;
  const no = live.find((v) => NEGATIVE.includes(v.toLowerCase()) && v !== yes) ?? null;
  return { yes, no };
}

const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

const primed = new Set<number>();

export function QuestionsButton({ ctx, label = false }: { ctx: QContext; label?: boolean }) {
  if (qHooks.hideBadge) return null;
  const counts = useQ((s) => s.counts);
  useEffect(() => {
    // Photo questions are worked out when asked for: do it once per job so the badge is right.
    if (ctx.job == null || primed.has(ctx.job)) return;
    primed.add(ctx.job);
    void primeJob(ctx.job);
  }, [ctx.job]);
  const n = ctx.organizer ? (counts[ctx.organizer] ?? 0) + counts.agent : counts.open;
  return (
    <button className={'icon-btn q-btn' + (n ? ' has' : '')} title={n ? `${n} question${n === 1 ? '' : 's'} waiting` : 'Questions'} aria-label="Questions" onClick={() => void openQuestions(ctx)}>
      <Icon name="question" />
      {label && <span className="hide-sm">Questions</span>}
      {n > 0 && <span className="badge">{n > 99 ? '99+' : n}</span>}
    </button>
  );
}

export function QuestionStack() {
  const open = useQ((s) => s.open);
  const items = useQ((s) => s.items);
  const idx = useQ((s) => s.idx);
  const loading = useQ((s) => s.loading);
  const error = useQ((s) => s.error);
  const done = useQ((s) => s.done);
  const more = useQ((s) => s.more);
  const isMobile = useStore((s) => s.isMobile);
  const q = items[idx];
  const capped = !more && sessionCount() >= SESSION_CAP && !!q && q.source !== 'agent';
  const total = items.length;
  const cardShown = !!q && !capped;
  useEffect(() => {
    if (!open || cardShown) return;
    const onKey = (e: KeyboardEvent) => {
      e.stopImmediatePropagation();
      if (e.key === 'Escape') closeQuestions();
      else if (e.key.toLowerCase() === 'z' && !(e.target as HTMLElement).closest('input, textarea')) void undoLast();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, cardShown]);
  if (!open) return null;
  return (
    <div className={'sheet-layer q-layer' + (isMobile ? ' phone' : '')} onMouseDown={closeQuestions}>
      <div className="sheet q-sheet" role="dialog" aria-label="Questions" onMouseDown={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <span className="sheet-icon q-icon">
            <Icon name="question" size={15} />
          </span>
          <div className="sheet-title">
            <strong>Questions</strong>
            <span className="sheet-sub">One decision at a time. Your answers shape suggestions; nothing changes on disk until you send a plan.</span>
          </div>
          <button className="icon-btn sm" onClick={closeQuestions} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        {total > 0 && (
          <div className="q-progress" aria-label={`Question ${Math.min(idx + 1, total)} of ${total}`}>
            {items.map((it, i) => (
              <span key={it.id} className={i < idx ? 'done' : i === idx ? 'now' : ''} />
            ))}
          </div>
        )}
        <div className="q-body">
          {loading && (
            <div className="list-empty">
              <span className="spinner" /> Looking for questions worth asking…
            </div>
          )}
          {error && <div className="sheet-warn">{error}</div>}
          {!loading && !error && !q && (
            <div className="q-end">
              <span className="p-empty-icon">
                <Icon name="check" size={22} />
              </span>
              <strong>{done.length ? 'That’s all for now' : 'No questions right now'}</strong>
              <p>{done.length ? `You answered ${done.length}. The suggestions were updated.` : 'Nothing here needs a decision from you.'}</p>
            </div>
          )}
          {q && capped && (
            <div className="q-end">
              <span className="p-empty-icon">
                <Icon name="clock" size={22} />
              </span>
              <strong>That’s enough for one sitting</strong>
              <p>You answered {sessionCount()} questions. The rest will wait.</p>
              <div className="settings-row">
                <button className="btn primary" onClick={closeQuestions}>
                  Done
                </button>
                <button className="btn ghost" onClick={keepGoing}>
                  Keep going
                </button>
              </div>
            </div>
          )}
          {q && !capped && <QCard key={q.id} q={q} />}
        </div>
        <div className="q-foot">
          <button className="btn sm ghost" disabled={!done.length} onClick={() => void undoLast()} title="Undo the last answer (Z)">
            <Icon name="undo" size={13} /> Undo
          </button>
          <span className="q-keys hide-sm">
            <kbd>Y</kbd> yes · <kbd>N</kbd> no · <kbd>S</kbd> skip · <kbd>U</kbd> not sure · <kbd>1</kbd>–<kbd>9</kbd> pick · <kbd>Z</kbd> undo
          </span>
          {total > 0 && (
            <span className="q-count mono">
              {Math.min(idx + 1, total)} / {total}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

function QCard({ q }: { q: Question }) {
  const busy = useQ((s) => s.busy);
  const [similar, setSimilar] = useState(q.similar);
  const [multi, setMulti] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const [fly, setFly] = useState<'left' | 'right' | 'up' | null>(null);
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const { yes, no } = useMemo(() => poles(q), [q]);
  const photos = q.about.filter((a) => a.sha1);

  const go = (dir: 'left' | 'right' | 'up', run: () => void) => {
    if (busy) return;
    if (reduced()) return run();
    setFly(dir);
    setTimeout(run, 170);
  };
  const pick = (v: string) => go(v === no ? 'left' : 'right', () => void answer(q, v, similar));
  const onYes = () => (yes ? pick(yes) : undefined);
  const onNo = () => (no ? pick(no) : go('left', () => void unsure(q)));
  const onSkip = () => go('up', () => void skip(q));
  const onUnsure = () => go('left', () => void unsure(q));

  useEffect(() => {
    if (q.type === 'text') textRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      // The stack is modal: keys never reach the page underneath.
      e.stopImmediatePropagation();
      const t = e.target as HTMLElement;
      if (t.closest('textarea, input[type=text]')) {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim()) (e.preventDefault(), void answer(q, text, similar));
        if (e.key === 'Escape') closeQuestions();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') (e.preventDefault(), void undoLast());
        return;
      }
      const k = e.key.toLowerCase();
      const live = q.options.filter((o) => !o.disabled);
      if (k === 'escape') closeQuestions();
      else if (k === 'y' || k === 'arrowright') (e.preventDefault(), onYes());
      else if (k === 'n' || k === 'arrowleft') (e.preventDefault(), onNo());
      else if (k === 's' || k === 'arrowup') (e.preventDefault(), onSkip());
      else if (k === 'u') (e.preventDefault(), onUnsure());
      else if (k === 'z') (e.preventDefault(), void undoLast());
      else if (/^[1-9]$/.test(k) && live[Number(k) - 1]) {
        e.preventDefault();
        const v = live[Number(k) - 1].value;
        if (q.type === 'multi') setMulti((m) => (m.includes(v) ? m.filter((x) => x !== v) : [...m, v]));
        else pick(v);
      } else if (k === 'enter' && q.type === 'multi' && multi.length) (e.preventDefault(), void answer(q, multi, similar));
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  const onPointerDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest('button, input, textarea, label, a')) return;
    start.current = { x: e.clientX, y: e.clientY, id: e.pointerId };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!start.current || start.current.id !== e.pointerId) return;
    setDrag({ x: e.clientX - start.current.x, y: e.clientY - start.current.y });
  };
  const onPointerUp = (e: React.PointerEvent) => {
    if (!start.current || start.current.id !== e.pointerId) return;
    const d = drag ?? { x: 0, y: 0 };
    start.current = null;
    setDrag(null);
    if (d.x > 110 && yes) onYes();
    else if (d.x < -110) onNo();
    else if (d.y < -110 && Math.abs(d.y) > Math.abs(d.x)) onSkip();
  };
  const hint = drag ? (drag.x > 60 && yes ? 'yes' : drag.x < -60 ? 'no' : drag.y < -60 ? 'skip' : null) : null;
  const style: React.CSSProperties = fly
    ? { transform: fly === 'right' ? 'translateX(120%) rotate(8deg)' : fly === 'left' ? 'translateX(-120%) rotate(-8deg)' : 'translateY(-110%)', opacity: 0 }
    : drag
      ? { transform: `translate(${drag.x}px, ${Math.min(0, drag.y)}px) rotate(${drag.x / 30}deg)`, transition: 'none' }
      : {};
  const yesLabel = yes ? q.options.find((o) => o.value === yes)?.label : null;
  const noLabel = no ? q.options.find((o) => o.value === no)?.label : 'Not sure';

  return (
    <article className={'q-card' + (hint ? ' hint-' + hint : '')} style={style} aria-live="polite">
      <div className="q-face" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={() => (setDrag(null), (start.current = null))}>
        <div className="q-tags">
          <span className={'q-tag t-' + q.template}>{TEMPLATE[q.template] ?? q.template}</span>
          {q.folder && <span className="q-where mono">{shortPath(q.folder, 2)}</span>}
          {hint && <span className={'q-swipe ' + hint}>{hint === 'yes' ? yesLabel : hint === 'no' ? noLabel : 'Skip'}</span>}
        </div>
        <h3 className="q-prompt">{withCode(q.prompt)}</h3>
        {photos.length > 0 ? (
          <div className={'q-photos n' + Math.min(photos.length, 4)}>
            {photos.slice(0, 8).map((a, i) => (
              <figure key={a.sha1} className={i === 0 && q.template === 'P4' ? 'top' : ''}>
                <img src={`/api/photos/thumb/${a.sha1}`} alt={a.label ?? ''} draggable={false} loading="lazy" />
                {a.label && <figcaption>{a.label}</figcaption>}
              </figure>
            ))}
          </div>
        ) : q.about.length > 0 ? (
          <ul className="q-about">
            {q.about.slice(0, 6).map((a) => (
              <li key={a.path} className="mono" title={a.path}>
                {a.label ?? shortPath(a.path, 3)}
              </li>
            ))}
            {q.about.length > 6 && <li className="p-muted">and {q.about.length - 6} more</li>}
          </ul>
        ) : null}
        {q.why && <p className="q-why">{withCode(q.why)}</p>}
        {q.consequence && (
          <p className="q-cons">
            <Icon name="info" size={12} /> {withCode(q.consequence)}
          </p>
        )}
      </div>
      {q.type === 'text' ? (
        <div className="q-text">
          <textarea ref={textRef} className="text-input" rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="Type your answer" />
          <button className="btn primary" disabled={!text.trim() || busy} onClick={() => void answer(q, text, similar)}>
            Answer
          </button>
        </div>
      ) : (
        <div className={'q-options' + (q.options.length > 3 ? ' many' : '')} role={q.type === 'multi' ? 'group' : 'radiogroup'}>
          {q.options.map((o, i) => {
            const on = q.type === 'multi' ? multi.includes(o.value) : o.value === yes;
            const n = q.options.filter((x) => !x.disabled).indexOf(o) + 1;
            return (
              <button
                key={o.value}
                className={'q-opt' + (on ? ' on' : '')}
                disabled={!!o.disabled || busy}
                aria-pressed={q.type === 'multi' ? on : undefined}
                onClick={() => (q.type === 'multi' ? setMulti((m) => (m.includes(o.value) ? m.filter((x) => x !== o.value) : [...m, o.value])) : pick(o.value))}
              >
                {n > 0 && <kbd>{n}</kbd>}
                <span className="q-opt-l">{o.label}</span>
                {o.hint && <span className="q-opt-h">{o.hint}</span>}
              </button>
            );
          })}
          {q.type === 'multi' && (
            <button className="btn primary" disabled={!multi.length || busy} onClick={() => void answer(q, multi, similar)}>
              Answer
            </button>
          )}
          {q.type === 'name' && (
            <div className="q-text q-name">
              <input type="text" className="text-input" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && text.trim() && (e.stopPropagation(), void answer(q, text.trim(), similar))} placeholder="Or type a name" aria-label="Type a name" />
              <button className="btn primary" disabled={!text.trim() || busy} onClick={() => void answer(q, text.trim(), similar)}>
                Use this name
              </button>
            </div>
          )}
        </div>
      )}
      <div className="q-actions">
        {q.similar && (
          <label className="o-toggle">
            <input type="checkbox" checked={similar} onChange={(e) => setSimilar(e.target.checked)} />
            <span>Apply to similar</span>
          </label>
        )}
        <span className="q-spacer" />
        <button className="btn sm ghost" disabled={busy} onClick={onUnsure}>
          Not sure
        </button>
        <button className="btn sm ghost" disabled={busy} onClick={onSkip}>
          Skip
        </button>
      </div>
    </article>
  );
}
