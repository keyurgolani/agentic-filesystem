// HTTP routes for organizations (WP-O1) and the loop that keeps them in line with the worker's runs.
//   /api/v1/organizations                      list (open; ?archived=1 for all), create (or resume the scope's)
//   /api/v1/organizations/:id                  one, with its log
//   /api/v1/organizations/:id/questions        Clarify: its questions (at most 7), the assumed ones, the answered ones
//   /api/v1/organizations/:id/answer           answer one of its questions (the worker re-plans), or undo an answer
//   /api/v1/organizations/:id/continue         Show me the proposal: the rest use their defaults
//   /api/v1/organizations/:id/revisions/:n     a revision with its stored proposal tree
//   /api/v1/organizations/:id/revise          send the notes for Claude (refining), or cancel
//   /api/v1/organizations/:id/approve          approve the proposal (session + CSRF): plans go to the applier
//   /api/v1/organizations/:id/undo             undo the round's applied plans (session + CSRF)
//   /api/v1/organizations/:id/look-again       read again what changed; answers, edits and notes stay
//   /api/v1/organizations/:id/archive|pause|resume
//   /api/v1/agent/organizations/:id            what an agent needs to revise (scope, notes, revisions)
//   /api/v1/agent/organizations/:id/sheets     numbered contact sheets of a photos proposal (JPEGs and the n -> photo map)
//   /api/v1/agent/organizations/:id/revisions  Claude's revision N+1: a plan draft or edits the shared validator checks
// /api/v1/organizers stays (the old sidebar) for one release.
import crypto from 'node:crypto';
import { OrgError, publicOrg, statusLine, RUNNING } from './organizations.js';
import { rank, WHAT } from './content.js';

