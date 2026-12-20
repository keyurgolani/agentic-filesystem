// What an agent may see of the owner's content (Claude-first wave 1, WP-C3; CLAUDE-ENGINE.md §6; DECISIONS 1, 2), and
// the ledger of every derivative an agent was given. Agent-neutral: the background agent may be Claude Code (the default)
// or another provider; an interactive session counts the same.
//
//   levels     local_only < names < samples < deep (schemas/content-consent.v1.json)
//   default    every place starts at names (today's behaviour: paths, names, counts, local labels; never content)
//   place      a place or folder row (the owner marks a folder private: local_only; Deep is per place, by explicit choice)
//   org        an organization's own row (Samples is turned on per organization); it never goes above a local_only place
//   forced     a folder whose name reads adult or intimate (manifests/protected-paths.json sensitive.local_only_dir_words)
//              is local_only, whatever is set
//   ledger     agent_ledger: one row per item per derivative (sheet tiles, snippets, ...) and one per rendered file
//
// Nothing here sends anything: the routes that hand out derivatives (contact sheets) ask allowed() first and record() after.
import { dirname } from 'node:path/posix';

export const LEVELS = ['local_only', 'names', 'samples', 'deep'];
export const rank = (l) => LEVELS.indexOf(l);
const within = (p, root) => p === root || root === '/' || p.startsWith(root.replace(/\/+$/, '') + '/');

/** What each level lets an agent see, in plain lines (the switch, the CLI, wave 2's consent card). */
export const WHAT = {
  local_only: {
    title: 'Local only',
    sees: ['Nothing: the agent is not used here. Local models do what they can.'],
    never: ['names', 'thumbnails', 'text', 'counts beyond a total'],
  },
  names: {
    title: 'Names',
    sees: ['Folder and file names, counts, sizes, dates, city-level places', 'What local models guessed, and how sure they were'],
    never: ['File contents', 'Thumbnails', 'Text from documents', 'Locations (coordinates)'],
  },
  samples: {
    title: 'Samples',
    sees: [
      'Small thumbnails (190 px or less) of the photos it checks, numbered on contact sheets, with no location and no file data',
      'The first lines of documents it samples, with account, card and ID numbers, e-mail addresses and phone numbers blanked out',
    ],
    never: ['Sensitive items (IDs, passports, medical records, full statements): shown as grey tiles and counts', 'Protected files', 'Originals', 'Locations (coordinates)'],
  },
  deep: {
    title: 'Deep',
    sees: ['Everything in Samples', 'The first page of sensitive documents as redacted text (never their images)'],
    never: ['Images of sensitive items', 'Intimate content', 'Protected files', 'Originals', 'Raw identifiers'],
  },
};
export const TERMS_LINE = 'What is sent goes to the agent provider\'s cloud: check that model training ("Help improve Claude") is off on the account the background agent uses, or use an API key.';

