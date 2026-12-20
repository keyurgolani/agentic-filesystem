// Activity as a page (Lagoon 2, COMPONENTS §12, mockup 08): the jobs centre. Running now (each job with its own bar,
// numbers, rate, time left and one action), Needs you (one primary action each; Claude's questions get a clay tile),
// History grouped by day (Undo, Retry, Undone or Done on each line; partial success as its own line), filter chips and
// search over what is loaded, older history by "Show earlier". A side column: this week's bars and numbers, and how
// changes happen. The sidebar's quick glance stays (ActivityPopover).
import { useEffect, useMemo, useState } from 'react';
import { Icon } from '../icons';
import { BarSpark, Button, Card, CountBadge, EmptyState, FilterChip, Input, ProgressBar, Status, Tag } from '../ui';
import { openThread } from '../store';
import { plural, tidyPaths } from '../util';
import { TopBar } from './TopBar';
import { act, ACTION_LABEL, eta, fmtClock } from './ActivityPopover';
import { go, loadActivity, useV2, type ActivityEntry } from './v2store';

type Filter = 'all' | 'running' | 'needs' | 'changes' | 'installs';
const KIND_ICON: Record<string, string> = { organization: 'wand', plan: 'folder', install: 'download', job: 'image', connection: 'plug' };
const SOURCE: Record<string, string> = { organization: 'Organize', plan: 'Change', install: 'AI & Tools', job: 'Photos', connection: 'Connections' };

const dayKey = (ms: number) => new Date(ms).toDateString();
function dayLabel(ms: number) {
  const d = new Date(ms);
  const today = new Date();
  const y = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
}

function Tile({ e }: { e: ActivityEntry }) {
  const icon = e.tone === 'danger' || e.tone === 'warn' ? 'alert' : e.kind === 'plan' && e.state === 'undone' ? 'undo' : KIND_ICON[e.kind] ?? 'activity';
  return (
    <span className={'act-tile ' + (e.tone === 'claude' ? 'clay' : e.tone === 'danger' ? 'bad' : e.tone === 'warn' ? 'warn' : e.tone === 'run' ? 'run' : '')} aria-hidden="true">
      <Icon name={icon} size={16} />
    </span>
  );
}

function Running({ e }: { e: ActivityEntry }) {
  const p = e.progress;
  const frac = p?.total ? (p.done ?? 0) / p.total : p?.percent != null ? p.percent / 100 : null;
  const main = e.actions.find((a) => ['pause', 'resume', 'stop'].includes(a)) ?? e.actions.find((a) => a !== 'details');
  return (
    <div className="act-run">
      <Tile e={e} />
      <div className="grow">
        <div className="t">
          <b className="ui-ell" title={e.title}>
            {tidyPaths(e.title)}
          </b>
          <Tag>{e.kind === 'organization' && e.stage ? `${SOURCE[e.kind]} · ${e.stage}` : SOURCE[e.kind] ?? e.kind}</Tag>
        </div>
        <ProgressBar value={frac} flowing={!!p?.rate} label={e.title} valueText={frac != null ? `${Math.round(frac * 100)}%` : undefined} />
        <div className="sub">
          <span className="ui-ell ui-num">
            {e.since ? `Not responding since ${fmtClock(e.since)}` : p?.total ? `${(p.done ?? 0).toLocaleString()} of ${p.total.toLocaleString()} · ${e.status}` : e.waiting ?? e.status}
          </span>
          <span className="sp" />
          <span className="ui-num">{[p?.rate ? `${p.rate.toFixed(p.rate < 10 ? 1 : 0)}/s` : null, eta(p?.eta_s)].filter(Boolean).join(' · ')}</span>
        </div>
      </div>
      {e.since ? <Status tone="warn">Not responding</Status> : null}
      {main && (
        <Button size="sm" variant="ghost" icon={main === 'pause' ? 'pause' : main === 'resume' ? 'play' : main === 'stop' ? 'stop' : undefined} onClick={() => act(e, main)}>
          {main === 'stop' ? 'Stop after this file' : ACTION_LABEL[main] ?? main}
        </Button>
      )}
    </div>
  );
}

function Need({ e }: { e: ActivityEntry }) {
  const primary = e.actions.find((a) => a !== 'details');
  return (
    <div className="act-need">
      <Tile e={e} />
      <div className="grow">
        <b className="ui-ell">{tidyPaths(e.title)}</b>
        <p className="ui-muted ui-ell">{e.since ? `Not responding since ${fmtClock(e.since)}` : e.status}</p>
      </div>
      {primary && (
        <Button size="sm" variant={primary === 'answer' ? 'primary' : 'secondary'} onClick={() => act(e, primary)}>
          {ACTION_LABEL[primary] ?? primary}
        </Button>
      )}
    </div>
  );
}

