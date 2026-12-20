// Settings: sign-in, the agent (who applies changes), which volumes the browser shows, and what the
// question stack learned.
import { useEffect, useState } from 'react';
import type React from 'react';
import { signOut, useAuthStatus } from '../auth';
import { setShell } from '../shellpref';
import { Icon } from '../icons';
import { set, useStore } from '../store';
import { fmtBytes, shortPath } from '../util';
import { withCode } from '../questions/QuestionStack';
import { forgetRule, listRules, openQuestions, resetRules, useQ, type Rule } from '../questions/qstore';
import { ToolsSettings } from './ToolsSettings';
import { IntegrationsSettings } from './IntegrationsSettings';

export function Settings({ extra }: { extra?: React.ReactNode }) {
  const open = useStore((s) => s.settingsOpen);
  if (!open) return null;
  return (
    <div className="sheet-layer" onMouseDown={() => set({ settingsOpen: false })}>
      <div className="sheet settings" role="dialog" aria-label="Settings" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === 'Escape' && set({ settingsOpen: false })}>
        <div className="sheet-head">
          <span className="sheet-icon">
            <Icon name="settings" size={15} />
          </span>
          <div className="sheet-title">
            <strong>Settings</strong>
            <span className="sheet-sub">Agentic Filesystem on this server</span>
          </div>
          <button className="icon-btn sm" onClick={() => set({ settingsOpen: false })} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        <NewDesign />
        <Account />
        <AgentSettings />
        <RunnerSettings />
        <ToolsSettings />
        <IntegrationsSettings />
        <Volumes />
        <Learned />
        {extra}
      </div>
    </div>
  );
}

/** The rollout switch (decision 10): the new design is the default since wave 4; this design stays one release as the
 * fallback, and this button goes back to the new one. */
function NewDesign() {
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <section className="settings-sec new-design">
      <h4>The new design</h4>
      <p>
        You are using the previous design, kept for one release. The new one has Home, one Organize flow for photos and files, an Activity list and a
        Settings page; everything you do here works there too.
      </p>
      <div className="settings-row">
        <button
          className="btn primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            const e = await setShell('v2');
            setBusy(false);
            if (e) setErr(e);
            else location.reload();
          }}
        >
          <Icon name="sparkle" size={13} /> Use the new design
        </button>
      </div>
      {err && <div className="sheet-warn">{err}</div>}
    </section>
  );
}

function Account() {
  const st = useAuthStatus();
  return (
    <section className="settings-sec">
      <h4>Sign-in</h4>
      {!st && <span className="spinner" />}
      {st?.enabled && (
        <>
          <p>A password protects this app. Sessions are cookies on each device; signing out everywhere ends all of them.</p>
          <div className="settings-row">
            <button className="btn" onClick={() => void signOut(false)}>
              <Icon name="logout" size={13} /> Sign out
            </button>
            <button className="btn ghost" onClick={() => void signOut(true)}>
              Sign out everywhere
            </button>
          </div>
        </>
      )}
      {st?.open && (
        <p>
          No password is set, so anyone on the LAN can use this app. To add one, run <code>bin/afs set-password</code> in the stack folder on the
          host, then <code>docker compose up -d</code>.
        </p>
      )}
    </section>
  );
}

interface SettingRow {
  key: string;
  value: unknown;
  source: string;
  locked: boolean;
  ui_editable: boolean;
}

