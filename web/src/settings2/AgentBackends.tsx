// Settings -> Claude -> Background agent (docs/agent.md, "Choosing the background agent"): the agent tools found on
// this server and in the background agent's image, what each one can do, what it needs, and the choice. Claude Code
// is the default. A tool can be chosen only when the background agent reports it installed with a credential.
// Keys typed here are write-only (the server keeps them in its secrets folder; Claude never sees them).
import { useEffect, useState } from 'react';
import { Banner, Button, Chip, Input, Pill, Radio, Status, type StatusTone } from '../ui';
import { ServiceMark } from '../ui/ServiceMark';
import { timeAgo } from '../util';

interface HostRow {
  found: boolean;
  path: string | null;
  version: string | null;
  config_paths: string[];
  login_marker: boolean;
  logged_in: boolean | null;
  method: string | null;
  providers: { name: string; type: string }[];
}
interface Cred {
  kind: 'key' | 'env' | 'login';
  env: string | null;
  label: string;
  warning: string | null;
  mount: string | null;
  files: string[] | null;
}
interface Caps {
  vision: boolean;
  structured_output: boolean;
  model_tiers: boolean;
  cost: 'usd' | 'tokens' | 'none';
  resume: boolean;
  stream: boolean;
  skills: string;
  instructions: string;
  limits: { usd_per_run?: string; turns?: string; timeout?: string };
  permissions: string;
}
export interface AgentRow {
  id: string;
  title: string;
  vendor: string;
  headless: boolean;
  adapter: boolean;
  reason: string | null;
  headless_how: string | null;
  capabilities: Caps;
  tiers: Record<string, string>;
  tier_note: string | null;
  image: { how: string; version: string; package?: string; source?: string } | null;
  notice: string | null;
  docs: string[];
  credentials: Cred[];
  host: HostRow | null;
  runner: { installed: boolean; version: string | null; credential: string; problem: string | null } | null;
  ready: boolean | null;
  ready_why: string | null;
  credential: string | null;
  key: { set: boolean; at?: number | null; provider?: string };
  chosen: boolean;
}
export interface AgentsView {
  chosen: string;
  default: string;
  scanned_at: number | null;
  runner_at: number | null;
  agents: AgentRow[];
}

// Simple Icons has marks for these (servicemarks.gen.ts); the others get a letter tile from a short name.
const MARK_TITLE: Record<string, string> = { codex: 'Codex', antigravity: 'Antigravity', 'antigravity-cli': 'Antigravity' };

const ago = (ms: number) => (timeAgo(ms) === 'now' ? 'just now' : `${timeAgo(ms)} ago`);
const cap1 = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

export function agentStatus(a: AgentRow): { tone: StatusTone; text: string } {
  if (!a.adapter) return { tone: 'off', text: a.headless ? 'Detected · no adapter yet' : 'Can’t serve in the background' };
  if (a.ready) return { tone: a.chosen ? 'ok' : 'neutral', text: a.chosen ? 'Serving requests' : 'Ready' };
  if (a.ready === null) return { tone: 'off', text: 'Waiting for the background agent' };
  if (a.runner && !a.runner.installed) return { tone: 'off', text: 'Not in the background agent' };
  return { tone: 'warn', text: 'Needs setup' };
}

function hostLine(a: AgentRow): string {
  const h = a.host;
  if (!h) return 'Not scanned on this server yet';
  if (!h.found) return h.config_paths.length ? 'Not installed here (its settings folder is)' : 'Not installed on this server';
  const v = h.version ? `v${h.version}` : 'installed';
  const s = h.logged_in === true ? `signed in${h.method && h.method !== 'providers' ? ` (${h.method === 'chatgpt' ? 'ChatGPT' : h.method === 'api_key' ? 'API key' : h.method})` : ''}` : h.logged_in === false ? 'not signed in' : '';
  const prov = h.providers?.length ? ` · ${h.providers.length} provider${h.providers.length === 1 ? '' : 's'}` : '';
  return `On this server: ${v}${s ? ` · ${s}` : ''}${prov}`;
}

function capChips(c: Caps) {
  return [
    c.vision && { k: 'vision', t: 'Sees images', i: 'eye' },
    c.model_tiers && { k: 'tiers', t: 'Model tiers', i: 'layers' },
    { k: 'cost', t: c.cost === 'usd' ? 'Reports cost in $' : c.cost === 'tokens' ? 'Reports tokens only' : 'No cost report', i: 'receipt' },
    c.resume && { k: 'resume', t: 'Resumes threads', i: 'history' },
    c.structured_output && { k: 'json', t: 'Structured output', i: 'code' },
    c.skills && c.skills !== 'none' && { k: 'skills', t: c.skills === 'native' ? 'Skills: native' : 'Skills: in the prompt', i: 'book' },
  ].filter(Boolean) as { k: string; t: string; i: string }[];
}

