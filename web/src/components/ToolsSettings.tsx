// Settings -> Tools (TOOLS.md §4.5): hardware, what each capability uses now, what would unlock more,
// download questions waiting for an answer, what the app installed, AI servers and optional adapters.
// Downloads happen only after "Download" here (or on a card in a conversation), from pinned sources.
import { useEffect, useState } from 'react';
import { Icon } from '../icons';
import { fmtBytes } from '../util';
import { ConsentCard, type Install } from './Cards';
import { toolEvents } from '../store';

interface Offer {
  cap: string;
  provider: string;
  model: string | null;
  space_id?: string | null;
  device: string;
  local: boolean;
  licence?: string | null;
  note?: string | null;
  healthy?: boolean;
}
interface CapRow {
  cap: string;
  description: string;
  offers: Offer[];
  chosen: Offer | null;
  missing?: boolean;
  recommendations?: string[];
}
interface Report {
  worker: {
    error?: string;
    hardware?: { cpu_cores: number; memory_mb: number | null };
    gpus?: { name: string; memory_mb: number | null; used_mb: number | null; driver: string | null }[];
    binaries?: { id: string; version: string | null; source: string }[];
    installed?: Record<string, { version: string; source: string; installed_at: string; consent_id: string; files: { size: number }[]; licence?: string }>;
    servers?: { kind: string; base: string; ok: boolean; version?: string; detail?: string; notice?: string; models?: { name: string; remote: boolean; excluded: boolean; capabilities: string[] }[] }[];
    capabilities?: { capabilities: Record<string, CapRow>; photos?: { space: string | null; resolved: string | null; pending: string | null } };
    warnings?: string[];
    at?: number;
  };
  catalog: { id: string; kind: string; title: string; size: number; licence: string; source_host: string; unlocks: string[]; recommend: boolean }[];
  installs: Install[];
}

const CAP_LABEL: Record<string, string> = {
  'embed.image': 'Photo understanding (image embeddings)',
  'embed.text': 'Search photos by meaning (text embeddings)',
  'face.detect': 'Faces (selfie and group cues)',
  'ocr.recognize': 'Text in images (screenshots, scans, photos of documents)',
  'llm.chat': 'Written summaries (local language model)',
  'vlm.chat': 'Vision tags for unsure photos',
  'embed.text.doc': 'Document embeddings',
  'video.probe': 'Video metadata',
  'video.keyframes': 'Video thumbnails and keyframes',
};

