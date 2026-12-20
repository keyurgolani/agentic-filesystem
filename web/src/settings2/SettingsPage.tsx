// Settings v2 (WP-C1, PRODUCT.md §10, mockups 15 and 16): a page with a short left nav and seven plain sections:
// General, Places, Connections, AI & Tools, Assistant, Security, About. Each starts with one sentence of what it is
// for; details sit behind "Why?" and "Details". Connections are split into "Protect other apps' libraries" and
// "AI capabilities"; every Test ends in a visible pass or fail line that stays with its time.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import '../ui/ui.css';
import './settings.css';
import { Icon } from '../icons';
import { Banner, Button, Card, Chip, IconButton, Input, Pill, Segmented, Status, Switch, type StatusTone, type Tone } from '../ui';
import { ServiceMark } from '../ui/ServiceMark';
import { setTheme, useStore, set as setMain, type Theme } from '../store';
import { signOut, useAuthStatus } from '../auth';
import { setMotionPref, useMotionPref, type MotionPref } from '../motion';
import { setDensity, setShell, useDensity, useShell, type Density } from '../shellpref';
import { fmtBytes, timeAgo } from '../util';
import { Learned, Volumes } from '../components/Settings';
import { browse, go } from '../shell/v2store';
import { TopBar } from '../shell/TopBar';
import { AiTools } from './AiTools';
import { BackgroundAgent } from './AgentBackends';
import { PlaceConsent, Spending, TermsNotice } from './AgentSpend';
import { SETTINGS_SECTIONS } from './sections';

const SECTIONS = SETTINGS_SECTIONS;

export default function SettingsPage({ section }: { section: string }) {
  const sec = SECTIONS.find((s) => s.key === section) ?? SECTIONS[0];
  // One navigation (Lagoon 2): the sidebar is Settings' navigation on a desktop; a phone gets a row of sections.
  return (
    <div className="s2">
      <div className="s2-narrow-top">
        <TopBar title="Settings" />
        <nav className="s2-pnav" aria-label="Settings pages">
          {SECTIONS.map((s) => (
            <button key={s.key} className={'ui-fchip' + (s.key === sec.key ? ' on' : '')} aria-current={s.key === sec.key ? 'page' : undefined} onClick={() => go({ view: 'settings', section: s.key }, { replace: true })}>
              {s.title}
            </button>
          ))}
        </nav>
      </div>
      <div className="s2-main" id="v2-main-content" tabIndex={-1}>
        <header className="s2-head">
          <div>
            <h2>{sec.title}</h2>
            <p>{sec.lead}</p>
          </div>
        </header>
        {sec.key === 'general' && <General />}
        {sec.key === 'places' && <Places />}
        {sec.key === 'connections' && <Connections />}
        {sec.key === 'ai' && <AiTools />}
        {sec.key === 'assistant' && <Assistant />}
        {sec.key === 'security' && <Security />}
        {sec.key === 'about' && <About />}
      </div>
    </div>
  );
}

function Row({ title, hint, children }: { title: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="s2-row">
      <div className="s2-row-t">
        <div className="t">{title}</div>
        {hint && <div className="h">{hint}</div>}
      </div>
      <div className="s2-row-c">{children}</div>
    </div>
  );
}

// ------------------------------------------------------------------ General

const NOTIFY_KEY = 'afs.v2.notify';
function General() {
  const theme = useStore((s) => s.theme);
  const showHidden = useStore((s) => s.showHidden);
  const motion = useMotionPref();
  const density = useDensity();
  const shell = useShell();
  const [notify, setNotify] = useState(() => localStorage.getItem(NOTIFY_KEY) === '1');
  const [err, setErr] = useState('');
  return (
    <Card pad className="s2-card">
      <Row title="Design" hint="This is the new design. The previous one stays available for one release, for everyone on this server.">
        <Button
          size="sm"
          icon="history"
          onClick={() => void setShell(shell === 'v2' ? 'v1' : 'v2').then((e) => (e ? setErr(e) : location.reload()))}
        >
          {shell === 'v2' ? 'Switch back to the previous design' : 'Use the new design'}
        </Button>
        {err && <Pill tone="danger">{err}</Pill>}
      </Row>
      <Row title="Theme">
        <Segmented<Theme>
          label="Theme"
          value={theme}
          onChange={setTheme}
          options={[
            { value: 'system', label: 'System', icon: 'monitor' },
            { value: 'light', label: 'Light', icon: 'sun' },
            { value: 'dark', label: 'Dark', icon: 'moon' },
          ]}
        />
      </Row>
      <Row title="Density" hint="Comfortable rows are 34 px; Compact fits more on the screen (28 px). Phones keep touch sizes.">
        <Segmented<Density>
          label="Density"
          value={density}
          onChange={setDensity}
          options={[
            { value: 'comfortable', label: 'Comfortable' },
            { value: 'compact', label: 'Compact' },
          ]}
        />
      </Row>
      <Row title="Motion" hint="Reduced turns movement into short fades. Progress bars still move: they are information.">
        <Segmented<MotionPref>
          label="Motion"
          value={motion}
          onChange={setMotionPref}
          options={[
            { value: 'system', label: 'System' },
            { value: 'reduced', label: 'Reduced' },
            { value: 'full', label: 'Full' },
          ]}
        />
      </Row>
      <Row title="System folders" hint="Snapshots and thumbnail folders other apps keep (#snapshot, @eaDir).">
        <Switch checked={showHidden} onChange={(v) => setMain({ showHidden: v })} label={showHidden ? 'Shown' : 'Hidden'} />
      </Row>
      <Row title="Browser notifications" hint="A notification when long work finishes while this tab is in the background. Off by default.">
        <Switch
          checked={notify}
          onChange={async (v) => {
            if (v && 'Notification' in window && Notification.permission !== 'granted') {
              const p = await Notification.requestPermission().catch(() => 'denied');
              if (p !== 'granted') return setErr('The browser did not allow notifications.');
            }
            localStorage.setItem(NOTIFY_KEY, v ? '1' : '0');
            setNotify(v);
          }}
          label={notify ? 'On' : 'Off'}
        />
      </Row>
    </Card>
  );
}

