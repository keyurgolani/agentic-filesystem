// Activity's quick glance (Lagoon 2: the full jobs centre is the Activity page, ActivityPage.tsx): a popover from the
// sidebar's Activity row. Now (running work with truthful
// progress: done of total, rate, time left, or what it waits for), Needs you, History (every change with Undo and
// Details; failures with their reason). Details opens inline, never the chat.
import { useLayoutEffect, useState } from 'react';
import { Icon } from '../icons';
import { Button, IconButton, Popover, ProgressBar, Sheet, Tabs, useNarrow, type Anchor } from '../ui';
import { openThread, undoPlan } from '../store';
import { tidyPaths, timeAgo } from '../util';
import { go, loadActivity, orgAction, setV2, useV2, type ActivityEntry } from './v2store';

const fmtN = (n: number) => n.toLocaleString();
export const eta = (s?: number | null) => (s == null || !Number.isFinite(s) ? null : s < 90 ? `about ${Math.max(1, Math.round(s))} s left` : s < 5400 ? `about ${Math.round(s / 60)} min left` : `about ${Math.round(s / 3600)} h left`);
export const fmtClock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const KIND_ICON: Record<string, string> = { organization: 'wand', plan: 'check', install: 'download', job: 'cpu', connection: 'plug' };

export function EntryIcon({ e }: { e: ActivityEntry }) {
  const icon = e.tone === 'danger' ? 'alert' : e.tone === 'warn' ? 'alert' : e.kind === 'plan' && e.state === 'undone' ? 'undo' : e.tone === 'claude' ? 'question' : e.tone === 'ok' ? 'check' : KIND_ICON[e.kind] ?? 'activity';
  return (
    <span className={'v2-act-ic ' + e.tone} aria-hidden="true">
      <Icon name={icon} size={15} />
    </span>
  );
}