export function createContent(conn, { localOnlyWords = null, now = () => Date.now() } = {}) {
  const forcedRe = localOnlyWords ? new RegExp(localOnlyWords, 'i') : null;
  const q = {
    get: conn.prepare('SELECT * FROM content_consent WHERE scope_kind = ? AND scope_id = ?'),
    all: conn.prepare('SELECT * FROM content_consent WHERE scope_kind = ? ORDER BY scope_id'),
    upsert: conn.prepare(`INSERT INTO content_consent (scope_kind, scope_id, level, rev, deep_confirmed, by, via, why, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_kind, scope_id) DO UPDATE SET level = excluded.level, rev = excluded.rev, deep_confirmed = excluded.deep_confirmed,
        by = excluded.by, via = excluded.via, why = excluded.why, at = excluded.at RETURNING *`),
    del: conn.prepare('DELETE FROM content_consent WHERE scope_kind = ? AND scope_id = ? RETURNING *'),
    log: conn.prepare('INSERT INTO content_consent_log (scope_kind, scope_id, level, rev, by, at) VALUES (?, ?, ?, ?, ?, ?)'),
    maxRev: conn.prepare('SELECT max(rev) AS r FROM content_consent_log WHERE scope_kind = ? AND scope_id = ?'),
    ledgerIns: conn.prepare(`INSERT INTO agent_ledger (org, task, run, agent, sha1, item, derivative, file, bytes, tokens, consent_level, consent_rev, at, thread)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    ledgerBy: conn.prepare(`SELECT derivative, count(*) AS n, count(DISTINCT coalesce(sha1, item)) AS items, sum(bytes) AS bytes, sum(tokens) AS tokens, max(at) AS last
      FROM agent_ledger WHERE org = ? GROUP BY derivative`),
    ledgerList: conn.prepare('SELECT * FROM agent_ledger WHERE org = ? AND id > ? ORDER BY id LIMIT ?'),
    // A conversation's rows (wave 4, DECISIONS 9): the derivatives handed out in it and its grants.
    threadBy: conn.prepare(`SELECT derivative, count(*) AS n, count(DISTINCT coalesce(sha1, item)) AS items, sum(bytes) AS bytes, sum(tokens) AS tokens, max(at) AS last
      FROM agent_ledger WHERE thread = ? GROUP BY derivative`),
    threadList: conn.prepare('SELECT * FROM agent_ledger WHERE thread = ? AND id > ? ORDER BY id LIMIT ?'),
    tasks: conn.prepare('SELECT data FROM agent_tasks WHERE org = ? ORDER BY created_at'),
  };
  const out = (r) => (r ? { scope: { kind: r.scope_kind, id: r.scope_id }, level: r.level, rev: r.rev, deep_confirmed: !!r.deep_confirmed, by: r.by ?? undefined, via: r.via, why: r.why ?? undefined, at: r.at } : null);

  /** A folder name that reads adult or intimate: local only, whatever is set (DECISIONS 1). */
  const forced = (p) => !!forcedRe && String(p).split('/').some((s) => s && forcedRe.test(s));

  function get(kind, id) {
    return out(q.get.get(kind, id));
  }
  function set(kind, id, level, { by = 'admin', via = 'ui', why = null, deep_confirmed = false } = {}) {
    if (!LEVELS.includes(level)) throw new Error(`level must be one of ${LEVELS.join(', ')}`);
    if (!['default', 'place', 'organization'].includes(kind)) throw new Error('scope kind must be default, place or organization');
    if (level === 'deep' && !deep_confirmed) throw new Error('Deep needs a second confirmation (deep_confirmed: true)');
    const rev = (q.maxRev.get(kind, id)?.r ?? 0) + 1;
    const t = now();
    const r = q.upsert.get(kind, id, level, rev, deep_confirmed ? 1 : 0, by, via, why, t);
    q.log.run(kind, id, level, rev, by, t);
    return out(r);
  }
  function clear(kind, id, by = 'admin') {
    const r = q.del.get(kind, id);
    if (r) q.log.run(kind, id, 'cleared', (q.maxRev.get(kind, id)?.r ?? 0) + 1, by, now());
    return !!r;
  }
  const places = () => q.all.all('place').map(out);

  /** The level that applies to one folder (or file): the nearest place row above it, else the default; forced local_only. */
  function forPath(p) {
    if (forced(p)) return { level: 'local_only', rev: 0, source: 'forced', why: 'an adult or private folder', path: p };
    const rows = places().filter((r) => within(p, r.scope.id)).sort((a, b) => b.scope.id.length - a.scope.id.length);
    if (rows[0]) return { level: rows[0].level, rev: rows[0].rev, source: 'place', path: rows[0].scope.id, why: rows[0].why };
    const d = get('default', '*');
    return { level: d?.level ?? 'names', rev: d?.rev ?? 0, source: d ? 'default' : 'built-in' };
  }

  /**
   * An organization's level: its own row when set, else the lowest of its folders' place levels. Never above a
   * local_only place or forced folder among its folders. local_only lists folders below its scope an agent must not
   * see even when the organization's level allows content (their items are left out of every derivative).
   */
  function effective(org) {
    const folders = org?.scope?.folders ?? [];
    const per = folders.map((f) => ({ folder: f, ...forPath(f) }));
    const own = org ? get('organization', org.id) : null;
    let level = own ? own.level : per.length ? per.reduce((m, x) => (rank(x.level) < rank(m) ? x.level : m), 'deep') : 'names';
    if (!own && level === 'deep') level = per.every((x) => x.source === 'place' && x.level === 'deep') ? 'deep' : 'names';
    const capped = per.filter((x) => x.level === 'local_only');
    if (capped.length) level = 'local_only';
    // Deep is per place, by explicit choice: an organization at deep needs every folder's place at deep too.
    if (level === 'deep' && !per.every((x) => x.level === 'deep')) level = 'samples';
    const below = places().filter((r) => r.level === 'local_only' && folders.some((f) => within(r.scope.id, f) && r.scope.id !== f)).map((r) => r.scope.id);
    return {
      level, rev: own?.rev ?? 0, source: own ? 'organization' : per[0]?.source ?? 'built-in',
      set: own ?? null, capped: capped.map((x) => ({ folder: x.folder, why: x.why ?? 'a private place' })), local_only: below,
      what: WHAT[level], terms: TERMS_LINE,
    };
  }
  const allowed = (org, need) => rank(effective(org).level) >= rank(need);

  /** Ledger rows for derivatives handed to an agent: [{sha1?, item?, derivative, file?, bytes, tokens}] at a consent. A
   * conversation's rows carry its thread (org '' when the thread is no organization's). */
  function record(orgId, rows, { level, rev, agent = null, task = null, run = null, thread = null }) {
    const t = now();
    conn.exec('BEGIN');
    try {
      for (const r of rows) q.ledgerIns.run(orgId ?? '', task, run, agent, r.sha1 ?? null, r.item == null ? null : String(r.item), r.derivative, r.file ?? null, r.bytes ?? 0, r.tokens ?? 0, level, rev, t, thread);
      conn.exec('COMMIT');
    } catch (e) {
      conn.exec('ROLLBACK');
      throw e;
    }
    return rows.length;
  }
  function ledgerSummary(orgId, { thread = null } = {}) {
    const by = {};
    let items = 0;
    let bytes = 0;
    let tokens = 0;
    let last = null;
    for (const r of thread != null ? q.threadBy.all(thread) : q.ledgerBy.all(orgId)) {
      by[r.derivative] = { rows: r.n, items: r.items };
      if (r.derivative !== 'sheet' && r.derivative !== 'grant') items += r.items;
      bytes += r.bytes ?? 0;
      tokens += r.tokens ?? 0;
      last = Math.max(last ?? 0, r.last ?? 0);
    }
    const n = (k) => by[k]?.items ?? 0;
    const words = [n('sheet_tile') && `${n('sheet_tile').toLocaleString('en-US')} thumbnail${n('sheet_tile') === 1 ? '' : 's'}`,
      n('snippet') && `${n('snippet').toLocaleString('en-US')} redacted snippet${n('snippet') === 1 ? '' : 's'}`].filter(Boolean);
    return { by_derivative: by, items, bytes, tokens, last_at: last, originals: 0, line: words.length ? `${words.join(', ')}, 0 originals` : 'Nothing yet' };
  }
  const ledgerList = (orgId, after = 0, limit = 200) => q.ledgerList.all(orgId, after, Math.max(1, Math.min(1000, limit)));
  const threadLedger = (thread, after = 0, limit = 200) => q.threadList.all(thread, after, Math.max(1, Math.min(1000, limit)));
  const tasks = (orgId) => q.tasks.all(orgId).map((r) => JSON.parse(r.data));

  /** spend.v1 for an organization: what the ledger counted (money comes with the runner's work queue, wave 2). */
  function spend(orgId) {
    const s = ledgerSummary(orgId);
    const images = s.by_derivative.sheet_tile?.rows ?? 0;
    return { scope: { kind: 'organization', id: orgId }, spent: { usd: 0, tokens_in: s.tokens, images }, estimate: null, limit: null, api_equivalent: true, at: now() };
  }

  return { get, set, clear, places, forPath, forced, effective, allowed, record, ledgerSummary, ledgerList, threadLedger, tasks, spend, parentOf: dirname };
}