export function BackgroundAgent({ runnerOn }: { runnerOn: boolean }) {
  const [v, setV] = useState<AgentsView | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const load = () =>
    fetch('/api/v1/agents')
      .then((r) => r.json())
      .then((d: AgentsView) => setV(d))
      .catch(() => setErr('Couldn’t load the agent tools'));
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, []);
  const choose = async (id: string) => {
    setErr('');
    setBusy(id);
    const r = await fetch('/api/v1/settings/agent.runner.backend', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: id }) });
    const d = await r.json().catch(() => ({}));
    setBusy('');
    if (!r.ok) return setErr(d.error || `HTTP ${r.status}`);
    void load();
  };
  if (!v) return err ? <Pill tone="danger">{err}</Pill> : <p className="ui-muted">Loading the agent tools…</p>;
  const chosen = v.agents.find((a) => a.chosen);
  return (
    <div className="s2-agents">
      <p className="ui-muted s2-agents-lead">
        The agent tool that answers a request when no Claude session takes it. Claude Code is the default; any tool here runs with read-only access and the same <code>afs</code> commands, and only proposes plans you approve.
      </p>
      {!runnerOn && (
        <Banner tone="info" title="The background agent is off.">
          Turn it on with <code>AFS_RUNNER_ENABLED=true</code> and the <code>agent</code> compose profile (docs/agent.md). You can pick its tool now.
        </Banner>
      )}
      {chosen && chosen.ready === false && runnerOn && (
        <Banner tone="warn" title={`${chosen.title} can’t serve yet.`}>
          {chosen.ready_why}
        </Banner>
      )}
      <div className="s2-list ui-card" role="radiogroup" aria-label="Background agent">
        {v.agents.map((a) => (
          <AgentItem key={a.id} a={a} open={open === a.id} onOpen={() => setOpen(open === a.id ? null : a.id)} onChoose={() => void choose(a.id)} busy={busy === a.id} onChanged={() => void load()} />
        ))}
      </div>
      <p className="ui-muted s2-agents-foot">
        Server scan {v.scanned_at ? ago(v.scanned_at) : 'not run yet'}: run <code>afs agents scan</code> on the server to refresh (the daily host scan does it too).
        {v.runner_at ? ` The background agent checked in ${ago(v.runner_at)}.` : ''}
      </p>
      {err && <Pill tone="danger">{err}</Pill>}
    </div>
  );
}

function AgentItem({ a, open, onOpen, onChoose, busy, onChanged }: { a: AgentRow; open: boolean; onOpen: () => void; onChoose: () => void; busy: boolean; onChanged: () => void }) {
  const st = agentStatus(a);
  const can = a.adapter && (a.ready === true || a.chosen);
  return (
    <div className={'s2-agent' + (a.chosen ? ' on' : '')}>
      <div className="s2-agent-top">
        <ServiceMark kind={a.id} title={MARK_TITLE[a.id] ?? a.title} size={34} />
        <div className="grow">
          <div className="s2-agent-name">
            <span>{a.title}</span>
            <span className="ui-muted">{a.vendor}</span>
            {a.id === 'claude-code' && <Chip>Default</Chip>}
          </div>
          <p className="ui-ell">{a.adapter || a.host?.found ? hostLine(a) : a.reason}</p>
          {a.adapter && a.runner && (
            <p className="ui-ell">
              In the background agent: {a.runner.installed ? `v${a.runner.version ?? '?'}` : 'not installed'}
              {a.runner.installed ? ` · ${a.credential === 'key' ? 'key from Settings' : a.credential === 'env' ? 'key from .env' : a.credential === 'login' ? 'signed in' : 'no credential'}` : ''}
            </p>
          )}
        </div>
        <Status tone={st.tone}>{st.text}</Status>
        <span className="act">
          {a.adapter ? (
            <Radio name="afs-background-agent" checked={a.chosen} disabled={!can || busy} onChange={() => onChoose()} label={a.chosen ? 'Chosen' : 'Use'} aria-label={`Use ${a.title} as the background agent`} />
          ) : null}
          <Button size="sm" variant="ghost" aria-expanded={open} onClick={onOpen}>
            {open ? 'Close' : a.adapter && !a.ready ? 'Set up' : 'Details'}
          </Button>
        </span>
      </div>
      <div className="s2-agent-caps" aria-label={`What ${a.title} supports`}>
        {a.adapter ? capChips(a.capabilities).map((c) => (
          <Chip key={c.k} icon={c.i}>
            {c.t}
          </Chip>
        )) : <span className="ui-muted">{a.headless ? 'Has a headless mode; no adapter in this release.' : 'An editor, not a command-line agent.'}</span>}
      </div>
      {open && <AgentDetails a={a} onChanged={onChanged} />}
    </div>
  );
}