export function act(e: ActivityEntry, a: string) {
  switch (a) {
    case 'open':
    case 'answer':
    case 'review':
    case 'details':
      if (e.organization_id) return go({ view: 'org', id: e.organization_id });
      if (e.kind === 'install' || e.kind === 'connection') return go({ view: 'settings', section: e.kind === 'install' ? 'ai' : 'connections' });
      if (e.thread_id) return openThread(e.thread_id);
      return;
    case 'pause':
    case 'resume':
      if (e.organization_id) return void orgAction(e.organization_id, a);
      if (e.job_id) return void fetch(`/api/photos/unified-jobs/${e.job_id}/${a === 'pause' ? 'pause' : 'resume'}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(() => loadActivity());
      return;
    case 'stop':
      if (e.job_id) return void fetch(`/api/photos/unified-jobs/${e.job_id}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(() => loadActivity());
      return;
    case 'look_again':
      if (e.organization_id) return void orgAction(e.organization_id, 'look-again');
      return;
    case 'undo':
      if (e.plan_id) return void undoPlan(e.plan_id, e.thread_id ?? null);
      return;
    case 'settings':
      return go({ view: 'settings', section: 'connections' });
    case 'retry':
      return go({ view: 'settings', section: 'ai' });
  }
}
export const ACTION_LABEL: Record<string, string> = { open: 'Open', answer: 'Answer', review: 'Review', details: 'Details', pause: 'Pause', resume: 'Resume', stop: 'Stop', look_again: 'Look again', undo: 'Undo', settings: 'Settings', retry: 'Retry' };

function NowCard({ e }: { e: ActivityEntry }) {
  const p = e.progress;
  const frac = p?.total ? (p.done ?? 0) / p.total : p?.percent != null ? p.percent / 100 : null;
  return (
    <div className="v2-act-card">
      <div className="ui-row" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <EntryIcon e={e} />
        <div className="grow">
          <div style={{ fontWeight: 600 }} className="ui-ell">
            {tidyPaths(e.title)}
          </div>
          <div className="sub ui-ell">{e.since ? `Not responding since ${fmtClock(e.since)}` : e.waiting ? e.waiting : e.status}</div>
        </div>
        {e.actions
          .filter((a) => a !== 'open' || !e.actions.includes('pause'))
          .slice(0, 2)
          .map((a) => (
            <Button key={a} size="sm" variant={a === 'open' ? 'ghost' : 'subtle'} icon={a === 'pause' ? 'pause' : a === 'resume' ? 'play' : undefined} onClick={() => act(e, a)}>
              {ACTION_LABEL[a] ?? a}
            </Button>
          ))}
      </div>
      {(frac != null || e.tone === 'run') && <ProgressBar value={frac} flowing={!!p?.rate} label={e.title} valueText={frac != null ? `${Math.round(frac * 100)}%` : undefined} />}
      {p && (p.total || p.percent != null) && (
        <div className="v2-act-meta">
          <span>
            {p.total ? (
              <>
                <b className="ui-num">{fmtN(p.done ?? 0)}</b> of <span className="ui-num">{fmtN(p.total)}</span>
              </>
            ) : (
              <b className="ui-num">{p.percent}%</b>
            )}
          </span>
          <span className="ui-num">{[p.rate ? `${p.rate.toFixed(p.rate < 10 ? 1 : 0)} a second` : null, eta(p.eta_s)].filter(Boolean).join(' · ')}</span>
        </div>
      )}
    </div>
  );
}

function Row({ e, open, onToggle }: { e: ActivityEntry; open: boolean; onToggle: () => void }) {
  const primary = e.actions.find((a) => a !== 'details');
  return (
    <>
      <div className="v2-act-row">
        <EntryIcon e={e} />
        <div className="grow">
          <div className="ttl ui-ell" title={e.title}>
            {tidyPaths(e.title)}
          </div>
          <div className="sub ui-ell">
            {e.kind === 'plan' ? `${timeAgo(e.at)} · ` : ''}
            {e.since ? `Not responding since ${fmtClock(e.since)}` : e.status}
          </div>
        </div>
        {primary && primary !== 'undo' && (
          <Button size="xs" variant={primary === 'answer' ? 'claude' : primary === 'review' ? 'primary' : 'secondary'} onClick={() => act(e, primary)}>
            {ACTION_LABEL[primary] ?? primary}
          </Button>
        )}
        {primary === 'undo' && (
          <Button size="xs" icon="undo" onClick={() => act(e, 'undo')} disabled={!e.undo_online} title={e.undo_online ? 'Put everything back' : 'The applier service is not running: undo on the host with afs-apply undo'}>
            Undo
          </Button>
        )}
        {e.actions.includes('details') && <IconButton icon={open ? 'chevronDown' : 'chevron'} label={open ? 'Hide details' : 'Details'} size="xs" onClick={onToggle} aria-expanded={open} />}
      </div>
      {open && (
        <div className="v2-act-detail">
          <div>{e.status}</div>
          {e.skipped ? <div>{e.skipped} skipped:</div> : null}
          {e.problems && e.problems.length > 0 && (
            <ul>
              {e.problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
          <div style={{ marginTop: 6, display: 'flex', gap: 6 }}>
            {e.organization_id && (
              <Button size="xs" variant="ghost" onClick={() => act(e, 'open')}>
                Open the organization
              </Button>
            )}
            {e.thread_id && (
              <Button size="xs" variant="ghost" onClick={() => openThread(e.thread_id!)}>
                Open the conversation
              </Button>
            )}
          </div>
        </div>
      )}
    </>
  );
}

export function ActivityPopover() {
  const open = useV2((s) => s.activityOpen);
  const tab = useV2((s) => s.activityTab);
  const a = useV2((s) => s.activity);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    void loadActivity();
    const b = document.querySelector('[data-activity-anchor]')?.getBoundingClientRect();
    setAnchor(b ? { x: b.right, y: b.bottom, placement: 'right' } : { x: 16, y: 16 });
  }, [open]);
  const narrow = useNarrow();
  const close = () => setV2({ activityOpen: false });
  const list = tab === 'now' ? a?.now : tab === 'needs' ? a?.needs_you : a?.history;
  const body = (
    <>
      <div className="v2-act-tabs">
        <Tabs
          idBase="act"
          label="Activity"
          value={tab}
          onChange={(v) => setV2({ activityTab: v })}
          tabs={[
            { value: 'now', label: 'Now', count: a?.now.length || '' },
            { value: 'needs', label: 'Needs you', count: a?.needs_you.length || '' },
            { value: 'history', label: 'History' },
          ]}
        />
      </div>
      <div className="v2-act-body" role="tabpanel" id={`act-panel-${tab}`} aria-labelledby={`act-tab-${tab}`}>
        {!a && (
          <div className="v2-act-empty" role="status">
            <span className="ui-skel" style={{ display: 'block', height: 56, borderRadius: 12 }} aria-hidden="true" />
            <span className="ui-sr">Loading Activity</span>
          </div>
        )}
        {a && list && list.length === 0 && (
          <div className="v2-act-empty">{tab === 'now' ? 'Nothing running. Changes you make show up here, with Undo.' : tab === 'needs' ? 'Nothing needs you.' : 'No changes yet. Each change you approve shows up here, with Undo.'}</div>
        )}
        {a && tab === 'now' && list?.map((e) => <NowCard key={e.id} e={e} />)}
        {a && tab !== 'now' && list?.map((e) => <Row key={e.id} e={e} open={detail === e.id} onToggle={() => setDetail(detail === e.id ? null : e.id)} />)}
      </div>
    </>
  );
  if (narrow)
    return (
      <Sheet open={open} onClose={close} title="Activity" className="v2-act-sheet">
        {body}
      </Sheet>
    );
  return (
    <Popover open={open} onClose={close} anchor={anchor} label="Activity" className="v2-act">
      <div className="v2-act-head">
        <h2>Activity</h2>
        <Button size="xs" variant="ghost" iconRight="arrowRight" onClick={() => (close(), go({ view: 'activity' }))}>
          Open Activity
        </Button>
        <IconButton icon="x" label="Close" size="sm" onClick={close} />
      </div>
      {body}
    </Popover>
  );
}
