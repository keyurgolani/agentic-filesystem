// The phone's Clarify (mockup 18, motion clip 03): the questions as a swipeable deck. The card follows the finger 1:1
// and tilts (x × 0.06°); the answer's stamp fades in with |x| / 110 px. Released past 110 px or faster than 800 px/s
// it is thrown with its velocity (flight) and the next card rises from 0.94 (gentle); short of that it rubber-bands
// back (rubber). Right is the recommended answer, left the other likely one, up skips, a tap shows every option.
// Every gesture has a button twin. Reduced motion: the card fades out and the next fades in.
import { useState } from 'react';
import { AnimatePresence, m, useMotionValue, useTransform, animate, type PanInfo } from 'motion/react';
import { Icon } from '../../icons';
import { Button } from '../../ui';
import { flight, gentle, rubber, fade, useReduced } from '../../motion';
import type { Organization } from '../../shell/v2store';
import { plural, thumb, type Proposal, type Question } from './api';
import { EvidenceList, hasTextEvidence } from './Evidence';
import { HeadSlot } from './slots';
import { codeText, optLabel } from './Clarify';

const THROW = 110;
const SPEED = 800;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function sides(q: Question) {
  const opts = q.options.filter((o) => !o.disabled);
  const right = opts.find((o) => same(o.value, q.proposed)) ?? opts[0];
  const left = opts.find((o) => o !== right) ?? null;
  return { left, right };
}

