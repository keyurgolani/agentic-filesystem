// Settings -> AI & Tools (WP-C2, mockup 16): what I can understand and what does the work. Install is the consent:
// the always-on installer service (or the host applier's runner) downloads from the pinned source, verifies every
// file and reports bytes, percent and speed; the page shows a bar, the speed and the time left, then Ready. A host
// command appears only after a failure, as "Only if retrying keeps failing". Each capability's Choices (Choices.tsx) list
// every way to do it: built in, on your network, or a cloud service the admin picks for that one use.
import { ChecksumAsk, type Observed } from '../ui/ChecksumAsk';
import { useEffect, useState } from 'react';
import { Icon } from '../icons';
import { Button, Card, Meter, Pill, ProgressBar, Status } from '../ui';
import { toolEvents } from '../store';
import { fmtBytes } from '../util';
import { go } from '../shell/v2store';
import { ChoicesPanel, CurrentChoice, useChoices } from './Choices';

interface Entry {
  id: string;
  kind: 'model' | 'tool';
  title: string;
  size: number;
  licence: string;
  source_host: string;
  unlocks: string[];
  recommend: boolean;
}
interface Install {
  id: number;
  entry_id: string;
  state: string;
  progress: number | null;
  result: { error?: string; bytes?: number; total?: number; rate?: number; eta_s?: number; source?: string; handoff?: { to: string; at: number } } | null;
  run?: { state: string; error?: string } | null;
  host_command?: string;
  runner_online?: boolean;
  installer_online?: boolean;
  updated_at?: number;
}
interface Offer {
  provider: string;
  model: string | null;
  device: string;
}
interface Report {
  worker: {
    at?: number;
    error?: string;
    hardware?: { cpu_cores: number; memory_mb: number | null };
    gpus?: { name: string; memory_mb: number | null; used_mb: number | null }[];
    installed?: Record<string, { version: string; source: string }>;
    capabilities?: { capabilities: Record<string, { cap: string; chosen: Offer | null; missing?: boolean; recommendations?: string[] }> };
    servers?: { kind: string; ok: boolean; models?: { name: string; excluded: boolean }[] }[];
  };
  catalog: Entry[];
  installs: Install[];
  installer?: { online: boolean; last_seen: number | null };
}

const CAPS: { cap: string; use: string; title: string; what: string; icon: string; builtIn?: string; needs?: string }[] = [
  { cap: 'embed.image', use: 'photos', title: 'Understand photos', what: 'What is in a photo, events, similar shots, search by meaning', icon: 'image' },
  { cap: 'face.detect', use: 'faces', title: 'Faces', what: 'Finds faces so people can be grouped. Faces never go to a cloud service', icon: 'face' },
  { cap: 'ocr.recognize', use: 'ocr', title: 'Read text in images', what: 'What screenshots, scans and photos of documents say', icon: 'eyeScan' },
  { cap: 'vlm.chat', use: 'describe', title: 'Describe photos in words', what: 'For photos that don’t fit a category', icon: 'eye' },
  { cap: 'llm.chat', use: 'names', title: 'Names and summaries', what: 'Event names, folder kinds, one-line summaries', icon: 'sparkle' },
  { cap: 'embed.text.doc', use: 'meaning', title: 'Search documents by meaning', what: 'Finds documents by what they are about, not only their words', icon: 'search', needs: 'Needs a text-embedding model' },
  { cap: 'geo.reverse', use: 'places', title: 'Place names', what: 'The town or city where a photo was taken', icon: 'pin' },
  { cap: 'video.probe', use: 'video', title: 'Video dates and thumbnails', what: 'Reads a video’s date and length, makes a preview', icon: 'film' },
  { cap: 'extract', use: 'documents', title: 'Read documents', what: 'PDF, Word and text, for summaries and folder kinds', icon: 'doc', builtIn: 'Built in · scans need Read text in images; old .doc files need Document readers' },
  { cap: 'asr.transcribe', use: 'transcribe', title: 'Transcribe audio', what: 'Searchable text for voice notes and recordings', icon: 'mic', needs: 'Needs a transcription service' },
];
const eta = (s?: number) => (s == null || !Number.isFinite(s) ? null : s < 90 ? `about ${Math.max(1, Math.round(s))} s` : `about ${Math.round(s / 60)} min`);