/** Settings -> Agent: "Send every change through Claude" (applier.mode = agent) or apply approved changes directly (auto). */
function AgentSettings() {
  const [row, setRow] = useState<SettingRow | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const applierOnline = useStore((s) => s.applierOnline);
  const agentOnline = useStore((s) => s.agentOnline);
  useEffect(() => {
    fetch('/api/v1/settings')
      .then((r) => r.json())
      .then((d: { settings: SettingRow[] }) => setRow(d.settings.find((x) => x.key === 'applier.mode') ?? null))
      .catch(() => setErr('Could not load the settings'));
  }, []);
  const viaClaude = row?.value === 'agent';
  const toggle = async () => {
    if (!row) return;
    setBusy(true);
    setErr('');
    try {
      const r = await fetch('/api/v1/settings/applier.mode', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value: viaClaude ? 'auto' : 'agent' }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Could not save');
      setRow(d.setting);
      set({ applierMode: d.setting.value === 'agent' ? 'agent' : 'auto' });
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="settings-sec">
      <h4>Agent</h4>
      {!row && !err && <span className="spinner" />}
      {err && <div className="sheet-warn">{err}</div>}
      {row && (
        <>
          <label className={'o-choice' + (viaClaude ? ' on' : '') + (row.locked ? ' off' : '')}>
            <input type="checkbox" checked={viaClaude} disabled={row.locked || busy} onChange={() => void toggle()} />
            <span>Send every change through Claude</span>
          </label>
          <p>
            {viaClaude
              ? 'On: when you approve a change (a drag and drop, a rename, a new folder, moving something to the Recycle Bin, or an organizer’s plan), it goes to Claude, who makes it with the applier and replies in the conversation. Nothing happens while Claude is offline.'
              : 'Off: when you approve a change (a drag and drop, a rename, a new folder, moving something to the Recycle Bin, or an organizer’s plan), the applier makes it straight away and the conversation shows what it did and how to undo it. Claude isn’t needed for that.'}{' '}
            Questions and requests you type always go to Claude. Copies and moves between volumes go to Claude either way.
          </p>
          <p className="p-muted">
            Applier service: {applierOnline ? 'running' : 'not running (approved changes wait until it starts)'} · Claude: {agentOnline ? 'online' : 'offline'}
            {row.locked ? ' · Locked in the stack’s .env (AFS_LOCKED).' : row.source === 'env' ? ' · Set in .env (AFS_APPLIER_MODE); the switch here overrides it.' : ''}
          </p>
        </>
      )}
    </section>
  );
}

/** Settings -> Agent: the background agent (headless runner). On/off is in .env; pause, model and budgets are here. */
function RunnerSettings() {
  const [rows, setRows] = useState<Record<string, SettingRow>>({});
  const [err, setErr] = useState('');
  const modes = useStore((s) => s.agentModes);
  useEffect(() => {
    fetch('/api/v1/settings')
      .then((r) => r.json())
      .then((d: { settings: SettingRow[] }) => setRows(Object.fromEntries(d.settings.filter((x) => x.key.startsWith('agent.')).map((x) => [x.key, x]))))
      .catch(() => setErr('Could not load the settings'));
  }, []);
  const enabled = rows['agent.runner.enabled']?.value === true;
  const paused = rows['agent.runner.paused']?.value === true;
  const setPaused = async (v: boolean) => {
    setErr('');
    const r = await fetch('/api/v1/settings/agent.runner.paused', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: v }) });
    const d = await r.json();
    if (!r.ok) return setErr(d.error || 'Could not save');
    setRows((x) => ({ ...x, 'agent.runner.paused': d.setting }));
  };
  if (!rows['agent.runner.enabled']) return null;
  const v = (k: string) => String(rows[k]?.value ?? '');
  return (
    <section className="settings-sec">
      <h4>Background agent</h4>
      {err && <div className="sheet-warn">{err}</div>}
      {!enabled ? (
        <p>
          Off. When it is on, a background Claude answers requests when no interactive session takes them within {v('agent.interactive_grace_s')} s. It
          runs in its own container with read-only access and can only propose plans for you to approve. Turn it on in the stack’s .env
          (<code>AFS_RUNNER_ENABLED=true</code>, <code>COMPOSE_PROFILES=agent</code> and your own Claude credential).
        </p>
      ) : (
        <>
          <label className={'o-choice' + (paused ? ' on' : '')}>
            <input type="checkbox" checked={paused} onChange={() => void setPaused(!paused)} />
            <span>Pause the background agent</span>
          </label>
          <p className="p-muted">
            Model {v('agent.runner.model')} · up to ${v('agent.runner.max_usd_run')} per request and ${v('agent.runner.max_usd_day')} a day · {v('agent.runner.max_turns')} turns ·{' '}
            {Math.round(Number(v('agent.runner.timeout_s')) / 60)} min · {modes ? `${modes.runner ? 'connected' : 'not connected'}` : ''}
          </p>
        </>
      )}
    </section>
  );
}

