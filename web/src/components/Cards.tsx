// Cards inside a conversation: a plan or an action plan Claude proposed (with Approve), and a download question (consent).
// Both answers need a signed-in session in the app: the agent can ask, it can never answer.
import { KeyForm, type IntegrationRow } from './IntegrationsSettings';
import { SafetyFacts } from './SafetyFacts';
import { useEffect, useState } from 'react';
import { Icon } from '../icons';
import { toolEvents, useStore } from '../store';
import { fmtBytes } from '../util';

interface PlanInfo {
  id: string;
  title: string | null;
  state: string;
  sha256: string;
  ops: number;
  approved: boolean;
  folder: string | null;
  counts?: Record<string, number>;
  text?: string;
  result?: { status: string; counts?: Record<string, number> } | null;
}

const STATE_TEXT: Record<string, string> = {
  proposed: 'Waiting for your approval',
  approved: 'Approved: the applier will apply it',
  applying: 'Applying…',
  applied: 'Applied',
  partial: 'Applied, with some items skipped',
  refused: 'The applier refused it',
  undone: 'Undone',
};

/** A plan Claude proposed (afs propose): its counts, and Approve (bound to the sha256 shown). */
export function ProposalCard({ planId }: { planId: string }) {
  const [p, setP] = useState<PlanInfo | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () =>
    fetch(`/api/v1/plans/${planId}`)
      .then((r) => r.json())
      .then((d: { plan?: PlanInfo; error?: string }) => (d.plan ? setP(d.plan) : setErr(d.error ?? 'not found')))
      .catch(() => setErr('Could not load the plan'));
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 4000);
    return () => clearInterval(t);
  }, [planId]);
  const approve = async () => {
    if (!p) return;
    setBusy(true);
    setErr('');
    try {
      const r = await fetch(`/api/v1/plans/${planId}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sha256: p.sha256 }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Could not approve');
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not approve');
    } finally {
      setBusy(false);
    }
  };
  if (err && !p) return <div className="card-x card-err">Plan {planId}: {err}</div>;
  if (!p) return <div className="card-x"><span className="spinner" /></div>;
  const counts = Object.entries(p.counts ?? {}).map(([k, v]) => `${v} ${k}`).join(', ');
  return (
    <div className="card-x card-plan">
      <div className="card-x-head">
        <Icon name="sparkle" size={13} />
        <b>{p.title || `Plan ${p.id}`}</b>
      </div>
      <div className="card-x-body">
        <span className="mono">{p.id}</span> · {p.ops} change{p.ops === 1 ? '' : 's'}
        {counts ? ` (${counts})` : ''}
        {p.folder ? <> · in <span className="mono">{p.folder}</span></> : null}
      </div>
      {(p.state === 'proposed' || p.state === 'approved') && <SafetyFacts planId={p.id} />}
      <div className="card-x-foot">
        <span className={'card-x-state st-' + p.state}>{STATE_TEXT[p.state] ?? p.state}</span>
        {p.state === 'proposed' && (
          <button className="btn primary" disabled={busy} onClick={() => void approve()} title={`Approve plan ${p.id} (sha256 ${p.sha256.slice(0, 12)}…)`}>
            <Icon name="check" size={13} /> Approve
          </button>
        )}
      </div>
      {err && <div className="sheet-warn">{err}</div>}
    </div>
  );
}

interface ActionPlanInfo {
  id: string;
  sha256: string;
  state: string;
  body: { title: string; ops: { op: string; integration: string; path: string }[] };
  result: { sent?: { path: string }[]; problems?: ({ path?: string; error?: string } | string)[] } | null;
}

const ACTION_STATE_TEXT: Record<string, string> = {
  proposed: 'Waiting for your approval',
  approved: 'Approved: sending…',
  running: 'Sending…',
  done: 'Sent',
  partial: 'Sent, with problems',
  failed: 'Not sent',
};

/** An action plan Claude proposed (afs send-to): the files and the service, and Approve (bound to the sha256). */
export function ActionProposalCard({ planId }: { planId: string }) {
  const [p, setP] = useState<ActionPlanInfo | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () =>
    fetch(`/api/v1/action-plans/${planId}`)
      .then((r) => r.json())
      .then((d: { action_plan?: ActionPlanInfo; error?: string }) => (d.action_plan ? setP(d.action_plan) : setErr(d.error ?? 'not found')))
      .catch(() => setErr('Could not load the action plan'));
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 4000);
    return () => clearInterval(t);
  }, [planId]);
  const approve = async () => {
    if (!p) return;
    setBusy(true);
    setErr('');
    try {
      const r = await fetch(`/api/v1/action-plans/${planId}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sha256: p.sha256 }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Could not approve');
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not approve');
    } finally {
      setBusy(false);
    }
  };
  if (err && !p) return <div className="card-x card-err">Action plan {planId}: {err}</div>;
  if (!p) return <div className="card-x"><span className="spinner" /></div>;
  const ops = p.body.ops;
  const to = [...new Set(ops.map((o) => o.integration))].join(', ');
  return (
    <div className="card-x card-plan">
      <div className="card-x-head">
        <Icon name="sparkle" size={13} />
        <b>{p.body.title || `Action plan ${p.id}`}</b>
      </div>
      <div className="card-x-body">
        <span className="mono">{p.id}</span> · send {ops.length} file{ops.length === 1 ? '' : 's'} to {to}. Nothing on your volumes changes.
        <ul className="card-x-list">
          {ops.slice(0, 8).map((o) => (
            <li key={o.path} className="mono">{o.path.split('/').pop()}</li>
          ))}
          {ops.length > 8 && <li>and {ops.length - 8} more</li>}
        </ul>
        {p.result?.problems?.slice(0, 3).map((x, i) => (
          <div key={i} className="sheet-warn">
            {typeof x === 'string' ? x : `${(x.path ?? '').split('/').pop()}: ${x.error ?? 'not sent'}`}
          </div>
        ))}
      </div>
      <div className="card-x-foot">
        <span className={'card-x-state st-' + p.state}>{ACTION_STATE_TEXT[p.state] ?? p.state}</span>
        {p.state === 'proposed' && (
          <button className="btn primary" disabled={busy} onClick={() => void approve()} title={`Approve action plan ${p.id} (sha256 ${p.sha256.slice(0, 12)}…)`}>
            <Icon name="check" size={13} /> Approve
          </button>
        )}
      </div>
      {err && <div className="sheet-warn">{err}</div>}
    </div>
  );
}

