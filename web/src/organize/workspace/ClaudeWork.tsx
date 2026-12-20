// Claude for this organization (Claude-first wave 2, WP-C14a; CLAUDE-ENGINE.md §6, §8; DECISIONS 1-5): the consent
// card (what Claude may see here, exactly what is sent, the account-terms line, a preview of what it would receive),
// how thorough with the estimate per depth and an optional limit (none by default), the start that confirms the card
// (nothing is sent before it), the work queue's tasks with what they wait for, the spend so far, "What Claude saw" from
// the ledger, and "What Claude learned" (the library profile) with Correct. It replaces wave 1's thumbnails switch.
import { useEffect, useMemo, useState } from 'react';
import { Icon } from '../../icons';
import { Banner, Button, ByClaude, Chip, ClaudeTag, Dialog, Input, Pill, Segmented, Status, StepList, type Step } from '../../ui';
import type { SpendAmount, SpendV1 } from '../../api';
import type { Organization } from '../../shell/v2store';
import { act, getJ, postJ, putJ, useShared } from './api';
import './claudework.css';

type Level = 'local_only' | 'names' | 'samples' | 'deep';
type Depth = 'quick' | 'thorough' | 'deep';
interface Consent {
  level: Level;
  rev: number;
  source: string;
  capped: { folder: string; why: string }[];
  local_only: string[];
  what: { title: string; sees: string[]; never: string[] };
  terms: string;
  ledger: { line: string; items: number };
}
interface Task {
  id: string;
  kind: string;
  title?: string;
  depth?: Depth;
  state: 'pending' | 'offered' | 'claimed' | 'done' | 'failed' | 'paused' | 'cancelled';
  waiting?: string | null;
  reason?: string | null;
  tier?: 'easy' | 'normal' | 'hard';
  route?: { provider: string; model: string; tier?: string };
  estimate?: SpendAmount;
  spent?: SpendAmount;
  attempts?: number;
  steps?: number;
  updated_at: number;
}
interface Est {
  now: SpendAmount;
  all: SpendAmount;
  kinds: string[];
}
interface WorkView {
  queue: { state: 'running' | 'paused' | 'cancelled' | 'done'; depth: Depth; limit_usd: number | null; consent: { level: Level; rev: number }; started_at: number } | null;
  tasks: Task[];
  summary: { line: string | null } | null;
  spend: SpendV1;
  estimates: { counts: { images: number; documents: number; other: number }; by_depth: Record<Depth, Est>; priced: boolean };
  limits: { organization: number | null; day: number | null; run: number | null };
  kinds: Record<string, { title: string; available: boolean; wave: string | null }>;
  routing: { provider_title: string; tiers: { tier: string; model: string; on: boolean }[]; easy_gate: { passed: boolean | null } };
}
interface LedgerRow {
  id: number;
  derivative: string;
  item: string | null;
  file: string | null;
  agent: string | null;
  task: string | null;
  consent_level: string;
  bytes: number;
  tokens: number;
  at: number;
}

const usd = (x: number | null | undefined) => (x == null ? '—' : `$${x < 1 ? x.toFixed(2) : x.toFixed(x < 10 ? 2 : 0)}`);
const LEVEL_LABEL: Record<Level, string> = { local_only: 'Local only', names: 'Names', samples: 'Samples', deep: 'Deep' };
const DEPTH_HINT: Record<Depth, string> = {
  quick: 'A first look: the folder map and a small sample.',
  thorough: 'The full profile sample (the recommended default).',
  deep: 'Everything Thorough reads, uncapped; for a once-in-a-lifetime archive.',
};
const TASK_STEP: Record<Task['state'], Step['state']> = { pending: 'todo', offered: 'run', claimed: 'run', done: 'done', failed: 'fail', paused: 'wait', cancelled: 'todo' };