// ------------------------------------------------------------------ Places

function Places() {
  const roots = useStore((s) => s.roots);
  const trash = useStore((s) => s.trash);
  const [why, setWhy] = useState(false);
  return (
    <div className="s2-stack">
      <Card pad className="s2-card">
        {roots.map((r) => {
          const bin = trash.find((t) => t.for === r.path);
          return (
            <div key={r.path} className="s2-place">
              <Icon name={r.kind === 'share' ? 'server' : 'drive'} size={18} />
              <div className="grow">
                <div className="t">{r.name}</div>
                <div className="h ui-mono">{r.path}</div>
              </div>
              <span className="ui-muted ui-num" style={{ fontSize: 12 }}>
                {r.used != null ? fmtBytes(r.used) : ''}
                {r.total ? ` of ${fmtBytes(r.total)}` : ''}
              </span>
              {r.writable ? (
                <Pill tone="ok" icon="check">
                  Can change
                </Pill>
              ) : (
                <Pill tone="neutral" icon="lock">
                  Read-only
                </Pill>
              )}
              {bin && (
                <Button size="xs" variant="ghost" icon="trash" disabled={!bin.exists} onClick={() => browse(bin.path)} title={bin.path}>
                  {bin.exists ? 'Recycle Bin' : 'Recycle Bin (empty)'}
                </Button>
              )}
            </div>
          );
        })}
      </Card>
      <Card pad className="s2-card">
        <div className="s2-why">
          <Icon name="shield" size={16} />
          <div>
            <b>Which places plans may change is set on the server, not here.</b> It’s a safety boundary: nothing in the app (or Claude) can widen it.{' '}
            <button className="ui-btn ghost xs" onClick={() => setWhy(!why)} aria-expanded={why}>
              {why ? 'Hide the steps' : 'How do I change it?'}
            </button>
            {why && (
              <ol className="s2-steps">
                <li>
                  On the server, open the stack’s <code className="ui-code">.env</code> and set <code className="ui-code">AFS_WRITABLE_VOLUMES</code> to the folders plans may change (comma-separated).
                </li>
                <li>
                  Give the applier those folders (its service reads the same file; a container needs them in <code className="ui-code">compose.override.yaml</code>).
                </li>
                <li>
                  Restart: <code className="ui-code">docker compose up -d</code>, and the applier service. This page then shows them as “Can change”.
                </li>
              </ol>
            )}
          </div>
        </div>
      </Card>
      <details className="s2-details">
        <summary>All volumes or only some folders</summary>
        <div className="s2-v1">
          <Volumes />
        </div>
      </details>
    </div>
  );
}

// ------------------------------------------------------------------ Connections

export interface Row {
  id: string;
  kind: string;
  title: string;
  category: string;
  value: 'D' | 'F';
  state: 'found' | 'enabled' | 'needs_key' | 'degraded' | 'error' | 'ignored';
  found_by: string;
  base_url: string | null;
  evidence: Record<string, unknown>;
  last_health: { ok: boolean; at: number; status?: number; version?: string; error?: string; detail?: string } | null;
  last_test?: { ok: boolean; at: number; ms: number; status: number | null; version: string | null; detail: string | null; error: string | null } | null;
  key: { needed: boolean; set: boolean; set_at: number | null; last_used: number | null; fields: string[] };
  unlocks: string;
  least_privilege: string;
  protective: boolean;
  content_notice: boolean;
  protecting: { owned: number; in_use: number };
  where?: 'local' | 'network' | 'cloud';
  data_leaves?: string | null;
  pricing?: string | null;
}
interface KindInfo {
  title: string;
  where?: 'local' | 'network' | 'cloud';
  value?: 'D' | 'F';
  status?: string;
  detect_only?: boolean;
  needs_address?: boolean;
  defaults?: { base_url?: string };
}
interface IntList {
  integrations: Row[];
  protections: { owned: unknown[]; in_use: unknown[] };
  last_scan: { at?: number } | null;
  catalog?: Record<string, KindInfo>;
}

const KIND_ICON: Record<string, string> = {
  'docker-mounts': 'layers', qbittorrent: 'updown', transmission: 'updown', deluge: 'updown', slskd: 'updown', radarr: 'film', sonarr: 'tv', lidarr: 'music', whisparr: 'film', readarr: 'book',
  plex: 'tv', jellyfin: 'tv', emby: 'tv', audiobookshelf: 'book', stash: 'film', navidrome: 'music', frigate: 'camera', syncthing: 'sync', nextcloud: 'sync', ollama: 'cpu', 'openai-compat': 'cpu',
  'openai-audio': 'mic', tika: 'doc', docling: 'doc', gotenberg: 'doc', stirling: 'doc', immich: 'image', 'immich-ml': 'image', paperless: 'doc', karakeep: 'book',
  nominatim: 'pin', photon: 'pin', 'nominatim-public': 'pin', 'google-geocoding': 'pin', mapbox: 'pin', 'google-vision': 'eyeScan', 'azure-vision': 'eyeScan',
  deepgram: 'mic', assemblyai: 'mic', anthropic: 'sparkle', openai: 'sparkle', gemini: 'sparkle', mistral: 'sparkle', groq: 'sparkle', openrouter: 'sparkle',
  together: 'sparkle', fireworks: 'sparkle', deepseek: 'sparkle', xai: 'sparkle', 'azure-openai': 'sparkle',
};

