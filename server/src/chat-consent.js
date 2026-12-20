// Chat follows the consent levels (Claude-first wave 4; DECISIONS 9, the owner: "Gate chat too").
//
//   level      a conversation starts at its place's level: the lowest level of the places of the items it is about
//              (Names by default), or its organization's when it is an organization's conversation. Local only (an adult
//              or private folder among them) means an agent sees nothing of it.
//   at Names   agents get names and metadata only (size, dates, type, duration and resolution from headers): no text,
//              pages, thumbnails, frames, OCR text or local-model summaries (summaries are derived from content).
//   asking     when an answer needs content the agent asks with a consent card (POST …/consent/requests): exactly which
//              items would be read and what would be sent. The owner answers in the app:
//                once     Allow once: these items, these derivatives, in this conversation
//                folder   Allow for this folder: the items' common folder goes to Samples (a place row, kept; Settings →
//                         Assistant lists it and can take it back)
//                deny     Don't
//   recording  every request and answer is a chat_consent row; every grant is a ledger row (derivative 'grant'); every
//              derivative handed out under a grant is a ledger row with the thread ("What Claude saw" in the thread).
//   gate       covers(thread, path, kind) is what the agent routes ask before they hand out a snippet, a thumbnail or a
//              summary for a conversation (agent and runner tokens alike), exactly as they ask content.effective() for
//              an organization.
// The interactive host session can read the host's files without the server; it follows the same rule by policy
// (.claude/skills/_shared/RULES.md) and asks with `afs chat consent request`.
import crypto from 'node:crypto';
import { rank, WHAT } from './content.js';

export const KINDS = ['text', 'image'];
/** What each kind sends, in the card's words. */
export const SENDS = {
  text: 'the first page as redacted text (at most 1.2 KB; account, card and ID numbers, e-mail addresses and phone numbers blanked out)',
  image: 'a small thumbnail (190 px at most, no location, no file data) on a numbered contact sheet',
};
/** Which kind a derivative needs: a snippet or a local-model summary is text; a sheet tile is an image. */
export const KIND_OF = { snippet: 'text', summary: 'text', sheet_tile: 'image', sheet: 'image' };
const within = (p, root) => p === root || root === '/' || p.startsWith(root.replace(/\/+$/, '') + '/');

function commonFolder(paths) {
  if (!paths.length) return null;
  const parts = paths.map((p) => p.split('/').filter(Boolean));
  const out = [];
  for (let i = 0; ; i++) {
    const seg = parts[0][i];
    if (seg == null || parts.some((x) => x[i] !== seg)) break;
    out.push(seg);
  }
  return '/' + out.join('/');
}

