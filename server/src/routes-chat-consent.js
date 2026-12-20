// Chat follows the consent levels (Claude-first wave 4; DECISIONS 9). Areas follow index.js: ui (signed-in session;
// writes need CSRF), agent (agent or runner token). chat-consent.js has the rules.
//
//   /api/v1/threads/:id/consent                          GET the conversation's level, grants, pending requests, What Claude saw
//   /api/v1/threads/:id/consent/:request                 POST {choice: once | folder | deny}: the owner's answer (session + CSRF)
//   /api/v1/threads/:id/consent/:request/withdraw        POST: take a once grant back (session + CSRF)
//   /api/v1/threads/:id/ledger                           GET the conversation's ledger rows
//   /api/v1/agent/threads/:id/consent                    GET the same for an agent (afs chat consent status)
//   /api/v1/agent/threads/:id/consent/requests           POST {items, what, reason}: a consent card in the thread (fenced by
//                                                        the thread's lease; afs chat consent request)
//   /api/v1/agent/consent/requests/:request              GET one request and its answer (afs chat consent show)
//   /api/v1/agent/threads/:id/sheets                     POST {items}: contact sheets of granted images (afs chat sheet)
//   /api/v1/agent/threads/:id/samples                    POST {in?, family?, n?}: a spread of the conversation's items, names
//                                                        only (afs sample --thread)
// /api/v1/agent/read takes ?thread= too (routes-agent-work.js), and /api/v1/agent/annotations gates local-model summaries by
// the conversation's grants (index.js).
import { answerText, SENDS } from './chat-consent.js';