function HistoryLine({ e }: { e: ActivityEntry }) {
  const [open, setOpen] = useState(false);
  const undone = e.state === 'undone';
  const failed = e.tone === 'danger' || e.tone === 'warn';
  return (
    <>
      <div className={'act-hist' + (undone ? ' undone' : '')}>
        <span className="tm ui-num">{fmtClock(e.at)}</span>
        <Tile e={e} />
        <div className="grow">
          <b className="ui-ell" title={e.title}>
            {tidyPaths(e.title)}
          </b>
          <p className="ui-muted ui-ell">
            {e.status}
            {e.skipped ? ` · ${plural(e.skipped, 'item')} skipped` : ''}
          </p>
        </div>
        {e.undoable && !undone ? (
          <Button size="sm" variant="ghost" icon="undo" disabled={!e.undo_online} title={e.undo_online ? 'Put everything back' : 'The applier service is not running: undo on the host with afs-apply undo'} onClick={() => act(e, 'undo')}>
            Undo
          </Button>
        ) : failed && e.actions.includes('retry') ? (
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => act(e, 'retry')}>
            {e.skipped ? `Retry ${e.skipped}` : 'Retry'}
          </Button>
        ) : (
          <span className="act-state">{undone ? 'Undone' : failed ? 'Failed' : 'Done'}</span>
        )}
        {(e.problems?.length || e.thread_id || e.organization_id) && (
          <button type="button" className="ui-ibtn xs" aria-expanded={open} aria-label={open ? 'Hide details' : 'Details'} onClick={() => setOpen(!open)}>
            <Icon name={open ? 'chevronDown' : 'chevron'} size={14} />
          </button>
        )}
      </div>
      {open && (
        <div className="act-detail">
          {e.problems && e.problems.length > 0 && (
            <ul>
              {e.problems.slice(0, 8).map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
          <div className="acts">
            {e.organization_id && (
              <Button size="xs" variant="ghost" onClick={() => go({ view: 'org', id: e.organization_id! })}>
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

export function ActivityPage() {
  const a = useV2((s) => s.activity);
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [older, setOlder] = useState<ActivityEntry[]>([]);
  const [before, setBefore] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  useEffect(() => {
    void loadActivity();
  }, []);
  useEffect(() => setBefore(a?.next_before ?? null), [a?.next_before]);
  const more = async () => {
    if (!before) return;
    setLoadingMore(true);
    try {
      const r = await fetch(`/api/v1/activity?before=${before}&limit=50`);
      const d = await r.json();
      setOlder((o) => [...o, ...(d.history ?? [])]);
      setBefore(d.next_before ?? null);
    } finally {
      setLoadingMore(false);
    }
  };
  const match = (e: ActivityEntry) => !q || `${e.title} ${e.status}`.toLowerCase().includes(q.toLowerCase());
  const now = (a?.now ?? []).filter(match);
  const needs = (a?.needs_you ?? []).filter(match);
  const history = [...(a?.history ?? []), ...older].filter((e) => match(e) && (filter !== 'installs' || e.kind === 'install') && (filter !== 'changes' || e.kind === 'plan'));
  const show = (k: 'now' | 'needs' | 'history') => filter === 'all' || (k === 'now' && filter === 'running') || (k === 'needs' && filter === 'needs') || (k === 'history' && (filter === 'changes' || filter === 'installs'));
  const days = useMemo(() => {
    const m = new Map<string, ActivityEntry[]>();
    for (const e of history) m.set(dayKey(e.at), [...(m.get(dayKey(e.at)) ?? []), e]);
    return [...m.entries()];
  }, [history]);
  // This week: changes applied per day (from the loaded history), and the totals.
  const week = useMemo(() => {
    const out = Array.from({ length: 7 }, (_, i) => {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - (6 - i));
      return { at: d.getTime(), n: 0, label: d.toLocaleDateString(undefined, { weekday: 'narrow' }) };
    });
    let undone = 0;
    let failed = 0;
    let changes = 0;
    for (const e of [...(a?.history ?? []), ...older]) {
      const i = out.findIndex((d, k) => e.at >= d.at && (k === 6 || e.at < out[k + 1].at));
      if (i < 0) continue;
      const n = Number(/(\d[\d,]*)/.exec(e.status)?.[1]?.replace(/,/g, '') ?? 1) || 1;
      if (e.kind === 'plan' && e.state !== 'undone') (out[i].n += n), (changes += n);
      if (e.state === 'undone') undone++;
      if (e.tone === 'danger') failed++;
    }
    return { bars: out, undone, failed, changes };
  }, [a?.history, older]);

  return (
    <>
      <TopBar title="Activity" />
      <div className="v2-scroll" id="v2-main-content" tabIndex={-1}>
        <div className="act-page">
          <div className="act-main">
            <div className="act-filters" role="toolbar" aria-label="Filter activity">
              <FilterChip on={filter === 'all'} onClick={() => setFilter('all')}>
                All
              </FilterChip>
              <FilterChip on={filter === 'running'} count={a?.now.length || undefined} onClick={() => setFilter('running')}>
                Running
              </FilterChip>
              <FilterChip on={filter === 'needs'} count={a?.needs_you.length || undefined} onClick={() => setFilter('needs')}>
                Needs you
              </FilterChip>
              <FilterChip on={filter === 'changes'} onClick={() => setFilter('changes')}>
                Changes
              </FilterChip>
              <FilterChip on={filter === 'installs'} onClick={() => setFilter('installs')}>
                Installs
              </FilterChip>
              <span className="sp" />
              <Input wrapClass="act-search" icon="search" placeholder="Search history" aria-label="Search activity" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>

            {!a && <div className="ui-skel" style={{ height: 160 }} aria-hidden="true" />}

            {a && show('now') && (
              <section aria-labelledby="act-now-h" className="act-sec">
                <h2 className="v2-h3" id="act-now-h">
                  Running now {now.length > 0 && <Status tone="run" className="ui-num">{now.length}</Status>}
                </h2>
                {now.length ? (
                  <Card className="act-card">
                    {now.map((e) => (
                      <Running key={e.id} e={e} />
                    ))}
                  </Card>
                ) : (
                  <Card className="act-card">
                    <EmptyState icon="activity" title="Nothing running" compact claude action={<Button size="sm" onClick={() => go({ view: 'organizing' })}>Organize a folder</Button>}>
                      Changes you make show up here, each with Undo.
                    </EmptyState>
                  </Card>
                )}
              </section>
            )}

            {a && show('needs') && needs.length > 0 && (
              <section aria-labelledby="act-needs-h" className="act-sec">
                <h2 className="v2-h3" id="act-needs-h">
                  Needs you <CountBadge n={needs.length} />
                </h2>
                <Card className="act-card">
                  {needs.map((e) => (
                    <Need key={e.id} e={e} />
                  ))}
                </Card>
              </section>
            )}

            {a && show('history') && (
              <section aria-labelledby="act-hist-h" className="act-sec">
                <h2 className="v2-h3" id="act-hist-h">
                  History <span className="ui-muted">every change can be undone while its files are where the change left them</span>
                </h2>
                {days.length === 0 && (
                  <Card className="act-card">
                    <EmptyState icon="history" title="No changes yet" compact>
                      Each change you approve shows up here, with Undo.
                    </EmptyState>
                  </Card>
                )}
                {days.map(([k, es]) => (
                  <Card key={k} className="act-card act-day">
                    <h3>{dayLabel(es[0].at)}</h3>
                    {es.map((e) => (
                      <HistoryLine key={e.id} e={e} />
                    ))}
                  </Card>
                ))}
                {before && (
                  <Button size="sm" variant="ghost" busy={loadingMore} onClick={() => void more()} className="act-more">
                    Show earlier
                  </Button>
                )}
              </section>
            )}
          </div>

          <aside className="act-side" aria-label="This week">
            <Card pad>
              <h2 className="v2-card-h">
                This week <span className="ui-muted">last 7 days</span>
              </h2>
              <BarSpark values={week.bars.map((b) => b.n)} labels={week.bars.map((b) => b.label)} label="Changes applied per day" height={72} />
              <dl className="act-nums">
                <dt className="ui-num">{week.changes.toLocaleString()}</dt>
                <dd>{week.changes === 1 ? 'change' : 'changes'} applied</dd>
                <dt className="ui-num">{week.undone.toLocaleString()}</dt>
                <dd>{week.undone === 1 ? 'change' : 'changes'} undone</dd>
                <dt className="ui-num">{week.failed.toLocaleString()}</dt>
                <dd>failed {week.failed === 1 ? 'change' : 'changes'}</dd>
              </dl>
            </Card>
            <Card pad>
              <h2 className="v2-card-h">
                <Icon name="shieldCheck" size={16} /> How changes happen
              </h2>
              <p className="ui-muted act-how">
                Every change is a plan you approve. Only the applier carries it out, by renaming; nothing is copied over or deleted. Recycled files wait in each place’s Recycle Bin.
              </p>
              <button type="button" className="v2-link accent" onClick={() => go({ view: 'settings', section: 'places' })}>
                Open Recycle Bins
              </button>
            </Card>
          </aside>
        </div>
      </div>
    </>
  );
}