function AgentDetails({ a, onChanged }: { a: AgentRow; onChanged: () => void }) {
  const key = a.credentials.find((c) => c.kind === 'key');
  const tiers = Object.entries(a.tiers).filter(([, m]) => m);
  return (
    <div className="s2-agent-det">
      {a.reason && <p>{a.reason}</p>}
      {a.notice && (
        <Banner tone="info" title="Before you use it:">
          {a.notice}
        </Banner>
      )}
      {a.adapter && (
        <>
          <h4 className="s2-sub">How it runs</h4>
          <p className="ui-muted">
            <code>{a.headless_how}</code>. {cap1(a.capabilities.permissions)}
          </p>
          {a.capabilities.instructions && <p className="ui-muted">Instructions: {a.capabilities.instructions}.</p>}
          <p className="ui-muted">
            Limits: turns {a.capabilities.limits.turns === 'native' ? 'by the tool' : 'by the background agent'}; dollars per request {a.capabilities.limits.usd_per_run === 'none' ? 'not available (it reports tokens only), so the turn cap and the time limit apply' : a.capabilities.limits.usd_per_run === 'native' ? 'by the tool' : 'by the background agent'}.
          </p>
          <h4 className="s2-sub">Models by difficulty</h4>
          {tiers.length ? (
            <ul className="s2-tiers">
              {tiers.map(([t, m]) => (
                <li key={t}>
                  <b>{t}</b> <code>{m}</code>
                </li>
              ))}
            </ul>
          ) : (
            <p className="ui-muted">{a.tier_note ?? 'The tool’s own default model.'}</p>
          )}
          <h4 className="s2-sub">Set up a credential (one of these)</h4>
          <ol className="s2-steps">
            {a.credentials.map((c, i) => (
              <li key={i}>
                {c.label}
                {c.kind === 'env' && c.env && (
                  <>
                    {' '}
                    (<code>{c.env}</code>)
                  </>
                )}
                {c.kind === 'login' && c.mount && (
                  <>
                    {' '}
                    at <code>{c.mount}</code>
                  </>
                )}
                {c.warning && <p className="s2-agent-warn">{c.warning}</p>}
              </li>
            ))}
          </ol>
          {key && <AgentKeyForm a={a} onDone={onChanged} />}
          {a.image && (a.runner?.installed ? (
            <p className="ui-muted">
              In the background agent’s image: {a.image.package ?? a.title} {a.runner.version ?? a.image.version} ({a.image.how === 'npm' ? 'from npm, an exact version' : a.image.source}).
            </p>
          ) : (
            <p className="ui-muted">
              The background agent’s image needs it: add <code>{a.id}</code> to <code>AFS_RUNNER_AGENT_CLIS</code> and rebuild (<code>docker compose build agent</code>); it installs {a.image.package ?? a.title} {a.image.version} ({a.image.how === 'npm' ? 'from npm, an exact version' : a.image.source}).
            </p>
          ))}
        </>
      )}
      {a.docs.length > 0 && (
        <p className="ui-muted s2-agent-docs">
          Its documentation:{' '}
          {a.docs.map((d, i) => (
            <span key={d}>
              {i > 0 && ' · '}
              <a href={d} target="_blank" rel="noreferrer noopener">
                {new URL(d).pathname.replace(/\/$/, '').split('/').slice(-1)[0] || new URL(d).host}
              </a>
            </span>
          ))}
        </p>
      )}
    </div>
  );
}

function AgentKeyForm({ a, onDone }: { a: AgentRow; onDone: () => void }) {
  const needsProvider = a.id === 'opencode';
  const [k, setK] = useState('');
  const [prov, setProv] = useState(a.key.provider ?? '');
  const [err, setErr] = useState('');
  const save = async () => {
    setErr('');
    const res = await fetch(`/api/v1/agents/${a.id}/key`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ api_key: k, ...(needsProvider ? { provider: prov } : {}) }) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return setErr(d.error || `HTTP ${res.status}`);
    setK('');
    onDone();
  };
  const remove = async () => {
    const res = await fetch(`/api/v1/agents/${a.id}/key`, { method: 'DELETE' });
    if (!res.ok) return setErr(`HTTP ${res.status}`);
    onDone();
  };
  return (
    <div className="s2-key">
      {needsProvider && <Input placeholder="provider id (anthropic, openai, openrouter…)" aria-label="OpenCode provider id" value={prov} onChange={(e) => setProv(e.target.value.trim())} />}
      <Input type="password" autoComplete="off" placeholder={a.key.set ? 'a key is set; type a new one to replace it' : 'API key'} aria-label={`${a.title} API key`} value={k} onChange={(e) => setK(e.target.value)} />
      <div className="s2-inline">
        <Button size="sm" variant="primary" icon="key" disabled={!k || (needsProvider && !prov)} onClick={() => void save()}>
          Save key
        </Button>
        {a.key.set && (
          <Button size="sm" variant="ghost" onClick={() => void remove()}>
            Remove key
          </Button>
        )}
        <span className="ui-muted" style={{ fontSize: 11.5 }}>
          {a.key.set ? `Set${a.key.at ? ` ${ago(a.key.at)}` : ''}${a.key.provider ? ` for ${a.key.provider}` : ''}. ` : ''}Stored on the server only; never shown again; only the background agent reads it.
        </span>
      </div>
      {err && <Pill tone="danger">{err}</Pill>}
    </div>
  );
}
