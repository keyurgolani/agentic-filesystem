// Understand (PRODUCT.md §4.3, mockup 05): what is being read, truthfully. Photos: a big ring with done of total and
// the time left (only once the rate is steady), the latest photos with their labels, every step with its own
// numbers or what it waits for, what was left out on purpose, and on the right the offers (decided up front: "Describe
// the hard ones too?", the offline place names) and what has been found so far. Files: each section's progress.
import { useEffect, useState } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { Icon } from '../../icons';
import { Button, ByClaude, ClaudeSay, ProgressBar, ProgressRing, Switch } from '../../ui';
import { snappy, fade, useReduced } from '../../motion';
import type { StageFrameProps } from '../../shell/registry';
import { go, type Organization } from '../../shell/v2store';
import { act, ago, eta, jobOf, plural, postJ, thumb, useShared, type Offer, type Understanding } from './api';
import { HeadSlot } from './slots';
import { PlacesCard } from './Places';
import { ReadTextCard } from './ReadText';
import { ClaudeWork, Learned } from './ClaudeWork';
import { RulesCard } from './Explain';

const LABEL_ICON: Record<string, string> = { cal: 'calendar', copy: 'copy', camera: 'camera', question: 'question' };

export function UnderstandFrame({ org }: StageFrameProps) {
  const job = jobOf(org);
  if (job && org.lenses.includes('photos')) return <PhotosUnderstand org={org} job={job} />;
  return <SectionsUnderstand org={org} />;
}

function PhotosUnderstand({ org, job }: { org: Organization; job: number }) {
  const running = ['understanding', 'created', 'paused'].includes(org.state);
  const { data: u } = useShared<Understanding>(`/api/photos/jobs/${job}/understanding`, running ? 2000 : 0);
  const reduced = useReduced();
  if (!u) return <div className="ws-pad"><div className="ui-skel" style={{ height: 160, borderRadius: 14 }} /></div>;
  const p = u.progress;
  const frac = p?.total ? Math.min(1, p.done / p.total) : running ? null : 1;
  const steady = p?.rate && p.done > 40 ? eta(p.eta_s) : null;
  const silent = org.status.since;
  return (
    <div className="ws-split">
      <HeadSlot>
        <span className="ui-muted ws-headnote">{running ? 'You can leave this page. It keeps going, and the sidebar shows how far it got.' : null}</span>
      </HeadSlot>
      <div className="ws-main" role="region" aria-label="Reading the folder" tabIndex={0}>
        <section className="ws-hero" aria-live="polite">
          <ProgressRing value={frac} size={88} label="Reading">
            {frac != null ? <span className="ws-ring-pct">{Math.round(frac * 100)}%</span> : null}
          </ProgressRing>
          <div className="ws-hero-body">
            <h3>{u.state === 'done' ? 'Read every photo' : u.state === 'paused' ? 'Paused' : u.state === 'error' ? 'Reading stopped' : 'Reading your photos'}</h3>
            <p>
              {silent
                ? `It hasn’t reported since ${new Date(silent).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. Look again restarts it and keeps everything.`
                : u.state === 'done'
                  ? 'Nothing was moved or changed: I was only looking.'
                  : [steady ? `About ${steady.replace('about ', '')} left at this speed.` : p?.total ? 'Working out the time left…' : null, 'Nothing is moved or changed: I’m only looking.']
                      .filter(Boolean)
                      .join(' ')}
            </p>
            {u.strip.length > 0 && (
              <div className="ws-strip" aria-label="The latest photos and what I see in them">
                <AnimatePresence initial={false}>
                  {u.strip.slice(-8).map((s) => (
                    <m.figure key={s.sha1} layout={!reduced} initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} transition={reduced ? fade : snappy}>
                      <img src={thumb(s.sha1)} alt={s.label} loading="lazy" />
                      <figcaption className="ui-ell">{s.label}</figcaption>
                    </m.figure>
                  ))}
                </AnimatePresence>
              </div>
            )}
          </div>
        </section>
        <ol className="ws-steps" aria-label="Steps">
          {u.steps.map((s) => (
            <li key={s.key} className={'ws-step ' + s.state}>
              <span className="ws-step-ic" aria-hidden="true">
                {s.state === 'done' ? <Icon name="check" size={14} strokeWidth={2.4} /> : s.state === 'running' ? <ProgressRing value={s.total ? (s.done ?? 0) / s.total : null} size={22} label={s.title} /> : <i />}
              </span>
              <div className="ws-step-body">
                <div className="t">{s.title}</div>
                <div className="s">{s.state === 'waiting' && s.waiting ? s.waiting : s.detail}</div>
                {s.state === 'running' && s.total ? <ProgressBar value={(s.done ?? 0) / s.total} flowing={!!s.rate} thin label={s.title} /> : null}
              </div>
              <span className="ws-step-num ui-num">
                {s.total && s.state !== 'waiting' ? (
                  <>
                    <b>{(s.done ?? 0).toLocaleString()}</b> / {s.total.toLocaleString()}
                    {s.rate ? ` · ${s.rate < 10 ? s.rate.toFixed(1) : Math.round(s.rate)} a second` : ''}
                  </>
                ) : s.state === 'done' && s.key === 'scan' ? null : s.state === 'waiting' ? <span className="ui-muted">next</span> : null}
              </span>
            </li>
          ))}
        </ol>
        <LeftOut u={u} />
      </div>
      <aside className="ws-rail" aria-label="Offers and findings">
        <ClaudeWork org={org} />
        <Learned org={org} />
        <RulesCard org={org} />
        {u.offers.map((o) => (
          <VisionOffer key={o.key} job={job} offer={o} />
        ))}
        {!u.places_installed && u.located > 0 && <PlacesCard located={u.located} />}
        {u.ocr_installed === false && (u.ocr_candidates ?? 0) > 0 && <ReadTextCard captures={u.ocr_candidates ?? 0} />}
        <div className="ws-rail-h">
          <Icon name="sparkles" size={14} /> What I’ve found so far
        </div>
        <div className="ws-findings">
          <AnimatePresence initial={false}>
            {u.findings.map((f) => (
              <m.div key={f.key} className="ws-find" initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={reduced ? fade : snappy}>
                <div className="h">
                  <Icon name={LABEL_ICON[f.icon] ?? f.icon} size={15} />
                  <b>{f.title}</b>
                  <span className="ui-muted">{ago(f.at)}</span>
                </div>
                <p>{f.text}</p>
                {f.samples.length > 0 && (
                  <div className="ws-thumbs">
                    {f.samples.map((s) => (
                      <img key={s} src={thumb(s)} alt="" loading="lazy" />
                    ))}
                  </div>
                )}
              </m.div>
            ))}
          </AnimatePresence>
          {!u.findings.length && <p className="ui-muted" style={{ margin: '4px 2px', fontSize: 12.5 }}>Findings appear here as the photos are read.</p>}
        </div>
        {u.questions_saved > 0 && (
          <div className="ws-saved-q">
            <span className="ui-pill clay">
              <Icon name="question" size={12} />
              {u.questions_saved}
            </span>
            <span>
              {u.questions_saved === 1 ? 'question' : 'questions'} saved for the next step. I’ll ask them all at once, with photos, when reading is done.
              {u.state === 'done' && org.state === 'clarifying' && (
                <>
                  {' '}
                  <button className="ws-link" onClick={() => go({ view: 'org', id: org.id, stage: 'clarify' }, { replace: true })}>
                    Answer them
                  </button>
                </>
              )}
            </span>
          </div>
        )}
      </aside>
    </div>
  );
}

