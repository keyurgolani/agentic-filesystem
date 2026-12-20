// Claude-first wave 2 routes (WP-C5, WP-C6, WP-C12a, WP-C14a): the work queue, spend, the library profile, the sampling
// frame and the read-only agent tools. Areas follow the token rules in index.js: ui (signed-in session; writes need CSRF),
// agent (agent or runner token).
//
//   /api/v1/organizations/:id/tasks            GET the queue, its tasks, spend, the estimate per depth; POST start (card)
//   /api/v1/organizations/:id/tasks/control    POST pause | resume | cancel | retry
//   /api/v1/organizations/:id/spend|budget     GET spend.v1 with the estimate; PUT an optional limit (null = none)
//   /api/v1/organizations/:id/profile          GET what the agent learned (and the library-wide people and entities)
//   /api/v1/organizations/:id/profile/correct  POST confirm, rename or remove a person, entity or project
//   /api/v1/organizations/:id/consent/preview  GET what an agent would receive at Samples (one sheet, one snippet)
//   /api/v1/threads/:id/spend, /api/v1/spend   GET spend.v1 for a conversation; for a day
//   /api/v1/library, /api/v1/routing           GET the library's people and entities; the model routing table
//   /api/v1/agent/tasks[/:t[/claim|/finish]]   the queue for agents
//   /api/v1/agent/organizations/:id/frame|map|samples|profile|budget, /api/v1/agent/samples/:b[/sheets], /api/v1/agent/read
//   /api/v1/agent/runner/spend                 POST one run's spend (runner token)
// Wave 3 (WP-C7 to WP-C9):
//   /api/v1/agent/organizations/:id/structure  POST compile a recipe (or rank the built-in ones); PUT the recommended one and
//                                              two alternatives (the structure task)
//   /api/v1/agent/organizations/:id/labels     PUT labels.v1 (Samples; the label task)
//   /api/v1/agent/organizations/:id/review|audit  POST the next review batch | a blind audit batch (Samples)
//   /api/v1/agent/organizations/:id/verdicts   PUT verdicts.v1 (the review and audit tasks)
//   /api/v1/organizations/:id/review           GET what the reviews changed and the audit score (the owner's card)
//   /api/v1/organizations/:id/structure        GET the structure the proposals use, its alternatives, the compiled numbers;
//                                              PUT the owner's choice (session + CSRF)
import { rank, WHAT } from './content.js';
import { refusals, citedRefs } from './profiles.js';