/** The organization's consent and work queue (polled while a task is in flight). */
function useWork(org: Organization) {
  const [tick, setTick] = useState(0);
  const [c, setC] = useState<Consent | null>(null);
  const [v, setV] = useState<WorkView | null>(null);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const [cc, r] = await Promise.all([getJ<{ consent: Consent }>(`/api/v1/organizations/${org.id}/consent`), getJ<WorkView>(`/api/v1/organizations/${org.id}/tasks`)]);
        if (!live) return;
        setC(cc.consent);
        setV(r);
        const busy = r.tasks.some((t) => t.state === 'offered' || t.state === 'claimed');
        timer = setTimeout(load, busy ? 4000 : 20000);
      } catch {
        if (live) timer = setTimeout(load, 30000);
      }
    };
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [org.id, tick, org.updated_at]);
  return { consent: c, view: v, refresh: () => setTick((n) => n + 1) };
}

export function ClaudeWork({ org, compact = false }: { org: Organization; compact?: boolean }) {
  const { consent: c, view: v, refresh } = useWork(org);
  const [depth, setDepth] = useState<Depth>('thorough');
  const [limit, setLimit] = useState('');
  const [busy, setBusy] = useState(false);
  const [saw, setSaw] = useState(false);
  const [preview, setPreview] = useState(false);
  const [open, setOpen] = useState(!compact);
  useEffect(() => {
    if (v?.queue?.depth) setDepth(v.queue.depth);
  }, [v?.queue?.depth]);
  if (!c || !v) return <div className="ui-skel cw-skel" aria-hidden="true" />;
  const locked = c.level === 'local_only' && c.capped.length > 0;
  const content = c.level === 'samples' || c.level === 'deep';
  const running = v.queue && (v.queue.state === 'running' || v.queue.state === 'paused');
  const est = v.estimates.by_depth[depth];
  const setLevel = async (level: Level) => {
    setBusy(true);
    await act(() => putJ(`/api/v1/organizations/${org.id}/consent`, { level }), 'Couldn’t change what Claude may see');
    setBusy(false);
    refresh();
  };
  const start = async () => {
    const lim = limit.trim() === '' ? undefined : Number(limit);
    if (lim != null && !(lim >= 0)) return;
    setBusy(true);
    await act(() => postJ(`/api/v1/organizations/${org.id}/tasks`, { depth, confirm: true, ...(lim != null ? { limit_usd: lim } : {}) }), 'Couldn’t start Claude’s work');
    setBusy(false);
    refresh();
  };
  const control = async (action: 'pause' | 'resume' | 'cancel' | 'retry') => {
    setBusy(true);
    await act(() => postJ(`/api/v1/organizations/${org.id}/tasks/control`, { action }), 'Couldn’t change Claude’s work');
    setBusy(false);
    refresh();
  };
  const tasks = v.tasks.filter((t) => t.state !== 'cancelled');
  const steps: Step[] = tasks.map((t) => ({
    state: TASK_STEP[t.state],
    text: (
      <>
        {t.title ?? v.kinds[t.kind]?.title ?? t.kind}
        {t.route && <span className="cw-model"> · {t.route.model} ({t.tier})</span>}
        {t.waiting && <span className="cw-wait"> · {t.waiting}</span>}
        {t.state === 'failed' && t.reason && <span className="cw-wait"> · {t.reason}</span>}
      </>
    ),
    time: t.spent?.usd ? usd(t.spent.usd) : t.estimate?.usd != null ? `~${usd(t.estimate.usd)}` : undefined,
  }));
  const later = Object.entries(v.kinds).filter(([k, x]) => !x.available && k !== 'revise');
  return (
    <section className={'cw' + (compact ? ' compact' : '')} aria-label="Claude for this organization">
      <div className="cw-h">
        <span className="ui-cav sm" aria-hidden="true">
          <Icon name="spark" size={13} />
        </span>
        <h3>Claude for this organization</h3>
        <span className="sp" />
        {compact && (
          <Button size="xs" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Less' : 'More'}
          </Button>
        )}
      </div>
      <p className="cw-line">
        <Status tone={c.level === 'local_only' ? 'off' : content ? 'claude' : 'neutral'}>{LEVEL_LABEL[c.level]}</Status>
        <span className="ui-muted">{c.ledger.line === 'Nothing yet' ? 'Claude has seen nothing here yet.' : `Claude saw ${c.ledger.line}.`}</span>
      </p>
      {v.summary?.line && <p className="cw-line ui-muted">{v.summary.line}</p>}
      {open && (
        <>
          <div className="cw-block">
            <div className="cw-label" id={`cw-level-${org.id}`}>
              What Claude may see here
            </div>
            {locked ? (
              <Banner tone="info" icon="lock" title="Local only">
                {c.capped[0]?.why ?? 'A private place'}: Claude sees nothing of it, not even names. Local models do what they can.
              </Banner>
            ) : (
              <Segmented<Level>
                label="What Claude may see here"
                value={c.level === 'deep' ? 'samples' : c.level}
                onChange={(l) => void setLevel(l)}
                options={[
                  { value: 'local_only', label: 'Local only' },
                  { value: 'names', label: 'Names' },
                  { value: 'samples', label: 'Samples' },
                ]}
              />
            )}
            <ul className="cw-what" aria-label="What is sent">
              {c.what.sees.map((x) => (
                <li key={x}>
                  <Icon name="check" size={12} /> {x}
                </li>
              ))}
              {c.what.never.map((x) => (
                <li key={x} className="never">
                  <Icon name="x" size={12} /> Never: {x}
                </li>
              ))}
            </ul>
            {c.local_only.length > 0 && <p className="cw-fine ui-muted">{c.local_only.length} Local only folder{c.local_only.length === 1 ? '' : 's'} inside: left out entirely.</p>}
            {c.level !== 'local_only' && <p className="cw-fine ui-muted">{c.terms} Deep (redacted text of sensitive documents) is set per place, in Settings → Assistant.</p>}
            {!locked && c.level !== 'local_only' && (
              <Button size="xs" variant="ghost" icon="eye" onClick={() => setPreview(true)}>
                Preview what Claude would receive
              </Button>
            )}
          </div>
          {c.level !== 'local_only' && (
            <div className="cw-block">
              <div className="cw-label">How thorough</div>
              <Segmented<Depth>
                label="How thorough"
                value={depth}
                onChange={setDepth}
                options={[
                  { value: 'quick', label: 'Quick' },
                  { value: 'thorough', label: 'Thorough' },
                  { value: 'deep', label: 'Deep' },
                ]}
              />
              <p className="cw-fine ui-muted">{DEPTH_HINT[depth]}</p>
              <p className="cw-est">
                <Icon name="receipt" size={14} />
                <span>
                  {v.estimates.priced ? (
                    <>
                      Estimate now <b className="ui-num">{usd(est.now.usd)}</b> ({est.kinds.length ? est.kinds.map((k) => v.kinds[k]?.title.toLowerCase() ?? k).join(', ') : 'nothing to do yet'}); every step of the design{' '}
                      <span className="ui-num">
                        {usd(est.all.usd)} ({usd(est.all.low)}–{usd(est.all.high)})
                      </span>
                      . API-equivalent on a subscription.
                    </>
                  ) : (
                    <>
                      Estimate now <b className="ui-num">{(est.now.tokens_in ?? 0).toLocaleString()} tokens</b> ({v.routing.provider_title} reports tokens, not money).
                    </>
                  )}{' '}
                  {v.estimates.counts.images.toLocaleString()} images, {v.estimates.counts.documents.toLocaleString()} documents, {v.estimates.counts.other.toLocaleString()} other.
                </span>
              </p>
              {!running && (
                <div className="cw-limit">
                  <label htmlFor={`cw-lim-${org.id}`}>Limit for this organization</label>
                  <Input id={`cw-lim-${org.id}`} inputMode="decimal" placeholder={v.limits.organization != null ? `$${v.limits.organization}` : 'No limit'} value={limit} onChange={(e) => setLimit(e.target.value.replace(/[^0-9.]/g, ''))} />
                </div>
              )}
              {!running ? (
                <div className="cw-actions">
                  <Button variant="claude" icon="spark" disabled={busy || !est.kinds.length} onClick={() => void start()}>
                    {content ? 'Let Claude read samples and start' : 'Start with names only'}
                  </Button>
                  <span className="cw-fine ui-muted">{content ? 'Starting confirms this card: nothing is sent before.' : 'Claude sees names, counts and dates only.'}</span>
                </div>
              ) : null}
            </div>
          )}
          {tasks.length > 0 && (
            <div className="cw-block">
              <div className="cw-label">Claude’s work here</div>
              <StepList steps={steps} />
              {later.length > 0 && <p className="cw-fine ui-muted">Later steps ({later.map(([, x]) => x.title.toLowerCase()).join(', ')}) come in the next waves.</p>}
              <div className="cw-actions">
                {v.queue?.state === 'running' && (
                  <Button size="sm" variant="ghost" icon="pause" disabled={busy} onClick={() => void control('pause')}>
                    Pause
                  </Button>
                )}
                {v.queue?.state === 'paused' && (
                  <Button size="sm" variant="secondary" icon="play" disabled={busy} onClick={() => void control('resume')}>
                    Resume
                  </Button>
                )}
                {tasks.some((t) => t.state === 'failed') && (
                  <Button size="sm" variant="secondary" icon="refresh" disabled={busy} onClick={() => void control('retry')}>
                    Try again
                  </Button>
                )}
                {running && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void control('cancel')}>
                    Stop
                  </Button>
                )}
              </div>
            </div>
          )}
          {tasks.some((t) => ['review', 'audit'].includes(t.kind) && t.state === 'done') && <ReviewResults org={org} />}
          <SpendLine org={org} v={v} onChange={refresh} />
          <div className="cw-actions">
            <Button size="xs" variant="ghost" icon="eye" onClick={() => setSaw(true)}>
              What Claude saw
            </Button>
          </div>
        </>
      )}
      <SawDialog org={org} open={saw} onClose={() => setSaw(false)} />
      <PreviewDialog org={org} open={preview} onClose={() => setPreview(false)} />
    </section>
  );
}