/** The status vocabulary (PRODUCT.md §10): Connected, Needs a key, Can't connect, Off, Found, not set up, Not needed. */
export function connStatus(r: Row, opts: { photosBuiltIn?: boolean } = {}): { tone: Tone; text: string } {
  if (r.kind === 'immich-ml' && opts.photosBuiltIn && r.state !== 'enabled') return { tone: 'neutral', text: 'Not needed' };
  if (r.state === 'ignored') return { tone: 'neutral', text: 'Off' };
  if (r.state === 'needs_key') return { tone: 'warn', text: 'Needs a key' };
  if (r.kind === 'docker-mounts' || (r.protective && !r.base_url)) return { tone: 'ok', text: 'On' };
  if (r.state === 'found') return { tone: 'info', text: 'Found, not set up' };
  const t = r.last_test && (!r.last_health || r.last_test.at >= r.last_health.at) ? r.last_test : r.last_health;
  if (r.state === 'error' || r.state === 'degraded' || (t && !t.ok)) return { tone: 'danger', text: 'Can’t connect' };
  return { tone: 'ok', text: 'Connected' };
}

/** A failure in plain words, with the fix. */
export function fixFor(r: Row, err: string): string {
  const host = r.base_url ? (() => { try { return new URL(r.base_url).hostname; } catch { return r.base_url; } })() : '';
  if (/HTTP 400/.test(err) && /paperless/.test(r.kind)) return `${r.title} refused my address (HTTP 400). Fix: add ${host} to its allowed hosts, or change the address.`;
  if (/HTTP 40[13]|unauthori|forbidden/i.test(err)) return `${r.title} didn’t accept the key (${err}). Fix: make a new key in ${r.title} and use Replace key.`;
  if (/ECONNREFUSED|refused|unreachable|cannot reach|not known|ENOTFOUND|EAI_AGAIN|timed? ?out|timeout/i.test(err)) {
    const why = /not known|ENOTFOUND|EAI_AGAIN/i.test(err) ? 'its name doesn’t resolve' : /refused/i.test(err) ? 'nothing listens there' : /time/i.test(err) ? 'it timed out' : 'no answer';
    return `${r.title} didn’t answer at ${host || 'its address'} (${why}). Fix: check it is running, or change the address.`;
  }
  if (/HTTP 5\d\d/.test(err)) return `${r.title} had an error (${err}). Fix: look at its own logs, then Test again.`;
  return err;
}
const firstSentence = (s: string) => (s.match(/^[^.!?]*[.!?]/)?.[0] ?? s).slice(0, 160);

const STATUS_TONE: Record<string, StatusTone> = { ok: 'ok', warn: 'warn', info: 'warn', danger: 'bad', neutral: 'off', run: 'run', claude: 'claude' };