export function registerChatConsentRoutes(h) {
  const { route, json, readBody, checkBody, mustApprove, photos, HttpError, ApiError, chat, content, db, leaseCheck, leases, roleOf, agentCtx, deliverToAgents,
    pushThread, pushPending, broadcast, events, work } = h;
  const RID = '(c[0-9a-f]{10})';
  const thread = (m) => {
    const id = Number(m[1]);
    if (!db.getThreadRow(id)) throw new HttpError(404, 'thread not found');
    return id;
  };
  const wrap = (fn) => async (req, res, m, url) => {
    try {
      return await fn(req, res, m, url);
    } catch (e) {
      if (e && e.status && !(e instanceof HttpError)) throw new ApiError(e.status, e.message, e.code ? { code: e.code } : {});
      throw e;
    }
  };
  const workerErr = (e) => {
    const x = /: (\d{3}) (.*)$/s.exec(e.message || '');
    if (x) return new ApiError(Number(x[1]), x[2].replace(/^\{"error":\s*"(.*)"\}$/, '$1'), { code: Number(x[1]) === 403 ? 'refused' : 'worker' });
    return e;
  };
  const localOnly = () => content.places().filter((x) => x.level === 'local_only').map((x) => x.scope.id);
  /** Items for the card: the worker resolves #id, a SHA-1, b…#n or a path and says what each is (names only). */
  async function describe(refs) {
    try {
      return await photos('POST', '/agent/items/describe', { refs, local_only: localOnly() }, 120_000);
    } catch (e) {
      throw workerErr(e);
    }
  }
  /** Who asks or looks (ledger rows): the background agent's provider, or the interactive session. */
  const who = (req) => {
    const t = work?.taskFor?.(String(req.headers['x-afs-task'] || ''), null);
    const run = /^[A-Za-z0-9._:-]{1,80}$/.test(String(req.headers['x-afs-run'] || '')) ? String(req.headers['x-afs-run']) : null;
    return { agent: roleOf(req) === 'runner' ? (t?.route?.provider ?? 'runner') : 'interactive', run };
  };
  const ownerView = (id) => ({ ...chat.view(id), rows: content.threadLedger(id, 0, 500) });

  // ------------------------------------------------------------------ the owner's side

  route('GET', /^\/api\/v1\/threads\/(\d+)\/consent$/, wrap(async (req, res, m) => json(req, res, 200, { consent: ownerView(thread(m)) })));
  route('GET', /^\/api\/v1\/threads\/(\d+)\/ledger$/, wrap(async (req, res, m, url) => {
    const id = thread(m);
    await json(req, res, 200, { summary: content.ledgerSummary('', { thread: id }), rows: content.threadLedger(id, Number(url.searchParams.get('after')) || 0, Number(url.searchParams.get('limit')) || 200) });
  }));
  route('POST', new RegExp(`^/api/v1/threads/(\\d+)/consent/${RID}$`), wrap(async (req, res, m) => {
    mustApprove(req);
    const id = thread(m);
    const body = checkBody('chat_consent_answer', await readBody(req, 1024));
    const cur = chat.get(m[2]);
    if (!cur || cur.thread_id !== id) throw new HttpError(404, `no consent request ${m[2]} in this conversation`);
    const { request: r, place } = chat.answer(m[2], body.choice, { by: 'admin' });
    // The answer goes to the agent as a message of kind consent (the listener prints request= and choice=).
    const text = answerText(r, body.choice);
    const message = db.addMessage(id, { role: 'user', text, selection: body.choice === 'folder' && r.folder ? [r.folder] : [],
      action: { type: 'consent', request: r.id, choice: body.choice, items: r.items.length, what: r.what, ...(r.folder && body.choice === 'folder' ? { folder: r.folder } : {}) } });
    db.setStatus(id, 'queued');
    pushThread(id);
    broadcast('message', { thread_id: id, message });
    broadcast('chat_consent', { thread_id: id, request: r.id, state: r.state });
    if (place) broadcast('consent', { place: r.folder, level: place.level });
    pushPending();
    deliverToAgents([message]);
    events.publish('chat.consent.answered', { thread: id, request: r.id, choice: body.choice, items: r.items.length, ...(place ? { place: r.folder } : {}) },
      { subject: { kind: 'thread', id: String(id) }, actor: { kind: 'user', id: 'admin' } });
    await json(req, res, 200, { request: r, place, message, consent: ownerView(id) });
  }));
  route('POST', new RegExp(`^/api/v1/threads/(\\d+)/consent/${RID}/withdraw$`), wrap(async (req, res, m) => {
    mustApprove(req);
    const id = thread(m);
    const cur = chat.get(m[2]);
    if (!cur || cur.thread_id !== id) throw new HttpError(404, `no consent request ${m[2]} in this conversation`);
    const r = chat.withdraw(m[2]);
    broadcast('chat_consent', { thread_id: id, request: r.id, state: r.state });
    events.publish('chat.consent.withdrawn', { thread: id, request: r.id }, { subject: { kind: 'thread', id: String(id) }, actor: { kind: 'user', id: 'admin' } });
    await json(req, res, 200, { request: r, consent: ownerView(id) });
  }));

  // ------------------------------------------------------------------ the agent's side

  route('GET', /^\/api\/agent\/threads\/(\d+)\/consent$/, wrap(async (req, res, m) => {
    const id = thread(m);
    const v = chat.view(id);
    await json(req, res, 200, { consent: { ...v, seen: v.seen.line } });
  }));
  route('GET', new RegExp(`^/api/agent/consent/requests/${RID}$`), wrap(async (req, res, m) => {
    const r = chat.get(m[1]);
    if (!r) throw new HttpError(404, `no consent request ${m[1]}`);
    await json(req, res, 200, { request: r });
  }));
  route('POST', /^\/api\/agent\/threads\/(\d+)\/consent\/requests$/, wrap(async (req, res, m) => {
    const id = thread(m);
    leaseCheck(req, id);
    const body = checkBody('chat_consent_request', await readBody(req, 64 * 1024));
    const d = await describe(body.items);
    if (d.unknown?.length) throw new ApiError(400, `not items here: ${d.unknown.slice(0, 5).join(', ')}${d.unknown.length > 5 ? ` (and ${d.unknown.length - 5} more)` : ''}`, { code: 'unknown_items', unknown: d.unknown });
    const by = who(req);
    const { request: r, covered, never } = chat.request(id, { items: d.items, what: body.what ?? ['text'], reason: body.reason, asked_by: by.agent });
    if (!r) return json(req, res, 200, { request: null, covered: covered.map((x) => x.path), never: never.map((x) => ({ path: x.path, why: x.why })),
      why: covered.length ? 'already allowed: read them (afs read --thread, afs chat sheet)' : 'nothing here can be shown to an agent' });
    const n = r.items.length;
    const text = `May I look at ${n === 1 ? 'this item' : `these ${n} items`}? ${r.reason}`;
    const message = db.addMessage(id, { role: 'claude', text, selection: [], action: { type: 'content_consent', request: r.id, items: n, what: r.what }, on_behalf_of: db.getThreadRow(id).user_id ?? 'admin' });
    chat.setMessage(r.id, message.id);
    db.setStatus(id, 'needs_input');
    leases.settle(id, 'needs_input');
    db.setUnread(id, true);
    pushThread(id);
    broadcast('message', { thread_id: id, message });
    pushPending();
    events.publish('chat.consent.requested', { thread: id, request: r.id, items: n, what: r.what, by: by.agent }, { subject: { kind: 'thread', id: String(id) }, actor: { kind: 'agent', id: by.agent } });
    await json(req, res, 201, { request: r, covered: covered.map((x) => x.path), never: never.map((x) => ({ path: x.path, why: x.why })), message_id: message.id, sends: SENDS });
  }));

  // Contact sheets of the images a conversation may show (a folder at Samples, or a once grant naming them): every sheet
  // and tile is a ledger row with the thread. Items not covered are refused by name (ask first).
  route('POST', /^\/api\/agent\/threads\/(\d+)\/sheets$/, wrap(async (req, res, m) => {
    const id = thread(m);
    const body = checkBody('chat_sheet', await readBody(req, 64 * 1024));
    const d = await describe(body.items);
    const ok = [];
    const refused = [...(d.unknown ?? []).map((ref) => ({ ref, why: 'not an item here' }))];
    for (const it of d.items) {
      const c = chat.covers(id, it.path, 'image');
      if (c.ok) ok.push({ ...it, grant: c.grant ?? null, level: c.level });
      else refused.push({ ref: it.ref, path: it.path, why: c.level === 'local_only' ? 'Local only' : 'not allowed yet', level: c.level });
    }
    if (!ok.length)
      throw new ApiError(403, `nothing here may be shown yet: ask the owner first (afs chat consent request ${id} --items … --what image --reason "…")`,
        { code: 'consent_needed', level: chat.level(id).level, needed: 'samples', refused });
    let r;
    try {
      r = await photos('POST', '/agent/items/sheets', { items: ok.map((x) => ({ path: x.path, id: x.id ?? null })), level: 'samples', local_only: localOnly(), prefix: `t${id}` }, 300_000);
    } catch (e) {
      throw workerErr(e);
    }
    const by = who(req);
    content.record('', (r.ledger ?? []).map((x) => ({ ...x, bytes: x.bytes ?? 0 })), { level: 'samples', rev: 0, agent: by.agent, run: by.run, thread: id });
    for (const x of ok) if (x.grant) chat.markUsed(x.grant, 1);
    await json(req, res, 200, { ...r, ledger: undefined, refused, seen: content.ledgerSummary('', { thread: id }).line });
  }));
  route('POST', /^\/api\/agent\/threads\/(\d+)\/samples$/, wrap(async (req, res, m) => {
    const id = thread(m);
    const body = checkBody('chat_sample', await readBody(req, 4096));
    const lv = chat.level(id);
    if (lv.level === 'local_only') throw new ApiError(403, 'this conversation is about a Local only place: an agent sees nothing of it', { code: 'consent_needed', level: 'local_only', needed: 'names' });
    const o = chat.orgOf(id);
    const folders = body.in ? [h.normalizeNasPath(body.in)] : o ? o.scope.folders : chat.scopeOf(id);
    if (!folders.length) throw new HttpError(400, 'this conversation is about no folder: give --in <folder>');
    try {
      const s = await photos('POST', '/agent/items/sample', { folders, family: body.family ?? null, n: body.n ?? 24, local_only: localOnly() }, 300_000);
      await json(req, res, 201, { sample: { ...s, thread: id, level: lv.level } });
    } catch (e) {
      throw workerErr(e);
    }
  }));
}