export function createChatConsent(conn, { content, db, orgs, volumeRoots = () => [], now = () => Date.now() }) {
  const q = {
    ins: conn.prepare(`INSERT INTO chat_consent (id, thread_id, state, items, what, reason, folder, level, asked_by, asked_at)
      VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?) RETURNING *`),
    get: conn.prepare('SELECT * FROM chat_consent WHERE id = ?'),
    list: conn.prepare('SELECT * FROM chat_consent WHERE thread_id = ? ORDER BY asked_at'),
    answer: conn.prepare("UPDATE chat_consent SET state = ?, answered_at = ? WHERE id = ? AND state = 'pending' RETURNING *"),
    withdraw: conn.prepare("UPDATE chat_consent SET state = 'withdrawn', answered_at = ? WHERE id = ? AND state IN ('once', 'folder') RETURNING *"),
    setMsg: conn.prepare('UPDATE chat_consent SET message_id = ? WHERE id = ?'),
    used: conn.prepare('UPDATE chat_consent SET used = used + ? WHERE id = ?'),
  };
  const out = (r) => r && {
    id: r.id, thread_id: r.thread_id, state: r.state, items: JSON.parse(r.items), what: JSON.parse(r.what), reason: r.reason, folder: r.folder,
    level: r.level, asked_by: r.asked_by, asked_at: r.asked_at, answered_at: r.answered_at, message_id: r.message_id, used: r.used,
  };

  /** The organization whose conversation this is (an organization's agent tasks and Revise run in its thread). */
  function orgOf(threadId) {
    const t = Number(threadId);
    return orgs.list({ includeArchived: true, limit: 1000 }).find((o) => o.thread_id === t) ?? null;
  }
  /** The folders and items a conversation is about: every selection its owner attached (the open folder counts). */
  function scopeOf(threadId) {
    const paths = new Set();
    for (const m of db.getMessages(threadId)) if (m.role === 'user') for (const p of m.selection ?? []) if (typeof p === 'string' && p.startsWith('/')) paths.add(p);
    return [...paths];
  }

  /** The thread's level: {level, rev, source, org?, places: [{path, level, source}], local_only: [...], what}. */
  function level(threadId) {
    const o = orgOf(threadId);
    if (o) {
      const e = content.effective(o);
      return { level: e.level, rev: e.rev, source: 'organization', org: o.id, places: o.scope.folders.map((f) => ({ path: f, ...content.forPath(f) })), what: WHAT[e.level] };
    }
    const scope = scopeOf(threadId);
    const per = scope.map((p) => ({ path: p, ...content.forPath(p) }));
    let lv;
    let src;
    if (!per.length) {
      const d = content.get('default', '*');
      lv = d?.level ?? 'names';
      src = d ? 'default' : 'built-in';
    } else {
      const low = per.reduce((m, x) => (rank(x.level) < rank(m.level) ? x : m), per[0]);
      lv = low.level;
      src = low.source;
    }
    return { level: lv, rev: per.reduce((m, x) => Math.max(m, x.rev ?? 0), 0), source: src, org: null, places: per.slice(0, 20), what: WHAT[lv] };
  }

  const list = (threadId) => q.list.all(Number(threadId)).map(out);
  const get = (id) => out(q.get.get(id));

  /**
   * Whether the thread may hand an agent `kind` ('text' | 'image') of one item: {ok, via, grant?, level}. The item's own
   * place (or the thread's organization when it is inside it) at Samples or Deep allows it; else a once grant of this
   * thread naming the item and the kind. A Local only place never does. The worker's gate still refuses sensitive and
   * protected items at Samples.
   */
  function covers(threadId, path, kind) {
    if (content.forced(path)) return { ok: false, level: 'local_only', why: 'an adult or private folder' };
    const o = orgOf(threadId);
    const inOrg = o && o.scope.folders.some((f) => within(path, f));
    const place = content.forPath(path);
    if (place.level === 'local_only') return { ok: false, level: 'local_only', why: place.why ?? 'a private place' };
    const lv = inOrg ? content.effective(o).level : place.level;
    if (lv === 'local_only') return { ok: false, level: lv, why: 'a private place' };
    if (rank(lv) >= rank('samples')) return { ok: true, via: inOrg ? 'organization' : 'place', level: lv, rev: inOrg ? content.effective(o).rev : place.rev ?? 0 };
    const g = list(threadId).find((r) => r.state === 'once' && r.what.includes(kind) && r.items.some((it) => it.path === path));
    if (g) return { ok: true, via: 'once', grant: g.id, level: 'samples', rev: 0 };
    return { ok: false, level: lv };
  }

  /**
   * A request: items described by the worker ([{path, name, family, tier, id?, sha1?}]), the kinds, the reason. Items
   * already covered are dropped (nothing to ask); protected and Local only items are never asked about.
   */
  function request(threadId, { items, what, reason, asked_by = 'interactive' }) {
    const kinds = [...new Set(what)].filter((k) => KINDS.includes(k));
    if (!kinds.length) throw Object.assign(new Error(`what is ${KINDS.join(' or ')}`), { status: 400 });
    const lv = level(threadId);
    if (lv.level === 'local_only') throw Object.assign(new Error('this conversation is about a Local only place: an agent sees nothing of it, and asking is not offered'), { status: 403, code: 'local_only' });
    const rows = [];
    const covered = [];
    const never = [];
    for (const it of items) {
      if (it.tier === 'protected' || it.tier === 'local_only' || content.forced(it.path)) {
        never.push({ ...it, why: it.tier === 'protected' ? 'protected: never read' : 'Local only: an agent sees nothing of it' });
        continue;
      }
      const need = kinds.filter((k) => !covers(threadId, it.path, k).ok);
      if (!need.length) {
        covered.push(it);
        continue;
      }
      // What would really be sent: nothing of a sensitive item at Samples; a kind the item has (the worker says).
      const sends = it.tier === 'sensitive' ? [] : need.filter((k) => (Array.isArray(it.can) ? it.can : KINDS).includes(k));
      rows.push({ path: it.path, name: it.name, family: it.family, tier: it.tier, ...(it.id != null ? { id: it.id } : {}), ...(it.sha1 ? { sha1: it.sha1 } : {}),
        sends, ...(it.tier === 'sensitive' ? { why: 'sensitive: never sent at Samples (it needs Deep, as redacted text)' } : {}) });
    }
    if (!rows.length) return { request: null, covered, never };
    const folder = commonFolder(rows.map((r) => r.path));
    const inVolume = (f) => f && f !== '/' && volumeRoots().some((v) => within(f, v));
    const id = 'c' + crypto.randomBytes(5).toString('hex');
    const r = out(q.ins.get(id, Number(threadId), JSON.stringify(rows), JSON.stringify(kinds), String(reason).slice(0, 400), inVolume(folder) ? folder : null, lv.level, asked_by, now()));
    return { request: r, covered, never };
  }
  const setMessage = (id, msgId) => q.setMsg.run(msgId, id);

  /** The owner's answer: once | folder | deny. Folder sets the items' common folder to Samples (a place row). */
  function answer(id, choice, { by = 'admin' } = {}) {
    const cur = get(id);
    if (!cur) throw Object.assign(new Error(`no consent request ${id}`), { status: 404 });
    if (cur.state !== 'pending') throw Object.assign(new Error(`this request was already answered (${cur.state})`), { status: 409, code: 'answered' });
    if (choice === 'folder' && !cur.folder) throw Object.assign(new Error('these items have no one folder in a place: choose Allow once'), { status: 400, code: 'no_folder' });
    const state = choice === 'deny' ? 'denied' : choice;
    if (!['once', 'folder', 'denied'].includes(state)) throw Object.assign(new Error('choice is once, folder or deny'), { status: 400 });
    let place = null;
    if (state === 'folder') {
      const was = content.forPath(cur.folder);
      if (was.level === 'local_only') throw Object.assign(new Error(`${cur.folder} is Local only: an agent sees nothing of it`), { status: 409, code: 'local_only' });
      // Never lower a place that is already Deep.
      if (rank(was.level) < rank('samples')) place = content.set('place', cur.folder, 'samples', { by, via: 'chat', why: `Allowed in conversation ${cur.thread_id}` });
      else place = { scope: { kind: 'place', id: cur.folder }, level: was.level, rev: was.rev };
    }
    const r = out(q.answer.get(state, now(), id));
    if (!r) throw Object.assign(new Error('this request was already answered'), { status: 409, code: 'answered' });
    // The grant itself is a ledger row (the thread's "What Claude saw" lists it with what it allowed).
    if (state !== 'denied')
      content.record('', [{ derivative: 'grant', item: id, bytes: 0, tokens: 0, file: state === 'folder' ? cur.folder : null }],
        { level: state === 'folder' ? 'samples' : 'once', rev: place?.rev ?? 0, agent: 'owner', thread: cur.thread_id });
    return { request: r, place };
  }
  function withdraw(id) {
    // A folder grant is a place row: withdrawing the request leaves the place as it is (Settings → Assistant sets it).
    const r = out(q.withdraw.get(now(), id));
    if (!r) throw Object.assign(new Error('only a grant (once or folder) can be withdrawn'), { status: 409 });
    return r;
  }
  const markUsed = (id, n = 1) => id && q.used.run(n, id);

  /** The owner's and the agent's view: level, grants, pending requests, what was seen here. */
  function view(threadId) {
    const lv = level(threadId);
    const all = list(threadId);
    return {
      thread: Number(threadId), level: lv.level, source: lv.source, org: lv.org, places: lv.places, sees: lv.what.sees, never: lv.what.never,
      grants: all.filter((r) => ['once', 'folder'].includes(r.state)), pending: all.filter((r) => r.state === 'pending'),
      answered: all.filter((r) => ['denied', 'withdrawn'].includes(r.state)), seen: content.ledgerSummary('', { thread: Number(threadId) }),
      sends: SENDS, kinds: KINDS,
    };
  }

  const exists = (threadId) => /^\d+$/.test(String(threadId)) && !!db.getThreadRow(Number(threadId));
  return { level, scopeOf, orgOf, list, get, covers, request, setMessage, answer, withdraw, markUsed, view, commonFolder, exists };
}

/** The card's words for an answer (the message the agent receives as kind=consent). */
export function answerText(r, choice) {
  const n = r.items.length;
  const what = r.what.map((k) => (k === 'text' ? 'redacted text' : 'thumbnails')).join(' and ');
  if (choice === 'once') return `Allowed once: Claude may read ${n} item${n === 1 ? '' : 's'} (${what}) in this conversation.`;
  if (choice === 'folder') return `Allowed for this folder: Claude may see samples (${what}) of \`${r.folder}\` from now on.`;
  return `Not allowed: Claude won't read ${n === 1 ? 'this item' : `these ${n} items`}.`;
}