function Connections() {
  const [data, setData] = useState<IntList | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [add, setAdd] = useState<{ kind: string; url: string } | null>(null);
  const [photosBuiltIn, setPhotosBuiltIn] = useState(false);
  const [sel, setSel] = useState<string | null>(null);
  const load = () =>
    fetch('/api/v1/integrations')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: IntList) => setData(d))
      .catch((e) => setErr(String(e.message || e)));
  useEffect(() => {
    void load();
    fetch('/api/v1/capabilities')
      .then((r) => r.json())
      .then((d) => setPhotosBuiltIn(/onnx|siglip/i.test(JSON.stringify(d?.capabilities?.['embed.image']?.chosen ?? d?.photos ?? ''))))
      .catch(() => {});
  }, []);
  const rows = data?.integrations ?? [];
  const shown = (v: 'D' | 'F') => rows.filter((r) => r.value === v && r.state !== 'ignored');
  const protect = shown('D');
  const caps = shown('F').filter((r) => r.where !== 'cloud');
  const cloud = shown('F').filter((r) => r.where === 'cloud');
  const hidden = rows.filter((r) => r.state === 'ignored');
  const lookAgain = async () => {
    setBusy(true);
    await fetch('/api/v1/integrations/probe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {});
    await load();
    setBusy(false);
  };
  const onChange = (r: Row | null, id: string) => setData((d) => (d ? { ...d, integrations: r ? d.integrations.map((x) => (x.id === id ? { ...x, ...r } : x)) : d.integrations.filter((x) => x.id !== id) } : d));
  if (err) return <Banner tone="danger" title="Couldn’t load the connections.">{err}</Banner>;
  if (!data) return <div className="ui-skel" style={{ height: 240 }} />;
  const live = rows.filter((r) => r.state !== 'ignored');
  const connected = live.filter((r) => connStatus(r, { photosBuiltIn }).tone === 'ok').length;
  const toSetUp = live.filter((r) => ['found', 'needs_key'].includes(r.state)).length;
  const broken = live.filter((r) => connStatus(r, { photosBuiltIn }).tone === 'danger').length;
  const cur = rows.find((r) => r.id === sel) ?? null;
  return (
    <div className={'s2-conns' + (cur ? ' with-drawer' : '')}>
      <div className="s2-stack">
        <div className="s2-toolbar">
          <span className="ui-muted">{data.last_scan?.at ? `Looked ${timeAgo(data.last_scan.at)}` : 'Not looked yet'}</span>
          <Button size="sm" icon="refresh" busy={busy} onClick={() => void lookAgain()}>
            Look again
          </Button>
        </div>
        <div className="s2-tiles">
          <div className="s2-tile">
            <b className="ui-num">{connected}</b>
            <Status tone="ok">connected</Status>
          </div>
          <div className="s2-tile">
            <b className="ui-num">{toSetUp}</b>
            <Status tone="warn">found, not set up</Status>
          </div>
          <div className="s2-tile">
            <b className="ui-num">{broken || hidden.length}</b>
            <Status tone={broken ? 'bad' : 'off'}>{broken ? 'can’t connect' : 'turned off'}</Status>
          </div>
        </div>
        <section aria-labelledby="c-protect">
          <h3 className="s2-group" id="c-protect">
            <Icon name="shieldCheck" size={18} />
            Protect other apps’ libraries
            <small>they only ever make the app more careful</small>
          </h3>
          <Card className="s2-list">
            {protect.map((r) => (
              <ConnRow key={r.id} r={r} on={sel === r.id} onOpen={() => setSel(sel === r.id ? null : r.id)} onChange={(x) => onChange(x, r.id)} photosBuiltIn={photosBuiltIn} />
            ))}
          </Card>
          <div className="s2-also">
            {hidden.length > 0 && <span className="ui-muted">Turned off: {hidden.map((h) => h.title).join(', ')}</span>}
            <span style={{ flex: 1 }} />
            <Button size="xs" variant="ghost" icon="plus" onClick={() => setAdd(add ? null : { kind: 'paperless', url: '' })}>
              Add by address
            </Button>
          </div>
          {add && <AddForm add={add} setAdd={setAdd} catalog={data.catalog ?? {}} onDone={() => (setAdd(null), void load())} />}
        </section>
        <section aria-labelledby="c-caps">
          <h3 className="s2-group" id="c-caps">
            <Icon name="sparkle" size={18} />
            AI capabilities
            <small>keys here are for using a service, not protecting it</small>
          </h3>
          <Card className="s2-list">
            {caps.map((r) => (
              <ConnRow key={r.id} r={r} on={sel === r.id} onOpen={() => setSel(sel === r.id ? null : r.id)} onChange={(x) => onChange(x, r.id)} photosBuiltIn={photosBuiltIn} />
            ))}
            {caps.length === 0 && <p className="ui-muted s2-none">None found. Ollama, Tika and friends show up here when they run on this machine or your network.</p>}
          </Card>
        </section>
        <section aria-labelledby="c-cloud">
          <h3 className="s2-group" id="c-cloud">
            <Icon name="cloud" size={18} />
            Cloud services
            <small>used only for what you choose in AI &amp; Tools; sensitive items never go to them</small>
          </h3>
          <Card className="s2-list">
            {cloud.map((r) => (
              <ConnRow key={r.id} r={r} on={sel === r.id} onOpen={() => setSel(sel === r.id ? null : r.id)} onChange={(x) => onChange(x, r.id)} photosBuiltIn={photosBuiltIn} />
            ))}
            {cloud.length === 0 && (
              <p className="ui-muted s2-none">
                None. Nothing leaves this machine. To use one, open a capability’s Choices in{' '}
                <button type="button" className="s2-choices-toggle" onClick={() => go({ view: 'settings', section: 'ai' })}>
                  AI &amp; Tools
                </button>
                .
              </p>
            )}
          </Card>
        </section>
      </div>
      {cur && (
        <aside className="s2-drawer" aria-label={`${cur.title}: set up`}>
          <div className="s2-drawer-head">
            <ServiceMark kind={cur.kind} title={cur.title} size={34} />
            <div className="grow">
              <h3 className="ui-ell">{cur.title}</h3>
              <Status tone={STATUS_TONE[connStatus(cur, { photosBuiltIn }).tone] ?? 'off'}>{connStatus(cur, { photosBuiltIn }).text}</Status>
            </div>
            <IconButton icon="x" label="Close" size="sm" onClick={() => setSel(null)} />
          </div>
          <ConnCard key={cur.id} r={cur} onChange={(x) => onChange(x, cur.id)} photosBuiltIn={photosBuiltIn} />
        </aside>
      )}
    </div>
  );
}