interface Entry {
  id: string;
  kind: 'model' | 'tool';
  title: string;
  size: number;
  licence: string;
  source_host: string;
  source: string;
  unlocks: string[];
  entry_sha256: string;
}
export interface Install {
  id: number;
  kind: string;
  entry_id: string;
  state: string;
  reason: string | null;
  evidence: Record<string, unknown> | null;
  progress: number | null;
  result: { error?: string; receipt?: { version?: string; source?: string } } | null;
  requested_by: { kind: string; id: string } | null;
  entry: Entry | null;
  /** The host applier service's run of the installer (since it was handed this request). */
  run?: { at: number; state: 'starting' | 'running' | 'exited'; error?: string } | null;
  /** The command to run on the host when the app can't install it itself. */
  host_command?: string;
  runner_online?: boolean;
}

const INSTALL_STATE: Record<string, string> = {
  pending: 'Waiting for your answer',
  approved: 'Approved, not installed yet',
  installing: 'Downloading and verifying…',
  done: 'Installed',
  failed: 'Failed',
  declined: 'Not now',
  never: 'Never ask again',
  remove: 'Removal requested',
  removed: 'Removed',
};

/** The comparison an agent measured (the photo model's shadow run), in plain numbers. */
function Evidence({ ev }: { ev: Record<string, unknown> }) {
  const lines = Array.isArray(ev.lines) ? (ev.lines as string[]) : [];
  return (
    <div className="card-x-evidence">
      {typeof ev.summary === 'string' && <p>{ev.summary}</p>}
      {lines.length > 0 && (
        <ul>
          {lines.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A download question: what, how big, from where, under which licence, what it unlocks. "Download" (the admin's
 * yes) starts the installer on the host through the applier service; the card follows its progress and shows
 * the host command only when the app can't run it. */
export function ConsentCard({ install, installId, onChange }: { install?: Install; installId?: number; onChange?: () => void }) {
  const [r, setR] = useState<Install | null>(install ?? null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const runnerLive = useStore((s) => s.installRunner);
  const id = installId ?? install?.id;
  const load = () =>
    fetch('/api/v1/tools/installs')
      .then((x) => x.json())
      .then((d: { installs: Install[] }) => setR(d.installs.find((i) => i.id === id) ?? null))
      .catch(() => setErr('Could not load the request'));
  useEffect(() => {
    if (install) setR(install);
    else void load();
  }, [install, installId]);
  useEffect(() => {
    // Live: the installer reports progress and its result as it goes.
    const on = (d: { id?: number }) => (d.id == null || d.id === id) && void load();
    toolEvents.add(on);
    return () => void toolEvents.delete(on);
  }, [id]);
  const post = async (url: string, body: unknown) => {
    setBusy(true);
    setErr('');
    try {
      const x = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const d = await x.json();
      if (!x.ok) throw new Error(d.error || 'Could not save');
      if (d.install) setR(d.install);
      onChange?.();
      return d;
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
      return null;
    } finally {
      setBusy(false);
    }
  };
  const decide = (decision: 'approved' | 'declined' | 'never') => r && post(`/api/v1/tools/installs/${r.id}/decide`, { decision });
  const runNow = () => r && post(`/api/v1/tools/installs/${r.id}/run`, {});
  const again = () => r && post('/api/v1/tools/installs', { entry_id: r.entry_id, decision: 'approved', reason: 'tried again from the card' });
  if (!r) return err ? <div className="card-x card-err">{err}</div> : null;
  const e = r.entry;
  const runner = runnerLive || !!r.runner_online;
  const starting = r.state === 'approved' && r.run && r.run.state !== 'exited';
  const stateText =
    r.state === 'approved'
      ? starting
        ? 'Starting the installer on the host…'
        : runner
          ? 'Approved, not installed yet'
          : 'Approved: waiting for the installer'
      : INSTALL_STATE[r.state] ?? r.state;
  const hostCmd = r.host_command ?? `afs tools install ${r.entry_id}`;
  const showCommands = r.state === 'failed' || (r.state === 'approved' && !runner);
  return (
    <div className="card-x card-consent">
      <div className="card-x-head">
        <Icon name="key" size={13} />
        <b>Download {e?.title ?? r.entry_id}?</b>
      </div>
      {e && (
        <div className="card-x-body">
          {fmtBytes(e.size)} from <span className="mono">{e.source_host}</span> · {e.licence}
          <br />
          Unlocks: {e.unlocks.join(', ')}. Checksum pinned in the repo (sha256 per file); nothing else is downloaded.
        </div>
      )}
      {r.reason && <p className="p-muted">Why: {r.reason}</p>}
      {r.evidence && <Evidence ev={r.evidence} />}
      {r.state === 'installing' && (
        <div className="p-progress-bar small" aria-label="Download progress">
          <span style={{ width: `${Math.max(3, r.progress ?? 0)}%` }} />
        </div>
      )}
      <div className="card-x-foot">
        <span className={'card-x-state st-' + r.state}>
          {(starting || r.state === 'installing') && <span className="spinner xs" />} {stateText}
          {r.state === 'installing' && r.progress != null ? ` ${r.progress}%` : ''}
          {r.state === 'failed' && r.result?.error ? `: ${r.result.error}` : ''}
          {r.state === 'done' && r.result?.receipt?.version ? ` (${String(r.result.receipt.version).slice(0, 12)}, sha256 verified)` : ''}
        </span>
        {r.state === 'pending' && (
          <span className="card-x-buttons">
            <button className="btn primary" disabled={busy} onClick={() => void decide('approved')}>
              Download
            </button>
            <button className="btn" disabled={busy} onClick={() => void decide('declined')}>
              Not now
            </button>
            <button className="btn ghost" disabled={busy} onClick={() => void decide('never')}>
              Never ask
            </button>
          </span>
        )}
        {r.state === 'approved' && runner && !starting && (
          <button className="btn primary" disabled={busy} onClick={() => void runNow()} title="Run the installer on the host now (your approval is on file)">
            Install now
          </button>
        )}
        {r.state === 'failed' && (
          <button className="btn" disabled={busy} onClick={() => void again()} title="Ask and approve again, then run the installer">
            Try again
          </button>
        )}
      </div>
      {showCommands && (
        <p className="p-muted">
          {r.state === 'failed' ? 'Or on the host' : 'The host applier service is not running, so the app cannot install it. On the host'}: <code>{hostCmd}</code> (or{' '}
          <code>docker compose run --rm installer</code> in the stack folder).
        </p>
      )}
      {err && <div className="sheet-warn">{err}</div>}
    </div>
  );
}

/** A key card in a conversation: Claude asked for a key; it goes straight to the app's key store. */
export function IntegrationKeyCard({ id }: { id: string }) {
  const [row, setRow] = useState<IntegrationRow | null>(null);
  const [err, setErr] = useState('');
  const load = () =>
    fetch('/api/v1/integrations')
      .then((x) => x.json())
      .then((d: { integrations: IntegrationRow[] }) => setRow(d.integrations.find((r) => r.id === id) ?? null))
      .catch(() => setErr('Could not load the integration'));
  useEffect(() => {
    void load();
  }, [id]);
  if (!row) return err ? <div className="card-x card-err">{err}</div> : null;
  return (
    <div className="card-x card-consent">
      <div className="card-x-head">
        <Icon name="key" size={13} />
        <b>A key for {row.title}?</b>
      </div>
      <div className="card-x-body">{row.unlocks}</div>
      {row.key.set ? (
        <div className="card-x-foot">
          <span className="card-x-state st-done">Key set{row.state === 'enabled' ? '; enabled' : ''}.</span>
        </div>
      ) : (
        <KeyForm
          row={row}
          onDone={() => {
            if (row.state === 'found') void fetch(`/api/v1/integrations/${row.id}/enable`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(load);
            else void load();
          }}
        />
      )}
    </div>
  );
}

