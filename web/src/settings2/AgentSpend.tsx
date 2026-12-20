// Settings → Assistant (Claude-first wave 2, WP-C12a, WP-C14a; DECISIONS 1, 3, 4, 5): the one-time account-terms notice,
// optional money limits (none by default: the estimate is always shown, a limit only when you set one; the turn cap and
// the timeout stay as safety limits), today's spend, the routing of work by difficulty, and each place's default for
// what an agent may see (every place starts at Names; Deep only per place, with a second confirmation).
import { useEffect, useState } from 'react';
import { Banner, Button, Checkbox, Chip, Input, Pill, Segmented } from '../ui';
import type { SpendV1 } from '../api';

interface SettingRow {
  key: string;
  value: unknown;
  source: string;
  locked: boolean;
}
type Level = 'local_only' | 'names' | 'samples' | 'deep';
const LEVEL: Record<Level, string> = { local_only: 'Local only', names: 'Names', samples: 'Samples', deep: 'Deep' };
const usd = (x: number | null | undefined) => (x == null ? '—' : `$${x < 1 ? x.toFixed(2) : x.toFixed(2)}`);

async function putSetting(key: string, value: unknown) {
  const r = await fetch(`/api/v1/settings/${key}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
}

/** DECISIONS 3: check model training is off on the account the background agent uses, or use an API key. Shown until seen. */
export function TermsNotice({ rows, onChange }: { rows: SettingRow[]; onChange: () => void }) {
  const ack = rows.find((r) => r.key === 'agent.terms_notice_ack');
  const [err, setErr] = useState('');
  if (!ack || ack.value === true) return null;
  return (
    <Banner
      tone="info"
      icon="shield"
      title="One check for the account the background agent uses"
      action={
        <Button
          size="sm"
          variant="secondary"
          onClick={() =>
            putSetting('agent.terms_notice_ack', true).then(onChange, (e) => setErr(e.message))
          }
        >
          I checked
        </Button>
      }
    >
      What an agent is shown (contact sheets, redacted snippets) goes to its provider’s cloud. On a Claude subscription, open claude.ai → Settings → Privacy and check that “Help improve Claude” is off, or give the background agent a Console API key (commercial terms) instead.
      {err && <Pill tone="danger">{err}</Pill>}
    </Banner>
  );
}

function LimitRow({ title, hint, row, onChange }: { title: string; hint: string; row?: SettingRow; onChange: () => void }) {
  const [val, setVal] = useState('');
  const [err, setErr] = useState('');
  if (!row) return null;
  const cur = typeof row.value === 'number' ? row.value : null;
  const save = (v: number | null) => {
    setErr('');
    putSetting(row.key, v).then(
      () => (setVal(''), onChange()),
      (e) => setErr(e.message),
    );
  };
  return (
    <div className="s2-limit">
      <div className="s2-limit-t">
        <b>{title}</b>
        <span className="ui-muted">{hint}</span>
      </div>
      <div className="s2-limit-c">
        <span className="ui-num">{cur == null ? 'No limit' : usd(cur)}</span>
        <Input inputMode="decimal" aria-label={`${title}, in dollars`} placeholder={cur == null ? 'No limit' : String(cur)} value={val} disabled={row.locked} onChange={(e) => setVal(e.target.value.replace(/[^0-9.]/g, ''))} />
        <Button size="sm" variant="secondary" disabled={row.locked || !val || !(Number(val) >= 0)} onClick={() => save(Number(val))}>
          Set
        </Button>
        {cur != null && (
          <Button size="sm" variant="ghost" disabled={row.locked} onClick={() => save(null)}>
            No limit
          </Button>
        )}
      </div>
      {row.source === 'env' && <span className="ui-muted s2-limit-src">From .env ({row.key})</span>}
      {err && <Pill tone="danger">{err}</Pill>}
    </div>
  );
}

interface Routing {
  provider_title: string;
  tiers: { tier: string; model: string; on: boolean }[];
  kinds: Record<string, string>;
  easy_gate: { set: string | null; passed: boolean | null; at: number | null; why?: string | null; how?: string };
  night?: { open: boolean; label: string; next: number | null };
}

/** Spending: today's spend, the optional limits, and how work is routed by difficulty. */
export function Spending({ rows, onChange }: { rows: SettingRow[]; onChange: () => void }) {
  const [day, setDay] = useState<SpendV1 | null>(null);
  const [routing, setRouting] = useState<Routing | null>(null);
  useEffect(() => {
    fetch('/api/v1/spend')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setDay(d.spend), () => {});
    fetch('/api/v1/routing')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setRouting(d.routing), () => {});
  }, [rows]);
  const get = (k: string) => rows.find((r) => r.key === k);
  const turns = get('agent.runner.max_turns')?.value;
  const timeout = get('agent.runner.timeout_s')?.value;
  return (
    <div className="s2-spend">
      <p className="ui-muted" style={{ marginTop: 0 }}>
        There is no money limit unless you set one. Each organization shows its estimate before it starts and what it spent; the background agent always stops at {String(turns ?? 40)} turns and {Math.round(Number(timeout ?? 900) / 60)} minutes a run, and Pause stops it.
      </p>
      <p className="s2-spend-today">
        Today: <b className="ui-num">{usd(day?.spent.usd ?? 0)}</b> in {day?.spent.runs ?? 0} run{day?.spent.runs === 1 ? '' : 's'}
        {day?.api_equivalent && (day?.spent.usd ?? 0) > 0 ? ' (API-equivalent on your plan)' : ''}
      </p>
      <LimitRow title="Per run" hint="One background run stops here." row={get('agent.runner.max_usd_run')} onChange={onChange} />
      <LimitRow title="Per day" hint="Over it, the background agent pauses until midnight." row={get('agent.runner.max_usd_day')} onChange={onChange} />
      <LimitRow title="Per organization" hint="The default for each organization’s work; one can have its own." row={get('agent.runner.max_usd_org')} onChange={onChange} />
      {routing && (
        <div className="s2-route">
          <b>Models by difficulty</b> <span className="ui-muted">on {routing.provider_title}</span>
          <ul>
            {routing.tiers.map((t) => (
              <li key={t.tier}>
                <Chip>{t.tier}</Chip> {t.model}
                {!t.on && <span className="ui-muted"> · off until it passes the labelled-image test as well as normal ({routing.easy_gate.passed === false ? 'it did not' : 'not run yet'}); its work goes to normal</span>}
              </li>
            ))}
          </ul>
          <p className="ui-muted" style={{ margin: 0 }}>
            The library profile and structures use normal; bulk checks start at easy; ambiguous, disputed, sensitive borderline and big-library calls move to hard. Each result records the model that made it.
          </p>
          {routing.easy_gate.why && (
            <p className="s2-route-why">
              <b>Why easy is off:</b> {routing.easy_gate.why}. <b>To run the test:</b> {routing.easy_gate.how}.
            </p>
          )}
          {routing.night && (
            <p className="ui-muted" style={{ margin: 0 }}>
              Deep organizations run at night, {routing.night.label} (the nightly update and the index crawl), two at a time{routing.night.open ? '; the night window is open now' : ''}.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

interface PlaceRow {
  scope: { kind: string; id: string };
  level: Level;
  why?: string;
}

/** Each place's default for what an agent may see (Settings; organizations inherit it unless their card sets one). */
export function PlaceConsent() {
  const [d, setD] = useState<{ default: { level: Level }; places: PlaceRow[] } | null>(null);
  const [p, setP] = useState('');
  const [level, setLevel] = useState<Level>('local_only');
  const [deep, setDeep] = useState(false);
  const [err, setErr] = useState('');
  const load = () =>
    fetch('/api/v1/consent')
      .then((r) => r.json())
      .then(setD, () => {});
  useEffect(() => void load(), []);
  const save = async (path: string, lv: Level | null) => {
    setErr('');
    const r = await fetch('/api/v1/consent/places', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path, level: lv, ...(lv === 'deep' ? { confirm_deep: true } : {}) }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return setErr(j.error || `HTTP ${r.status}`);
    setP('');
    setDeep(false);
    void load();
  };
  if (!d) return <p className="ui-muted">Loading…</p>;
  return (
    <div className="s2-places">
      <p className="ui-muted" style={{ marginTop: 0 }}>
        Every place starts at <b>Names</b> (names, counts and dates; never content). Folders whose names read adult or private are always <b>Local only</b>. An organization’s card can allow Samples for that organization; <b>Deep</b> (the redacted text of sensitive documents, never their images) is set here, per place, only.
      </p>
      {d.places.length > 0 && (
        <ul className="s2-places-l">
          {d.places.map((x) => (
            <li key={x.scope.id}>
              <code className="ui-code">{x.scope.id}</code> <Pill tone={x.level === 'local_only' ? 'neutral' : x.level === 'names' ? 'info' : 'warn'}>{LEVEL[x.level]}</Pill>
              <Button size="xs" variant="ghost" onClick={() => void save(x.scope.id, null)} aria-label={`Back to the default for ${x.scope.id}`}>
                Reset
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="s2-places-add">
        <Input aria-label="A place or folder (its full path)" placeholder="/srv/media/Private" value={p} onChange={(e) => setP(e.target.value)} />
        <Segmented<Level>
          label="Level for this place"
          value={level}
          onChange={setLevel}
          options={[
            { value: 'local_only', label: 'Local only' },
            { value: 'names', label: 'Names' },
            { value: 'samples', label: 'Samples' },
            { value: 'deep', label: 'Deep' },
          ]}
        />
        {level === 'deep' && <Checkbox checked={deep} onChange={setDeep} label="Yes: Claude may read the redacted first page of sensitive documents here (never their images)" />}
        <Button size="sm" variant="secondary" disabled={!p.startsWith('/') || (level === 'deep' && !deep)} onClick={() => void save(p.trim(), level)}>
          Set
        </Button>
      </div>
      {err && <Pill tone="danger">{err}</Pill>}
    </div>
  );
}
