// Claude-first wave 1 routes (WP-C0, WP-C1, WP-C3): what an agent may see (consent per place and per organization),
// the ledger ("What Claude saw"), an organization's agent work queue and spend (filled in wave 2), an item's attributes
// (afs attrs), a folder's breakdown by kind (from the index), and your own note on a file.
//   /api/v1/organizations/:id/consent         GET the effective level and what it sends; PUT (session + CSRF) set it
//   /api/v1/organizations/:id/ledger          GET the summary and the rows
//   (the work queue, spend and the profile: routes-agent-work.js)
//   /api/v1/consent                           GET the default, the places and what each level sends; PUT /places (session + CSRF)
//   /api/v1/attrs, /api/v1/agent/attrs        GET ?path= | ?sha1= | ?id= : every value with its source (proxied to the worker)
//   /api/v1/index/breakdown                   GET ?path= : files and bytes by kind, recursively, from the index
//   /api/v1/notes                             GET|PUT|DELETE ?path= : your note (an annotation of kind note, author user:<id>)
//   /api/v1/agent/organizations/:id/consent   GET (afs org consent): what an agent may see here, read-only
import { LEVELS, WHAT, TERMS_LINE, rank } from './content.js';

export function registerContentRoutes(h) {
  const { route, json, readBody, checkBody, mustApprove, photos, HttpError, ApiError, orgs, content, normalizeNasPath, breakdown, db, annotationsChanged, isSensitivePath, statPath } = h;
  const ID = '(o[0-9a-f]{12})';
  const must = (id) => {
    const o = orgs.get(id);
    if (!o) throw new HttpError(404, `organization ${id} not found`);
    return o;
  };
  const consentOut = (o) => ({ organization: o.id, ...content.effective(o), ledger: content.ledgerSummary(o.id), levels: LEVELS });

  // ---- consent (DECISIONS 1: every place starts at Names; Samples per organization; Deep per place, explicitly)
  route('GET', new RegExp(`^/api/v1/organizations/${ID}/consent$`), async (req, res, m) => json(req, res, 200, { consent: consentOut(must(m[1])) }));
  route('PUT', new RegExp(`^/api/v1/organizations/${ID}/consent$`), async (req, res, m) => {
    mustApprove(req);
    const o = must(m[1]);
    const body = checkBody('consent_put', await readBody(req, 4096));
    if (body.level === 'deep') throw new ApiError(400, 'Deep is set per place (Settings), with a second confirmation, not per organization', { code: 'deep_per_place' });
    const eff = content.effective(o);
    if (eff.capped.length && body.level !== 'local_only')
      throw new ApiError(409, `${eff.capped[0].folder} is Local only (${eff.capped[0].why}): an agent sees nothing of it`, { code: 'local_only' });
    content.set('organization', o.id, body.level, { by: 'admin', via: 'ui' });
    await json(req, res, 200, { consent: consentOut(o) });
  });
  route('GET', new RegExp(`^/api/v1/organizations/${ID}/ledger$`), async (req, res, m, url) => {
    const o = must(m[1]);
    const after = Number(url.searchParams.get('after')) || 0;
    const limit = Number(url.searchParams.get('limit')) || 200;
    await json(req, res, 200, { summary: content.ledgerSummary(o.id), rows: content.ledgerList(o.id, after, limit) });
  });
  route('GET', /^\/api\/v1\/consent$/, async (req, res) =>
    json(req, res, 200, { default: content.get('default', '*') ?? { scope: { kind: 'default', id: '*' }, level: 'names', rev: 0, via: 'default' }, places: content.places(), what: WHAT, terms: TERMS_LINE }));
  route('PUT', /^\/api\/v1\/consent\/places$/, async (req, res) => {
    mustApprove(req);
    const body = checkBody('place_consent_put', await readBody(req, 8192));
    const p = normalizeNasPath(body.path);
    if (body.level === null) content.clear('place', p);
    else {
      if (body.level === 'deep' && body.confirm_deep !== true) throw new ApiError(400, 'Deep needs a second confirmation (confirm_deep: true)', { code: 'confirm_deep' });
      content.set('place', p, body.level, { by: 'admin', via: 'ui', deep_confirmed: body.level === 'deep', why: body.why ?? null });
    }
    await json(req, res, 200, { place: content.forPath(p), places: content.places() });
  });
  route('GET', new RegExp(`^/api/agent/organizations/${ID}/consent$`), async (req, res, m) => {
    const o = must(m[1]);
    const c = consentOut(o);
    await json(req, res, 200, { consent: { organization: o.id, level: c.level, rev: c.rev, source: c.source, sees: c.what.sees, never: c.what.never, local_only: c.local_only.length, ledger: c.ledger.line } });
  });

  // ---- attributes (afs attrs): by path, SHA-1 or the worker's file id; protected content is never read
  const attrsRoute = async (req, res, m, url) => {
    const q = new URLSearchParams();
    const p = url.searchParams.get('path');
    if (p) {
      const norm = normalizeNasPath(p);
      if (isSensitivePath(norm)) throw new HttpError(403, 'protected: its content is never read (names only)');
      q.set('path', norm);
    }
    for (const k of ['sha1', 'id', 'cost', 'compute']) if (url.searchParams.get(k)) q.set(k, url.searchParams.get(k));
    if (![...q.keys()].some((k) => ['path', 'sha1', 'id'].includes(k))) throw new HttpError(400, 'path, sha1 or id is required');
    const r = await photos('GET', `/attrs?${q}`, undefined, 60_000);
    if (!/\/agent\//.test(url.pathname)) return json(req, res, 200, r);
    // An agent never gets a file's words from attributes (wave 4, DECISIONS 9): the OCR text is content, given only as a
    // redacted snippet (afs read) where the consent allows it; below Samples the names of the people a document is about
    // are withheld too (the place's level; Names by default).
    const at = r.item?.path ? content.forPath(r.item.path).level : 'names';
    const hide = new Set(['ocr_text', ...(rank(at) >= rank('samples') ? [] : ['subject_person'])]);
    const mask = (k, v) => (hide.has(k) ? { withheld: k === 'ocr_text' ? 'the text read from the file is content: afs read gives it redacted, where the consent allows it' : `withheld at ${WHAT[at].title}`, chars: typeof v === 'string' ? v.length : undefined } : v);
    // A document's amounts are read from its words too: below Samples only how many there are.
    const doc = (v) => (v && typeof v === 'object' && Array.isArray(v.amounts) && rank(at) < rank('samples') ? { ...v, amounts: { withheld: `withheld at ${WHAT[at].title}`, count: v.amounts.length } } : v);
    const one = (k, v) => (hide.has(k) ? mask(k, v) : k === 'doc' ? doc(v) : v);
    await json(req, res, 200, {
      ...r,
      attrs: (r.attrs ?? []).map((a) => ({ ...a, value: one(a.key, a.value) })),
      best: Object.fromEntries(Object.entries(r.best ?? {}).map(([k, v]) => [k, v && typeof v === 'object' ? { ...v, value: one(k, v.value) } : v])),
    });
  };
  route('GET', /^\/api\/v1\/attrs$/, attrsRoute);
  route('GET', /^\/api\/agent\/attrs$/, attrsRoute);

  // ---- a folder's breakdown by kind, recursively (the inspector's What's inside; Home's place meters)
  route('GET', /^\/api\/v1\/index\/breakdown$/, async (req, res, m, url) => {
    const p = normalizeNasPath(url.searchParams.get('path'));
    const b = await breakdown(p, { fresh: url.searchParams.get('fresh') === '1' });
    if (!b) throw new HttpError(404, 'this folder is not in the index yet');
    await json(req, res, 200, { breakdown: b });
  });

  // ---- your own note on a file or folder ("Your note", beside Claude's notes)
  const NOTE_KEY = 'admin';
  const noteOf = (p) => db.annotationsAt(p).find((a) => a.kind === 'note' && a.key === NOTE_KEY) ?? null;
  route('GET', /^\/api\/v1\/notes$/, async (req, res, m, url) => json(req, res, 200, { note: noteOf(normalizeNasPath(url.searchParams.get('path'))) }));
  route('PUT', /^\/api\/v1\/notes$/, async (req, res) => {
    const body = checkBody('note_put', await readBody(req, 64 * 1024));
    const p = normalizeNasPath(body.path);
    const text = body.text.replace(/\r\n/g, '\n').trim();
    if (!text) throw new HttpError(400, 'a note needs some text (DELETE removes it)');
    const st = await statPath(p);
    const title = text.split('\n')[0].replace(/\s+/g, ' ').slice(0, 200);
    const a = db.upsertAnnotation({ path: p, kind: 'note', key: NOTE_KEY, title, body: text, author: `user:${NOTE_KEY}`, thread_id: null, item_size: st?.size ?? null, item_mtime: st?.mtime ?? null });
    annotationsChanged([p]);
    await json(req, res, 200, { note: a });
  });
  route('DELETE', /^\/api\/v1\/notes$/, async (req, res, m, url) => {
    const p = normalizeNasPath(url.searchParams.get('path'));
    const a = noteOf(p);
    if (a) {
      db.deleteAnnotation(a.id);
      annotationsChanged([p]);
    }
    await json(req, res, 200, { removed: a ? 1 : 0 });
  });
}
