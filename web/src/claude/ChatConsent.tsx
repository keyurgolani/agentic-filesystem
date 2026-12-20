// Chat follows the consent levels (Claude-first wave 4; DECISIONS 9, the owner: "Gate chat too"). A conversation starts
// at its place's level (Names by default: names and metadata only). When an answer needs content, Claude posts a consent
// card in the thread: exactly which items it would read and what would be sent, with Allow once (these items), Allow
// for this folder (Samples for that place) and Don't. The composer's "Claude sees" chip opens what this conversation lets
// Claude see, its grants (Withdraw) and What Claude saw here (the ledger rows of the thread).
import { useEffect, useMemo, useState } from 'react';
import { Icon, KindGlyph } from '../icons';
import { Button, ClaudeTag, Popover, type Anchor } from '../ui';
import { anyEvents } from '../store';
import { baseName, fmtLong, placePath, timeAgo } from '../util';

type Level = 'local_only' | 'names' | 'samples' | 'deep';
type Kind = 'text' | 'image';
export interface ConsentItem {
  path: string;
  name: string;
  family: string;
  tier: 'personal' | 'sensitive' | 'protected' | 'local_only';
  id?: number;
  sends: Kind[];
  why?: string;
}
export interface ConsentRequest {
  id: string;
  thread_id: number;
  state: 'pending' | 'once' | 'folder' | 'denied' | 'withdrawn';
  items: ConsentItem[];
  what: Kind[];
  reason: string;
  folder: string | null;
  level: Level;
  asked_by: string;
  asked_at: number;
  answered_at: number | null;
  used: number;
}
interface LedgerRow {
  id: number;
  derivative: string;
  item: string | null;
  file: string | null;
  agent: string | null;
  consent_level: string;
  at: number;
}
export interface ThreadConsent {
  thread: number;
  level: Level;
  source: string;
  org: string | null;
  places: { path: string; level: Level; source: string }[];
  sees: string[];
  never: string[];
  grants: ConsentRequest[];
  pending: ConsentRequest[];
  answered: ConsentRequest[];
  seen: { line: string; items: number; by_derivative: Record<string, { rows: number; items: number }> };
  sends: Record<Kind, string>;
  rows: LedgerRow[];
}

const LEVEL: Record<Level, string> = { local_only: 'Local only', names: 'Names', samples: 'Samples', deep: 'Deep' };
const KIND_WORD: Record<Kind, string> = { text: 'redacted text', image: 'a thumbnail' };
const DERIV: Record<string, string> = { grant: 'You allowed', snippet: 'Redacted snippet', sheet: 'Contact sheet', sheet_tile: 'Thumbnail', folder_map: 'Folder map' };

const cache = new Map<number, { at: number; v: ThreadConsent }>();
const waiting = new Map<number, Promise<ThreadConsent | null>>();
function fetchConsent(thread: number, fresh = false): Promise<ThreadConsent | null> {
  const c = cache.get(thread);
  if (!fresh && c && Date.now() - c.at < 4000) return Promise.resolve(c.v);
  const w = waiting.get(thread);
  if (w && !fresh) return w;
  const p = fetch(`/api/v1/threads/${thread}/consent`)
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      const v = (d?.consent ?? null) as ThreadConsent | null;
      if (v) cache.set(thread, { at: Date.now(), v });
      return v;
    })
    .catch(() => null)
    .finally(() => waiting.delete(thread));
  waiting.set(thread, p);
  return p;
}

/** The conversation's consent view, live: it reloads on its own consent events and new messages. */
export function useThreadConsent(thread: number | null | undefined): [ThreadConsent | null, () => void] {
  const [v, setV] = useState<ThreadConsent | null>(thread ? cache.get(thread)?.v ?? null : null);
  const load = (fresh = true) => {
    if (thread) void fetchConsent(thread, fresh).then(setV);
  };
  useEffect(() => {
    if (!thread) return setV(null);
    load(false);
    const on = (name: string, d: unknown) => {
      const t = (d as { thread_id?: number })?.thread_id;
      if ((name === 'chat_consent' || name === 'message') && t === thread) load(true);
      else if (name === 'consent') load(true);
    };
    anyEvents.add(on);
    return () => void anyEvents.delete(on);
  }, [thread]);
  return [v, () => load(true)];
}