export function registerOrganizationRoutes(h) {
  const {
    route, json, readBody, checkBody, mustApprove, photos, HttpError, ApiError, orgs, db, plans, PlanError, postPlanMessage, approveWorkerDraft,
    requestUndo, proposeDraft, normalizeNasPath, isDir, photoShare, roleOf, changedSince, events, requestRevision, agentOnline, readPlan, notifyAppliers,
    applierOnline, content,
  } = h;
  const ID = '(o[0-9a-f]{12})';
  const CLARIFY_MAX = 7;
  const err = (e) => (e instanceof OrgError ? new ApiError(e.status, e.message, e.code ? { code: e.code } : {}) : e);
  const wrap = (fn) => async (req, res, m, url) => {
    try {
      return await fn(req, res, m, url);
    } catch (e) {
      throw err(e);
    }
  };
  const must = (id) => {
    const o = orgs.get(id);
    if (!o) throw new HttpError(404, `organization ${id} not found`);
    return o;
  };
  const out = (o) => publicOrg(o);

  // ---- reading
  route('GET', /^\/api\/v1\/organizations$/, wrap(async (req, res, m, url) => {
    const all = url.searchParams.get('archived') === '1';
    await json(req, res, 200, { organizations: orgs.list({ includeArchived: all }).map(out) });
  }));
  route('GET', new RegExp(`^/api/v1/organizations/${ID}$`), wrap(async (req, res, m) => {
    await json(req, res, 200, { organization: out(must(m[1])), log: orgs.log(m[1], 100) });
  }));

  // ---- create (or resume): one organization per scope; the analysis starts at once (read-only)
  route('POST', /^\/api\/v1\/organizations$/, wrap(async (req, res) => {
    if (roleOf(req)) throw new HttpError(403, 'organizations are started in the app');
    const body = checkBody('organization_create', await readBody(req));
    const folders = [...new Set(body.folders.map((f) => normalizeNasPath(f)))];
    for (const f of folders) if (!(await isDir(f))) throw new HttpError(400, `${f} is not a folder`);
    const existing = orgs.findOpenByScope(folders);
    if (existing) return json(req, res, 200, { organization: out(existing), resumed: true });
    const lenses = body.lens && body.lens !== 'auto' ? (body.lens === 'both' ? ['files', 'photos'] : [body.lens]) : [photoShare(folders) >= 0.6 ? 'photos' : 'files'];
    const sections = [];
    for (const f of folders) {
      for (const lens of lenses) {
        if (lens === 'photos') {
          const r = await photos('POST', '/jobs', { folder: f });
          sections.push({ lens, folder: f, source: { kind: 'photos_job', id: r.job.id }, phase: 'understanding', detail: 'Queued', questions: 0, pending: 0, heartbeat_at: Date.now() });
        } else {
          const r = await photos('POST', '/organize/analyze', { folder: f });
          // A new organization starts from the analysis, not from an earlier organization's edits of this folder (its
          // learned rules stay; Look again within an organization keeps its edits).
          await photos('POST', `/organize/runs/${r.run.id}/decisions`, { decisions: {} }).catch((e) => console.error('organizations: clean decisions', e.message));
          sections.push({ lens, folder: f, source: { kind: 'files_run', id: r.run.id }, phase: 'understanding', detail: 'Queued', questions: 0, pending: 0, heartbeat_at: Date.now() });
        }
      }
    }
    const { org, created } = orgs.create({ folders, lenses, title: body.title ?? null, sections });
    const started = created ? orgs.apply(org.id, 'start', { detail: 'Starting' }, 'admin') : org;
    soon();
    await json(req, res, created ? 201 : 200, { organization: out(started), resumed: !created });
  }));

  // ---- questions at Clarify (WP-Q1): the ones its runs saved while reading, best first, at most 7 on the page; the
  // rest are assumptions (their defaults, with Change). Answered and skipped ones come back too, with their answer.
  const sectionQuery = (s) => (s.lens === 'photos' && s.source ? `organizer=photos&job=${s.source.id}&clarify=1` : `organizer=files&folder=${encodeURIComponent(s.folder)}`);
  // Claude's own question about photos (afs ask --organizer photos) has no job: Clarify shows it in every photos
  // organization, so any of them may answer it.
  const mineQ = (o, q) => o.sections.some((s) =>
    (s.source?.kind === 'photos_job' && (q.job_id === s.source.id || (q.source === 'agent' && q.organizer === 'photos' && q.job_id == null))) || (s.source?.kind === 'files_run' && (q.run_id === s.source.id || q.folder === s.folder)));
  async function clarifySet(o) {
    const open = [];
    for (const s of o.sections) {
      try {
        const r = await photos('GET', `/questions?${sectionQuery(s)}&limit=50`);
        for (const q of r.questions ?? []) open.push({ ...q, section: s.lens });
      } catch (e) {
        if (!/unreachable/.test(e.message)) console.error('organizations: questions', o.id, e.message);
      }
    }
    open.sort((a, b) => (b.score_now ?? b.score ?? 0) - (a.score_now ?? a.score ?? 0));
    const done = [];
    for (const a of o.answers.slice(-40)) {
      if (done.some((d) => d.id === a.question)) continue;
      try {
        const q = (await photos('GET', `/questions/${a.question}`)).question;
        if (q && q.state !== 'open' && q.state !== 'stale') done.push({ ...q, section: q.organizer });
      } catch {}
    }
    return { questions: open.slice(0, CLARIFY_MAX), assumed: open.slice(CLARIFY_MAX), answered: done.reverse() };
  }
  route('GET', new RegExp(`^/api/v1/organizations/${ID}/questions$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    await json(req, res, 200, { organization: out(o), ...(await clarifySet(o)), max: CLARIFY_MAX });
  }));

  // ---- answers: the question must belong to one of its runs; the worker turns it into a rule and re-plans.
  // state "undo" takes an answer back (Z on the Clarify page): its rule goes and the question opens again.
  route('POST', new RegExp(`^/api/v1/organizations/${ID}/answer$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    const body = checkBody('organization_answer', await readBody(req));
    const q = (await photos('GET', `/questions/${body.question}`)).question;
    if (!mineQ(o, q)) throw new HttpError(404, 'that question is not part of this organization');
    if (body.state === 'undo') {
      await photos('POST', `/questions/${body.question}/undo`, {});
      const answers = o.answers.filter((a) => a.question !== body.question);
      // An undone answer reopens Clarify when the proposal was already being shown.
      let next = orgs.patch(o.id, { answers });
      soon();
      next = orgs.get(o.id);
      return json(req, res, 200, { organization: out(next), effects: { undone: true } });
    }
    const verb = body.state === 'skipped' ? 'skip' : body.state === 'unsure' ? 'unsure' : 'answer';
    const r = await photos('POST', `/questions/${body.question}/${verb}`, { value: body.value, similar: !!body.similar });
    const answer = { question: body.question, value: body.value ?? null, state: body.state ?? 'answered' };
    const prev = o.answers.filter((a) => a.question !== body.question);
    const next = o.state === 'clarifying' ? orgs.apply(o.id, 'answered', { answer, set: { answers: [...prev, { ...answer, at: Date.now() }] } }, 'admin') : orgs.patch(o.id, { answers: [...prev, { ...answer, at: Date.now() }] });
    soon();
    await json(req, res, 200, { organization: out(next), effects: r.effects ?? null });
  }));

  // ---- Show me the proposal: the questions left use their defaults (skipped, shown as assumptions), and the
  // organization goes on to Propose. Nothing is lost: an answer can still be changed from Clarify.
  // Pressed again while proposing (a skip failed, say the worker was restarting): the questions still open are skipped
  // now. Nothing moves on unless every question left was skipped.
  route('POST', new RegExp(`^/api/v1/organizations/${ID}/continue$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    if (!['clarifying', 'proposing'].includes(o.state)) return json(req, res, 200, { organization: out(o), skipped: 0 });
    const { questions, assumed } = await clarifySet(o);
    let n = 0;
    let failed = 0;
    const answers = [...o.answers];
    for (const q of [...questions, ...assumed]) {
      try {
        await photos('POST', `/questions/${q.id}/skip`, {});
        answers.push({ question: q.id, value: null, state: 'skipped', at: Date.now() });
        n++;
      } catch (e) {
        failed++;
        console.error('organizations: continue', o.id, e.message);
      }
    }
    if (failed) {
      orgs.patch(o.id, { answers });
      throw new ApiError(502, `${failed} question${failed === 1 ? '' : 's'} could not be set to their defaults right now; try again in a moment`, { code: 'worker' });
    }
    const next = o.state === 'clarifying' ? orgs.apply(o.id, 'continue', { set: { answers } }, 'admin') : orgs.patch(o.id, { answers, heartbeat_at: Date.now() });
    soon();
    await json(req, res, 200, { organization: out(next), skipped: n });
  }));

  // ---- the proposal as a tree, per revision (stored next to revisions[n]; WP-R1 diffs them, Done shows "After")
  const tq = {
    put: db.conn.prepare(`INSERT INTO organization_trees (org_id, n, section, tree, before, totals, approved, at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(org_id, n, section) DO UPDATE SET tree = excluded.tree, before = excluded.before, totals = excluded.totals, approved = max(approved, excluded.approved), at = excluded.at, state = excluded.state`),
    get: db.conn.prepare('SELECT * FROM organization_trees WHERE org_id = ? AND n = ?'),
    has: db.conn.prepare('SELECT 1 FROM organization_trees WHERE org_id = ? AND n = ? LIMIT 1'),
  };
  /** The key a section's tree is stored under: the lens, numbered when one organization has several of that lens. */
  const sectionKey = (o, s) => {
    const same = o.sections.filter((x) => x.lens === s.lens);
    const i = same.indexOf(s);
    return i > 0 ? `${s.lens}:${i}` : s.lens;
  };
  /** The worker's proposal for one section (photos: the job's; files: the run's one proposal, WP-F2). */
  async function proposalOf(s) {
    if (!s.source) return null;
    if (s.lens === 'photos') return await photos('GET', `/jobs/${s.source.id}/proposal`, undefined, 120_000);
    return (await photos('GET', `/organize/runs/${s.source.id}/proposal`, undefined, 120_000)).proposal;
  }
  /** Store the current proposal of each section as revision n's tree (best effort). A files tree keeps the folder's
   * decisions it was made with, so going back to that revision restores them. */
  async function snapshot(o, n, approved = false) {
    for (const s of o.sections) {
      if (!s.source) continue;
      try {
        const p = await proposalOf(s);
        if (!p) continue;
        tq.put.run(o.id, n, sectionKey(o, s), JSON.stringify(p.tree), p.before ? JSON.stringify(p.before) : null, JSON.stringify(p.totals ?? null), approved ? 1 : 0,
          Date.now(), s.lens === 'files' ? JSON.stringify({ decisions: p.decisions ?? {}, version: p.version ?? null, groups: (p.groups ?? []).map((g) => ({ key: g.key, title: g.title, summary: g.summary, ops: g.ops })) }) : null);
      } catch (e) {
        if (!/unreachable|409/.test(e.message)) console.error('organizations: tree', o.id, n, e.message);
      }
    }
  }
  route('GET', new RegExp(`^/api/v1/organizations/${ID}/revisions/(\\d+)$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    const n = Number(m[2]);
    const rev = o.revisions.find((r) => r.n === n);
    if (!rev) throw new HttpError(404, `revision ${n} not found`);
    const rows = tq.get.all(o.id, n).map((r) => ({ section: r.section, tree: JSON.parse(r.tree), before: r.before ? JSON.parse(r.before) : null, totals: r.totals ? JSON.parse(r.totals) : null, approved: !!r.approved, at: r.at, state: r.state ? JSON.parse(r.state) : null }));
    await json(req, res, 200, { revision: rev, trees: rows });
  }));

  // ---- notes for Claude (WP-R1): a note on a node or on the whole proposal waits (pending, saved at once) until Revise
  // sends them together. A pending note can be changed or deleted; sent and resolved ones stay as the conversation.
  route('POST', new RegExp(`^/api/v1/organizations/${ID}/comments$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    const body = checkBody('organization_comment', await readBody(req));
    let comments = [...o.comments];
    if (body.id) {
      const c = comments.find((x) => x.id === body.id);
      if (!c) throw new HttpError(404, 'no such note');
      if (c.state !== 'pending') throw new ApiError(409, 'that note was already sent to Claude', { code: 'sent' });
      comments = body.delete ? comments.filter((x) => x.id !== body.id) : comments.map((x) => (x.id === body.id ? { ...x, text: body.text ?? x.text } : x));
    } else {
      if (!body.text) throw new HttpError(400, 'write the note first');
      if (comments.filter((c) => c.state === 'pending').length >= 50) throw new HttpError(400, 'send these notes first (at most 50 wait)');
      comments.push({ id: `c${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`, node: body.node ?? null, label: body.label ?? null, text: body.text, at: Date.now(), state: 'pending', revision: o.revisions.at(-1)?.n ?? null });
    }
    const next = orgs.patch(o.id, { comments });
    await json(req, res, 200, { organization: out(next) });
  }));

  // ---- Revise sends the pending notes (refining) to Claude: one message in the organization's thread (an
  // interactive session first, the background agent after its grace period). Claude answers with revision N+1.
  route('POST', new RegExp(`^/api/v1/organizations/${ID}/revise$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    const body = checkBody('organization_revise', await readBody(req));
    if (body.cancel) return json(req, res, 200, { organization: out(orgs.apply(o.id, 'cancel_revise', {}, 'admin')) });
    const added = (body.comments ?? []).map((c, i) => ({ id: `c${Date.now().toString(36)}${i}`, node: c.node ?? null, text: c.text, at: Date.now(), state: 'pending', revision: o.revisions.at(-1)?.n ?? null }));
    const comments = [...o.comments, ...added];
    if (!comments.some((c) => c.state === 'pending')) throw new HttpError(400, 'write a note for Claude first');
    orgs.patchQuiet(o.id, { comments });
    let next = orgs.apply(o.id, 'revise', {}, 'admin');
    const sent = next.comments.filter((c) => c.state === 'sent' && !c.resolved_at && c.sent_at === next.updated_at);
    let thread = null;
    if (requestRevision) {
      try {
        thread = requestRevision(next, sent.length ? sent : next.comments.filter((c) => c.state === 'sent'));
        if (thread?.thread?.id && next.thread_id !== thread.thread.id) next = orgs.patch(o.id, { thread_id: thread.thread.id });
      } catch (e) {
        console.error('organizations: revise message', o.id, e.message);
      }
    }
    events.publish('organization.revise_requested', { id: o.id, notes: next.comments.filter((c) => c.state === 'sent').length, thread_id: next.thread_id ?? null },
      { subject: { kind: 'organization', id: o.id }, actor: { kind: 'user', id: 'admin' } });
    const online = agentOnline ? agentOnline() : null;
    await json(req, res, 200, { organization: out(next), thread_id: next.thread_id ?? null, agent_online: online });
  }));

  // ---- go back to an earlier revision (files: its decisions become the proposal again, as revision N+1 by you)
  route('POST', new RegExp(`^/api/v1/organizations/${ID}/restore$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    const body = checkBody('organization_restore', await readBody(req));
    if (!['ready', 'stale'].includes(o.state)) throw new ApiError(409, `the organization is ${o.state.replace(/_/g, ' ')}`, { code: 'not_ready' });
    const rev = o.revisions.find((r) => r.n === body.revision);
    if (!rev) throw new HttpError(404, `revision ${body.revision} not found`);
    if (rev.n === o.revisions.at(-1)?.n) return json(req, res, 200, { organization: out(o) });
    const rows = tq.get.all(o.id, rev.n);
    for (const s of o.sections.filter((x) => x.lens === 'files' && x.source)) {
      const row = rows.find((r) => r.section === sectionKey(o, s));
      const st = row?.state ? JSON.parse(row.state) : null;
      if (!st) throw new ApiError(409, `revision ${rev.n} kept no state to go back to`, { code: 'no_state' });
      await photos('POST', `/organize/runs/${s.source.id}/decisions`, { decisions: st.decisions ?? {} });
    }
    let next = orgs.apply(o.id, 'proposed', { revision: { by: 'you', plan_id: rev.plan_id ?? null, counts: rev.counts ?? null, summary: `Back to revision ${rev.n}` } }, 'admin');
    await snapshot(next, next.revisions.at(-1).n);
    next = orgs.get(o.id);
    await json(req, res, 200, { organization: out(next) });
  }));

  // ---- direct edits of a files proposal (WP-F2): instant, no Claude; kept for the folder across runs, recorded in the
  // organization's edits, and the current revision's tree follows. {section?, key, value} or {edits: [...]}.
  const filesSection = (o, folder) => o.sections.find((s) => s.lens === 'files' && s.source && (!folder || s.folder === folder)) ?? null;
  route('POST', new RegExp(`^/api/v1/organizations/${ID}/edit$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    const body = checkBody('organization_edit', await readBody(req, 4 * 1024 * 1024));
    if (!['ready', 'stale', 'refining', 'proposing', 'clarifying'].includes(o.state)) throw new ApiError(409, `the organization is ${o.state.replace(/_/g, ' ')}; its proposal can't change now`, { code: 'not_editable' });
    const s = filesSection(o, body.section);
    if (!s) throw new ApiError(409, 'this organization has no files proposal', { code: 'no_files' });
    const r = await photos('POST', `/organize/runs/${s.source.id}/decide`, body.edits ? { edits: body.edits } : { key: body.key, value: body.value ?? null });
    const entry = { at: Date.now(), by: 'you', ...(body.edits ? { edits: body.edits.slice(0, 50) } : { key: body.key, value: body.value ?? null }) };
    const next = orgs.patch(o.id, { edits: [...(o.edits ?? []).slice(-199), entry] });
    const n = next.revisions.at(-1)?.n;
    if (n) await snapshot(next, n);
    await json(req, res, 200, { organization: out(next), proposal: r.proposal });
  }));
  // ---- the owner corrects how Understand treats a part ("this is not a project"): a rule for that path.
  route('POST', new RegExp(`^/api/v1/organizations/${ID}/understanding$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    const body = checkBody('organization_understanding', await readBody(req));
    const s = o.sections.find((x) => x.lens === 'files' && x.source && (body.path === x.folder || body.path.startsWith(x.folder + '/')));
    if (!s) throw new HttpError(404, 'that path is not part of this organization');
    const r = await photos('POST', `/organize/runs/${s.source.id}/understanding`, { path: body.path, treatment: body.treatment ?? null, kind: body.kind ?? null, forget: !!body.forget });
    const n = o.revisions.at(-1)?.n;
    if (n && ['ready', 'stale'].includes(o.state)) await snapshot(o, n);
    soon();
    await json(req, res, 200, { organization: out(orgs.get(o.id)), understanding: r.understanding, rule: r.rule ?? null });
  }));

  // ---- approve: the click is the admin's (session + CSRF). A revision Claude wrote is a stored plan; the
  // worker's proposal is compiled now, one plan per section, each bound to its sha256.
  route('POST', new RegExp(`^/api/v1/organizations/${ID}/approve$`), wrap(async (req, res, m) => {
    mustApprove(req);
    const o = must(m[1]);
    const body = checkBody('organization_approve', await readBody(req));
    if (!['ready', 'stale'].includes(o.state)) throw new ApiError(409, `the organization is ${o.state.replace(/_/g, ' ')}; only a ready proposal can be approved`, { code: 'not_ready' });
    const rev = body.revision ? o.revisions.find((r) => r.n === body.revision) : o.revisions.at(-1);
    if (body.revision && !rev) throw new HttpError(404, `revision ${body.revision} not found`);
    const out_plans = [];
    let threadId = o.thread_id;
    if (rev?.plan_id) {
      let row;
      try {
        row = plans.approve(rev.plan_id, { via: 'ui' });
      } catch (e) {
        if (e instanceof PlanError) throw new HttpError(e.status, e.message);
        throw e;
      }
      const { thread } = postPlanMessage(row, { note: body.note ?? '', target: threadId && db.getThreadRow(threadId) ? threadId : null });
      threadId = thread.id;
      out_plans.push({ id: row.id, section: 'claude', state: 'approved', ops: row.ops });
    } else {
      // With both lenses one part may change nothing (every photo already in place): it is skipped, and the other
      // part is still approved; only when no part changes anything is the approval refused.
      const empty = [];
      const live = o.sections.filter((s) => s.pending || s.phase === 'ready');
      for (const s of live) {
        const src = s.source;
        // The organize workspace (wave 2) approves the proposal it shows: events, structure, duplicates (photo_org).
        const spec = src.kind === 'photos_job'
          ? { draftPath: `/jobs/${src.id}/plan`, draftBody: { proposal: true, commit: true }, organizer: 'photos', origin: 'organization' }
          : { draftPath: `/organize/runs/${src.id}/plan`, draftBody: { commit: true, proposal: true }, organizer: 'files', origin: 'organization' };
        let res;
        try {
          res = await approveWorkerDraft({ ...spec, body, threadId });
        } catch (e) {
          if (live.length > 1 && /nothing to (move|change|do|approve)|changes nothing|no changes/i.test(e.message ?? '')) {
            empty.push(`${s.lens}: ${e.message}`);
            continue;
          }
          throw e;
        }
        threadId = res.thread.id;
        out_plans.push({ id: res.row.id, section: s.lens, state: 'approved', ops: res.row.ops });
      }
      if (!out_plans.length && empty.length) throw new ApiError(409, `nothing to approve: ${empty.join('; ')}`, { code: 'empty' });
    }
    if (!out_plans.length) throw new ApiError(409, 'nothing to approve: the proposal changes nothing', { code: 'empty' });
    if (rev && !rev.plan_id) await snapshot(o, rev.n, true);
    let next = orgs.apply(o.id, 'approve', { plans: out_plans, set: { thread_id: threadId } }, 'admin');
    // A small plan can be applied before the organization holds it (the applier starts at the approval): catch up.
    next = catchUpPlans(next);
    await json(req, res, 200, { organization: out(next), plans: out_plans.map((p) => p.id), thread_id: threadId });
  }));

  /** Plans whose stored state moved on while the organization was not looking (applied or undone before it held them):
   * follow them now. Returns the organization as it is after. */
  function catchUpPlans(o) {
    for (const p of o.plans ?? []) {
      const row = db.getPlan(p.id);
      if (row && row.state !== p.state && ['applying', 'applied', 'partial', 'refused', 'undone', 'stopped'].includes(row.state)) orgs.onPlan(p.id, row.state, row.result?.counts ?? null);
    }
    return orgs.get(o.id);
  }

  // ---- Apply (WP-A1): each plan's progress from the applier's journal, the folders filling up (totals from the plan,
  // done from the journal), the latest changes, and every skipped item with its reason.
  const planTotals = new Map();   // plan id -> {kinds, folders} (a plan file never changes)
  const groupOf = (base, op) => {
    if (op.op === 'recycle') return '#recycle';
    const p = op.op === 'mkdir' ? op.path : op.dst.slice(0, op.dst.lastIndexOf('/'));
    if (p === base) return '';
    if (!p.startsWith(base + '/')) return p;
    return p.slice(base.length + 1).split('/').slice(0, 2).join('/');
  };
  function totalsOf(id) {
    if (planTotals.has(id)) return planTotals.get(id);
    let t = null;
    try {
      const p = readPlan(id);
      const base = (p.folder || '').replace(/\/+$/, '');
      const kinds = {};
      const folders = {};
      for (const op of p.ops || []) {
        kinds[op.op] = (kinds[op.op] ?? 0) + 1;
        if (op.op === 'mkdir') continue;   // counted under "Folders created"
        const g = groupOf(base, op);
        folders[g] = (folders[g] ?? 0) + 1;
      }
      t = { base, kinds, folders, total: (p.ops || []).length };
    } catch {
      t = null;
    }
    if (planTotals.size > 50) planTotals.delete(planTotals.keys().next().value);
    planTotals.set(id, t);
    return t;
  }
  route('GET', new RegExp(`^/api/v1/organizations/${ID}/apply$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    const out_ = [];
    for (const p of o.plans) {
      const row = db.getPlan(p.id);
      const t = totalsOf(p.id);
      const prog = db.getPlanProgress(p.id);
      const d = prog?.data ?? {};
      const done = {};
      for (const [dir, n] of Object.entries(d.folders ?? {})) {
        const g = dir === '#recycle' ? '#recycle' : groupOf(t?.base ?? '', { op: 'mkdir', path: dir });
        done[g] = (done[g] ?? 0) + n;
      }
      const result = row?.result ?? null;
      const folders = Object.entries(t?.folders ?? {}).map(([g, total]) => ({ name: g === '#recycle' ? 'Recycle Bin' : g || '(the folder itself)', key: g, total, done: Math.min(total, done[g] ?? (['applied', 'partial'].includes(row?.state) ? total : 0)) }))
        .sort((a, b) => (a.key === '#recycle') - (b.key === '#recycle') || b.total - a.total).slice(0, 14);
      out_.push({
        id: p.id, section: p.section, state: row?.state ?? p.state, total: t?.total ?? row?.ops ?? 0, done: d.done ?? (['applied', 'partial'].includes(row?.state) ? t?.total ?? 0 : 0),
        kinds: { mkdir: t?.kinds?.mkdir ?? 0, move: t?.kinds?.move ?? 0, rename: t?.kinds?.rename ?? 0, recycle: t?.kinds?.recycle ?? 0 },
        counts: result?.counts ?? d.counts ?? {}, live: d.counts ?? null, folders, recent: d.recent ?? [], skipped: d.skipped ?? [],
        problems: (result?.problems ?? []).slice(0, 20), started_at: d.started_at ?? null, rate: d.rate ?? null, eta_s: d.eta_s ?? null, at: d.at ?? null,
        stop_requested: !!prog?.stop, approved_at: row?.approved_at ?? null, applied_at: row?.applied_at ?? null,
      });
    }
    await json(req, res, 200, { organization: out(o), plans: out_, applier_online: applierOnline ? applierOnline() : null });
  }));

  // ---- Stop after this file (session + CSRF): the applier stops between two files; what is done stays and can be
  // undone. {resume: true} carries on from the journal.
  route('POST', new RegExp(`^/api/v1/organizations/${ID}/stop$`), wrap(async (req, res, m) => {
    mustApprove(req);
    const o = must(m[1]);
    const body = checkBody('organization_stop', await readBody(req));
    if (body.resume) {
      if (!(o.state === 'paused' && o.stage === 'apply')) throw new ApiError(409, `the organization is ${o.state.replace(/_/g, ' ')}; only a stopped apply resumes`, { code: 'not_stopped' });
      const todo = o.plans.filter((p) => db.getPlan(p.id)?.state === 'stopped');
      for (const p of todo) {
        db.setPlanStop(p.id, false);
        db.setPlanState(p.id, 'approved');
        notifyAppliers(p.id);
      }
      const plans_ = o.plans.map((p) => (todo.some((t) => t.id === p.id) ? { ...p, state: 'approved' } : p));
      const next = orgs.apply(o.id, 'resume', { set: { plans: plans_ } }, 'admin');
      return json(req, res, 200, { organization: out(next), resumed: todo.map((p) => p.id) });
    }
    if (!['approved', 'applying'].includes(o.state)) throw new ApiError(409, `the organization is ${o.state.replace(/_/g, ' ')}; nothing is being applied`, { code: 'not_applying' });
    const running = o.plans.filter((p) => ['approved', 'applying'].includes(db.getPlan(p.id)?.state));
    for (const p of running) {
      db.setPlanStop(p.id, true);
      notifyAppliers(p.id, 'plan.stop');
      // One that hasn't started yet stops before its first file: it is "stopped" now (nothing to undo in it).
      if (db.getPlan(p.id)?.state === 'approved') db.setPlanResult(p.id, 'stopped', { status: 'stopped', counts: {}, problems: [], via: 'service', at: Date.now(), moves: [] });
    }
    for (const p of running) if (db.getPlan(p.id)?.state === 'stopped') orgs.onPlan(p.id, 'stopped', {});
    events.publish('organization.stop_requested', { id: o.id, plans: running.map((p) => p.id) }, { subject: { kind: 'organization', id: o.id }, actor: { kind: 'user', id: 'admin' } });
    await json(req, res, 202, { organization: out(orgs.get(o.id)), stopping: running.map((p) => p.id) });
  }));

  // ---- undo every applied plan of the round (the applier service puts them back from its journal)
  route('POST', new RegExp(`^/api/v1/organizations/${ID}/undo$`), wrap(async (req, res, m) => {
    mustApprove(req);
    const o = must(m[1]);
    if (!['done', 'done_with_skips'].includes(o.state) && !(o.state === 'paused' && o.stage === 'apply'))
      throw new ApiError(409, `the organization is ${o.state.replace(/_/g, ' ')}; only a done organization can be undone`, { code: 'not_done' });
    const stateOf = (p) => db.getPlan(p.id)?.state ?? p.state;
    const did = (p) => (db.getPlan(p.id)?.result?.counts?.done ?? 1) > 0;
    // A plan stopped before its first change has nothing to put back: it is undone at once.
    const empty = o.plans.filter((p) => stateOf(p) === 'stopped' && !did(p));
    for (const p of empty) db.setPlanResult(p.id, 'undone', { status: 'undone', counts: {}, problems: [], via: 'service', at: Date.now(), moves: [], undo_moves: [] });
    const todo = o.plans.filter((p) => ['applied', 'partial', 'stopped'].includes(stateOf(p)) && did(p));
    if (!todo.length && !empty.length) throw new ApiError(409, 'no applied plan to undo', { code: 'nothing' });
    if (empty.length) orgs.patchQuiet(o.id, { plans: o.plans.map((p) => (empty.some((e) => e.id === p.id) ? { ...p, state: 'undone' } : p)) });
    const results = todo.map((p) => requestUndo(p.id));
    let next = orgs.get(o.id).state === 'undoing' ? orgs.get(o.id) : orgs.apply(o.id, 'undo', {}, 'admin');
    if (!todo.length) next = orgs.apply(o.id, 'undone', {}, 'admin');
    await json(req, res, 202, { organization: out(next), undo: results });
  }));

  // ---- look again: re-read what changed (the analyses are incremental); answers, edits and notes stay
  route('POST', new RegExp(`^/api/v1/organizations/${ID}/look-again$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    if (!['stale', 'ready', 'clarifying', 'failed', 'undone', 'done', 'done_with_skips', 'paused'].includes(o.state))
      throw new ApiError(409, `the organization is ${o.state.replace(/_/g, ' ')}`, { code: 'invalid_transition' });
    const sections = [];
    for (const s of o.sections) {
      if (s.lens === 'photos') {
        const r = await photos('POST', '/jobs', { folder: s.folder });
        sections.push({ ...s, source: { kind: 'photos_job', id: r.job.id }, phase: 'understanding', detail: 'Queued', heartbeat_at: Date.now() });
      } else {
        const r = await photos('POST', '/organize/analyze', { folder: s.folder });
        sections.push({ ...s, source: { kind: 'files_run', id: r.run.id }, phase: 'understanding', detail: 'Queued', plan: null, heartbeat_at: Date.now() });
      }
    }
    const next = orgs.apply(o.id, 'look_again', { set: { sections } }, 'admin');
    soon();
    await json(req, res, 200, { organization: out(next) });
  }));

  route('POST', new RegExp(`^/api/v1/organizations/${ID}/archive$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    await json(req, res, 200, { organization: out(orgs.apply(o.id, 'archive', {}, 'admin')) });
  }));
  route('POST', new RegExp(`^/api/v1/organizations/${ID}/(pause|resume)$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    const photosJobs = o.sections.filter((s) => s.source?.kind === 'photos_job');
    if (!photosJobs.length) throw new ApiError(409, 'reading files takes seconds to minutes and can’t pause; it stops by itself', { code: 'cannot_pause' });
    for (const s of photosJobs) await photos('POST', `/jobs/${s.source.id}/${m[2]}`, {});
    const next = orgs.apply(o.id, m[2], {}, 'admin');
    soon();
    await json(req, res, 200, { organization: out(next) });
  }));

  // ---- agents: read an organization; propose revision N+1 (validated like afs propose; approved only in the app)
  route('GET', /^\/api\/agent\/organizations$/, wrap(async (req, res) => {
    await json(req, res, 200, { organizations: orgs.list().map((o) => ({ id: o.id, title: o.title, state: o.state, stage: o.stage, status: statusLine(o).text,
      scope: o.scope, pending_notes: o.comments.filter((c) => c.state === 'sent').length, thread_id: o.thread_id ?? null })) });
  }));
  route('GET', new RegExp(`^/api/agent/organizations/${ID}$`), wrap(async (req, res, m, url) => {
    const o = must(m[1]);
    // The files proposal as the agent revises it: understanding, the changes by reason with their items and ops, the
    // totals. ?tree=1 adds the After tree. Names from the disk are data (the CLI fences them).
    const proposals = [];
    for (const s of o.sections.filter((x) => x.source)) {
      try {
        const p = await proposalOf(s);
        if (!p) continue;
        proposals.push(s.lens === 'files'
          ? { section: s.folder, lens: 'files', run: s.source.id, version: p.version, totals: p.totals, groups: p.groups, decisions: p.decisions,
            understanding: (p.understanding?.rows ?? []).map((r) => ({ path: r.path, name: r.name, kind: r.kind, treatment: r.treatment, why: r.why, files: r.files, bytes: r.bytes })),
            ...(url.searchParams.get('tree') === '1' ? { tree: p.tree } : {}) }
          : { section: s.folder, lens: 'photos', job: s.source.id, totals: p.totals, events: (p.events ?? []).slice(0, 200).map((e) => ({ id: e.id, name: e.name, count: e.count, start: e.start, end: e.end })),
            // ?tree=1: every folder of the proposal with its photos (ids, names, category, confidence, source)
            ...(url.searchParams.get('tree') === '1' ? { listing: await photos('GET', `/jobs/${s.source.id}/listing?${new URLSearchParams({ folder: url.searchParams.get('folder') ?? '', per: url.searchParams.get('per') ?? '' })}`, undefined, 120_000) } : {}) });
      } catch (e) {
        if (!/unreachable|409/.test(e.message)) console.error('organizations: agent proposal', o.id, e.message);
      }
    }
    await json(req, res, 200, {
      organization: {
        id: o.id, title: o.title, scope: o.scope, lenses: o.lenses, stage: o.stage, state: o.state, status: statusLine(o).text,
        revisions: o.revisions, comments: o.comments, answers: o.answers, assumptions: o.assumptions, plans: o.plans, thread_id: o.thread_id ?? null,
      },
      proposals,
    });
  }));
  // Numbered contact sheets of a photos proposal (afs org sheet): JPEGs from the worker's thumbnails and the n -> photo
  // map, so an agent can look at the photos before it revises. ?folder= (a folder of the proposal), ?per=, ?start=.
  const photosSection = (o, folder) => o.sections.find((s) => s.lens === 'photos' && s.source && (!folder || s.folder === folder)) ?? null;
  // Contact sheets are a Samples-level derivative (DECISIONS 1): they go to the agent's provider, whoever is looking (the
  // background agent or an interactive session). Below Samples they are refused, with where the owner turns them on;
  // sensitive photos are grey tiles, Local only ones are left out; every sheet and tile is written to the ledger.
  const SWITCH = 'What Claude may see: Samples';
  route('GET', new RegExp(`^/api/agent/organizations/${ID}/sheets$`), wrap(async (req, res, m, url) => {
    const o = must(m[1]);
    const s = photosSection(o, url.searchParams.get('section') || null);
    if (!s) throw new ApiError(409, 'this organization has no photos part (contact sheets are for photos)', { code: 'no_photos' });
    const c = content.effective(o);
    if (rank(c.level) < rank('samples')) {
      const where = `Organize → “${o.title}” → Claude’s card → choose “Samples”`;
      throw new ApiError(403, c.level === 'local_only'
        ? `this organization is Local only (${c.capped[0]?.why ?? 'a private place'}): an agent sees nothing of its photos, not even thumbnails`
        : `contact sheets send small thumbnails of the owner's photos to the agent, and this organization is at ${WHAT[c.level].title} (names only). Ask the owner to allow it: ${where}`,
      { code: 'consent_needed', level: c.level, needed: 'samples', where, switch: SWITCH });
    }
    const q = new URLSearchParams();
    for (const k of ['folder', 'per', 'start', 'cols', 'limit']) if (url.searchParams.get(k)) q.set(k, url.searchParams.get(k));
    if (c.local_only.length) q.set('local_only', JSON.stringify(c.local_only));
    const r = await photos('GET', `/jobs/${s.source.id}/sheets?${q}`, undefined, 180_000);
    // Name the files the CLI writes into data/agent-view/<org>/ and record what goes to the agent.
    const rows = [];
    (r.sheets ?? []).forEach((sh, i) => {
      sh.file = `sheet-${String(i + 1).padStart(2, '0')}.jpg`;
      rows.push({ derivative: 'sheet', file: sh.file, bytes: Math.floor((sh.jpeg?.length ?? 0) * 0.75), tokens: sh.w && sh.h ? Math.round((sh.w * sh.h) / 750) : 0 });
    });
    const fileOf = (n) => (r.sheets ?? []).find((sh) => n >= sh.first && n <= sh.last)?.file ?? null;
    for (const it of r.items ?? []) if (!it.sensitive) rows.push({ derivative: 'sheet_tile', sha1: it.sha1 ?? null, item: `#${it.id}`, file: fileOf(it.n) });
    const agent = roleOf(req) === 'runner' ? 'runner' : 'interactive';
    content.record(o.id, rows, { level: c.level, rev: c.rev, agent });
    await json(req, res, 200, { section: s.folder, job: s.source.id, ...r, consent: { level: c.level, rev: c.rev }, ledger: content.ledgerSummary(o.id).line });
  }));

  // Claude's revision N+1 (WP-R1). Two forms: a plan draft (any lens; validated like afs propose; approving that
  // revision approves this stored plan), or edits of the proposal, which the worker checks against what it read and
  // with the shared validator (refused: nothing is kept, 400 with every reason). Files edits (files_edit: move, leave,
  // recycle, rename, change, caches, keep_version) become the folder's decisions; photos edits (photos_edit: move,
  // category, new_folder, rename, merge, split, leave, recycle) become labels (source claude) and destinations for the
  // library. Either way approving the revision compiles the proposal then. Approved only in the app.
  route('POST', new RegExp(`^/api/agent/organizations/${ID}/revisions$`), wrap(async (req, res, m) => {
    const o = must(m[1]);
    const body = checkBody('organization_revision', await readBody(req, 32 * 1024 * 1024));
    if (o.state !== 'refining') throw new ApiError(409, `the organization is ${o.state.replace(/_/g, ' ')}; revisions answer notes sent with Revise`, { code: 'not_refining' });
    const { plan: draft, note } = body;
    const resolutions = body.resolutions ?? null;
    // A note with a resolution line is resolved by it too.
    const resolves = [...new Set([...(body.resolves ?? []), ...Object.keys(resolutions ?? {})])];
    const photoEdit = (e) => ['category', 'new_folder', 'merge', 'split'].includes(e.op) || e.photos !== undefined || e.folders !== undefined || e.category !== undefined;
    const lens = body.edits ? (body.lens ?? (body.edits.some(photoEdit) || !filesSection(o, body.section) ? 'photos' : 'files')) : null;
    if (body.edits && lens === 'photos') {
      const s = photosSection(o, body.section);
      if (!s) throw new ApiError(409, 'these edits revise a photos proposal; this organization has none', { code: 'no_photos' });
      let r;
      try {
        r = await photos('POST', `/jobs/${s.source.id}/revise`, { edits: body.edits, by: 'claude' }, 300_000);
      } catch (e) {
        throw new ApiError(400, `the revision was refused: ${e.message.replace(/^[A-Z]+ \S+: \d+ /, '')}`, { code: 'refused' });
      }
      const t = r.totals ?? {};
      let next = orgs.apply(o.id, 'proposed', { revision: { by: 'claude', plan_id: null, counts: { changes: t.photos_moving ?? null, moves: t.moves ?? null, recycle: t.recycle ?? null }, summary: note ?? (r.changes ?? []).join('; ').slice(0, 300) ?? null, resolves, resolutions } }, 'claude');
      next = orgs.patch(o.id, { edits: [...(next.edits ?? []).slice(-199), { at: Date.now(), by: 'claude', revision: next.revisions.at(-1).n, lens: 'photos', edits: body.edits.slice(0, 50) }] });
      await snapshot(next, next.revisions.at(-1).n);
      return json(req, res, 201, { organization: out(orgs.get(o.id)), proposal: { totals: t, changes: r.changes ?? [], applied: r.applied ?? 0 } });
    }
    if (body.edits) {
      const s = filesSection(o, body.section);
      if (!s) throw new ApiError(409, 'edits revise a files proposal; this organization has none (send a plan)', { code: 'no_files' });
      let r;
      try {
        r = await photos('POST', `/organize/runs/${s.source.id}/revise`, { edits: body.edits, by: 'claude' });
      } catch (e) {
        throw new ApiError(400, `the revision was refused: ${e.message.replace(/^[A-Z]+ \S+: \d+ /, '')}`, { code: 'refused' });
      }
      const t = r.proposal?.totals ?? {};
      let next = orgs.apply(o.id, 'proposed', { revision: { by: 'claude', plan_id: null, counts: { changes: t.changes ?? null, moves: t.moves ?? null, recycle: t.recycle ?? null }, summary: note ?? null, resolves, resolutions } }, 'claude');
      next = orgs.patch(o.id, { edits: [...(next.edits ?? []).slice(-199), { at: Date.now(), by: 'claude', revision: next.revisions.at(-1).n, edits: body.edits.slice(0, 50) }] });
      await snapshot(next, next.revisions.at(-1).n);
      return json(req, res, 201, { organization: out(orgs.get(o.id)), proposal: { version: r.proposal?.version, totals: t, groups: (r.proposal?.groups ?? []).map((g) => ({ key: g.key, title: g.title, summary: g.summary, ops: g.ops })) } });
    }
    const row = await proposeDraft(req, draft, o.thread_id && db.getThreadRow(o.thread_id) ? o.thread_id : null, `organization:${o.id}`);
    const next = orgs.apply(o.id, 'proposed', { revision: { by: 'claude', plan_id: row.id, counts: plans.summary(row, true).counts ?? null, summary: note ?? draft.title ?? null, resolves, resolutions } }, 'claude');
    await json(req, res, 201, { organization: out(next), plan: plans.summary(row) });
  }));

  // ------------------------------------------------------------------ keeping in line with the worker

  let timer = null;
  let running = false;
  let lastStale = 0;
  const planState = (id) => {
    const r = db.getPlan(id);
    return r ? { state: r.state, created_at: r.created_at, counts: r.result?.counts ?? null } : null;
  };
  async function sync() {
    if (running) return;
    running = true;
    let busy = false;
    try {
      const r = await photos('GET', '/organizers?all=1', undefined, 15_000);
      const items = r.organizers || [];
      orgs.reconcile(items, planState);
      for (const o of orgs.list()) if (['approved', 'applying', 'undoing'].includes(o.state)) catchUpPlans(o);
      // A new revision (the worker's proposal is ready): keep its tree next to revisions[n].
      for (const o of orgs.list()) {
        const n = o.revisions.at(-1)?.n;
        if (n && ['ready', 'stale'].includes(o.state) && !tq.has.get(o.id, n)) await snapshot(o, n);
      }
      busy = items.some((i) => i.state === 'running');
      // Stale: files in scope changed after the proposal (index mtimes), checked once a minute.
      if (Date.now() - lastStale > 60_000) {
        lastStale = Date.now();
        for (const o of orgs.list()) {
          if (!['clarifying', 'ready'].includes(o.state) || !o.proposed_at && !o.understood_at) continue;
          const n = changedSince(o.scope.folders, o.proposed_at ?? o.understood_at);
          if (n > 0) orgs.apply(o.id, 'stale', { changed: n });
        }
      }
    } catch (e) {
      if (!/unreachable/.test(e.message)) console.error('organizations: sync', e.message);
    } finally {
      running = false;
      busy = busy || orgs.list().some((o) => RUNNING.includes(o.state));
      schedule(busy ? 3000 : 20_000);
    }
  }
  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(() => void sync(), ms);
    timer.unref?.();
  }
  /** Something changed (an answer, a new run, a photos event): look sooner. */
  function soon() {
    schedule(400);
  }
  return { sync, soon, start: () => schedule(1500) };
}