export function ToolsSettings() {
  const [rep, setRep] = useState<Report | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () =>
    fetch('/api/v1/tools')
      .then((r) => r.json())
      .then((d: Report) => setRep(d))
      .catch(() => setErr('Could not load the tools report'));
  useEffect(() => {
    void load();
    // Installs and removals report as they go: reload when one finishes (the installed list and capabilities change).
    const on = (d: { kind: string }) => ['done', 'failed', 'removed', 'approved', 'requested', 'starting'].includes(d.kind) && void load();
    toolEvents.add(on);
    return () => void toolEvents.delete(on);
  }, []);
  const rescan = async () => {
    setBusy(true);
    try {
      await fetch('/api/v1/tools/scan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      await load();
    } finally {
      setBusy(false);
    }
  };
  const ask = async (entry: string) => {
    setErr('');
    const r = await fetch('/api/v1/tools/installs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entry_id: entry }) });
    const d = await r.json();
    if (!r.ok) setErr(d.error || 'Could not ask');
    await load();
  };
  const remove = async (entry: string) => {
    const r = await fetch(`/api/v1/tools/installed/${entry}/remove`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const d = await r.json();
    if (!r.ok) setErr(d.error || 'Could not remove');
    await load();
  };
  const w = rep?.worker;
  const caps = Object.values(w?.capabilities?.capabilities ?? {}).filter((c) => CAP_LABEL[c.cap]);
  // The latest request per entry (newest first), shown while it waits or failed and the entry is not installed.
  const latest = new Map<string, Install>();
  for (const i of rep?.installs ?? []) if (!latest.has(i.entry_id)) latest.set(i.entry_id, i);
  const latestOpen = new Map(
    [...latest].filter(([id, i]) => ['pending', 'approved', 'installing', 'failed'].includes(i.state) && !w?.installed?.[id]),
  );
  const byId = new Map((rep?.catalog ?? []).map((c) => [c.id, c]));
  const photos = w?.capabilities?.photos;
  return (
    <section className="settings-sec">
      <h4>Tools</h4>
      {!rep && !err && <span className="spinner" />}
      {err && <div className="sheet-warn">{err}</div>}
      {w?.error && <div className="sheet-warn">The worker did not answer: {w.error}</div>}
      {rep && (
        <>
          <p>
            What the app can use now. Anything missing can be downloaded from a source pinned in the repo (exact URL and sha256), only after you say yes
            here. Your yes starts the download: the host applier service runs the installer container, which checks your approval and every checksum
            again. Nothing is installed on the host itself.
          </p>
          {w?.hardware && (
            <p className="p-muted">
              {w.hardware.cpu_cores} CPU cores{w.hardware.memory_mb ? ` · ${fmtBytes(w.hardware.memory_mb * 1048576)} RAM` : ''}
              {(w.gpus ?? []).map((g) => ` · ${g.name}${g.memory_mb ? ` (${fmtBytes(g.memory_mb * 1048576)})` : ''}`).join('')}
              {!w.gpus?.length ? ' · no GPU visible to the worker' : ''}
            </p>
          )}
          {(w?.warnings ?? []).map((x) => (
            <div key={x} className="sheet-warn">
              {x}
            </div>
          ))}
          <table className="tools-table">
            <tbody>
              {caps.map((c) => (
                <tr key={c.cap}>
                  <td>{CAP_LABEL[c.cap]}</td>
                  <td>
                    {c.chosen ? (
                      <span>
                        {c.chosen.provider} · <span className="mono">{c.chosen.model}</span> · {c.chosen.device}
                        {c.chosen.provider === 'immich-ml' ? ' · optional adapter' : ''}
                      </span>
                    ) : (
                      <span className="p-muted">not available</span>
                    )}
                    {c.missing &&
                      (c.recommendations ?? []).slice(0, 2).map((id) => {
                        const e = byId.get(id);
                        if (!e || latestOpen.has(id) || w?.installed?.[id]) return null;
                        return (
                          <button key={id} className="btn sm" onClick={() => void ask(id)} title={`${e.title}: ${fmtBytes(e.size)} from ${e.source_host}, ${e.licence}`}>
                            Install {e.title} ({fmtBytes(e.size)})…
                          </button>
                        );
                      })}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {photos?.space && (
            <p className="p-muted">
              Photos use the space <span className="mono">{photos.space}</span>
              {photos.pending ? (
                <>
                  ; <span className="mono">{photos.pending}</span> is ready and waits for a re-embed of the analysed photos (it starts by itself after an install,
                  or from the Photos board).
                </>
              ) : (
                '.'
              )}
            </p>
          )}
          {[...latestOpen.values()].map((i) => (
            <ConsentCard key={i.id} install={i} onChange={() => void load()} />
          ))}
          {w?.installed && Object.keys(w.installed).length > 0 && (
            <>
              <h5>Installed by the app</h5>
              <ul className="tools-installed">
                {Object.entries(w.installed).map(([id, r]) => (
                  <li key={id}>
                    <b>{byId.get(id)?.title ?? id}</b> <span className="mono">{String(r.version).slice(0, 12)}</span> ·{' '}
                    {fmtBytes(r.files.reduce((a, f) => a + f.size, 0))} · {r.licence ?? byId.get(id)?.licence} · from {r.source} · {r.installed_at}
                    <button className="btn ghost sm" onClick={() => void remove(id)}>
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {(w?.servers ?? []).length > 0 && (
            <>
              <h5>AI servers</h5>
              <ul className="tools-installed">
                {(w?.servers ?? []).map((s) => (
                  <li key={s.kind + s.base}>
                    <b>{s.kind === 'immich-ml' ? 'Immich ML (optional adapter)' : s.kind}</b> <span className="mono">{s.base}</span> · {s.ok ? s.version ?? 'up' : s.detail}
                    {s.models && ` · ${s.models.filter((m) => !m.excluded).length} local models${s.models.some((m) => m.remote) ? `, ${s.models.filter((m) => m.remote).length} cloud (not used)` : ''}`}
                    {s.notice && <div className="p-muted">{s.notice}</div>}
                  </li>
                ))}
              </ul>
            </>
          )}
          <div className="settings-row">
            <button className="btn" disabled={busy} onClick={() => void rescan()}>
              <Icon name="refresh" size={13} /> Rescan
            </button>
            {w?.at && <span className="p-muted">Last scan {new Date(w.at).toLocaleString()}</span>}
          </div>
        </>
      )}
    </section>
  );
}