async function answer(thread: number, id: string, choice: 'once' | 'folder' | 'deny'): Promise<string | null> {
  try {
    const r = await fetch(`/api/v1/threads/${thread}/consent/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ choice }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return d.error || 'Could not save your answer';
    if (d.consent) cache.set(thread, { at: Date.now(), v: d.consent });
    return null;
  } catch {
    return 'Could not reach the server';
  }
}
async function withdraw(thread: number, id: string): Promise<string | null> {
  const r = await fetch(`/api/v1/threads/${thread}/consent/${id}/withdraw`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null);
  if (!r?.ok) return 'Could not withdraw it';
  cache.delete(thread);
  return null;
}

const what = (kinds: Kind[]) => kinds.map((k) => (k === 'text' ? 'redacted text' : 'thumbnails')).join(' and ');

/** The consent card in a conversation: what Claude would read and send, and the three choices. */
export function ChatConsentCard({ thread, requestId }: { thread: number; requestId: string }) {
  const [v, reload] = useThreadConsent(thread);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const r = useMemo(() => (v ? [...v.pending, ...v.grants, ...v.answered].find((x) => x.id === requestId) ?? null : null), [v, requestId]);
  if (!v) return <div className="cl-consent loading" aria-hidden="true" />;
  if (!r) return <div className="cl-consent gone">This request is no longer here.</div>;
  const n = r.items.length;
  const pick = async (choice: 'once' | 'folder' | 'deny') => {
    setBusy(choice);
    setErr('');
    const e = await answer(thread, r.id, choice);
    setBusy(null);
    if (e) setErr(e);
    reload();
  };
  const sending = r.items.filter((it) => it.sends.length);
  const kinds = [...new Set(r.items.flatMap((it) => it.sends))] as Kind[];
  return (
    <section className={'cl-consent' + (r.state === 'pending' ? ' open' : '')} aria-labelledby={`cc-${r.id}`}>
      <header>
        <Icon name="eye" size={16} />
        <h4 id={`cc-${r.id}`}>
          Claude asks to look at {n === 1 ? '1 item' : `${n} items`}
        </h4>
        <ClaudeTag icon="eye" title={`This conversation is at ${LEVEL[v.level]}: names and metadata only until you allow more`}>
          {LEVEL[r.level]}
        </ClaudeTag>
      </header>
      <ul className="items" aria-label="The items Claude would read">
        {r.items.map((it) => (
          <li key={it.path} title={placePath(it.path)}>
            <KindGlyph kind={it.family === 'image' ? 'image' : it.family === 'media' ? 'video' : 'doc'} ext={it.name.includes('.') ? it.name.split('.').pop()!.toLowerCase() : undefined} size={16} />
            <span className="nm ui-ell">{it.name}</span>
            <span className={'sd' + (it.sends.length ? '' : ' none')}>{it.sends.length ? it.sends.map((k) => KIND_WORD[k]).join(', ') : it.tier === 'sensitive' ? 'nothing: sensitive' : 'nothing to send'}</span>
          </li>
        ))}
      </ul>
      <div className="sends">
        <b>What would be sent</b>
        {kinds.length ? (
          <ul>
            {kinds.map((k) => (
              <li key={k}>{v.sends[k] ?? KIND_WORD[k]}</li>
            ))}
          </ul>
        ) : (
          <p>Nothing: {n === 1 ? 'this item is' : 'these items are'} sensitive, so nothing of {n === 1 ? 'it' : 'them'} is sent at this level.</p>
        )}
        <p className="never">Never: originals, locations, sensitive items, protected files. Every item Claude is given is listed under What Claude saw.</p>
      </div>
      {r.state === 'pending' ? (
        <>
          <div className="acts">
            <Button variant="primary" size="sm" busy={busy === 'once'} disabled={!!busy || !sending.length} onClick={() => void pick('once')}>
              Allow once
            </Button>
            <Button
              size="sm"
              busy={busy === 'folder'}
              disabled={!!busy || !r.folder}
              title={r.folder ? `Samples for ${placePath(r.folder)}: Claude may see small thumbnails and redacted text of items there from now on` : 'These items are in more than one place'}
              onClick={() => void pick('folder')}
            >
              Allow for this folder
            </Button>
            <Button variant="ghost" size="sm" busy={busy === 'deny'} disabled={!!busy} onClick={() => void pick('deny')}>
              Don’t
            </Button>
          </div>
          <p className="hint">
            <b>Allow once</b>: these {n === 1 ? 'item' : `${n} items`}, in this conversation. <b>Allow for this folder</b>: Samples for{' '}
            {r.folder ? <span className="ui-obj">{baseName(r.folder) || r.folder}</span> : 'their folder'}, kept until you change it in Settings → Assistant.
          </p>
        </>
      ) : (
        <p className={'done ' + r.state} role="status">
          <Icon name={r.state === 'denied' || r.state === 'withdrawn' ? 'x' : 'check'} size={14} />
          {r.state === 'once' && `You allowed this once${r.answered_at ? `, ${timeAgo(r.answered_at)}` : ''}. ${r.used ? `Claude read ${r.used} of ${r.used === 1 ? 'it' : 'them'} so far.` : 'Nothing read yet.'}`}
          {r.state === 'folder' && `You allowed samples of ${r.folder ? placePath(r.folder) : 'this folder'} (${what(r.what)}).`}
          {r.state === 'denied' && 'You said no. Claude answers from names and dates.'}
          {r.state === 'withdrawn' && 'You took this back.'}
        </p>
      )}
      {err && (
        <p className="err" role="alert">
          {err}
        </p>
      )}
    </section>
  );
}

/** The composer's chip: what Claude may see in this conversation, as a button that opens the details. */
export function SeesChip({ thread }: { thread: number | null }) {
  const [v, reload] = useThreadConsent(thread);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  if (!thread || !v)
    return (
      <ClaudeTag icon="eye" title="Claude reads names, sizes and dates. It asks in the conversation before it reads any file.">
        Claude sees: names and dates
      </ClaudeTag>
    );
  const allowed = v.grants.length;
  const label = v.level === 'local_only' ? 'Claude sees nothing here' : v.level === 'names' ? (allowed ? `Claude sees: names · ${allowed} allowed` : 'Claude sees: names and dates') : `Claude sees: ${LEVEL[v.level].toLowerCase()}`;
  return (
    <>
      <button
        type="button"
        className="ui-tag clay cl-sees"
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        onClick={(e) => {
          const b = (e.currentTarget as HTMLElement).getBoundingClientRect();
          setAnchor({ x: Math.max(8, b.left), y: b.top - 8, placement: 'above' });
          reload();
        }}
      >
        <Icon name="eye" size={12} />
        {label}
      </button>
      <Popover open={!!anchor} anchor={anchor} onClose={() => setAnchor(null)} label="What Claude may see here" className="cl-sees-pop">
        <SeesPanel v={v} thread={thread} onChange={reload} />
      </Popover>
    </>
  );
}

function SeesPanel({ v, thread, onChange }: { v: ThreadConsent; thread: number; onChange: () => void }) {
  const [err, setErr] = useState('');
  const where = v.org ? 'this organization’s level' : v.places[0] ? `${placePath(v.places[0].path)} is at ${LEVEL[v.places[0].level]}` : 'every place starts at Names';
  return (
    <div className="cl-sees-body">
      <h4>
        This conversation is at {LEVEL[v.level]}
        <span className="ui-muted"> ({where})</span>
      </h4>
      <p className="ui-muted">Claude may use: {v.sees.join('; ')}.</p>
      {v.level === 'names' && <p className="ui-muted">When an answer needs a file’s content, Claude asks you here first.</p>}
      <h5>What you allowed</h5>
      {v.grants.length === 0 ? (
        <p className="ui-muted">Nothing yet.</p>
      ) : (
        <ul className="grants">
          {v.grants.map((g) => (
            <li key={g.id}>
              <span className="tx">
                {g.state === 'folder' ? `Samples of ${g.folder ? placePath(g.folder) : 'a folder'}` : `${g.items.length} item${g.items.length === 1 ? '' : 's'} once (${what(g.what)})`}
                <span className="ui-muted ui-num"> · {g.answered_at ? timeAgo(g.answered_at) : ''}</span>
              </span>
              {g.state === 'once' && (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={async () => {
                    const e = await withdraw(thread, g.id);
                    if (e) setErr(e);
                    onChange();
                  }}
                >
                  Withdraw
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {v.grants.some((g) => g.state === 'folder') && <p className="ui-muted">A folder’s level changes in Settings → Assistant → What Claude may see.</p>}
      <h5>What Claude saw here</h5>
      <p>{v.seen.line === 'Nothing yet' ? 'Nothing yet.' : v.seen.line}</p>
      {v.rows.filter((r) => r.derivative !== 'grant').length > 0 && (
        <ul className="seen" tabIndex={0} aria-label="Every item Claude was given in this conversation">
          {v.rows
            .filter((r) => r.derivative !== 'grant')
            .slice(-40)
            .map((r) => (
              <li key={r.id}>
                <span>{DERIV[r.derivative] ?? r.derivative}</span>
                <span className="ui-muted">{r.item ?? r.file ?? ''}</span>
                <span className="ui-muted ui-num" title={fmtLong(r.at)}>
                  {timeAgo(r.at)}
                </span>
              </li>
            ))}
        </ul>
      )}
      {err && <p role="alert">{err}</p>}
    </div>
  );
}
