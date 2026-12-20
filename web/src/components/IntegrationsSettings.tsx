// Settings -> Integrations (docs/integrations.md): services and markers the app found on this machine or
// the LAN, grouped by what they do. Damage-preventing ones come first. A scan only ever finds; the admin
// enables, adds a key (posted straight to the key store, never shown again), opts into writes, or ignores.
import { useEffect, useState } from 'react';
import { Icon } from '../icons';
import { shortPath } from '../util';

export interface IntegrationRow {
  id: string;
  kind: string;
  title: string;
  category: string;
  value: 'D' | 'F';
  state: 'found' | 'enabled' | 'needs_key' | 'degraded' | 'error' | 'ignored';
  found_by: string;
  base_url: string | null;
  evidence: Record<string, unknown>;
  trust: string;
  write_actions: string[];
  allowed_write_actions: string[];
  path_map: { service: string; host: string; rw: boolean }[];
  owned_roots: { host_path: string; label: string }[];
  settings: Record<string, unknown>;
  last_health: { ok: boolean; at: number; status?: number; version?: string; error?: string; detail?: string } | null;
  key: { needed: boolean; set: boolean; set_at: number | null; last_used: number | null; fields: string[] };
  unlocks: string;
  least_privilege: string;
  protective: boolean;
  download: boolean;
  library: boolean;
  detect_only: boolean;
  content_notice: boolean;
  face_notice: boolean;
  protecting: { owned: number; in_use: number };
}
interface Protection {
  host_path: string;
  label: string;
  integration: string;
  client?: string | null;
}
interface ListResponse {
  integrations: IntegrationRow[];
  protections: { owned: Protection[]; in_use: Protection[] };
  last_scan: { at: number; containers: number; actor: string } | null;
  protect_found: boolean;
  catalog: Record<string, { title: string; category: string }>;
}

const CATEGORY: Record<string, string> = {
  platform: 'Platform and ownership', torrent: 'Downloads and seeding', media: 'Libraries', sync: 'Sync', snapshot: 'Snapshots and backups',
  backup: 'Snapshots and backups', surveillance: 'Surveillance', ai: 'Local AI', speech: 'Speech', extract: 'Document extraction',
  photos: 'Photos', documents: 'Documents', notes: 'Notes', other: 'Other',
};
const ORDER = ['platform', 'torrent', 'media', 'sync', 'snapshot', 'surveillance', 'photos', 'documents', 'ai', 'speech', 'extract', 'notes', 'other'];
const STATE: Record<IntegrationRow['state'], string> = {
  found: 'Found', enabled: 'Enabled', needs_key: 'Needs a key', degraded: 'Degraded', error: 'Error', ignored: 'Ignored',
};
const FIELD: Record<string, string> = { api_key: 'API key', token: 'Token', username: 'User name', password: 'Password' };
const when = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleString() : '');

async function call(method: string, url: string, body?: unknown) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || `HTTP ${r.status}`), { code: d.code });
  return d;
}

function howFound(r: IntegrationRow) {
  const e = r.evidence as Record<string, any>;
  if (r.kind === 'docker-mounts') return `Found by the host scan: ${(e.roots ?? []).length} folders that ${e.containers ?? '?'} containers write`;
  if (e.container) return `container ${e.container}${e.image ? ` (${String(e.image).split('@')[0]})` : ''}${e.parent ? ` via ${e.parent}` : ''}`;
  if (e.snap) return `snap ${e.snap} ${e.version ?? ''}`;
  if (e.marker) return `marker ${e.marker}`;
  if (r.found_by === 'env') return 'configured in .env';
  if (r.found_by === 'admin') return 'added by you';
  if (e.port) return `answers on port ${e.port}`;
  return r.found_by;
}