/** One connection as a list row: its mark, what it does, its status, and one action (Test, Set up, Add by address). */
function ConnRow({ r, on, onOpen, onChange, photosBuiltIn }: { r: Row; on: boolean; onOpen: () => void; onChange: (r: Row | null) => void; photosBuiltIn: boolean }) {
  const st = connStatus(r, { photosBuiltIn });
  const [busy, setBusy] = useState(false);
  const [shake, setShake] = useState(false);
  const [justTested, setJustTested] = useState(false);
  const [err, setErr] = useState('');
  const t = r.last_test;
  const docker = r.kind === 'docker-mounts';
  const owned = r.protecting.owned + r.protecting.in_use;
  const statusText =
    st.tone === 'ok' && owned > 0 ? `Protecting ${owned.toLocaleString()} ${owned === 1 ? 'folder' : 'folders'}` : r.state === 'needs_key' ? 'Found · needs a key' : r.state === 'found' ? 'Found · not set up' : st.text;
  const test = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setBusy(true);
    setErr('');
    try {
      const res = await fetch(`/api/v1/integrations/${r.id}/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
      onChange(d.integration ?? null);
      if (d.test?.ok) {
        setJustTested(true);
        setTimeout(() => setJustTested(false), 3000);
      } else {
        setShake(true);
        setTimeout(() => setShake(false), 400);
      }
    } catch (x) {
      setErr(x instanceof Error ? x.message : String(x));
      setShake(true);
      setTimeout(() => setShake(false), 400);
    } finally {
      setBusy(false);
    }
  };
  const setUp = r.state === 'found' || r.state === 'needs_key';
  return (
    <div className={'s2-conn s2-crow' + (on ? ' on' : '') + (st.tone === 'danger' ? ' bad' : '')} onClick={onOpen}>
      <ServiceMark kind={r.kind} title={r.title} size={34} />
      <div className="grow">
        <button type="button" className="s2-crow-name ui-ell" aria-expanded={on} onClick={(e) => (e.stopPropagation(), onOpen())}>
          {r.title}
        </button>
        <p className="ui-ell">{docker ? 'Found automatically from the apps running here. No key needed.' : firstSentence(r.unlocks)}</p>
        {t && !docker && (justTested || !t.ok || err) && (
          <p className={'s2-test ' + (t.ok && !err ? 'ok' : 'bad')} role="status" aria-live="polite">
            <Icon name={t.ok && !err ? 'check' : 'x'} size={12} />
            <span className="ui-ell">{err || (t.ok ? `Passed ${timeAgo(t.at)}${t.version ? ` · v${t.version.replace(/^v/, '')}` : ''} · ${t.ms} ms` : `${fixFor(r, t.error ?? 'no answer')} (${timeAgo(t.at)})`)}</span>
          </p>
        )}
      </div>
      <Status tone={STATUS_TONE[st.tone] ?? 'off'}>{statusText}</Status>
      <span className="act">
        {setUp ? (
          <Button size="sm" onClick={(e) => (e.stopPropagation(), onOpen())}>
            Set up
          </Button>
        ) : docker ? (
          <Button size="sm" variant="ghost" busy={busy} onClick={test}>
            Check now
          </Button>
        ) : (
          <Button size="sm" variant={justTested ? 'ok' : 'ghost'} icon={justTested ? 'check' : undefined} busy={busy} shake={shake} onClick={test}>
            {busy ? 'Testing…' : justTested ? 'Tested' : t && !t.ok ? 'Test again' : 'Test'}
          </Button>
        )}
      </span>
    </div>
  );
}

const ADD_DEFAULT = ['paperless', 'immich', 'qbittorrent', 'transmission', 'radarr', 'sonarr', 'plex', 'jellyfin', 'syncthing', 'ollama', 'tika', 'karakeep'];

function AddForm({ add, setAdd, catalog, onDone }: { add: { kind: string; url: string }; setAdd: (a: { kind: string; url: string }) => void; catalog: Record<string, KindInfo>; onDone: () => void }) {
  const [err, setErr] = useState('');
  // Every kind that can be added by address, from the catalog: services on your network, then cloud services.
  const addable = Object.entries(catalog).filter(([k, v]) => k !== 'docker-mounts' && v.where !== 'local' && v.status !== 'planned' && !v.detect_only);
  const groups: [string, [string, KindInfo][]][] = addable.length
    ? [
        ['On your network', addable.filter(([, v]) => v.where !== 'cloud').sort((a, b) => a[1].title.localeCompare(b[1].title))],
        ['Cloud', addable.filter(([, v]) => v.where === 'cloud').sort((a, b) => a[1].title.localeCompare(b[1].title))],
      ]
    : [['On your network', ADD_DEFAULT.map((k) => [k, { title: k }] as [string, KindInfo])]];
  const kind = catalog[add.kind];
  const cloud = kind?.where === 'cloud';
  const urlOptional = cloud && !kind?.needs_address;
  const save = async () => {
    const r = await fetch('/api/v1/integrations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: add.kind, base_url: add.url.trim() }) });
    // A cloud service is only added here; it is used once you pick it for a capability in AI & Tools.
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return setErr(d.error || `HTTP ${r.status}`);
    onDone();
  };
  return (
    <Card pad className="s2-add">
      <label>
        What
        <select className="s2-select" value={add.kind} onChange={(e) => setAdd({ ...add, kind: e.target.value })}>
          {groups.map(([g, list]) => (
            <optgroup key={g} label={g}>
              {list.map(([k, v]) => (
                <option key={k} value={k}>
                  {v.title}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      <Input
        placeholder={urlOptional ? `Leave empty for ${kind?.defaults?.base_url ?? 'its own address'}` : cloud ? 'https://your-resource…' : 'http://service.example.lan:8000'}
        value={add.url}
        onChange={(e) => setAdd({ ...add, url: e.target.value })}
        aria-label="Address"
        wrapClass="grow"
      />
      <Button variant="primary" size="sm" disabled={!urlOptional && !add.url.trim()} onClick={() => void save()}>
        Add
      </Button>
      {err && <Pill tone="danger">{err}</Pill>}
    </Card>
  );
}

function ConnCard({ r, onChange, photosBuiltIn }: { r: Row; onChange: (r: Row | null) => void; photosBuiltIn: boolean }) {
  const st = connStatus(r, { photosBuiltIn });
  const [busy, setBusy] = useState('');
  const [keyOpen, setKeyOpen] = useState(false);
  const [addrOpen, setAddrOpen] = useState(false);
  const [addr, setAddr] = useState(r.base_url ?? '');
  const [shake, setShake] = useState(false);
  const [justTested, setJustTested] = useState(false);
  const [err, setErr] = useState('');
  const t = r.last_test;
  const call = async (method: string, url: string, body: unknown = {}) => {
    const res = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
    return d;
  };
  const act = async (what: string, body: unknown = {}) => {
    setBusy(what);
    setErr('');
    try {
      const d = await call('POST', `/api/v1/integrations/${r.id}/${what}`, body);
      onChange(d.integration ?? null);
      if (what === 'test') {
        if (d.test?.ok) {
          setJustTested(true);
          setTimeout(() => setJustTested(false), 3000);
        } else {
          setShake(true);
          setTimeout(() => setShake(false), 400);
        }
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      if (what === 'test') {
        setShake(true);
        setTimeout(() => setShake(false), 400);
      }
    } finally {
      setBusy('');
    }
  };
  const host = r.base_url ? (() => { try { return new URL(r.base_url).host; } catch { return r.base_url; } })() : null;
  const docker = r.kind === 'docker-mounts';
  const owned = r.protecting.owned + r.protecting.in_use;
  const containers = Array.isArray(r.evidence?.containers) ? (r.evidence.containers as unknown[]).length : null;
  return (
    <Card className={'s2-conn' + (st.tone === 'danger' ? ' bad' : '')}>
      <div className="s2-conn-top">
        <span className="s2-conn-ic" aria-hidden="true">
          <Icon name={KIND_ICON[r.kind] ?? 'plug'} size={16} />
        </span>
        <b className="grow">{r.title}</b>
        <Pill tone={st.tone}>{st.text}</Pill>
      </div>
      <p className="s2-conn-what">
        {docker ? (
          <>
            Found automatically from the apps running here. <b>No key needed.</b>
          </>
        ) : (
          firstSentence(r.unlocks)
        )}
      </p>
      <div className="s2-conn-meta">
        {docker ? (
          <>
            <span>
              <Icon name="shield" size={12} /> {owned.toLocaleString()} folders{containers ? ` for ${containers} apps` : ''}
            </span>
          </>
        ) : (
          <>
            {host && <span className="ui-mono">{host}</span>}
            {r.key.needed && (
              <span>
                <Icon name="key" size={12} /> {r.key.set ? `key set${r.key.last_used ? ` · used ${timeAgo(r.key.last_used)}` : ''}` : 'no key yet'}
              </span>
            )}
            {owned > 0 && (
              <span>
                <Icon name="shield" size={12} /> {owned} folders
              </span>
            )}
          </>
        )}
      </div>
      {docker && r.last_health?.at && <div className="s2-conn-meta">Checked {timeAgo(r.last_health.at)}{r.last_health.detail ? ` · ${r.last_health.detail}` : ''}</div>}
      {t && !docker && (
        <div className={'s2-test ' + (t.ok ? 'ok' : 'bad')} role="status" aria-live="polite">
          <Icon name={t.ok ? 'check' : 'x'} size={13} />
          <span>
            {t.ok
              ? `Passed ${timeAgo(t.at)}${t.version ? ` · v${t.version.replace(/^v/, '')}` : ''} · ${t.ms} ms${t.detail ? ` · ${t.detail}` : ''}`
              : `${fixFor(r, t.error ?? 'no answer')} (${timeAgo(t.at)})`}
          </span>
        </div>
      )}
      {err && <div className="s2-test bad">{err}</div>}
      {keyOpen && <KeyForm r={r} onDone={(x) => (setKeyOpen(false), onChange(x))} />}
      {addrOpen && (
        <div className="s2-inline">
          <Input value={addr} onChange={(e) => setAddr(e.target.value)} aria-label="Address" wrapClass="grow" />
          <Button size="sm" variant="primary" onClick={() => void call('PATCH', `/api/v1/integrations/${r.id}`, { base_url: addr.trim() }).then((d) => (setAddrOpen(false), onChange(d.integration)), (e) => setErr(e.message))}>
            Save
          </Button>
        </div>
      )}
      <div className="s2-conn-actions">
        {docker ? (
          <>
            <Button size="sm" onClick={() => go({ view: 'browse' })} title="The folders other apps manage show a shield in the inspector">
              See folders
            </Button>
            <Button size="sm" variant="ghost" icon="refresh" busy={busy === 'test'} onClick={() => void act('test')}>
              Check now
            </Button>
          </>
        ) : r.state === 'found' ? (
          <>
            <Button size="sm" variant="primary" busy={busy === 'enable'} onClick={() => (r.key.needed && !r.key.set ? setKeyOpen(true) : void act('enable', r.content_notice ? { content_ack: true } : {}))}>
              {r.key.needed && !r.key.set ? 'Add key' : 'Turn on…'}
            </Button>
            <Button size="sm" variant="ghost" busy={busy === 'ignore'} onClick={() => void act('ignore')}>
              Not now
            </Button>
          </>
        ) : r.state === 'needs_key' ? (
          <>
            <Button size="sm" variant="primary" icon="key" onClick={() => setKeyOpen(!keyOpen)}>
              Add key
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void act('ignore')}>
              Not now
            </Button>
          </>
        ) : (
          <>
            <Button size="sm" variant={justTested ? 'ok' : 'secondary'} icon={justTested ? 'check' : 'refresh'} busy={busy === 'test'} shake={shake} onClick={() => void act('test')}>
              {busy === 'test' ? 'Testing…' : justTested ? 'Tested' : t && !t.ok ? 'Test again' : 'Test'}
            </Button>
            {st.tone === 'danger' && r.base_url && (
              <Button size="sm" variant="ghost" onClick={() => setAddrOpen(!addrOpen)}>
                Change address
              </Button>
            )}
            {r.key.needed && (
              <Button size="sm" variant="ghost" onClick={() => setKeyOpen(!keyOpen)}>
                {r.key.set ? 'Replace key' : 'Add key'}
              </Button>
            )}
          </>
        )}
        <span style={{ flex: 1 }} />
        {!docker && r.state !== 'found' && (
          <IconButton icon={r.state === 'ignored' ? 'play' : 'pause'} label={r.state === 'ignored' ? 'Turn on' : 'Turn off'} size="xs" onClick={() => void act(r.state === 'ignored' ? 'unignore' : 'disable')} />
        )}
      </div>
    </Card>
  );
}

function KeyForm({ r, onDone }: { r: Row; onDone: (r: Row) => void }) {
  const fields = r.key.fields.length ? r.key.fields : ['api_key'];
  const [vals, setVals] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');
  const save = async () => {
    const res = await fetch(`/api/v1/integrations/${r.id}/secret`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.fromEntries(Object.entries(vals).filter(([, v]) => v))) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return setErr(d.error || `HTTP ${res.status}`);
    setVals({});
    onDone(d.integration);
  };
  return (
    <div className="s2-key">
      {fields.map((f) => (
        <Input key={f} type={f === 'username' ? 'text' : 'password'} autoComplete="off" placeholder={f.replace(/_/g, ' ')} aria-label={f.replace(/_/g, ' ')} value={vals[f] ?? ''} onChange={(e) => setVals({ ...vals, [f]: e.target.value })} />
      ))}
      <div className="s2-inline">
        <Button size="sm" variant="primary" icon="key" disabled={!Object.values(vals).some(Boolean)} onClick={() => void save()}>
          Save key
        </Button>
        <span className="ui-muted" style={{ fontSize: 11.5 }}>
          Stored on the server only; never shown again, never sent to Claude.
        </span>
      </div>
      {r.least_privilege && <p className="ui-muted" style={{ margin: 0, fontSize: 11.5 }}>{r.least_privilege}</p>}
      {err && <Pill tone="danger">{err}</Pill>}
    </div>
  );
}

// ------------------------------------------------------------------ Assistant

interface SettingRow {
  key: string;
  value: unknown;
  source: string;
  locked: boolean;
}
function Assistant() {
  const online = useStore((s) => s.agentOnline);
  const modes = useStore((s) => s.agentModes);
  const applierOnline = useStore((s) => s.applierOnline);
  const [rows, setRows] = useState<SettingRow[]>([]);
  const [err, setErr] = useState('');
  const load = () =>
    fetch('/api/v1/settings')
      .then((r) => r.json())
      .then((d) => setRows(d.settings))
      .catch(() => setErr('Couldn’t load the settings'));
  useEffect(() => void load(), []);
  const get = (k: string) => rows.find((r) => r.key === k);
  const put = async (k: string, v: unknown) => {
    setErr('');
    const r = await fetch(`/api/v1/settings/${k}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: v }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return setErr(d.error || `HTTP ${r.status}`);
    void load();
  };
  const mode = get('applier.mode');
  const runner = get('agent.runner.enabled');
  const paused = get('agent.runner.paused');
  return (
    <div className="s2-stack">
      <TermsNotice rows={rows} onChange={() => void load()} />
      <Card pad className="s2-card">
        <Row title="Claude" hint="Requests you type go to a queue; a Claude session or the background agent answers them.">
          <Pill tone={online ? 'ok' : 'neutral'}>{online ? `Online${modes ? ` · ${modes.interactive ? 'a session is serving' : ''}${modes.interactive && modes.runner ? ', ' : ''}${modes.runner ? 'the background agent' : ''}` : ''}` : 'Offline: requests wait'}</Pill>
        </Row>
        {runner?.value === true && paused && (
          <Row title="Background agent" hint="Answers only when no session takes a request within a minute. Money limits are yours to set (none by default); its turn cap and timeout always apply.">
            <Switch checked={paused.value !== true} disabled={paused.locked} onChange={(v) => void put('agent.runner.paused', !v)} label={paused.value === true ? 'Paused' : 'Running'} />
          </Row>
        )}
        <Row title="Who applies what you approve" hint={applierOnline ? 'The applier service is running.' : 'The applier service is not running: approved changes wait until it starts.'}>
          {mode && (
            <Switch
              checked={mode.value === 'agent'}
              disabled={mode.locked}
              onChange={(v) => void put('applier.mode', v ? 'agent' : 'auto')}
              label="Send every change through Claude"
              hint={mode.value === 'agent' ? 'On: Claude makes each approved change with the applier and replies.' : 'Off: the applier makes approved changes at once.'}
            />
          )}
        </Row>
        {err && <Pill tone="danger">{err}</Pill>}
      </Card>
      <Card pad className="s2-card">
        <h3 className="s2-sub">Background agent</h3>
        <BackgroundAgent runnerOn={runner?.value === true} />
      </Card>
      <Card pad className="s2-card">
        <h3 className="s2-sub">Spending</h3>
        <Spending rows={rows} onChange={() => void load()} />
      </Card>
      <Card pad className="s2-card">
        <h3 className="s2-sub">What Claude may see, per place</h3>
        <PlaceConsent />
      </Card>
      <Card pad className="s2-card">
        <h3 className="s2-sub">What Claude has learned</h3>
        <p className="ui-muted" style={{ marginTop: 0 }}>
          Your answers and dismissals become rules: folder rules beat rules for everywhere, and nothing changes until you approve a plan. Forget one to be asked again.
        </p>
        <div className="s2-v1">
          <Learned level={4} />
        </div>
      </Card>
    </div>
  );
}