export function registerAgentWorkRoutes(h) {
  const { route, json, readBody, checkBody, mustApprove, photos, HttpError, ApiError, orgs, content, work, profiles, roleOf, agentCtx, leaseErr, normalizeNasPath, events, broadcast, chat } = h;
  void h.db;
  const ID = '(o[0-9a-f]{12})';
  const TID = '(t[0-9a-f]{12})';
  const BID = '(b[0-9a-f]{10})';
  const must = (id) => {
    const o = orgs.get(id);
    if (!o) throw new HttpError(404, `organization ${id} not found`);
    return o;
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
    const m = /: (\d{3}) (.*)$/s.exec(e.message || '');
    if (m) return new ApiError(Number(m[1]), m[2].replace(/^\{"error":\s*"(.*)"\}$/, '$1'), { code: Number(m[1]) === 403 ? 'refused' : 'worker' });
    return e;
  };
  const scope = (o) => {
    const c = content.effective(o);
    return { org: o.id, folders: o.scope.folders, local_only: c.local_only };
  };
  /** Who is looking (ledger rows): the background agent's provider, or the interactive session; the task and run. */
  const who = (req, orgId) => {
    const t = work.taskFor(String(req.headers['x-afs-task'] || ''), orgId);
    const run = /^[A-Za-z0-9._:-]{1,80}$/.test(String(req.headers['x-afs-run'] || '')) ? String(req.headers['x-afs-run']) : null;
    return { agent: roleOf(req) === 'runner' ? (t?.route?.provider ?? 'runner') : 'interactive', task: t?.id ?? null, run };
  };
  const needs = (o, level, what) => {
    const c = content.effective(o);
    if (rank(c.level) >= rank(level)) return c;
    const where = `Organize → “${o.title}” → Claude’s card: choose ${WHAT[level].title}`;
    throw new ApiError(403, c.level === 'local_only'
      ? `this organization is Local only (${c.capped[0]?.why ?? 'a private place'}): an agent sees nothing of it`
      : `${what} needs ${WHAT[level].title} consent and this organization is at ${WHAT[c.level].title}. Ask the owner to allow it: ${where}`,
    { code: 'consent_needed', level: c.level, needed: level, where });
  };

  // ------------------------------------------------------------------ the owner's side

  route('GET', new RegExp(`^/api/v1/organizations/${ID}/tasks$`), wrap(async (req, res, m) => json(req, res, 200, await work.view(must(m[1])))));
  route('POST', new RegExp(`^/api/v1/organizations/${ID}/tasks$`), wrap(async (req, res, m) => {
    mustApprove(req);
    const o = must(m[1]);
    const body = checkBody('organization_tasks_start', await readBody(req, 4096));
    const v = await work.start(o, { depth: body.depth, limit_usd: Object.hasOwn(body, 'limit_usd') ? body.limit_usd : undefined, by: 'admin' });
    await json(req, res, 200, v);
  }));
  route('POST', new RegExp(`^/api/v1/organizations/${ID}/tasks/control$`), wrap(async (req, res, m) => {
    mustApprove(req);
    const body = checkBody('organization_tasks_control', await readBody(req, 1024));
    await json(req, res, 200, await work.control(must(m[1]), body.action));
  }));
  route('GET', new RegExp(`^/api/v1/organizations/${ID}/spend$`), wrap(async (req, res, m) => {
    const v = await work.view(must(m[1]));
    await json(req, res, 200, { spend: v.spend, estimates: v.estimates, limits: v.limits });
  }));
  route('PUT', new RegExp(`^/api/v1/organizations/${ID}/budget$`), wrap(async (req, res, m) => {
    mustApprove(req);
    const o = must(m[1]);
    const body = checkBody('organization_budget_put', await readBody(req, 1024));
    work.setLimit(o, body.limit_usd);
    await json(req, res, 200, { limits: work.limits(o.id) });
  }));
  route('GET', new RegExp(`^/api/v1/organizations/${ID}/profile$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    const c = content.effective(o);
    await json(req, res, 200, { profile: profiles.latest(o.id), revisions: profiles.revisions(o.id), library: profiles.library(), consent: { level: c.level } });
  }));
  route('POST', new RegExp(`^/api/v1/organizations/${ID}/profile/correct$`), wrap(async (req, res, m) => {
    mustApprove(req);
    const o = must(m[1]);
    const body = checkBody('profile_correct', await readBody(req, 4096));
    const p = profiles.correct(o.id, body);
    void h.pushLibrary?.();
    events.publish('agent.profile.corrected', { org: o.id, target: body.target, action: body.action }, { subject: { kind: 'organization', id: o.id }, actor: { kind: 'user', id: 'admin' } });
    broadcast('organizations', { id: o.id, profile: p.rev });
    await json(req, res, 200, { profile: p, library: profiles.library() });
  }));
  // What an agent would receive at Samples (one sheet, one snippet), for the card: rendered with the agent's gates, shown
  // to the signed-in owner only, never sent and never in the ledger.
  route('GET', new RegExp(`^/api/v1/organizations/${ID}/consent/preview$`), wrap(async (req, res, m) => {
    if (roleOf(req)) throw new HttpError(403, 'the preview is the owner\'s, in the app');
    const o = must(m[1]);
    const c = content.effective(o);
    if (c.level === 'local_only' && c.capped.length) return json(req, res, 200, { preview: null, why: 'Local only' });
    try {
      await json(req, res, 200, { preview: await photos('POST', '/agent/preview', scope(o), 120_000) });
    } catch (e) {
      throw workerErr(e);
    }
  }));
  route('GET', /^\/api\/v1\/threads\/(\d+)\/spend$/, wrap(async (req, res, m) => json(req, res, 200, { spend: work.spend('thread', m[1]) })));
  route('GET', /^\/api\/v1\/spend$/, wrap(async (req, res, m, url) => {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('day') || '') ? url.searchParams.get('day') : work.today();
    await json(req, res, 200, { spend: work.spend('day', day), limits: { run: work.limits(null).run, day: work.limits(null).day, organization: work.limits(null).organization } });
  }));
  route('GET', /^\/api\/v1\/library$/, wrap(async (req, res) => json(req, res, 200, profiles.library())));
  route('GET', /^\/api\/v1\/routing$/, wrap(async (req, res) => json(req, res, 200, { routing: work.routingView() })));

  // ------------------------------------------------------------------ the agent's side

  route('GET', /^\/api\/agent\/routing$/, wrap(async (req, res) => json(req, res, 200, { routing: work.routingView() })));
  // The easy tier's gate, from both tiers' scores on the labelled set (WP-C12b): the server decides pass or not.
  route('POST', /^\/api\/agent\/routing\/easy-gate$/, wrap(async (req, res) => {
    const body = checkBody('easy_gate_report', await readBody(req, 64 * 1024));
    const rec = work.recordEasyGate(body.report, roleOf(req) === 'runner' ? 'runner' : 'interactive');
    broadcast('settings', { key: 'routing.easy_gate' });
    await json(req, res, 200, { gate: rec, routing: work.routingView() });
  }));
  route('GET', /^\/api\/agent\/tasks$/, wrap(async (req, res, m, url) => {
    const org = url.searchParams.get('org');
    const list = (org ? [must(org)] : orgs.list()).flatMap((o) => work.tasksOf(o.id));
    const st = url.searchParams.get('state');
    await json(req, res, 200, { tasks: st ? list.filter((t) => t.state === st) : list.filter((t) => !['cancelled'].includes(t.state)) });
  }));
  route('GET', new RegExp(`^/api/agent/tasks/${TID}$`), wrap(async (req, res, m) => {
    const t = work.getTask(m[1]);
    if (!t) throw new HttpError(404, `task ${m[1]} not found`);
    await json(req, res, 200, work.forAgent(t));
  }));
  route('POST', new RegExp(`^/api/agent/tasks/${TID}/claim$`), wrap(async (req, res, m) => {
    const body = await readBody(req, 2048).catch(() => ({}));
    const ctx = agentCtx(req);
    const r = body && typeof body === 'object' ? body : {};
    const routeIn = r.provider && /^[a-z][a-z0-9-]{1,40}$/.test(r.provider) ? { provider: r.provider, ...(r.model ? { model: String(r.model).slice(0, 120) } : {}), ...(['easy', 'normal', 'hard'].includes(r.tier) ? { tier: r.tier } : {}) } : null;
    try {
      await json(req, res, 200, work.claim(m[1], { ...ctx, ...(roleOf(req) === 'runner' && routeIn ? { route: routeIn } : {}) }));
    } catch (e) {
      throw leaseErr(e);
    }
  }));
  route('POST', new RegExp(`^/api/agent/tasks/${TID}/finish$`), wrap(async (req, res, m) => {
    const body = checkBody('agent_task_finish', await readBody(req, 4096));
    await json(req, res, 200, { task: work.finish(m[1], body) });
  }));

  // ---- the sampling frame, the folder map, samples (names-level: never content)
  const notLocal = (o) => {
    const c = content.effective(o);
    if (c.level === 'local_only') throw new ApiError(403, `this organization is Local only (${c.capped[0]?.why ?? 'a private place'}): an agent sees nothing of it`, { code: 'consent_needed', level: 'local_only', needed: 'names' });
    return c;
  };
  route('GET', new RegExp(`^/api/agent/organizations/${ID}/frame$`), wrap(async (req, res, m, url) => {
    const o = must(m[1]);
    notLocal(o);
    try {
      await json(req, res, 200, { frame: await photos('POST', '/agent/frame', { ...scope(o), refresh: url.searchParams.get('refresh') === '1' }, 600_000) });
    } catch (e) {
      throw workerErr(e);
    }
  }));
  route('GET', new RegExp(`^/api/agent/organizations/${ID}/map$`), wrap(async (req, res, m, url) => {
    const o = must(m[1]);
    notLocal(o);
    const depth = Number(url.searchParams.get('depth')) || 4;
    try {
      const map = await photos('POST', '/agent/map', { ...scope(o), depth }, 600_000);
      content.record(o.id, [{ derivative: 'folder_map', bytes: JSON.stringify(map).length, tokens: Math.round(JSON.stringify(map).length / 4) }], { level: content.effective(o).level, rev: content.effective(o).rev, ...who(req, o.id) });
      await json(req, res, 200, { map });
    } catch (e) {
      throw workerErr(e);
    }
  }));
  route('POST', new RegExp(`^/api/agent/organizations/${ID}/samples$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    notLocal(o);
    const body = checkBody('agent_sample', await readBody(req, 4096));
    try {
      const s = await photos('POST', '/agent/samples', { ...scope(o), ...body, task: who(req, o.id).task }, 600_000);
      await json(req, res, 201, { sample: s });
    } catch (e) {
      throw workerErr(e);
    }
  }));
  route('GET', new RegExp(`^/api/agent/samples/${BID}$`), wrap(async (req, res, m) => {
    try {
      await json(req, res, 200, { sample: await photos('GET', `/agent/samples/${m[1]}`) });
    } catch (e) {
      throw workerErr(e);
    }
  }));
  // Contact sheets of a batch's images: a Samples derivative. Every sheet and tile goes to the ledger.
  route('GET', new RegExp(`^/api/agent/organizations/${ID}/samples/${BID}/sheets$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    const c = needs(o, 'samples', 'Contact sheets');
    let r;
    try {
      r = await photos('POST', `/agent/samples/${m[2]}/sheets`, { ...scope(o), level: c.level }, 300_000);
    } catch (e) {
      throw workerErr(e);
    }
    const rows = (r.ledger ?? []).map((x) => ({ ...x, bytes: x.bytes ?? 0 }));
    content.record(o.id, rows, { level: c.level, rev: c.rev, ...who(req, o.id) });
    await json(req, res, 200, { ...r, ledger: undefined, consent: { level: c.level, rev: c.rev }, seen: content.ledgerSummary(o.id).line });
  }));

  // ---- afs read: one snippet card (redacted), a Samples derivative (sensitive documents: Deep, as text)
  route('GET', /^\/api\/agent\/read$/, wrap(async (req, res, m, url) => {
    const ref = url.searchParams.get('ref') || '';
    if (!ref) throw new HttpError(400, 'ref is required (#id, b…#n, a SHA-1 or a path)');
    const orgId = url.searchParams.get('org') || null;
    const rng = (k) => {
      const v = url.searchParams.get(k);
      if (!v) return null;
      const r = /^(\d{1,4})(?:-(\d{1,4}))?$/.exec(v);
      if (!r) throw new HttpError(400, `${k} is a or a-b`);
      return [Number(r[1]), Number(r[2] ?? r[1])];
    };
    const chars = Number(url.searchParams.get('chars')) || 1200;
    const threadQ = url.searchParams.get('thread');
    let o = null;
    let level;
    let rev = 0;
    let body;
    let inThread = null;
    let grant = null;
    const lo = () => content.places().filter((x) => x.level === 'local_only').map((x) => x.scope.id);
    if (!orgId && threadQ != null) {
      // In a conversation (wave 4, DECISIONS 9): the item's place at Samples, or the owner's once grant in this thread
      // naming it for its text. Otherwise ask first: afs chat consent request.
      if (!chat?.exists(threadQ)) throw new HttpError(404, 'thread not found');
      inThread = Number(threadQ);
      let d;
      try {
        d = await photos('POST', '/agent/items/describe', { refs: [ref], local_only: lo() }, 60_000);
      } catch (e) {
        throw workerErr(e);
      }
      const it = d.items?.[0];
      if (!it) throw new HttpError(404, `${ref}: not an item here`);
      const c = chat.covers(inThread, it.path, 'text');
      if (!c.ok)
        throw new ApiError(403, c.level === 'local_only' ? `${ref} is in a Local only place: an agent sees nothing of it`
          : `reading ${ref} needs the owner's consent in this conversation (it is at ${WHAT[c.level].title}). Ask first: afs chat consent request ${inThread} --items ${/^\//.test(ref) ? JSON.stringify(ref) : ref} --reason "…"`,
        { code: 'consent_needed', level: c.level, needed: 'samples', thread: inThread });
      level = c.level === 'deep' ? 'deep' : 'samples';
      rev = c.rev ?? 0;
      grant = c.grant ?? null;
      body = { org: 'o000000000000', folders: [], local_only: lo(), level, ref: it.path, pages: rng('pages'), lines: rng('lines'), chars };
    } else if (orgId) {
      o = must(orgId);
      const c = needs(o, 'samples', 'Reading a snippet');
      level = c.level;
      rev = c.rev;
      body = { ...scope(o), level, ref, pages: rng('pages'), lines: rng('lines'), chars };
    } else {
      // Outside an organization the place's own level decides (every place starts at Names).
      if (!/^\//.test(ref)) throw new HttpError(400, 'outside an organization, afs read takes a path (or give --org)');
      const p = normalizeNasPath(ref);
      const f = content.forPath(p);
      if (rank(f.level) < rank('samples')) throw new ApiError(403, `this place is at ${WHAT[f.level].title}: reading a snippet needs Samples (an organization's card, or the place's level in Settings)`, { code: 'consent_needed', level: f.level, needed: 'samples' });
      level = f.level;
      rev = f.rev;
      body = { org: 'o000000000000', folders: [], local_only: content.places().filter((x) => x.level === 'local_only').map((x) => x.scope.id), level, ref: p, pages: rng('pages'), lines: rng('lines'), chars };
    }
    let r;
    try {
      r = await photos('POST', '/agent/read', body, 120_000);
    } catch (e) {
      throw workerErr(e);
    }
    const file = `snippet-${r.id}.txt`;
    if (o) content.record(o.id, [{ derivative: 'snippet', sha1: r.sha1 ?? null, item: `#${r.id}`, file, bytes: r.bytes, tokens: r.tokens }], { level, rev, ...who(req, o.id) });
    // A read outside an organization and a conversation (the place is at Samples) is in the ledger too.
    if (!o && inThread == null) content.record('', [{ derivative: 'snippet', sha1: r.sha1 ?? null, item: `#${r.id}`, file, bytes: r.bytes, tokens: r.tokens }], { level, rev, ...who(req, null) });
    if (inThread != null) {
      const w = who(req, null);
      content.record('', [{ derivative: 'snippet', sha1: r.sha1 ?? null, item: `#${r.id}`, file, bytes: r.bytes, tokens: r.tokens }], { level, rev, agent: w.agent, run: w.run, thread: inThread });
      chat.markUsed(grant, 1);
    }
    await json(req, res, 200, { ...r, file, consent: { level, rev, ...(inThread != null ? { thread: inThread, via: grant ? 'once' : 'place' } : {}) },
      ...(o ? { seen: content.ledgerSummary(o.id).line } : inThread != null ? { seen: content.ledgerSummary('', { thread: inThread }).line } : {}) });
  }));

  // ---- the library profile (afs org profile)
  async function known(o, p) {
    const refs = p._cites ? { ids: p._cites.ids, nodes: p._cites.nodes, batches: p._cites.batches, clusters: [] } : citedRefs(p);
    let w = { members: [], nodes: [], batches: {}, clusters: [] };
    try {
      w = await photos('POST', '/agent/evidence', { org: o.id, ...refs }, 120_000);
    } catch (e) {
      if (!/unreachable/.test(e.message)) throw workerErr(e);
    }
    const rows = content.ledgerList(o.id, 0, 100_000);
    const items = new Set(w.members ?? []);
    const sheets = new Set();
    const sheetBatches = new Set();
    for (const r of rows) {
      const id = /^#(\d+)$/.exec(r.item ?? '');
      if (id) items.add(Number(id[1]));
      const sh = /^sheet-(\d+)\.jpg$/.exec(r.file ?? '');
      if (sh && r.derivative === 'sheet') sheets.add(Number(sh[1]));
      const bs = /^(b[0-9a-f]{10})-\d+\.jpg$/.exec(r.file ?? '');
      if (bs) sheetBatches.add(bs[1]);
    }
    return {
      items, sheets, sheetBatches, batches: new Map(Object.entries(w.batches ?? {})), nodes: new Set(w.nodes ?? []), clusters: new Set(w.clusters ?? []),
      answers: new Set((o.answers ?? []).map((a) => String(a.question))), notes: new Set((o.comments ?? []).map((c) => String(c.id))),
    };
  }
  route('GET', new RegExp(`^/api/agent/organizations/${ID}/profile$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    await json(req, res, 200, { profile: profiles.latest(o.id), library: profiles.library() });
  }));
  route('PUT', new RegExp(`^/api/agent/organizations/${ID}/profile$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    notLocal(o);
    const body = checkBody('agent_profile_put', await readBody(req, 2 * 1024 * 1024));
    const p = structuredClone(body.profile);
    const notes = [];
    // A person "from the owner" must cite the owner's own words (an answer or a note); otherwise it is the agent's.
    for (const x of p.people ?? []) {
      if (x.source === 'owner' && !(x.evidence ?? []).some((e) => /^(answer|note):/.test(e))) {
        x.source = 'agent';
        notes.push(`${x.label}: kept as the agent's (an owner's fact cites an answer: or note:)`);
      }
    }
    const errs = refusals(p, await known(o, p));
    if (errs.length) throw new ApiError(400, `the profile was refused: ${errs.length} problem${errs.length === 1 ? '' : 's'} (every claim cites evidence this organization gave the agent)`, { code: 'refused', refusals: errs });
    const t = who(req, o.id);
    const task = work.taskFor(body.task ?? String(req.headers['x-afs-task'] || ''), o.id);
    const model = task?.route ? { ...task.route } : p.model ?? null;
    if (model) p.model = model;
    const merged = profiles.merge(o.id, p);
    const rev = profiles.store(o.id, merged.profile, { author: t.agent === 'interactive' ? 'interactive' : 'runner', task: task?.id ?? null, model });
    void h.pushLibrary?.();
    void askProfile(o, merged.profile).then((k) => k && broadcast('questions', { kind: 'asked', org: o.id, n: k })).catch(() => {});
    work.completed(o.id, 'profile', { profile_rev: rev, summary: String(p.summary).slice(0, 300) }, task?.id ?? null);
    events.publish('agent.profile.set', { org: o.id, rev, people: (merged.profile.people ?? []).length, entities: (merged.profile.entities ?? []).length },
      { subject: { kind: 'organization', id: o.id }, actor: { kind: 'agent', id: t.agent } });
    broadcast('organizations', { id: o.id, profile: rev });
    await json(req, res, 200, { rev, people: (merged.profile.people ?? []).length, entities: (merged.profile.entities ?? []).length, dropped: merged.dropped, notes,
      to_confirm: [...(merged.profile.people ?? []).filter((x) => x.confirm).map((x) => x.label), ...(merged.profile.entities ?? []).filter((x) => x.confirm).map((x) => x.name)] });
  }));
  // ---- questions from the profile (WP-C10): who someone is, and whether two names are one entity. Asked at the
  // organization's Clarify with what Claude cited as evidence; the answer corrects the profile (and the library).
  const evRef = (e) => {
    const m2 = /^(?:doc|img):#?(\d+)$/.exec(e) || /^(?:img|sheet):(b[0-9a-f]{10}#\d+)$/.exec(e);
    return m2 ? (/^b/.test(m2[1]) ? m2[1] : `#${m2[1]}`) : null;
  };
  const normName = (x) => String(x || '').toLowerCase().replace(/[.,'’]/g, '').replace(/\b(inc|llc|ltd|corp|corporation|co|company|na|n a|bank|plc|gmbh)\b/g, '').replace(/\s+/g, ' ').trim();
  async function askProfile(o, p) {
    const sec = o.sections.find((x) => x.source?.kind === 'files_run') || o.sections.find((x) => x.source?.kind === 'photos_job');
    if (!sec) return 0;
    const where = sec.source.kind === 'photos_job' ? { organizer: 'photos', job_id: sec.source.id } : { organizer: 'files', run_id: sec.source.id, folder: sec.folder };
    const qs = [];
    for (const x of (p.people ?? []).filter((y) => y.confirm).slice(0, 3)) {
      const refs = (x.evidence ?? []).map(evRef).filter(Boolean).slice(0, 8);
      qs.push({ kind: 'person', id: x.id, n: Math.max(1, refs.length), refs,
        prompt: `Claude found “${x.label}”${x.role ? ` (${x.role})` : ''} in this library. Name folders after them?`,
        why: 'People are never used to name a folder until you say so. Type a name if you call them something else.',
        options: [{ value: 'confirm', label: `Yes, “${x.label}”`, hint: 'their records go under their name' }, { value: 'remove', label: 'No', hint: 'never a folder of their own' }] });
    }
    const ents = (p.entities ?? []).filter((e) => !e.removed);
    for (let i = 0; i < ents.length && qs.length < 6; i++)
      for (let j = i + 1; j < ents.length && qs.length < 6; j++) {
        const a = ents[i];
        const b = ents[j];
        const na = normName(a.name);
        const nb = normName(b.name);
        if (!na || !nb || !(na === nb || na.startsWith(nb + ' ') || nb.startsWith(na + ' ') || (a.aliases ?? []).some((al) => normName(al) === nb))) continue;
        const [keep, other] = (a.items ?? 0) >= (b.items ?? 0) ? [a, b] : [b, a];
        qs.push({ kind: 'entity', id: other.id, into: keep.id, n: Math.max(1, (other.items ?? 0) + (keep.items ?? 0)), refs: [],
          prompt: `Is “${other.name}” the same ${other.type ?? 'organisation'} as “${keep.name}”?`,
          why: 'Two spellings are merged only by you or by Claude with strong evidence, never by the names alone.',
          options: [{ value: 'merge', label: 'The same', hint: `filed together as ${keep.name}` }, { value: 'different', label: 'Different', hint: 'kept apart' }] });
      }
    let n = 0;
    for (const x of qs) {
      try {
        await photos('POST', '/questions/profile', { org: o.id, ...where, thread_id: o.thread_id ?? null, target: x.kind, id: x.id, into: x.into ?? null, prompt: x.prompt, why: x.why,
          options: x.options, n: x.n, evidence: x.refs.length ? (await photos('POST', '/agent/items/describe', { refs: x.refs, local_only: [] }, 60_000)).items : [] }, 60_000);
        n++;
      } catch (e) {
        console.error('profile question', o.id, e.message);
      }
    }
    return n;
  }
  h.askProfile = askProfile;
  route('GET', new RegExp(`^/api/agent/organizations/${ID}/budget$`), wrap(async (req, res, m) => {
    const v = await work.view(must(m[1]));
    await json(req, res, 200, { spend: v.spend, estimates: v.estimates, limits: v.limits, summary: v.summary, routing: v.routing });
  }));


  // ------------------------------------------------------------------ placing at scale (wave 3)

  /** The library's people and entities for the worker's composer (only confirmed people name folders). */
  async function pushLibrary() {
    try {
      const lib = profiles.library();
      await photos('POST', '/agent/library', {
        people: (lib.people ?? []).map((p) => ({ label: p.label, aliases: p.aliases ?? [], confirm: !p.confirmed, removed: !!p.removed })),
        // only the owner's confirmed entities map names to folders (an agent's proposal names nothing before then)
        entities: (lib.entities ?? []).filter((e) => e.confirmed && !e.removed).map((e) => ({ name: e.name, aliases: e.aliases ?? [] })),
      }, 30_000);
    } catch {}
  }
  h.pushLibrary = pushLibrary;
  setTimeout(() => void pushLibrary(), 5000).unref?.();

  const call = async (fn) => {
    try {
      return await fn();
    } catch (e) {
      throw workerErr(e);
    }
  };
  route('POST', new RegExp(`^/api/agent/organizations/${ID}/structure$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    notLocal(o);
    const body = checkBody('agent_structure_post', await readBody(req, 256 * 1024));
    const r = await call(() => photos('POST', '/agent/structure', { ...scope(o), ...(body.recipe ? { recipe: body.recipe } : {}) }, 600_000));
    content.record(o.id, [{ derivative: 'folder_map', bytes: JSON.stringify(r).length, tokens: Math.round(JSON.stringify(r).length / 4) }], { level: content.effective(o).level, rev: content.effective(o).rev, ...who(req, o.id) });
    await json(req, res, 200, r);
  }));
  route('PUT', new RegExp(`^/api/agent/organizations/${ID}/structure$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    notLocal(o);
    const body = checkBody('agent_structure_put', await readBody(req, 512 * 1024));
    const r = await call(() => photos('POST', '/agent/structure/set', { ...scope(o), recipe: body.recipe, alternatives: body.alternatives ?? [], by: 'agent' }, 120_000));
    const task = work.taskFor(body.task ?? String(req.headers['x-afs-task'] || ''), o.id);
    work.completed(o.id, 'structure', { recipe: body.recipe.recipe, alternatives: (body.alternatives ?? []).map((a) => a.recipe), why: String(body.recipe.why ?? '').slice(0, 300) }, task?.id ?? null);
    events.publish('agent.structure.set', { org: o.id, recipe: body.recipe.recipe, alternatives: (body.alternatives ?? []).length }, { subject: { kind: 'organization', id: o.id }, actor: { kind: 'agent', id: who(req, o.id).agent } });
    broadcast('organizations', { id: o.id, structure: body.recipe.recipe });
    await json(req, res, 200, { ...r, alternatives: (body.alternatives ?? []).length });
  }));
  route('PUT', new RegExp(`^/api/agent/organizations/${ID}/labels$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    needs(o, 'samples', 'Labelling');
    const body = checkBody('agent_labels_put', await readBody(req, 1024 * 1024));
    const task = work.taskFor(body.task ?? String(req.headers['x-afs-task'] || ''), o.id);
    const lab = { ...body.labels, model: task?.route ? { provider: task.route.provider, model: task.route.model, tier: task.route.tier } : body.labels.model };
    const r = await call(() => photos('POST', '/agent/labels', { ...scope(o), labels: lab, run: who(req, o.id).run }, 600_000));
    if (r.accepted > 0) work.completed(o.id, 'label', { batch: r.batch, accepted: r.accepted, rejected: (r.rejected ?? []).length }, task?.id ?? null);
    events.publish('agent.labels', { org: o.id, batch: r.batch, accepted: r.accepted, rejected: (r.rejected ?? []).length }, { subject: { kind: 'organization', id: o.id }, actor: { kind: 'agent', id: who(req, o.id).agent } });
    await json(req, res, 200, r);
  }));
  for (const kind of ['review', 'audit']) {
    route('POST', new RegExp(`^/api/agent/organizations/${ID}/${kind}$`), wrap(async (req, res, m) => {
      const o = must(m[1]);
      needs(o, 'samples', kind === 'review' ? 'A review batch' : 'An audit batch');
      const body = checkBody('agent_review_post', await readBody(req, 4096));
      const task = work.taskFor(body.task ?? String(req.headers['x-afs-task'] || ''), o.id);
      const recheck = kind === 'review' && !!task?.difficulty?.recheck;
      const r = await call(() => photos('POST', `/agent/${kind}`, { ...scope(o), ...body, task: task?.id ?? null, ...(recheck ? { recheck: true } : {}) }, 600_000));
      if (task && r.difficulty) {
        const t = work.getTask(task.id);
        if (t) (t.difficulty = { ...(t.difficulty ?? {}), ...Object.fromEntries(Object.entries(r.difficulty).filter(([, v]) => v != null)) }), work.stepped(t.id, 0);
      }
      await json(req, res, 201, { batch: r });
    }));
  }
  route('PUT', new RegExp(`^/api/agent/organizations/${ID}/verdicts$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    needs(o, 'samples', 'Verdicts');
    const body = checkBody('agent_verdicts_put', await readBody(req, 1024 * 1024));
    const task = work.taskFor(body.task ?? String(req.headers['x-afs-task'] || ''), o.id);
    const v = { ...body.verdicts, model: task?.route ? { provider: task.route.provider, model: task.route.model, tier: task.route.tier } : body.verdicts.model };
    const r = await call(() => photos('POST', '/agent/verdicts', { ...scope(o), verdicts: v, run: who(req, o.id).run }, 600_000));
    if (r.purpose === 'audit') work.completed(o.id, 'audit', { batch: r.batch, ...(r.audit ?? {}) }, task?.id ?? null);
    else {
      work.completed(o.id, 'review', { batch: r.batch, ...(r.effect ?? {}), left: r.left ?? 0 }, task?.id ?? null);
      if ((r.left ?? 0) > 0) work.requeue(o.id, 'review', `${r.left} more in the review band`, task?.difficulty ?? null);
      // Haiku-first (WP-C12b): what the easy tier changed or was unsure of is looked at again on the normal tier.
      const disputed = (r.effect?.label ?? 0) + (r.effect?.ask ?? 0);
      if (task?.route?.tier === 'easy' && disputed > 0 && !task?.difficulty?.recheck)
        work.requeue(o.id, 'review', `the normal tier re-checks ${disputed} the easy tier changed or was unsure of`, { recheck: true });
    }
    events.publish(`agent.${r.purpose === 'audit' ? 'audit' : 'review'}`, { org: o.id, batch: r.batch, ...(r.audit ? { right: r.audit.right, checked: r.audit.checked } : r.effect ?? {}) },
      { subject: { kind: 'organization', id: o.id }, actor: { kind: 'agent', id: who(req, o.id).agent } });
    broadcast('organizations', { id: o.id, review: r.batch });
    await json(req, res, 200, r);
  }));
  route('GET', new RegExp(`^/api/v1/organizations/${ID}/review$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    await json(req, res, 200, await call(() => photos('POST', '/agent/results', scope(o), 60_000)));
  }));
  // The same for an agent (afs org review --results; the narrative task cites what Claude checked): counts, no content.
  route('GET', new RegExp(`^/api/agent/organizations/${ID}/review$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    await json(req, res, 200, await call(() => photos('POST', '/agent/results', scope(o), 60_000)));
  }));
  route('GET', new RegExp(`^/api/v1/organizations/${ID}/structure$`), wrap(async (req, res, m, url) => {
    const o = must(m[1]);
    const cur = await call(() => photos('POST', '/agent/structure/get', scope(o), 60_000));
    const compiled = url.searchParams.get('compile') === '0' ? null : await call(() => photos('POST', '/agent/structure', { ...scope(o), recipe: cur.recipe }, 600_000));
    await json(req, res, 200, { ...cur, compiled });
  }));
  route('PUT', new RegExp(`^/api/v1/organizations/${ID}/structure$`), wrap(async (req, res, m) => {
    mustApprove(req);
    const o = must(m[1]);
    const body = checkBody('organization_structure_put', await readBody(req, 512 * 1024));
    let recipe = body.recipe;
    if (typeof recipe === 'string') {
      const cur = await call(() => photos('POST', '/agent/structure/get', scope(o), 60_000));
      recipe = [cur.recipe, ...(cur.alternatives ?? [])].find((r) => r?.recipe === recipe) ?? null;
      if (!recipe) {
        const built = await call(() => photos('POST', '/agent/structure', { ...scope(o) }, 600_000));
        recipe = (built.recipes ?? []).map((r) => r.recipe).find((r) => r.recipe === body.recipe) ?? null;
      }
      if (!recipe) throw new HttpError(404, `no recipe ${body.recipe} here`);
    }
    const cur = await call(() => photos('POST', '/agent/structure/get', scope(o), 60_000));
    const alts = [cur.recipe, ...(cur.alternatives ?? [])].filter((r) => r && r.recipe !== recipe.recipe).slice(0, 3);
    const r = await call(() => photos('POST', '/agent/structure/set', { ...scope(o), recipe, alternatives: alts, by: 'you' }, 120_000));
    events.publish('organization.structure.chosen', { org: o.id, recipe: recipe.recipe }, { subject: { kind: 'organization', id: o.id }, actor: { kind: 'user', id: 'admin' } });
    broadcast('organizations', { id: o.id, structure: recipe.recipe });
    await json(req, res, 200, r);
  }));

  // ---- the proposal narrative (WP-C11, afs org narrative): narrative.v1, every claim cited with what this organization
  // gave the agent (folder:<map node>, doc:/img:/item:#id of its batches or ledger, sheet:b…#n, batch:, cluster:) or what
  // the owner said (answer:, note:), or the proposal's own parts (change:<id>, rule:<id>, event:<id>, path:<folder of the
  // proposal>). An uncited or unknown claim refuses the whole narrative with every reason; the task closes on a valid one.
  const narr = {
    ins: h.db.conn.prepare('INSERT INTO agent_narratives (org, revision, json, author, task, model, at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id'),
    latest: h.db.conn.prepare('SELECT * FROM agent_narratives WHERE org = ? ORDER BY id DESC LIMIT 1'),
  };
  const narrOut = (r) => (r ? { id: r.id, revision: r.revision, narrative: JSON.parse(r.json), author: r.author, task: r.task, model: r.model ? JSON.parse(r.model) : null, at: r.at } : null);
  async function narrativeRefusals(o, n) {
    const all = [...(n.summary?.cites ?? []).map((c) => ['summary', c]), ...(n.folders ?? []).flatMap((f, i) => (f.cites ?? []).map((c) => [`folders[${i}]`, c]))];
    const ids = [];
    const nodes = [];
    const batches = [];
    const errs = [];
    for (const [where, c] of all) {
      const [kind, ...rest] = c.split(':');
      const v = rest.join(':');
      if (['doc', 'img', 'item'].includes(kind) && /^#?\d+$/.test(v)) ids.push(Number(v.replace('#', '')));
      else if (kind === 'folder' && /^n[0-9a-f]{10}$/.test(v)) nodes.push(v);
      else if ((kind === 'sheet' || kind === 'img') && /^b[0-9a-f]{10}#\d+$/.test(v)) batches.push(v.split('#')[0]);
      else if (kind === 'batch' && /^b[0-9a-f]{10}$/.test(v)) batches.push(v);
      else if (['answer', 'note', 'change', 'rule', 'event', 'path', 'cluster', 'question'].includes(kind) && v) continue;
      else errs.push({ code: 'cite', message: `${where}: ${c} is not a citation this narrative may use (folder:, doc:, img:, item:, sheet:, batch:, change:, rule:, event:, path:, answer:, note:)` });
    }
    const k = await known(o, { people: [], entities: [], projects: [], observations: [], sensitive_zones: [], _cites: { ids, nodes, batches } }).catch(() => null);
    if (k) {
      for (const id of ids) if (!k.items.has(id)) errs.push({ code: 'unknown', message: `#${id} was never given to the agent in this organization` });
      for (const nd of nodes) if (!k.nodes.has(nd)) errs.push({ code: 'unknown', message: `folder:${nd} is not a folder of this organization's map` });
    }
    const answers = new Set((o.answers ?? []).map((a) => String(a.question)));
    const notes = new Set((o.comments ?? []).map((c) => String(c.id)));
    for (const [where, c] of all) {
      if (c.startsWith('answer:') && !answers.has(c.slice(7))) errs.push({ code: 'unknown', message: `${where}: ${c} is not an answer of this organization` });
      if (c.startsWith('note:') && !notes.has(c.slice(5))) errs.push({ code: 'unknown', message: `${where}: ${c} is not a note of this organization` });
    }
    return errs;
  }
  route('GET', new RegExp(`^/api/v1/organizations/${ID}/narrative$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    await json(req, res, 200, { narrative: narrOut(narr.latest.get(o.id)) });
  }));
  route('GET', new RegExp(`^/api/agent/organizations/${ID}/narrative$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    await json(req, res, 200, { narrative: narrOut(narr.latest.get(o.id)) });
  }));
  route('PUT', new RegExp(`^/api/agent/organizations/${ID}/narrative$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    notLocal(o);
    const body = checkBody('agent_narrative_put', await readBody(req, 512 * 1024));
    const n = structuredClone(body.narrative);
    const errs = await narrativeRefusals(o, n);
    if (errs.length) throw new ApiError(400, `the narrative was refused: ${errs.length} problem${errs.length === 1 ? '' : 's'} (every claim cites what this organization gave the agent)`, { code: 'refused', refusals: errs });
    const t = who(req, o.id);
    const task = work.taskFor(body.task ?? String(req.headers['x-afs-task'] || ''), o.id);
    const model = task?.route ? { provider: task.route.provider, model: task.route.model, tier: task.route.tier } : n.model ?? null;
    if (model) n.model = model;
    const rev = n.revision ?? (o.revisions?.length ? o.revisions[o.revisions.length - 1].n : null);
    const row = narr.ins.get(o.id, rev ?? null, JSON.stringify(n), t.agent === 'interactive' ? 'interactive' : 'runner', task?.id ?? null, model ? JSON.stringify(model) : null, Date.now());
    work.completed(o.id, 'narrative', { narrative: row.id, folders: (n.folders ?? []).length }, task?.id ?? null);
    events.publish('agent.narrative.set', { org: o.id, id: row.id, folders: (n.folders ?? []).length }, { subject: { kind: 'organization', id: o.id }, actor: { kind: 'agent', id: t.agent } });
    broadcast('organizations', { id: o.id, narrative: row.id });
    await json(req, res, 200, { id: row.id, folders: (n.folders ?? []).length, revision: rev });
  }));

  // ---- rules that persist (WP-C11; rule.v2): an agent tests and proposes; a proposed rule changes nothing and is asked
  // at the organization's Clarify (R2) with what it would do; the owner turns it on, off, or forgets it (every value it
  // wrote goes, so the next revision is as if it never existed). Rules decide facets, never paths.
  const whereOf = (o) => {
    const sec = o.sections.find((x) => x.source?.kind === 'files_run') || o.sections.find((x) => x.source?.kind === 'photos_job');
    if (!sec) return null;
    return { thread_id: o.thread_id ?? null, ...(sec.source.kind === 'photos_job' ? { organizer: 'photos', job_id: sec.source.id } : { organizer: 'files', run_id: sec.source.id, folder: sec.folder }) };
  };
  route('GET', new RegExp(`^/api/agent/organizations/${ID}/rules$`), wrap(async (req, res, m) => {
    must(m[1]);
    await json(req, res, 200, await call(() => photos('GET', '/rules2?state=proposed,on,off', undefined, 30_000)));
  }));
  route('POST', new RegExp(`^/api/agent/organizations/${ID}/rules/test$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    notLocal(o);
    const body = checkBody('agent_rule_post', await readBody(req, 64 * 1024));
    await json(req, res, 200, await call(() => photos('POST', '/agent/rules/test', { rule: body.rule, folders: o.scope.folders }, 300_000)));
  }));
  route('POST', new RegExp(`^/api/agent/organizations/${ID}/rules$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    notLocal(o);
    const body = checkBody('agent_rule_post', await readBody(req, 64 * 1024));
    const r = await call(() => photos('POST', '/agent/rules/propose', { rule: body.rule, org: o.id, folders: o.scope.folders, by: who(req, o.id).agent, where: whereOf(o) }, 300_000));
    events.publish('agent.rule.proposed', { org: o.id, rule: r.rule.id, matched: r.simulation.matched }, { subject: { kind: 'organization', id: o.id }, actor: { kind: 'agent', id: who(req, o.id).agent } });
    broadcast('questions', { kind: 'asked', org: o.id });
    await json(req, res, 201, r);
  }));
  route('GET', /^\/api\/v1\/rules2$/, wrap(async (req, res, m, url) => {
    const st = (url.searchParams.get('state') || 'proposed,on,off').replace(/[^a-z,]/g, '');
    await json(req, res, 200, await call(() => photos('GET', `/rules2?state=${st}`, undefined, 30_000)));
  }));
  route('POST', /^\/api\/v1\/rules2\/(r[0-9a-f]{10})\/(approve|off|forget|simulate)$/, wrap(async (req, res, m) => {
    if (m[2] !== 'simulate') mustApprove(req);
    const body = checkBody('rule2_act', await readBody(req, 4096).catch(() => ({})));
    const o = body.org ? must(body.org) : null;
    const cur = (await call(() => photos('GET', '/rules2?state=proposed,on,off,forgotten', undefined, 30_000))).rules.find((r) => r.id === m[1]);
    if (!cur) throw new HttpError(404, `no rule ${m[1]}`);
    const folders = o ? o.scope.folders : cur.scope?.path ? [cur.scope.path] : cur.org && orgs.get(cur.org) ? orgs.get(cur.org).scope.folders : [];
    const r = await call(() => photos('POST', `/rules2/${m[1]}/${m[2]}`, { folders }, 300_000));
    if (m[2] !== 'simulate') {
      events.publish(`rule.${m[2] === 'approve' ? 'on' : m[2]}`, { rule: m[1], ...(r.written != null ? { written: r.written } : {}), ...(r.removed != null ? { removed: r.removed } : {}) },
        { subject: { kind: 'rule', id: m[1] }, actor: { kind: 'user', id: 'admin' } });
      broadcast('rules', { id: m[1], state: r.rule?.state });
    }
    await json(req, res, 200, r);
  }));

  // ---- the owner's answer to a profile question (the worker posts it with its token): it corrects the profile.
  route('POST', /^\/api\/internal\/profile-answers$/, wrap(async (req, res) => {
    const b = await readBody(req, 4096);
    const o = must(String(b.org || ''));
    const body = { target: b.target, id: String(b.id || ''), action: b.action };
    if (b.label) body.label = String(b.label).slice(0, 80);
    if (b.into) body.into = String(b.into).slice(0, 80);
    checkBody('profile_correct', body);
    const p = profiles.correct(o.id, body);
    void h.pushLibrary?.();
    events.publish('agent.profile.corrected', { org: o.id, target: body.target, action: body.action, via: 'question' }, { subject: { kind: 'organization', id: o.id }, actor: { kind: 'user', id: 'admin' } });
    broadcast('organizations', { id: o.id, profile: p.rev });
    await json(req, res, 200, { rev: p.rev });
  }));

  // ---- per-organization metrics (WP-C13b; EVAL.md §4): on Done and in Activity. Corrections per 100 items by facet, the
  // audit with its interval, questions and their reach, revisions to approval, cost against the estimate, what Claude saw,
  // and drift over the last two organizations (a facet corrected in more than 5 % of their items is demoted).
  const metricsCache = new Map();
  const median = (xs) => {
    const a = [...xs].sort((x, y) => x - y);
    return a.length ? (a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : null;
  };
  async function metricsOf(o) {
    const [corr, rev, v] = await Promise.all([
      photos('POST', '/agent/corrections', { org: o.id, folders: o.scope.folders }, 30_000).catch(() => null),
      photos('POST', '/agent/results', scope(o), 30_000).catch(() => null),
      work.view(o).catch(() => null),
    ]);
    const reach = [];
    let asked = 0;
    let answered = 0;
    let skipped = 0;
    for (const a of (o.answers ?? []).slice(-60)) {
      asked++;
      if (a.state === 'skipped') skipped++;
      else answered++;
      try {
        const q = (await photos('GET', `/questions/${a.question}`, undefined, 10_000)).question;
        if (q?.n) reach.push(q.n);
      } catch {}
    }
    const recent = orgs.list({ includeArchived: true, limit: 50 }).filter((x) => x.state === 'done' || x.id === o.id).sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0)).slice(0, 2);
    const drift = await photos('POST', '/agent/drift', { orgs: recent.map((x) => ({ id: x.id, folders: x.scope.folders })) }, 30_000).then((r) => r.drift).catch(() => ({}));
    const spent = v?.spend?.spent?.usd ?? 0;
    const est = v?.estimates?.by_depth?.[v?.queue?.depth ?? 'thorough']?.all?.usd ?? null;
    const approved = (o.revisions ?? []).find((r) => r.plan_id && (o.plans ?? []).some((p) => p.id === r.plan_id))?.n ?? (o.revisions?.length || null);
    const m = {
      organization: o.id,
      corrections: corr ? { items: corr.items, n: corr.corrections, per_100: corr.per_100, by_facet: corr.by_facet } : null,
      audit: rev?.audit ?? null, review: rev?.review ?? null,
      questions: { asked, answered, skipped, reach_median: median(reach) },
      revisions: { count: (o.revisions ?? []).length, approved },
      cost: { usd: spent, estimate_usd: est, api_equivalent: !!v?.spend?.api_equivalent },
      seen: content.ledgerSummary(o.id).line,
      drift: Object.entries(drift ?? {}).map(([facet, d]) => ({ facet, ...d })),
    };
    const usd = (x) => '$' + Number(x).toFixed(2);
    const bits = [m.audit?.checked ? `audit ${m.audit.right}/${m.audit.checked}` : null, m.corrections ? `${m.corrections.per_100} corrections per 100` : null,
      asked ? `${asked} question${asked === 1 ? '' : 's'}` : null, m.revisions.count ? `revision ${m.revisions.approved ?? m.revisions.count}` : null,
      spent ? `${usd(spent)}${est ? ` of ~${usd(est)}` : ''}` : null].filter(Boolean);
    m.line = bits.join(' · ') || null;
    metricsCache.set(o.id, m.line);
    return m;
  }
  h.metricsLine = (id) => metricsCache.get(id) ?? null;
  // What was left in place and what was never looked at because it is sensitive (the owner's view; names only).
  route('GET', new RegExp(`^/api/v1/organizations/${ID}/left$`), wrap(async (req, res, m) => {
    if (roleOf(req)) throw new HttpError(403, 'the owner\'s list, in the app');
    const o = must(m[1]);
    await json(req, res, 200, { left: await call(() => photos('POST', '/agent/left', scope(o), 300_000)) });
  }));
  route('GET', new RegExp(`^/api/v1/organizations/${ID}/metrics$`), wrap(async (req, res, m) => json(req, res, 200, { metrics: await metricsOf(must(m[1])) })));
  route('GET', new RegExp(`^/api/agent/organizations/${ID}/metrics$`), wrap(async (req, res, m) => json(req, res, 200, { metrics: await metricsOf(must(m[1])) })));

  // ---- spend (the runner's runs)
  route('POST', /^\/api\/agent\/runner\/spend$/, wrap(async (req, res) => {
    if (roleOf(req) !== 'runner') throw new HttpError(403, 'only the background agent reports spend');
    const body = checkBody('runner_spend', await readBody(req, 8192));
    work.recordSpend(body);
    await json(req, res, 200, { ok: true, day: work.spend('day', work.today()).spent });
  }));
  route('GET', /^\/api\/agent\/spend$/, wrap(async (req, res, m, url) => {
    const kind = url.searchParams.get('scope') || 'day';
    if (!['day', 'thread', 'organization', 'task'].includes(kind)) throw new HttpError(400, 'scope is day, thread, organization or task');
    const id = url.searchParams.get('id') || (kind === 'day' ? work.today() : '');
    await json(req, res, 200, { spend: work.spend(kind, id), limits: work.limits(kind === 'organization' ? id : null) });
  }));
}