export function AiTools() {
  const [rep, setRep] = useState<Report | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [choices, reloadChoices, setChoices] = useChoices();
  const load = () =>
    fetch('/api/v1/tools')
      .then((r) => r.json())
      .then((d: Report) => setRep(d))
      .catch(() => setErr('Couldn’t load the tools report'));
  useEffect(() => {
    void load();
    const on = () => (void load(), reloadChoices());
    toolEvents.add(on);
    return () => void toolEvents.delete(on);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const install = async (id: string) => {
    setBusy(id);
    setErr('');
    const r = await fetch('/api/v1/tools/installs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entry_id: id, decision: 'approved' }) });
    const d = await r.json().catch(() => ({}));
    setBusy(null);
    if (!r.ok) setErr(d.error || `HTTP ${r.status}`);
    void load();
  };
  const retry = async (inst: Install) => {
    setBusy(inst.entry_id);
    const r = await fetch(`/api/v1/tools/installs/${inst.id}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    setBusy(null);
    if (!r.ok) await install(inst.entry_id);
    void load();
  };
  // An install that finished after the worker's last report: the report catches up a moment later (the worker rescans
  // when the server tells it); until then the finished install counts, and the page asks again shortly.
  const fresh = !!rep && rep.installs.some((i) => i.state === 'done' && (i.updated_at ?? 0) >= (rep.worker.at ?? 0));
  useEffect(() => {
    if (!fresh) return;
    const t = setTimeout(() => void load(), 2500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fresh, rep]);
  if (!rep) return err ? <Pill tone="danger">{err}</Pill> : <div className="ui-skel" style={{ height: 300 }} />;
  const w = rep.worker;
  const caps = w.capabilities?.capabilities ?? {};
  const latest = new Map<string, Install>();
  for (const i of rep.installs) if (!latest.has(i.entry_id)) latest.set(i.entry_id, i);
  const byId = new Map(rep.catalog.map((c) => [c.id, c]));
  const gpu = w.gpus?.[0];
  const ollama = (w.servers ?? []).find((s) => s.kind === 'ollama' && s.ok);
  return (
    <div className="s2-stack">
      <div className="s2-hw">
        <Card pad>
          <div className="s2-hw-h">
            <Icon name="cpu" size={14} /> Graphics card
          </div>
          {gpu?.memory_mb && gpu.used_mb != null ? (
            <>
              <b className="ui-num">
                {(gpu.used_mb / 1024).toFixed(1)} <span>of {fmtBytes(gpu.memory_mb * 1048576)} in use</span>
              </b>
              <Meter height={6} segs={[{ value: gpu.used_mb, color: 'var(--accent-9)', label: 'In use' }]} total={gpu.memory_mb} label={`Graphics memory: ${fmtBytes(gpu.used_mb * 1048576)} of ${fmtBytes(gpu.memory_mb * 1048576)} in use`} />
              <span className="ui-muted">{gpu.name} · the app waits when it’s full</span>
            </>
          ) : (
            <>
              <b>{gpu ? gpu.name : 'None the app can use'}</b>
              <span className="ui-muted">{gpu ? '' : 'Photo analysis runs on the processor'}</span>
            </>
          )}
        </Card>
        <Card pad>
          <div className="s2-hw-h">
            <Icon name="bolt" size={14} /> Processor
          </div>
          <b className="ui-num">
            {w.hardware ? w.hardware.cpu_cores : '—'} <span>threads</span>
          </b>
          <span className="ui-muted">{w.hardware?.memory_mb ? `${fmtBytes(w.hardware.memory_mb * 1048576)} memory · photo analysis uses some of it` : ''}</span>
        </Card>
        <Card pad>
          <div className="s2-hw-h">
            <Icon name="download" size={14} /> Installer
          </div>
          <Status tone={rep.installer?.online ? 'ok' : rep.installs[0]?.runner_online ? 'run' : 'off'}>
            <b>{rep.installer?.online ? 'Running' : rep.installs[0]?.runner_online ? 'Through the applier service' : 'Not running'}</b>
          </Status>
          <span className="ui-muted">{rep.installer?.online ? 'Reaches only the pinned download hosts · asks you before every install' : 'Install still asks you; the host runs it'}</span>
        </Card>
      </div>
      {w.error && <Pill tone="warn">The worker did not answer: {w.error}</Pill>}
      {err && <Pill tone="danger">{err}</Pill>}
      <div className="s2-caps-h">
        <h3 className="s2-group">Capabilities</h3>
      </div>
      <Card className="s2-caps">
        {CAPS.map((c) => {
          const row = caps[c.cap];
          const chosen = row?.chosen ?? null;
          // What would unlock it: the worker's recommendation, else the catalog's first entry for the capability.
          const recId = row?.recommendations?.find((id) => byId.has(id)) ?? rep.catalog.find((e) => e.unlocks.includes(c.cap) && e.recommend !== false)?.id ?? null;
          const entry = recId ? byId.get(recId) : undefined;
          const inst = recId ? latest.get(recId) : undefined;
          const installed = !!(recId && (w.installed?.[recId] || (inst?.state === 'done' && (inst.updated_at ?? 0) >= (w.at ?? 0))));
          // Approved and handed to an installer (a click), or installing: running. Approved earlier and never
          // started: it waits for Install now (an older approval never starts on its own).
          const started = !!inst && (inst.state === 'installing' || (inst.state === 'approved' && (!!inst.result?.handoff || (!!inst.run && inst.run.state !== 'exited'))));
          const running = started && !installed;
          const waiting = !!inst && inst.state === 'approved' && !started && !installed;
          const failed = inst && inst.state === 'failed' && !installed;
          const ready = !!chosen || installed || (c.builtIn && true) || (c.cap === 'llm.chat' && !!ollama) || (c.cap === 'vlm.chat' && !!ollama);
          const pct = inst?.progress ?? 0;
          const res = inst?.result ?? {};
          const use = choices?.uses.find((u) => u.id === c.use);
          const shown = open === c.use && !!use;
          const pinned = !!use && use.mode === 'one' && use.pin.some((p) => (use.current[p] ?? 'auto') !== 'auto');
          const openChoices = () => setOpen(shown ? null : c.use);
          const connect = () => (use ? setOpen(c.use) : go({ view: 'settings', section: 'connections' }));
          return (
            <div key={c.cap} className={'s2-cap' + (running ? ' running' : '') + (failed ? ' bad' : '') + (shown ? ' open' : '')}>
              <span className="s2-conn-ic" aria-hidden="true">
                <Icon name={c.icon} size={18} />
              </span>
              <div className="s2-cap-what">
                <b>{c.title}</b>
                <span className="ui-muted">{c.what}</span>
                {use && (
                  <button type="button" className="s2-choices-toggle" aria-expanded={shown} onClick={openChoices}>
                    Choices ({use.choices.filter((x) => x.status === 'ready').length}) <Icon name={shown ? 'chevronUp' : 'chevronDown'} size={12} />
                  </button>
                )}
              </div>
              <div className="s2-cap-how">
                {running && entry ? (
                  <span className="s2-model">
                    <code>{entry.title}</code>
                    <span className="ui-tag">{fmtBytes(entry.size)}</span>
                  </span>
                ) : waiting && entry ? (
                  <>
                    <span className="ui-mono">
                      {entry.title} · {fmtBytes(entry.size)} · {entry.licence}
                    </span>
                    <span className="ui-muted" style={{ fontSize: 11.5 }}>
                      Approved earlier, not installed yet
                    </span>
                  </>
                ) : inst?.state === 'needs_checksum' && (inst.result as { observed?: Observed } | null)?.observed && !installed ? (
                  <ChecksumAsk id={inst.id} observed={(inst.result as { observed: Observed }).observed} title={entry?.title ?? 'data'} />
                ) : failed ? (
                  <>
                    <span className="ui-mono">{entry ? `${entry.title} · ${fmtBytes(entry.size)} · ${entry.licence}` : ''}</span>
                    <span className="s2-test bad">Download failed: {inst!.result?.error ?? inst!.run?.error ?? 'it stopped'}</span>
                  </>
                ) : pinned && use ? (
                  <CurrentChoice use={use} />
                ) : chosen ? (
                  <span className="s2-model">
                    <code>{chosen.model ?? (chosen.provider === 'onnx-siglip2' ? 'SigLIP 2' : chosen.provider)}</code>
                    <span className="ui-tag">{/cuda|gpu/i.test(chosen.device) ? 'GPU' : /ollama/i.test(chosen.provider) ? 'Ollama' : chosen.device === 'cloud' ? 'Cloud' : chosen.device === 'service' ? 'Your network' : chosen.device.toUpperCase()}</span>
                  </span>
                ) : c.builtIn ? (
                  <span className="s2-model">
                    <code>built in</code>
                    <span className="ui-tag">CPU</span>
                  </span>
                ) : c.needs ? (
                  <span className="ui-muted">{c.needs}</span>
                ) : entry ? (
                  <span className="ui-mono">
                    {entry.title} · {fmtBytes(entry.size)} · {entry.licence} · from {entry.source_host}
                  </span>
                ) : (c.cap === 'llm.chat' || c.cap === 'vlm.chat') && !ollama ? (
                  <span className="ui-mono">Needs a local model server (Ollama)</span>
                ) : (
                  <span className="ui-mono">{ollama ? 'Ollama · local' : 'Not available'}</span>
                )}
              </div>
              <div className="s2-cap-act">
                {waiting ? (
                  <Button size="sm" variant="primary" icon="download" busy={busy === recId} onClick={() => void retry(inst!)} title="You approved this earlier; it starts when you say so">
                    Install now
                  </Button>
                ) : running ? (
                  <Status tone="run">{pct ? `Installing · ${pct}%` : 'Starting'}</Status>
                ) : failed ? (
                  <Button size="sm" icon="refresh" busy={busy === recId} onClick={() => void retry(inst!)}>
                    Try again
                  </Button>
                ) : ready || pinned ? (
                  <Status tone="ok">Ready</Status>
                ) : c.needs ? (
                  <Button size="sm" onClick={connect}>
                    {use ? 'See choices' : 'Connect…'}
                  </Button>
                ) : entry ? (
                  <Button size="sm" variant="primary" icon="download" busy={busy === recId} onClick={() => void install(entry.id)}>
                    Install
                  </Button>
                ) : (
                  <Button size="sm" variant="ghost" onClick={connect}>
                    {use ? 'See choices' : 'Connect…'}
                  </Button>
                )}
              </div>
              {running && entry && (
                <div className="s2-install">
                  <ol className="s2-isteps" aria-label="Install steps">
                    <li className="done">
                      <Icon name="check" size={13} /> Approved
                    </li>
                    <li className={inst!.state === 'installing' && pct < 100 ? 'on' : pct >= 100 ? 'done' : ''}>
                      {inst!.state === 'installing' && pct < 100 ? <span className="ui-spin" /> : <Icon name="download" size={13} />} Downloading
                    </li>
                    <li className={pct >= 100 ? 'on' : ''}>
                      <Icon name="shieldCheck" size={13} /> Check sha256
                    </li>
                    <li>
                      <Icon name="bolt" size={13} /> Turn on
                    </li>
                  </ol>
                  <ProgressBar value={inst!.state === 'installing' ? pct / 100 : null} flowing={!!res.rate} label={`Installing ${entry.title}`} valueText={`${pct}%`} />
                  <span className="ui-muted ui-num">
                    {inst!.state === 'approved'
                      ? 'Starting the installer…'
                      : [res.bytes != null ? `${fmtBytes(res.bytes)} of ${fmtBytes(res.total ?? entry.size)}` : `${pct}%`, `from ${entry.source_host} (pinned)`, res.rate ? `${fmtBytes(res.rate)}/s` : null, eta(res.eta_s) ? `${eta(res.eta_s)} left` : null].filter(Boolean).join(' · ')}
                  </span>
                </div>
              )}
              {shown && use && (
                <ChoicesPanel
                  use={use}
                  onView={(v) => {
                    setChoices(v);
                    void load();
                  }}
                />
              )}
              {failed && (
                <div className="s2-cap-fallback">
                  <b>Only if retrying keeps failing:</b> put the file in the download cache from another computer, then run this once on the server. The page shows it as soon as it’s installed.
                  <code className="s2-cmd">{inst!.host_command ?? `afs tools install ${recId}`}</code>
                </div>
              )}
            </div>
          );
        })}
      </Card>
    </div>
  );
}