/** The key form: the key goes straight to the app's key store (write-only). */
export function KeyForm({ row, onDone }: { row: IntegrationRow; onDone: (r: IntegrationRow) => void }) {
  const fields = row.key.fields.length ? row.key.fields : ['api_key'];
  const [vals, setVals] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async () => {
    setBusy(true);
    setErr('');
    try {
      const body = Object.fromEntries(Object.entries(vals).filter(([, v]) => v));
      const d = await call('PUT', `/api/v1/integrations/${row.id}/secret`, body);
      setVals({});
      onDone(d.integration);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="int-key">
      <p className="p-muted">{row.least_privilege}</p>
      {fields.map((f) => (
        <label key={f} className="int-field">
          <span>{FIELD[f] ?? f}</span>
          <input
            className="text-input mono"
            type={f === 'username' ? 'text' : 'password'}
            autoComplete="off"
            value={vals[f] ?? ''}
            onChange={(e) => setVals({ ...vals, [f]: e.target.value })}
            aria-label={FIELD[f] ?? f}
          />
        </label>
      ))}
      <div className="settings-row">
        <button className="btn primary" disabled={busy || !Object.values(vals).some(Boolean)} onClick={() => void save()}>
          {busy ? <span className="spinner xs" /> : <Icon name="key" size={13} />} Save key
        </button>
        <span className="p-muted">Stored on the server only; never shown again, never sent to Claude.</span>
      </div>
      {err && <div className="sheet-warn">{err}</div>}
    </div>
  );
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function Card({ r, roots, onChange }: { r: IntegrationRow; roots: Protection[]; onChange: (r: IntegrationRow | null) => void }) {
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  // The Test button's own answer, next to it: a tick and the time, or what failed.
  const [tested, setTested] = useState<{ ok: boolean; at: number; text: string } | null>(null);
  const [keyOpen, setKeyOpen] = useState(false);
  const [showRoots, setShowRoots] = useState(false);
  const [contentAck, setContentAck] = useState(false);
  const host = r.base_url ? (() => { try { return new URL(r.base_url).host; } catch { return r.base_url; } })() : 'this machine';
  const act = async (what: string, body: unknown = {}) => {
    setBusy(what);
    setErr('');
    if (what === 'test') setTested(null);
    try {
      const d = await call('POST', `/api/v1/integrations/${r.id}/${what}`, body);
      if (what === 'test') {
        const h = (d.health ?? {}) as { ok?: boolean; error?: string; status?: number; version?: string; detail?: string };
        setTested(
          h.ok
            ? { ok: true, at: Date.now(), text: h.detail || (h.version ? `version ${h.version}` : 'it answered') }
            : { ok: false, at: Date.now(), text: h.error || (h.status ? `HTTP ${h.status}` : 'no answer') },
        );
      }
      onChange(d.integration ?? null);
    } catch (e) {
      if (what === 'test') setTested({ ok: false, at: Date.now(), text: e instanceof Error ? e.message : 'the test did not run' });
      else setErr(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy('');
    }
  };
  const patch = async (body: unknown) => {
    setBusy('patch');
    setErr('');
    try {
      onChange((await call('PATCH', `/api/v1/integrations/${r.id}`, body)).integration);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy('');
    }
  };
  const enable = (extra: Record<string, unknown> = {}) => act('enable', { ...(r.content_notice ? { content_ack: contentAck } : {}), ...extra });
  const prot = r.protecting.owned + r.protecting.in_use;
  return (
    <div className={`int-card int-${r.state}`}>
      <div className="int-head">
        <b>{r.title}</b>
        <span className={`int-state int-st-${r.state}`}>{STATE[r.state]}</span>
        {r.value === 'D' && <span className="int-tag">prevents damage</span>}
      </div>
      <div className="p-muted int-how">
        {howFound(r)}
        {r.base_url && <> · <span className="mono">{r.base_url}</span></>}
      </div>
      <div className="int-unlocks">{r.unlocks}</div>
      {prot > 0 && (
        <div className="int-protecting">
          <button className="link-btn" onClick={() => setShowRoots(!showRoots)}>
            <Icon name="eye" size={12} /> Protecting {prot} folder{prot === 1 ? '' : 's'}
            {r.state === 'found' && ' (before you confirm: protections only restrict)'}
          </button>
          {showRoots && (
            <ul className="int-roots">
              {roots.slice(0, 60).map((x) => (
                <li key={x.host_path}>
                  <span className="mono">{shortPath(x.host_path, 4)}</span> <span className="p-muted">{x.label}</span>
                </li>
              ))}
              {roots.length > 60 && <li className="p-muted">and {roots.length - 60} more</li>}
            </ul>
          )}
        </div>
      )}
      {r.last_health && r.state !== 'found' && (
        <div className={r.last_health.ok ? 'p-muted' : 'sheet-warn'}>
          {r.last_health.ok
            ? `Healthy${r.last_health.detail ? `: ${r.last_health.detail}` : r.last_health.version ? ` (${r.last_health.version})` : ''}, checked ${when(r.last_health.at)}`
            : `Last check failed: ${r.last_health.error ?? r.last_health.status}`}
          {r.state === 'degraded' && r.download && ' Its download folders are blocked until it answers again (an admin can still choose “apply anyway” on a plan).'}
        </div>
      )}
      {r.key.needed && (r.state === 'enabled' || r.state === 'needs_key' || r.state === 'degraded') && (
        <div className="p-muted">{r.key.set ? `Key set ${when(r.key.set_at)}${r.key.last_used ? ` · last used ${when(r.key.last_used)}` : ''}` : 'No key yet.'}</div>
      )}
      {r.content_notice && r.state === 'found' && (
        <label className="int-notice">
          <input type="checkbox" checked={contentAck} onChange={(e) => setContentAck(e.target.checked)} />
          <span>
            File contents are sent to {r.title} on {host} when the app reads a file it can’t read itself. Protected files (secrets, keys, password
            exports) are never sent.
          </span>
        </label>
      )}
      {r.state === 'enabled' && r.allowed_write_actions.length > 0 && (
        <div className="int-writes">
          {r.allowed_write_actions.map((w) => (
            <label key={w} className="int-notice">
              <input
                type="checkbox"
                checked={r.write_actions.includes(w)}
                disabled={busy === 'patch'}
                onChange={(e) => void patch({ write_actions: e.target.checked ? [...r.write_actions, w] : r.write_actions.filter((x) => x !== w) })}
              />
              <span>
                {w === 'rescan'
                  ? `Ask ${r.title} to rescan after a plan moves something into its folders (off by default; one call per folder)`
                  : `Allow sending documents to ${r.title}, only through an action plan you approve (the files stay until a separate plan recycles them)`}
              </span>
            </label>
          ))}
        </div>
      )}
      {r.face_notice && r.kind === 'immich' && r.state === 'enabled' && (
        <label className="int-notice">
          <input
            type="checkbox"
            checked={!!r.settings.names}
            onChange={(e) => void patch({ settings: { names: e.target.checked, faces_ack: e.target.checked } })}
          />
          <span>
            Show Immich’s people names on matching photos. Immich finds faces with InsightFace models, which are licensed for non-commercial use only.
          </span>
        </label>
      )}
      <div className="settings-row int-buttons">
        {r.state === 'found' && !r.detect_only && (
          <>
            {r.key.needed ? (
              <>
                <button className="btn primary" disabled={!!busy || (r.content_notice && !contentAck)} onClick={() => setKeyOpen(true)}>
                  <Icon name="key" size={13} /> Enable with key…
                </button>
                <button className="btn" disabled={!!busy} onClick={() => void enable({ without_key: true })}>
                  Use without key
                </button>
              </>
            ) : (
              <button className="btn primary" disabled={!!busy || (r.content_notice && !contentAck)} onClick={() => void enable()}>
                Enable
              </button>
            )}
            <button className="btn ghost" disabled={!!busy} onClick={() => void act('ignore')}>
              Ignore
            </button>
          </>
        )}
        {r.state === 'found' && r.detect_only && (
          <button className="btn ghost" disabled={!!busy} onClick={() => void act('ignore')}>
            Ignore
          </button>
        )}
        {r.state === 'needs_key' && (
          <>
            <button className="btn primary" onClick={() => setKeyOpen(!keyOpen)}>
              <Icon name="key" size={13} /> Add key…
            </button>
            <button className="btn" disabled={!!busy} onClick={() => void act('disable')}>
              Disable
            </button>
          </>
        )}
        {(r.state === 'enabled' || r.state === 'degraded' || r.state === 'error') && (
          <>
            <button className="btn" disabled={!!busy} onClick={() => void act('test')}>
              {busy === 'test' ? <span className="spinner xs" /> : <Icon name="refresh" size={13} />} {busy === 'test' ? 'Testing…' : 'Test'}
            </button>
            {tested && (
              <span className={'int-test ' + (tested.ok ? 'ok' : 'fail')} role="status">
                <Icon name={tested.ok ? 'check' : 'alert'} size={12} />
                {tested.ok ? `Works · ${clock(tested.at)}` : `Failed at ${clock(tested.at)}: ${tested.text}`}
                {tested.ok && <span className="p-muted"> ({tested.text})</span>}
              </span>
            )}
            {r.key.needed && (
              <button className="btn" onClick={() => setKeyOpen(!keyOpen)}>
                <Icon name="key" size={13} /> {r.key.set ? 'Replace key…' : 'Add key…'}
              </button>
            )}
            <button className="btn" disabled={!!busy} onClick={() => void act('disable')}>
              Disable
            </button>
          </>
        )}
        {r.state === 'ignored' && (
          <button className="btn" disabled={!!busy} onClick={() => void act('unignore')}>
            Stop ignoring
          </button>
        )}
        {r.state !== 'found' && (
          <button className="btn ghost" disabled={!!busy} onClick={() => window.confirm(`Forget ${r.title}? Its key is deleted; a later scan may find it again.`) && void act('forget')}>
            Forget
          </button>
        )}
      </div>
      {keyOpen && (
        <KeyForm
          row={r}
          onDone={(x) => {
            setKeyOpen(false);
            if (x.state === 'found') void enable();
            else onChange(x);
          }}
        />
      )}
      {err && <div className="sheet-warn">{err}</div>}
    </div>
  );
}

export function IntegrationsSettings() {
  const [d, setD] = useState<ListResponse | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [addKind, setAddKind] = useState('');
  const [addUrl, setAddUrl] = useState('');
  const load = () =>
    fetch('/api/v1/integrations')
      .then((r) => r.json())
      .then((x: ListResponse) => setD(x))
      .catch(() => setErr('Could not load the integrations'));
  useEffect(() => {
    void load();
  }, []);
  const probe = async () => {
    setBusy(true);
    setErr('');
    try {
      await call('POST', '/api/v1/integrations/probe', {});
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not probe');
    } finally {
      setBusy(false);
    }
  };
  const add = async () => {
    setErr('');
    try {
      await call('POST', '/api/v1/integrations', { kind: addKind, base_url: addUrl.trim() });
      setAddUrl('');
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not add');
    }
  };
  const groups = new Map<string, IntegrationRow[]>();
  for (const r of d?.integrations ?? []) {
    const c = CATEGORY[r.category] ? r.category : 'other';
    groups.set(c, [...(groups.get(c) ?? []), r]);
  }
  const rootsOf = (id: string) => [...(d?.protections.owned ?? []), ...(d?.protections.in_use ?? [])].filter((x) => x.integration === id || x.client === id);
  return (
    <section className="settings-sec">
      <h4>Integrations</h4>
      <p>
        Services already on this machine or the local network that the app can use, or must protect. None is required. Each one only adds facts that make
        plans more careful (“Seeding in qBittorrent”, “Managed by Radarr”, “Restorable from the snapshot of …”); none can allow something.
        {d?.protect_found ? ' Protections that need no key apply as soon as they are found.' : ''}
      </p>
      <p className="p-muted">
        {d?.last_scan ? `Last host scan ${when(d.last_scan.at)} (${d.last_scan.containers} containers). ` : 'No host scan yet. '}
        The host applier service scans once a day; on the host, <code>afs integrations scan</code> runs one now.
      </p>
      {!d && !err && <span className="spinner" />}
      {err && <div className="sheet-warn">{err}</div>}
      {d && !d.integrations.length && <p className="p-muted">Nothing found yet.</p>}
      {ORDER.filter((c) => groups.has(c)).map((c) => (
        <div key={c} className="int-group">
          <h5>{CATEGORY[c]}</h5>
          {groups
            .get(c)!
            .sort((a, b) => (a.state === 'ignored' ? 1 : 0) - (b.state === 'ignored' ? 1 : 0) || a.title.localeCompare(b.title))
            .map((r) => (
              <Card key={r.id} r={r} roots={rootsOf(r.id)} onChange={() => void load()} />
            ))}
        </div>
      ))}
      {d && (
        <div className="settings-row int-add">
          <button className="btn" disabled={busy} onClick={() => void probe()}>
            {busy ? <span className="spinner xs" /> : <Icon name="search" size={13} />} Probe the network
          </button>
          <select className="text-input" value={addKind} onChange={(e) => setAddKind(e.target.value)} aria-label="Kind to add">
            <option value="">Add by address…</option>
            {Object.entries(d.catalog)
              .filter(([k]) => k !== 'docker-mounts' && !k.endsWith('-snapshot'))
              .sort((a, b) => a[1].title.localeCompare(b[1].title))
              .map(([k, v]) => (
                <option key={k} value={k}>
                  {v.title}
                </option>
              ))}
          </select>
          {addKind && (
            <>
              <input className="text-input mono" placeholder="http://nas.example.lan:8080" value={addUrl} onChange={(e) => setAddUrl(e.target.value)} aria-label="Address" />
              <button className="btn primary" disabled={!addUrl.trim()} onClick={() => void add()}>
                Add
              </button>
            </>
          )}
        </div>
      )}
    </section>
  );
}