function LeftOut({ u }: { u: Understanding }) {
  const [open, setOpen] = useState(false);
  const l = u.left_out;
  const bits: string[] = [];
  if (l.small) bits.push(`${plural(l.small, 'icon or image', 'icons and images')} under 200 px`);
  if (l.owned.length) bits.push(`${plural(l.owned.length, 'folder')} another app manages (${l.owned.map((o) => o.path.split('/').slice(-2).join('/')).slice(0, 2).join(', ')})`);
  if (l.hidden) bits.push(`${plural(l.hidden, 'hidden or system folder')}`);
  if (l.system_files) bits.push(`${plural(l.system_files, 'system file')}`);
  if (!bits.length) return null;
  return (
    <div className="ws-leftout">
      <Icon name="filter" size={15} />
      <div>
        <b>Left out on purpose:</b> {bits.join(', ')}.{' '}
        {l.owned.length > 0 && (
          <button className="ws-link" onClick={() => setOpen(!open)} aria-expanded={open}>
            {open ? 'Hide' : 'Show'}
          </button>
        )}
        {open && (
          <ul className="ws-leftout-list">
            {l.owned.map((o) => (
              <li key={o.path}>
                <code>{o.path}</code> · {o.label}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function VisionOffer({ job, offer }: { job: number; offer: Offer }) {
  const [on, setOn] = useState(offer.on);
  useEffect(() => setOn(offer.on), [offer.on]);
  const mins = Math.max(1, Math.round(offer.seconds / 60));
  const running = offer.state === 'running' || offer.state === 'waiting';
  return (
    <section className="ws-offer" aria-label="Offer: describe the hard ones too">
      <div className="h">
        <span className="ui-cav sm" aria-hidden="true">
          <Icon name="spark" size={14} />
        </span>
        <b>Describe the hard ones too?</b>
        <span style={{ flex: 1 }} />
        <Switch
          checked={on}
          label=""
          aria-label="Describe the hard ones with the vision model"
          disabled={!offer.available}
          onChange={(v: boolean) => {
            setOn(v);
            void act(() => postJ(`/api/photos/jobs/${job}/offers`, { key: 'vision', on: v }), 'Couldn’t change that');
          }}
        />
      </div>
      <p>
        {offer.done != null && running ? (
          <>
            Describing {offer.done.toLocaleString()} of {(offer.total ?? 0).toLocaleString()} with {offer.model}.{offer.waiting ? ` ${offer.waiting}.` : ''}
          </>
        ) : offer.state === 'done' ? (
          <>Done: the vision model described {(offer.total ?? 0).toLocaleString()} photos, so fewer end up in Other.</>
        ) : (
          <>
            <b>{plural(offer.count, 'photo')}</b> don’t clearly fit a category yet. The local vision model can describe them so fewer end up in <b>Other</b>. About {mins} minute{mins === 1 ? '' : 's'} on your GPU, after the steps on the left.
          </>
        )}
      </p>
      {running && offer.total ? <ProgressBar value={(offer.done ?? 0) / offer.total} tone="claude" thin label="Describing" /> : null}
      {!offer.available && <p className="ui-muted" style={{ fontSize: 12 }}>The vision model ({offer.model}) isn’t available in Ollama right now.</p>}
    </section>
  );
}

/** Understand for files (and for a lens without its own frame): each section's truthful progress. */
function SectionsUnderstand({ org }: { org: Organization }) {
  const p = org.progress;
  const frac = p?.total ? (p.done ?? 0) / p.total : org.state === 'understanding' ? null : 1;
  return (
    <div className="ws-pad">
      <div className="v2-frame">
        <section className="ws-hero" aria-live="polite">
          <ProgressRing value={frac} size={88} label="Reading">
            {frac != null ? <span className="ws-ring-pct">{Math.round(frac * 100)}%</span> : null}
          </ProgressRing>
          <div className="ws-hero-body">
            <h3>{org.state === 'understanding' ? 'Reading your files' : org.state === 'failed' ? 'Reading stopped' : 'Read'}</h3>
            <p>{org.state === 'failed' ? org.error ?? 'It stopped.' : [eta(p?.eta_s) && `About ${eta(p?.eta_s)!.replace('about ', '')} left.`, 'Nothing is moved or changed: I’m only looking.'].filter(Boolean).join(' ')}</p>
          </div>
        </section>
        <ol className="ws-steps">
          {org.sections.map((s) => {
            const sp = s.progress;
            const f = sp?.total ? (sp.done ?? 0) / sp.total : s.phase === 'understanding' ? null : 1;
            const runningS = s.phase === 'understanding';
            return (
              <li key={`${s.lens}:${s.folder}`} className={'ws-step ' + (runningS ? 'running' : 'done')}>
                <span className="ws-step-ic" aria-hidden="true">
                  {runningS ? <ProgressRing value={f} size={22} label={s.detail ?? 'Reading'} /> : <Icon name="check" size={14} strokeWidth={2.4} />}
                </span>
                <div className="ws-step-body">
                  <div className="t">
                    {s.lens === 'photos' ? 'Photos' : 'Files'} in {s.folder.split('/').pop()}
                  </div>
                  <div className="s">{s.detail ?? (runningS ? 'Reading' : 'Done')}</div>
                  {runningS && sp?.total ? <ProgressBar value={f} flowing={!!sp.rate} thin label={s.folder} /> : null}
                </div>
                <span className="ws-step-num ui-num">{sp?.total ? <><b>{(sp.done ?? 0).toLocaleString()}</b> / {sp.total.toLocaleString()}</> : null}</span>
              </li>
            );
          })}
        </ol>
        <ClaudeSay>
          <ByClaude>What happens next</ByClaude>
          <p style={{ margin: '6px 0 0', color: 'var(--text-2)' }}>I collect questions while I read and ask them together, with examples, when reading is done. Until you approve a proposal, nothing on your disks changes.</p>
        </ClaudeSay>
        <ClaudeWork org={org} />
        {org.state !== 'understanding' && org.stage !== 'understand' && (
          <div>
            <Button variant="primary" icon="arrowRight" onClick={() => go({ view: 'org', id: org.id, stage: org.stage }, { replace: true })}>
              Continue
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