export function Deck({ questions, answered, onAnswer, onUndo, proposal, onShow }: {
  org: Organization;
  questions: Question[];
  answered: Question[];
  onAnswer: (q: Question, v: unknown, s?: 'answered' | 'skipped' | 'unsure') => Promise<void>;
  onUndo: (q: Question) => Promise<void>;
  proposal: Proposal | null;
  onShow: () => void;
}) {
  const total = questions.length + answered.length;
  const q = questions[0] ?? null;
  const [all, setAll] = useState(false);
  const reduced = useReduced();
  return (
    <div className="ws-deck">
      <HeadSlot>
        <span className="ui-muted ws-headnote">{q ? `question ${answered.length + 1} of ${total}` : 'all answered'}</span>
      </HeadSlot>
      <div className="ws-deck-stage">
        {questions[1] && <div className="ws-card back" aria-hidden="true" />}
        <AnimatePresence initial={false} custom={0}>
          {q ? (
            <SwipeCard key={q.id} q={q} reduced={reduced} onAnswer={onAnswer} onTap={() => setAll(true)} />
          ) : (
            <m.div key="done" className="ws-card done" initial={{ opacity: 0, scale: 0.94 }} animate={{ opacity: 1, scale: 1 }} transition={reduced ? fade : gentle}>
              <Icon name="check" size={28} />
              <h3>Every question answered</h3>
              <p className="ui-muted">The proposal uses your answers. You can change any of them later.</p>
              <Button variant="primary" iconRight="arrowRight" onClick={onShow}>
                Show me the proposal
              </Button>
            </m.div>
          )}
        </AnimatePresence>
      </div>
      {q && (
        <>
          <div className="ws-deck-btns">
            {(() => {
              const { left, right } = sides(q);
              return (
                <>
                  {left && (
                    <Button className="ws-deck-btn" icon="arrowLeft" onClick={() => void onAnswer(q, left.value)}>
                      {left.label}
                    </Button>
                  )}
                  <Button className="ws-deck-btn" variant="secondary" iconRight="arrowRight" onClick={() => void onAnswer(q, right.value)}>
                    {right.label}
                  </Button>
                </>
              );
            })()}
          </div>
          <div className="ws-deck-hints">
            <span>Swipe left or right</span>
            <span>
              <button className="ws-link muted" onClick={() => void onAnswer(q, null, 'skipped')}>
                Up to skip
              </button>{' '}
              ·{' '}
              <button className="ws-link muted" onClick={() => setAll(true)}>
                tap for more options
              </button>
            </span>
          </div>
        </>
      )}
      {answered.length > 0 && (
        <button className="ws-link muted ws-deck-undo" onClick={() => void onUndo(answered[answered.length - 1])}>
          <Icon name="undo" size={13} /> Undo the last answer
        </button>
      )}
      <div className="ws-sofar">
        <div>
          <b>Proposal so far</b>
          <div className="ui-muted">
            {proposal
              ? [plural(proposal.events.length, 'event'), `${proposal.everyday.toLocaleString()} everyday`, proposal.totals.recycle ? `${proposal.totals.recycle.toLocaleString()} copies to the bin` : null].filter(Boolean).join(' · ')
              : 'Taking shape'}
          </div>
        </div>
        <Button size="sm" onClick={onShow}>
          Show
        </Button>
      </div>
      {all && q && (
        <div className="ws-sheet" role="dialog" aria-label="Every option" onClick={() => setAll(false)}>
          <div className="ws-sheet-in" onClick={(e) => e.stopPropagation()}>
            <h3>{codeText(q.prompt)}</h3>
            {q.options.filter((o) => !o.disabled).map((o) => (
              <Button key={String(o.label)} block variant={same(o.value, q.proposed) ? 'primary' : 'secondary'} onClick={() => (setAll(false), void onAnswer(q, o.value))}>
                {o.label}
              </Button>
            ))}
            <Button block variant="ghost" onClick={() => (setAll(false), void onAnswer(q, null, 'unsure'))}>
              Not sure
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function SwipeCard({ q, reduced, onAnswer, onTap }: { q: Question; reduced: boolean; onAnswer: (q: Question, v: unknown, s?: 'answered' | 'skipped') => Promise<void>; onTap: () => void }) {
  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const rotate = useTransform(x, (v) => v * 0.06);
  const leftStamp = useTransform(x, (v) => Math.min(1, Math.max(0, -v / THROW)));
  const rightStamp = useTransform(x, (v) => Math.min(1, Math.max(0, v / THROW)));
  const { left, right } = sides(q);
  const [gone, setGone] = useState(false);

  function end(_: unknown, info: PanInfo) {
    const { offset, velocity } = info;
    if (offset.y < -THROW || velocity.y < -SPEED) {
      setGone(true);
      void animate(y, -700, reduced ? fade : { ...flight, velocity: velocity.y }).then(() => onAnswer(q, null, 'skipped'));
      return;
    }
    const dir = offset.x > THROW || velocity.x > SPEED ? 1 : offset.x < -THROW || velocity.x < -SPEED ? -1 : 0;
    const choice = dir > 0 ? right : dir < 0 ? left : null;
    if (choice) {
      setGone(true);
      void animate(x, dir * 600, reduced ? fade : { ...flight, velocity: velocity.x }).then(() => onAnswer(q, choice.value));
      return;
    }
    // Short of the threshold: back to rest with a small visible overshoot.
    void animate(x, 0, rubber);
    void animate(y, 0, rubber);
  }
  const parts = q.meta.parts as { day?: string; hours?: string; count: number }[] | undefined;
  const half = Math.ceil(q.about.length / 2);
  return (
    <m.div
      className="ws-card"
      style={{ x, y, rotate }}
      drag={!gone}
      dragElastic={0.9}
      dragMomentum={false}
      onDragEnd={end}
      onTap={onTap}
      initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.94, y: 14 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, transition: { duration: 0.12 } }}
      transition={reduced ? fade : gentle}
      aria-label={`${q.prompt} Swipe right for ${right?.label}, left for ${left?.label ?? 'nothing'}`}
    >
      {left && (
        <m.span className="ws-stamp left" style={{ opacity: leftStamp }} aria-hidden="true">
          {left.label}
        </m.span>
      )}
      {right && (
        <m.span className="ws-stamp right" style={{ opacity: rightStamp }} aria-hidden="true">
          {right.label}
        </m.span>
      )}
      <div className="imp clay-text">decides {plural(q.n, q.organizer === 'files' ? 'item' : 'photo')}</div>
      <h3>{codeText(q.prompt)}</h3>
      {parts?.length === 2 ? (
        parts.map((p, i) => (
          <div key={i} className="ws-evrow">
            <div className="meta">
              <b>{p.day}</b> · {p.hours} · {plural(p.count, 'photo')}
            </div>
            <div className="ws-thumbs big">
              {q.about.slice(i ? half : 0, i ? half + 4 : Math.min(4, half)).filter((a) => a.sha1).map((a) => (
                <img key={a.sha1} src={thumb(a.sha1!)} alt="" draggable={false} />
              ))}
            </div>
          </div>
        ))
      ) : (
        <div className="ws-thumbs big">
          {q.about.filter((a) => a.sha1).slice(0, 6).map((a) => (
            <img key={a.sha1} src={thumb(a.sha1!)} alt="" draggable={false} />
          ))}
        </div>
      )}
      {(hasTextEvidence(q) || (!!q.meta?.evidence && !q.about.some((a) => a.sha1))) && <EvidenceList q={q} compact />}
      {q.why && (
        <p className="ws-card-why clay-text">
          <Icon name="spark" size={13} /> {q.why}
        </p>
      )}
      {q.type === 'name' && <p className="ui-muted" style={{ fontSize: 13 }}>Suggested: {optLabel(q, q.proposed)}</p>}
    </m.div>
  );
}