interface Results {
  review: { reviewed: number; auto: number; label: number; ask: number; sensitive: number };
  audit: { checked: number; right: number; interval: [number, number] | null; per_100: number | null; line: string | null };
}

/** What Claude's reviews changed, and the audit: "96 of 100 checked placements were right (90–98 %)" (WP-C9). */
function ReviewResults({ org }: { org: Organization }) {
  const [r, setR] = useState<Results | null>(null);
  useEffect(() => {
    let live = true;
    getJ<Results>(`/api/v1/organizations/${org.id}/review`)
      .then((x) => live && setR(x))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [org.id, org.updated_at]);
  if (!r || (!r.review.reviewed && !r.audit.checked)) return null;
  const rv = r.review;
  const au = r.audit;
  const good = au.interval ? au.interval[0] >= 0.9 : false;
  return (
    <div className="cw-block cw-review" aria-label="What Claude checked">
      <div className="cw-label">What Claude checked</div>
      {rv.reviewed > 0 && (
        <p className="cw-line">
          <Icon name="eye" size={13} />
          <span>
            Looked at <b className="ui-num">{rv.reviewed}</b> hard {rv.reviewed === 1 ? 'item' : 'items'}: {rv.auto} as proposed, {rv.label} moved to what they show
            {rv.ask ? `, ${rv.ask} to ask you` : ''}
            {rv.sensitive ? `, ${rv.sensitive} kept away from Claude (sensitive)` : ''}.
          </span>
        </p>
      )}
      {au.checked > 0 && au.line && (
        <p className="cw-line">
          <Pill tone={good ? 'ok' : 'warn'} icon={good ? 'circleCheck' : 'warning'}>
            {au.right} of {au.checked} right
          </Pill>
          <span className="ui-muted">
            checked blind: random placements, without the folder they were given{au.interval ? ` (95 % interval ${Math.round(au.interval[0] * 100)}–${Math.round(au.interval[1] * 100)} %)` : ''}
          </span>
        </p>
      )}
    </div>
  );
}

function SpendLine({ org, v, onChange }: { org: Organization; v: WorkView; onChange: () => void }) {
  const [edit, setEdit] = useState(false);
  const [val, setVal] = useState('');
  const sp = v.spend.spent;
  const lim = v.limits.organization;
  const save = async (x: number | null) => {
    await act(() => putJ(`/api/v1/organizations/${org.id}/budget`, { limit_usd: x }), 'Couldn’t change the limit');
    setEdit(false);
    onChange();
  };
  return (
    <div className="cw-block cw-spend">
      <p className="cw-line">
        <span>
          Spent <b className="ui-num">{usd(sp.usd ?? 0)}</b>
          {sp.runs ? ` in ${sp.runs} run${sp.runs === 1 ? '' : 's'}` : ''}
          {v.spend.api_equivalent && (sp.usd ?? 0) > 0 ? ' (API-equivalent)' : ''} · {lim == null ? 'no limit' : `limit ${usd(lim)}`}
        </span>
        <span className="sp" />
        {!edit && (
          <Button size="xs" variant="ghost" onClick={() => setEdit(true)}>
            {lim == null ? 'Set a limit' : 'Change'}
          </Button>
        )}
      </p>
      {edit && (
        <div className="cw-limit">
          <Input inputMode="decimal" aria-label="Limit for this organization, in dollars" placeholder="No limit" value={val} onChange={(e) => setVal(e.target.value.replace(/[^0-9.]/g, ''))} />
          <Button size="xs" variant="secondary" disabled={!val || !(Number(val) >= 0)} onClick={() => void save(Number(val))}>
            Save
          </Button>
          {lim != null && (
            <Button size="xs" variant="ghost" onClick={() => void save(null)}>
              No limit
            </Button>
          )}
          <Button size="xs" variant="ghost" onClick={() => setEdit(false)}>
            Cancel
          </Button>
        </div>
      )}
    </div>
  );
}

const DERIV: Record<string, string> = { sheet: 'Contact sheet', sheet_tile: 'Thumbnail', snippet: 'Redacted snippet', folder_map: 'Folder map', face_crop: 'Face crop', transcript_excerpt: 'Transcript excerpt' };

/** "What Claude saw" from the ledger: the summary in words and every row (what, which item, when, at which level). */
function SawDialog({ org, open, onClose }: { org: Organization; open: boolean; onClose: () => void }) {
  const [d, setD] = useState<{ summary: { line: string; by_derivative: Record<string, { rows: number; items: number }> }; rows: LedgerRow[] } | null>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    getJ<typeof d>(`/api/v1/organizations/${org.id}/ledger?limit=500`).then((r) => live && setD(r), () => {});
    return () => {
      live = false;
    };
  }, [open, org.id]);
  const rows = useMemo(() => (d?.rows ?? []).filter((r) => r.derivative !== 'sheet_tile').slice(-200).reverse(), [d]);
  return (
    <Dialog
      open={open}
      title="What Claude saw here"
      onClose={onClose}
      actions={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      {!d ? (
        <p className="ui-muted">Loading…</p>
      ) : (
        <div className="cw-saw" tabIndex={0} role="region" aria-label="Everything Claude was given here">
          <p>
            <b>{d.summary.line === 'Nothing yet' ? 'Nothing yet.' : d.summary.line}.</b> Every derivative an agent was given is listed here; originals are never sent.
          </p>
          {rows.length > 0 && (
            <table className="cw-saw-t">
              <thead>
                <tr>
                  <th scope="col">What</th>
                  <th scope="col">Item</th>
                  <th scope="col">By</th>
                  <th scope="col">Level</th>
                  <th scope="col">When</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td>
                      {DERIV[r.derivative] ?? r.derivative}
                      {r.derivative === 'sheet' && d.summary.by_derivative.sheet_tile ? '' : ''}
                    </td>
                    <td className="ui-num">{r.item ?? r.file ?? '—'}</td>
                    <td>{r.agent === 'interactive' ? 'your session' : r.agent ?? '—'}</td>
                    <td>{LEVEL_LABEL[r.consent_level as Level] ?? r.consent_level}</td>
                    <td className="ui-num">{new Date(r.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </Dialog>
  );
}

/** What an agent would receive at Samples: one sheet and one redacted snippet, rendered with the agent's gates (never sent). */
function PreviewDialog({ org, open, onClose }: { org: Organization; open: boolean; onClose: () => void }) {
  const [p, setP] = useState<{ sheet: string | null; snippet: string | null } | null | 'loading'>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setP('loading');
    getJ<{ preview: { sheet: string | null; snippet: string | null } | null }>(`/api/v1/organizations/${org.id}/consent/preview`).then(
      (r) => live && setP(r.preview),
      () => live && setP(null),
    );
    return () => {
      live = false;
    };
  }, [open, org.id]);
  return (
    <Dialog
      open={open}
      title="What Claude would receive at Samples"
      onClose={onClose}
      actions={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      {p === 'loading' ? (
        <p className="ui-muted">Rendering a preview here (nothing is sent)…</p>
      ) : !p ? (
        <p className="ui-muted">No preview: nothing here an agent could be shown.</p>
      ) : (
        <div className="cw-preview">
          <p className="ui-muted">This is rendered here, with the same rules an agent gets; it is not sent and not in “What Claude saw”.</p>
          {p.sheet && <img src={`data:image/jpeg;base64,${p.sheet}`} alt="A contact sheet of numbered thumbnails, as Claude would get it" />}
          {p.snippet && <pre className="cw-snippet">{p.snippet}</pre>}
        </div>
      )}
    </Dialog>
  );
}

// ------------------------------------------------------------------ What Claude learned (the library profile)

interface Person {
  id: string;
  label: string;
  role?: string;
  confirm?: boolean;
  source?: string;
}
interface Entity {
  id: string;
  type: string;
  name: string;
  aliases?: string[];
  domain?: string;
  confirm?: boolean;
}
interface ProfileV1 {
  summary: string;
  people?: Person[];
  entities?: Entity[];
  projects?: { id: string; name: string; window?: string[] }[];
  domains?: Record<string, number>;
  conventions?: { date?: string; case?: string; separator?: string; existing_top?: string[]; jd?: boolean; para?: boolean };
  patterns?: { id: string; family: string; fit: number; why: string }[];
  observations?: { text: string }[];
}
interface ProfileRes {
  profile: { rev: number; profile: ProfileV1; author: string; model: { provider: string; model: string; tier?: string } | null; at: number } | null;
  consent: { level: Level };
}

export function Learned({ org }: { org: Organization }) {
  const { data, reload } = useShared<ProfileRes>(`/api/v1/organizations/${org.id}/profile`);
  const [ren, setRen] = useState<{ target: 'person' | 'entity'; id: string; label: string } | null>(null);
  const [merge, setMerge] = useState<string | null>(null);
  if (!data) return null;
  if (data.consent.level === 'local_only')
    return (
      <section className="cw" aria-label="What Claude learned">
        <ByClaude>What Claude learned</ByClaude>
        <p className="cw-fine ui-muted">Local only: Claude isn’t used here. What the local models found is in the parts on the left.</p>
      </section>
    );
  const pr = data.profile;
  if (!pr) return null;
  const p = pr.profile;
  const correct = async (target: 'person' | 'entity' | 'project', id: string, action: 'confirm' | 'rename' | 'remove' | 'merge', label?: string, into?: string) => {
    await act(() => postJ(`/api/v1/organizations/${org.id}/profile/correct`, { target, id, action, ...(label ? { label } : {}), ...(into ? { into } : {}) }), 'Couldn’t correct it');
    setRen(null);
    setMerge(null);
    void reload();
  };
  const row = (target: 'person' | 'entity', id: string, label: string, sub: string | null, confirm: boolean | undefined) => (
    <li key={id} className="cw-lrow">
      <span className="t">
        {ren?.id === id ? (
          <Input
           
            aria-label={`New name for ${label}`}
            value={ren.label}
            autoFocus
            onChange={(e) => setRen({ ...ren, label: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && ren.label.trim()) void correct(target, id, 'rename', ren.label.trim());
              if (e.key === 'Escape') setRen(null);
            }}
          />
        ) : (
          <>
            <b>{label}</b>
            {sub && <span className="ui-muted"> · {sub}</span>}
            {confirm ? <Chip className="cw-chip">to confirm</Chip> : <Pill tone="ok">confirmed</Pill>}
          </>
        )}
      </span>
      <span className="a">
        {confirm && (
          <Button size="xs" variant="secondary" onClick={() => void correct(target, id, 'confirm')}>
            Confirm
          </Button>
        )}
        <Button size="xs" variant="ghost" onClick={() => setRen({ target, id, label })}>
          Rename
        </Button>
        {target === 'entity' && (p.entities ?? []).length > 1 && (merge === id ? (
          <select
            className="ui-input cw-merge"
            aria-label={`${label} is the same as`}
            autoFocus
            defaultValue=""
            onChange={(e) => e.target.value && void correct('entity', id, 'merge', undefined, e.target.value)}
            onBlur={() => setMerge(null)}
          >
            <option value="" disabled>
              The same as…
            </option>
            {(p.entities ?? []).filter((x) => x.id !== id).map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        ) : (
          <Button size="xs" variant="ghost" onClick={() => setMerge(id)}>
            Same as…
          </Button>
        ))}
        <Button size="xs" variant="ghost" onClick={() => void correct(target, id, 'remove')} aria-label={`Remove ${label}`}>
          Remove
        </Button>
      </span>
    </li>
  );
  return (
    <section className="cw" aria-label="What Claude learned about this library">
      <div className="cw-h">
        <ClaudeTag icon="spark">What Claude learned</ClaudeTag>
        <span className="sp" />
        <span className="ui-muted cw-fine">
          revision {pr.rev}
          {pr.model ? ` · ${pr.model.model}` : ''}
        </span>
      </div>
      <p className="cw-summary">{p.summary}</p>
      {(p.people ?? []).length > 0 && (
        <>
          <div className="cw-label">People</div>
          <ul className="cw-list">{p.people!.map((x) => row('person', x.id, x.label, x.role ?? null, x.confirm))}</ul>
        </>
      )}
      {(p.entities ?? []).length > 0 && (
        <>
          <div className="cw-label">Banks, employers, schools and others</div>
          <ul className="cw-list">{p.entities!.map((x) => row('entity', x.id, x.name, [x.type, x.domain, (x.aliases ?? []).length ? `also “${x.aliases!.slice(0, 2).join('”, “')}”` : null].filter(Boolean).join(' · '), x.confirm))}</ul>
        </>
      )}
      {(p.projects ?? []).length > 0 && (
        <>
          <div className="cw-label">Projects</div>
          <ul className="cw-list">
            {p.projects!.map((x) => (
              <li key={x.id} className="cw-lrow">
                <span className="t">
                  <b>{x.name}</b>
                  {x.window && <span className="ui-muted ui-num"> · {x.window.join('–')}</span>}
                </span>
                <span className="a">
                  <Button size="xs" variant="ghost" onClick={() => void correct('project', x.id, 'remove')} aria-label={`Remove ${x.name}`}>
                    Remove
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {p.domains && Object.keys(p.domains).length > 0 && (
        <p className="cw-chips">
          {Object.entries(p.domains)
            .sort((a, b) => b[1] - a[1])
            .map(([k, x]) => (
              <Chip key={k}>
                {k} {Math.round(x * 100)} %
              </Chip>
            ))}
        </p>
      )}
      {p.conventions && (
        <p className="cw-fine ui-muted">
          Your conventions: {[p.conventions.date && `dates ${p.conventions.date}`, p.conventions.case && `${p.conventions.case} case`, p.conventions.existing_top?.length && `top folders ${p.conventions.existing_top.slice(0, 5).join(', ')}`, p.conventions.jd && 'Johnny.Decimal', p.conventions.para && 'PARA'].filter(Boolean).join(' · ') || '—'}
        </p>
      )}
      {(p.patterns ?? []).length > 0 && <p className="cw-fine ui-muted">Fits: {p.patterns!.slice(0, 3).map((x) => `${x.id} ${x.family} (${Math.round(x.fit * 100)} %): ${x.why}`).join('; ')}</p>}
      {(p.observations ?? []).slice(0, 4).map((x, i) => (
        <p key={i} className="cw-fine">
          {x.text}
        </p>
      ))}
      <p className="cw-fine ui-muted">Names Claude proposes are used for folders only after you confirm them. People and banks you confirm here are known in your other organizations too.</p>
    </section>
  );
}
