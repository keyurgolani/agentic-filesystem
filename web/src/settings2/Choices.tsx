// Settings -> AI & Tools -> a capability's Choices (docs/integrations.md, "Choices for every capability"): every way to
// do one thing, grouped by where it runs: on this machine, on your network, in the cloud. Each says what it needs and
// what leaves the machine. Set up reuses the Connections steps (address, key, model, Test); "Use this" picks it. A cloud
// service is used only after you confirm it for that one use, and sensitive or Local only items never go to it.
import { useCallback, useEffect, useState } from 'react';
import { Icon } from '../icons';
import { Banner, Button, Checkbox, Dialog, Input, Pill, Sheet, Status, Tag } from '../ui';
import { go } from '../shell/v2store';

export interface Choice {
  id: string;
  title: string;
  where: 'builtin' | 'local' | 'network' | 'cloud';
  status: 'ready' | 'planned';
  kind?: string;
  provider?: string;
  note?: string;
  needs: string | null;
  data_leaves: string | null;
  docs_url: string | null;
  pricing: string | null;
  licence: string | null;
  needs_address: boolean;
  content_notice: boolean;
  suggested_models: Record<string, string>;
  connected: string[];
  available: boolean | null;
  key_fields: string[];
  key_optional: boolean;
  address: string | null;
  placeholder: string | null;
}
export interface Conn {
  id: string;
  kind: string;
  title: string;
  where: 'local' | 'network' | 'cloud';
  state: string;
  base_url: string | null;
  key_set: boolean;
  models: Record<string, string[]>;
  last_test: { ok: boolean; error?: string | null } | null;
}
export interface Use {
  id: string;
  title: string;
  what: string;
  caps: string[];
  pin: string[];
  mode: 'one' | 'all';
  note: string | null;
  cloud_note: string | null;
  current: Record<string, string>;
  cloud: boolean;
  chosen: Record<string, { provider: string; model: string | null; local: boolean; where: string | null } | null>;
  connections: Conn[];
  choices: Choice[];
}
export interface ChoicesView {
  allow_remote: boolean;
  cloud_allowed: string[];
  worker: boolean;
  uses: Use[];
}

async function call(method: string, url: string, body?: unknown) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || `HTTP ${r.status}`), { code: d.code as string | undefined });
  return d;
}

/** The choices view, and a way to reload it (or replace it with what "Use this" answered). */
export function useChoices(): [ChoicesView | null, () => void, (v: ChoicesView) => void] {
  const [v, setV] = useState<ChoicesView | null>(null);
  const load = useCallback(() => {
    fetch('/api/v1/capabilities/choices')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: ChoicesView | null) => d && setV(d))
      .catch(() => {});
  }, []);
  useEffect(() => load(), [load]);
  return [v, load, setV];
}

const MODEL_CAPS = ['llm.chat', 'vlm.chat', 'embed.text.doc', 'asr.transcribe'];
const GROUPS: { key: string; title: string; icon: string; has: (c: Choice) => boolean }[] = [
  { key: 'here', title: 'On this machine', icon: 'monitor', has: (c) => c.where === 'builtin' || c.where === 'local' },
  { key: 'net', title: 'On your network', icon: 'server', has: (c) => c.where === 'network' },
  { key: 'cloud', title: 'Cloud', icon: 'cloud', has: (c) => c.where === 'cloud' },
];
const pinOf = (u: Use) => (u.pin[0] ? u.current[u.pin[0]] ?? 'auto' : 'auto');
const pinRow = (pin: string) => pin.split('/')[0];

/** One line for the capability row: what serves it now. */
export function CurrentChoice({ use }: { use: Use }) {
  const pin = pinOf(use);
  const chosen = use.pin[0] ? use.chosen[use.pin[0]] : null;
  if (use.mode === 'all') return <span className="ui-muted">Every connected one is used</span>;
  if (pin === 'auto') return <span className="ui-muted">Automatic{chosen ? ` · now ${chosen.model ?? chosen.provider}` : ''}</span>;
  const conn = use.connections.find((c) => c.id === pinRow(pin));
  const model = pin.includes('/') ? pin.slice(pin.indexOf('/') + 1) : null;
  const name = conn?.title ?? use.choices.find((c) => c.provider === pin)?.title ?? pin;
  return (
    <span className="s2-model">
      <code>{model ?? name}</code>
      <span className="ui-tag">{conn?.where === 'cloud' ? 'Cloud' : conn ? 'Your network' : 'This machine'}</span>
    </span>
  );
}