// ------------------------------------------------------------------ Security

function Security() {
  const st = useAuthStatus();
  return (
    <div className="s2-stack">
      <Card pad className="s2-card">
        <Row title="Password and sessions" hint="Each device has its own session cookie. Signing out everywhere ends all of them.">
          {st?.enabled ? (
            <span style={{ display: 'flex', gap: 8 }}>
              <Button icon="logout" onClick={() => void signOut(false)}>
                Sign out
              </Button>
              <Button variant="ghost" onClick={() => void signOut(true)}>
                Sign out everywhere
              </Button>
            </span>
          ) : (
            <Pill tone="warn">No password set</Pill>
          )}
        </Row>
        <Row title="Change the password" hint="On the server, in the stack folder: afs set-password, then docker compose up -d. Everyone is signed out once.">
          <code className="ui-code">afs set-password</code>
        </Row>
        <Row title="Only on your network" hint="The app is for your local network. Keep it off the public internet.">
          <Pill tone="info" icon="globe">
            LAN only
          </Pill>
        </Row>
        <Row title="What is never read" hint="Names may be listed, but the content of these is never shown, thumbnailed, summarized or sent to a model.">
          <span className="s2-chips">
            {['keys and certificates', 'password stores', '.env files', 'databases', 'SSH and cloud credentials', 'home dot-folders', '/etc and /root', 'this app’s own data'].map((x) => (
              <Chip key={x} outline icon="lock">
                {x}
              </Chip>
            ))}
          </span>
        </Row>
      </Card>
    </div>
  );
}