/** Settings -> Preferences: what the question stack learned, with Forget and Reset. */
/** The rules Claude has learned; `level` is the heading level of each group (5 under the old settings' h4, 4 in the new design's cards). */
export function Learned({ level = 5 }: { level?: 4 | 5 } = {}) {
  const H = level === 4 ? 'h4' : 'h5';
  const [rules, setRules] = useState<Rule[] | null>(null);
  const [err, setErr] = useState('');
  const [confirm, setConfirm] = useState(false);
  const counts = useQ((q) => q.counts);
  const load = () => listRules().then(setRules, (e) => setErr(e instanceof Error ? e.message : 'Could not load'));
  useEffect(() => {
    void load();
  }, []);
  const groups: [string, Rule[]][] = rules
    ? (['files', 'photos', '*'] as const).map((o) => [o === 'files' ? 'Files organizer' : o === 'photos' ? 'Photos organizer' : 'Everywhere', rules.filter((r) => r.organizer === o)] as [string, Rule[]]).filter(([, r]) => r.length)
    : [];
  return (
    <section className="settings-sec">
      <h4>Preferences: what I’ve learned</h4>
      <p>
        Your answers to questions become rules. Folder rules beat rules for everywhere, and your own answers beat habits I noticed. Rules only shape
        suggestions; nothing is applied until you accept a card and send the plan.
      </p>
      {counts.open > 0 && (
        <div className="settings-row">
          <button className="btn" onClick={() => (set({ settingsOpen: false }), void openQuestions({}))}>
            <Icon name="question" size={13} /> Answer {counts.open} waiting question{counts.open === 1 ? '' : 's'}
          </button>
        </div>
      )}
      {err && <div className="sheet-warn">{err}</div>}
      {!rules && !err && <span className="spinner" />}
      {rules && !rules.length && <p className="p-muted">Nothing learned yet.</p>}
      {groups.map(([label, rs]) => (
        <div key={label} className="learned-group">
          <H>{label}</H>
          <ul className="learned">
            {rs.map((r) => (
              <li key={r.id}>
                <span className="learned-text">{withCode(r.text)}</span>
                <span className="learned-meta">
                  {r.scope === 'folder' && r.folder ? <span className="mono">{shortPath(r.folder, 2)}</span> : 'everywhere'} ·{' '}
                  {r.provenance === 'inferred' ? 'a habit you confirmed' : 'your answer'} · {new Date(r.created_at).toLocaleDateString()}
                </span>
                <button className="btn sm ghost" onClick={() => void forgetRule(r.id).then((ok) => void (ok && load()))}>
                  Forget
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {rules && rules.length > 0 && (
        <div className="settings-row">
          {confirm ? (
            <>
              <span>Forget all {rules.length} rules?</span>
              <button className="btn danger" onClick={() => void resetRules().then(() => (setConfirm(false), load()))}>
                Reset learned behaviour
              </button>
              <button className="btn ghost" onClick={() => setConfirm(false)}>
                Cancel
              </button>
            </>
          ) : (
            <button className="btn ghost" onClick={() => setConfirm(true)}>
              Reset learned behaviour…
            </button>
          )}
        </div>
      )}
    </section>
  );
}

interface VolumeInfo {
  path: string;
  fstype: string;
  source: string;
  network: boolean;
  auto: boolean;
  total: number | null;
  free: number | null;
}
interface VolumesState {
  mode: 'folders' | 'all';
  folders: string[];
  locked: boolean;
  hostMounted: boolean;
  readOnly: boolean;
  roots: string[];
  pending: string[];
  volumes: VolumeInfo[];
  writable: string[];
  hostReason?: string;
  fallback?: string;
  places?: { host_path: string; writable: boolean; recycle: { strategy: string; path: string } | null; read_only: boolean }[];
}

/** Settings -> Volumes: only these folders, or every volume on the host (read-only either way). */
export function Volumes() {
  const [v, setV] = useState<VolumesState | null>(null);
  const [mode, setMode] = useState<'folders' | 'all'>('folders');
  const [folders, setFolders] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    fetch('/api/volumes')
      .then((r) => r.json())
      .then((d: VolumesState) => {
        setV(d);
        setMode(d.mode);
        setFolders(d.folders.join('\n'));
      })
      .catch(() => setErr('Could not load the volumes'));
  }, []);
  const save = async () => {
    setBusy(true);
    setErr('');
    try {
      const r = await fetch('/api/volumes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode, folders: folders.split('\n').map((x) => x.trim()).filter(Boolean) }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Could not save');
      // The server restarts to follow the new places; wait for it, then reload.
      await new Promise((ok) => setTimeout(ok, 1500));
      for (let i = 0; i < 60; i++) {
        if (await fetch('/api/health').then((x) => x.ok, () => false)) break;
        await new Promise((ok) => setTimeout(ok, 1000));
      }
      location.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
      setBusy(false);
    }
  };
  // A volume is writable when one of the writable places sits on it (its deepest containing volume).
  const volOf = (w: string) =>
    (v?.volumes ?? []).filter((x) => x.path === '/' || w === x.path || w.startsWith(x.path + '/')).sort((a, b) => b.path.length - a.path.length)[0]?.path;
  const writableVols = new Set((v?.writable ?? []).map(volOf));
  const dirty = v && (mode !== v.mode || folders.split('\n').map((x) => x.trim()).filter(Boolean).join('\n') !== v.folders.join('\n'));
  return (
    <section className="settings-sec">
      <h4>Volumes</h4>
      {!v && !err && <span className="spinner" />}
      {err && <div className="sheet-warn">{err}</div>}
      {v && (
        <>
          <p>
            What this app shows. The app sees everything read-only{v.readOnly ? ' (checked: every mount is read-only)' : ''}. Approved plans change
            things only in {v.writable.length ? v.writable.join(', ') : 'no volume yet'} (AFS_WRITABLE_VOLUMES in .env). Secrets, dot-folders in homes, /etc
            and /root are listed but never opened.
          </p>
          {v.locked && <p className="p-muted">Locked in the stack’s .env (AFS_LOCKED or AFS_VOLUMES_LOCK): change AFS_VOLUME_MODE and AFS_VOLUME_FOLDERS there.</p>}
          {v.fallback && <p className="p-muted">Showing chosen folders: {v.fallback}.</p>}
          <div className="vol-modes" role="radiogroup">
            <label className={'o-choice' + (mode === 'folders' ? ' on' : '')}>
              <input type="radio" disabled={v.locked} checked={mode === 'folders'} onChange={() => setMode('folders')} />
              <span>Only these folders</span>
            </label>
            <label className={'o-choice' + (mode === 'all' ? ' on' : '') + (!v.hostMounted ? ' off' : '')}>
              <input type="radio" disabled={v.locked || !v.hostMounted} checked={mode === 'all'} onChange={() => setMode('all')} />
              <span>All volumes{!v.hostMounted ? ` (not possible here: ${v.hostReason || 'needs the host’s / mounted at /host'})` : ''}</span>
            </label>
          </div>
          {mode === 'folders' && (
            <textarea className="text-input mono vol-folders" rows={Math.min(6, Math.max(2, folders.split('\n').length))} value={folders} disabled={v.locked} onChange={(e) => setFolders(e.target.value)} placeholder="/srv/media" aria-label="Folders, one per line" />
          )}
          <ul className="vol-list">
            {v.volumes.map((x) => (
              <li key={x.path}>
                <Icon name={x.network ? 'link' : 'drive'} size={13} />
                <span className="mono">{x.path === '/' ? '/ (opens at /home)' : x.path}</span>
                <span className="p-muted">
                  {x.fstype}
                  {x.total ? ` · ${fmtBytes(x.free)} free of ${fmtBytes(x.total)}` : ''}
                  {writableVols.has(x.path) ? ' · approved plans may change things here' : ''}
                </span>
              </li>
            ))}
          </ul>
          <p className="p-muted">
            Showing now: {v.roots.join(', ')}. Saving restarts the app and re-indexes the new places.
          </p>
          {!!v.places?.some((x) => x.writable) && (
            <p className="p-muted">
              Recycled items go to{' '}
              {v.places
                .filter((x) => x.writable && x.recycle)
                .map((x) => x.recycle!.path)
                .join(', ')}
              . Nothing empties them: open one in Files to empty it yourself.
            </p>
          )}
          {!v.locked && (
            <div className="settings-row">
              <button className="btn primary" disabled={!dirty || busy} onClick={() => void save()}>
                {busy ? <span className="spinner xs" /> : null} Save and restart
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