/** The choices for one use, grouped by where they run. */
export function ChoicesPanel({ use, onView }: { use: Use; onView: (v: ChoicesView) => void }) {
  const [setup, setSetup] = useState<Choice | null>(null);
  const [ask, setAsk] = useState<{ id: string; title: string; model: string | null; leaves: string | null } | null>(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const pin = pinOf(use);
  const pickable = use.mode === 'one' && use.pin.length > 0;
  const choose = async (choice: string, model: string | null = null, cloud = false) => {
    setBusy(choice);
    setErr('');
    try {
      onView(await call('PUT', '/api/v1/capabilities/choice', { use: use.id, choice, model, cloud }));
      setAsk(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  const useConn = (c: Conn, model: string | null = null) => {
    if (c.where === 'cloud') setAsk({ id: c.id, title: c.title, model, leaves: use.choices.find((x) => x.kind === c.kind)?.data_leaves ?? null });
    else void choose(c.id, model);
  };
  const modelFor = (c: Conn) => Object.entries(c.models ?? {}).find(([, caps]) => caps.some((x) => use.pin.includes(x)))?.[0] ?? null;
  const inUse = (c: Conn) => pinRow(pin) === c.id;
  const ready = (c: Conn) => c.state === 'enabled' || c.state === 'degraded';
  return (
    <div className="s2-choices">
      <p className="s2-choices-lead">
        {use.what} {use.mode === 'all' ? 'Every connected one is used, so there is nothing to pick.' : ''}
      </p>
      {err && <Pill tone="danger">{err}</Pill>}
      {pickable && (
        <div className={'s2-choice' + (pin === 'auto' ? ' on' : '')}>
          <div className="grow">
            <b>Automatic</b>
            <span className="ui-muted">The app picks what runs on this machine or your network first. It never picks a cloud service by itself.</span>
          </div>
          {pin === 'auto' ? <Status tone="ok">In use</Status> : <Button size="sm" busy={busy === 'auto'} onClick={() => void choose('auto')}>Use this</Button>}
        </div>
      )}
      {use.connections.length > 0 && (
        <section className="s2-choice-group" aria-label="Connected">
          <h4>
            <Icon name="plug" size={14} /> Connected
          </h4>
          {use.connections.map((c) => (
            <div key={c.id} className={'s2-choice' + (inUse(c) ? ' on' : '')}>
              <div className="grow">
                <b>
                  {c.title} {c.where === 'cloud' && <Tag icon="cloud">Cloud</Tag>}
                </b>
                <span className="ui-muted ui-ell">
                  {[c.base_url, modelFor(c), c.state === 'needs_key' ? 'needs a key' : !ready(c) ? 'not turned on' : c.last_test && !c.last_test.ok ? 'last test failed' : null].filter(Boolean).join(' · ')}
                </span>
              </div>
              {!pickable ? (
                <Status tone={ready(c) ? 'ok' : 'off'}>{ready(c) ? 'Used' : 'Off'}</Status>
              ) : inUse(c) ? (
                <Status tone="ok">In use</Status>
              ) : ready(c) ? (
                <Button size="sm" busy={busy === c.id} onClick={() => useConn(c, modelFor(c))}>
                  Use this
                </Button>
              ) : (
                <Button size="sm" variant="ghost" onClick={() => go({ view: 'settings', section: 'connections' })}>
                  Finish in Connections
                </Button>
              )}
            </div>
          ))}
        </section>
      )}
      {GROUPS.map((g) => {
        const list = use.choices.filter(g.has);
        if (!list.length) return null;
        return (
          <section key={g.key} className="s2-choice-group" aria-label={g.title}>
            <h4>
              <Icon name={g.icon} size={14} /> {g.title}
            </h4>
            {g.key === 'cloud' && (
              <p className="s2-choice-note">
                {use.cloud_note ?? 'Used only for what you choose here. Sensitive and Local only items never go to a cloud service, and photos near home stay here.'}
              </p>
            )}
            {list.map((c) => (
              <ChoiceItem
                key={c.id}
                c={c}
                inUse={c.where === 'builtin' && pin === c.provider}
                pickable={pickable}
                busy={busy === c.provider}
                onUse={() => c.provider && void choose(c.provider)}
                onSetUp={() => setSetup(c)}
              />
            ))}
          </section>
        );
      })}
      {setup && (
        <SetupSheet
          use={use}
          c={setup}
          onClose={() => {
            setSetup(null);
            void call('GET', '/api/v1/capabilities/choices').then(onView).catch(() => {});
          }}
          onConnected={(conn, model) => {
            setSetup(null);
            useConn(conn, model);
          }}
        />
      )}
      <Dialog
        open={!!ask}
        title={`Use ${ask?.title ?? ''} for “${use.title}”?`}
        onClose={() => setAsk(null)}
        actions={
          <>
            <Button variant="ghost" onClick={() => setAsk(null)}>
              Cancel
            </Button>
            <Button variant="primary" busy={!!ask && busy === ask.id} onClick={() => ask && void choose(ask.id, ask.model, true)}>
              Use {ask?.title}
            </Button>
          </>
        }
      >
        <p>It is a cloud service: what it reads leaves this machine.</p>
        {ask?.leaves && (
          <p>
            <b>What is sent:</b> {ask.leaves}
          </p>
        )}
        <p className="ui-muted">Sensitive and Local only items are never sent; those stay on this machine. This applies to “{use.title}” only, and Automatic switches back.</p>
      </Dialog>
    </div>
  );
}

function ChoiceItem({ c, inUse, pickable, busy, onUse, onSetUp }: { c: Choice; inUse: boolean; pickable: boolean; busy: boolean; onUse: () => void; onSetUp: () => void }) {
  const planned = c.status === 'planned';
  return (
    <div className={'s2-choice' + (planned ? ' planned' : '') + (inUse ? ' on' : '')}>
      <div className="grow">
        <b>
          {c.title} {planned && <Tag outline>Planned</Tag>} {c.licence && <span className="ui-tag">{c.licence}</span>}
        </b>
        {c.note && <span className="ui-muted">{c.note}</span>}
        {!planned && (
          <dl className="s2-choice-facts">
            {c.needs && (
              <>
                <dt>Needs</dt>
                <dd>{c.needs}</dd>
              </>
            )}
            {c.data_leaves && (
              <>
                <dt>Leaves this machine</dt>
                <dd>{c.data_leaves}</dd>
              </>
            )}
            {c.pricing && (
              <>
                <dt>Cost</dt>
                <dd>{c.pricing}</dd>
              </>
            )}
          </dl>
        )}
        {c.docs_url && (
          <a className="s2-choice-docs" href={c.docs_url} target="_blank" rel="noopener noreferrer">
            How to set it up <Icon name="open" size={12} />
          </a>
        )}
      </div>
      {planned ? null : c.where === 'builtin' ? (
        c.available === false ? (
          <span className="ui-muted">Install it above</span>
        ) : inUse ? (
          <Status tone="ok">In use</Status>
        ) : pickable ? (
          <Button size="sm" busy={busy} onClick={onUse}>
            Use this
          </Button>
        ) : (
          <Status tone="ok">Built in</Status>
        )
      ) : (
        <Button size="sm" variant={c.connected.length ? 'ghost' : undefined} onClick={onSetUp}>
          {c.connected.length ? 'Set up another' : 'Set up'}
        </Button>
      )}
    </div>
  );
}

/** Set up a choice: the Connections steps in one sheet (address, key, model, what is sent, then Connect and test). */
function SetupSheet({ use, c, onClose, onConnected }: { use: Use; c: Choice; onClose: () => void; onConnected: (conn: Conn, model: string | null) => void }) {
  const modelCap = use.pin.find((x) => MODEL_CAPS.includes(x)) ?? use.caps.find((x) => MODEL_CAPS.includes(x)) ?? null;
  const [addr, setAddr] = useState(c.address ?? '');
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [model, setModel] = useState(modelCap ? c.suggested_models[modelCap] ?? '' : '');
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [done, setDone] = useState<{ conn: Conn; ok: boolean; error?: string } | null>(null);
  const cloud = c.where === 'cloud';
  const needAddr = !cloud || c.needs_address;
  const needKey = c.key_fields.length > 0 && !c.key_optional;
  const can = (!needAddr || !!addr.trim()) && (!needKey || c.key_fields.every((f) => (keys[f] ?? '').trim())) && (!c.content_notice || ack);
  const connect = async () => {
    setBusy(true);
    setErr('');
    try {
      const added = await call('POST', '/api/v1/integrations', { kind: c.kind, base_url: addr.trim(), title: c.title });
      const id: string = added.integration.id;
      const filled = Object.fromEntries(Object.entries(keys).filter(([, v]) => v.trim()));
      if (Object.keys(filled).length) await call('PUT', `/api/v1/integrations/${id}/secret`, filled);
      if (model.trim() && modelCap) await call('PATCH', `/api/v1/integrations/${id}`, { settings: { models: { [model.trim()]: [modelCap] } } });
      await call('POST', `/api/v1/integrations/${id}/enable`, c.content_notice ? { content_ack: true } : {});
      setKeys({});
      const t = await call('POST', `/api/v1/integrations/${id}/test`, {}).catch((e: Error) => ({ test: { ok: false, error: e.message } }));
      const r = t.integration ?? added.integration;
      setDone({
        conn: { id, kind: c.kind ?? '', title: r.title ?? c.title, where: cloud ? 'cloud' : 'network', state: r.state ?? 'enabled', base_url: r.base_url ?? null, key_set: true, models: {}, last_test: t.test ?? null },
        ok: !!t.test?.ok,
        error: t.test?.error ?? undefined,
      });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      open
      onClose={onClose}
      title={`Set up ${c.title}`}
      footer={
        done ? (
          <>
            <Button variant="ghost" onClick={onClose}>
              Close
            </Button>
            {use.mode === 'one' && (
              <Button variant="primary" onClick={() => onConnected(done.conn, model.trim() || null)}>
                Use it for “{use.title}”
              </Button>
            )}
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" busy={busy} disabled={!can} onClick={() => void connect()}>
              Connect and test
            </Button>
          </>
        )
      }
    >
      <div className="s2-setup">
        {c.note && <p className="ui-muted">{c.note}</p>}
        {needAddr && (
          <label className="s2-setup-f">
            <span>{cloud ? 'Your resource’s address' : 'Address'}</span>
            <Input value={addr} placeholder={c.placeholder ?? 'http://server.example.lan:8000'} onChange={(e) => setAddr(e.target.value)} aria-label="Address" />
          </label>
        )}
        {c.key_fields.map((f) => (
          <label key={f} className="s2-setup-f">
            <span>
              {f === 'api_key' ? 'API key' : f.replace(/_/g, ' ')}
              {c.key_optional ? ' (only if it has one)' : ''}
            </span>
            <Input type="password" autoComplete="off" value={keys[f] ?? ''} onChange={(e) => setKeys({ ...keys, [f]: e.target.value })} aria-label={f.replace(/_/g, ' ')} />
          </label>
        ))}
        {c.key_fields.length > 0 && <p className="s2-choice-note">Stored write-only on this machine. It is never shown again, never logged and never reaches Claude.</p>}
        {modelCap && (
          <label className="s2-setup-f">
            <span>Model</span>
            <Input value={model} placeholder="the model's name" onChange={(e) => setModel(e.target.value)} aria-label="Model" />
          </label>
        )}
        {c.content_notice && (
          <Checkbox
            checked={ack}
            onChange={setAck}
            label={cloud ? `Send to ${c.title}` : `Send file contents to ${c.title}`}
            hint={`${c.data_leaves ?? 'File contents are sent.'}${cloud ? ' Sensitive and Local only items never are.' : ''}`}
          />
        )}
        {err && <Banner tone="danger" title="That didn’t work.">{err}</Banner>}
        {done && (
          <Banner tone={done.ok ? 'ok' : 'warn'} title={done.ok ? 'Connected, and the test passed.' : 'Connected, but the test failed.'}>
            {done.ok ? null : done.error}
          </Banner>
        )}
      </div>
    </Sheet>
  );
}