// ------------------------------------------------------------------ About

function About() {
  const [meta, setMeta] = useState<Record<string, unknown> | null>(null);
  const [health, setHealth] = useState<Record<string, unknown> | null>(null);
  const applierOnline = useStore((s) => s.applierOnline);
  const connected = useStore((s) => s.connected);
  const index = useStore((s) => s.index);
  useEffect(() => {
    fetch('/api/v1/meta').then((r) => r.json()).then(setMeta, () => {});
    fetch('/api/health').then((r) => r.json()).then(setHealth, () => {});
  }, []);
  const checks: [string, boolean | null, string][] = useMemo(
    () => [
      ['Disks are mounted read-only in the app', health ? !!health.readOnly : null, 'Only the applier changes files.'],
      ['Live updates', connected, connected ? 'Connected' : 'Reconnecting'],
      ['The applier service', applierOnline, applierOnline ? 'Running' : 'Not running: approved changes wait'],
      ['The index', index ? index.state === 'idle' : null, index ? `${index.items.toLocaleString()} items${index.state !== 'idle' ? ` · ${index.state}` : ''}` : '…'],
    ],
    [health, connected, applierOnline, index],
  );
  return (
    <div className="s2-stack">
      <Card pad className="s2-card">
        <Row title="Version">
          <span className="ui-mono">API {String(meta?.api ?? meta?.version ?? '1')}</span>
        </Row>
        <h3 className="s2-sub">What’s new in this design</h3>
        <ul className="s2-new">
          <li><b>One Organize flow</b> for photos and files: Understand, Clarify, Propose, Refine, Apply, Done. It’s saved as you go.</li>
          <li><b>Claude never pops up.</b> Changes show a note with Undo; ask Claude with the spark button (⌘J) when you want.</li>
          <li><b>See the end result</b> as folders, before and after, with the reason for every change; edit it, or leave notes for Claude.</li>
          <li><b>Activity</b> shows what’s running, what needs you and every change with Undo.</li>
          <li><b>On a phone:</b> bottom tabs, sheets and a swipe deck for questions.</li>
        </ul>
        <p className="ui-muted" style={{ fontSize: 12.5, margin: '4px 0 0' }}>
          The previous design stays available for one release: Settings → General → Design, or “Switch back to the previous design” in the palette (⌘K).
        </p>
        <h3 className="s2-sub">Health checks</h3>
        {checks.map(([t, ok, h]) => (
          <div key={t} className="s2-check">
            <Pill tone={ok == null ? 'neutral' : ok ? 'ok' : 'warn'}>{ok == null ? 'Checking' : ok ? 'OK' : 'Look'}</Pill>
            <span className="grow">{t}</span>
            <span className="ui-muted" style={{ fontSize: 12 }}>
              {h}
            </span>
          </div>
        ))}
        <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
          <Button
            size="sm"
            icon="copy"
            onClick={() => void navigator.clipboard?.writeText(JSON.stringify({ meta, health, index, applierOnline, at: new Date().toISOString() }, null, 1))}
          >
            Copy diagnostics
          </Button>
          <Button size="sm" variant="ghost" icon="sparkles" onClick={() => (location.hash = '#/dev/ui')}>
            Components
          </Button>
        </div>
      </Card>
      <Card pad className="s2-card">
        <h3 className="s2-sub">Licences</h3>
        <p className="ui-muted" style={{ margin: 0 }}>
          Apache-2.0. Third-party licences are in NOTICE in the repository; models and tools show theirs in AI & Tools before you install them.
        </p>
      </Card>
    </div>
  );
}

