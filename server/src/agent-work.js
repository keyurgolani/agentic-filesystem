// The agent work queue, routing by difficulty, and spend (Claude-first wave 2, WP-C12a; CLAUDE-ENGINE.md §5, §8;
// DECISIONS 4, 5). Agent-neutral: the background agent may be Claude Code (the default) or another provider; the owner's
// interactive session takes the same tasks.
//
//   queue      agent_queue: one row per organization the owner started the agent's work on (how thorough, the consent
//              they confirmed on the card, an optional money limit; none by default)
//   tasks      agent_tasks: agent-task.v1 rows, in order (profile → structure → label → review → audit → narrative);
//              only the kinds whose output this server accepts are queued (wave 2: the profile)
//   offer      a task is offered as a message in the organization's conversation (action agent_task), so it goes the way
//              every request goes: the thread's lease holder, an interactive session first, the background agent after
//              the grace period. Its lease is the thread's lease.
//   gates      Local only (the agent is not used), the owner's limits (per organization, per day), the chosen agent's
//              capability flags (no images: a task that needs sheets waits). Refusals, timeouts and limits leave a task
//              pending with what it waits for; three failed attempts make it failed (Retry puts it back).
//   routing    manifests/model-routing.json (schemas/model-routing.v1.json): a tier per kind, moved up by measured
//              difficulty; the easy tier only once it passed the labelled-image gate. A tier is the chosen tool's model.
//   spend      agent_spend: one row per run (thread, organization, task, day); spend.v1 for each scope. The estimate is
//              always shown; a limit only when the owner sets one (null by default).
//
// Nothing here sends anything to an agent: it decides what is offered and records what was spent.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LEVELS, rank, WHAT } from './content.js';
import { window as nightWindow } from './night.js';

const DEPTHS = ['quick', 'thorough', 'deep'];
const TIERS = ['easy', 'normal', 'hard'];
const up = (t) => TIERS[Math.min(TIERS.length - 1, TIERS.indexOf(t) + 1)];

/** The task kinds (agent-task.v1 kind). `available`: this server accepts their output now; the rest come later. */
export const KINDS = {
  profile: { output: 'profile.v1', title: 'Build the library profile', needs: 'samples', available: true, skill: 'afs-understand-library',
    steps: ['afs org frame <org>', 'afs org map <org>', 'afs sample <org> --purpose profile', 'afs org sheet <org> --batch <b> (Samples)', 'afs read #<id> --org <org> (Samples)', "afs org profile <org> --set '<profile.v1 JSON>'"] },
  structure: { output: 'recipe.v1', title: 'Design the structure and two alternatives', needs: 'names', available: true, skill: 'afs-design-structure',
    steps: ['afs org profile <org>', 'afs org propose-structure <org>', "afs org propose-structure <org> --from '<recipe.v1 JSON>' (compile, read the tree and warnings; 2-4 times)",
      "afs org propose-structure <org> --set '{\"recipe\": …, \"alternatives\": […]}'"] },
  label: { output: 'labels.v1', title: 'Label a training sample', needs: 'samples', available: true, skill: 'afs-label-and-review',
    steps: ['afs sample <org> --purpose label', 'afs org sheet <org> --batch <b> (Samples)', 'afs read <b>#<n> --org <org> (documents)', "afs org label <org> --batch <b> --from '<labels.v1 JSON>'"] },
  review: { output: 'verdicts.v1', title: 'Review the hard items', needs: 'samples', available: true, skill: 'afs-label-and-review',
    steps: ['afs org review <org>', 'afs org sheet <org> --batch <b> (Samples)', "afs org verdict <org> --batch <b> --from '<verdicts.v1 JSON>'", '(again until afs org review says nothing is left)'] },
  audit: { output: 'verdicts.v1', title: 'Audit a random share of the placements', needs: 'samples', available: true, skill: 'afs-label-and-review',
    steps: ['afs org audit <org>', 'afs org sheet <org> --batch <b> (Samples; no label is shown: say what you see)', "afs org verdict <org> --batch <b> --from '<verdicts.v1 JSON with \"blind\": true>'"] },
  narrative: { output: 'narrative.v1', title: 'Explain the proposal', needs: 'names', available: true, skill: 'afs-explain',
    steps: ['afs org show <org> --json', 'afs org map <org>', 'afs org review <org> --results', "afs org narrative <org> --set '<narrative.v1 JSON>'"] },
  revise: { output: 'revision', title: 'Revise after your notes', needs: 'names', available: false, note: 'the Revise button sends its own message' },
};
const PLAN = {
  quick: ['profile', 'structure', 'narrative'],
  thorough: ['profile', 'structure', 'label', 'review', 'audit', 'narrative'],
  deep: ['profile', 'structure', 'label', 'review', 'audit', 'narrative'],
};

// ------------------------------------------------------------------ the cost model (CLAUDE-ENGINE.md §5.1, _analysis/cost.py)

const SHEET_TOK = 2000; // one 1536x1024 sheet of 48 thumbnails
const PER_SHEET = 48;
const SNIPPET_TOK = 450; // one redacted snippet card
const OCR_TOK = 150;
const BASE_TOK = 25000; // the cached prefix of every run (skills, vocabulary, profile)
const RUN_NEW_MAX = 80000;
const TURNS_PER_RUN = 12;
const OUT_RATIO = 0.2;
const UNSURE = { image: 0.12, doc: 0.2 };
const IMPACT = 0.03;
const SCREENISH = 0.3;
const DEPTH_SIZES = {
  quick: { sheets: 8, docs: 40, label_img: 0, label_doc: 0, rev_img: 100, rev_doc: 30, audit: 0, audit_min: 0, audit_max: 0 },
  thorough: { sheets: 20, docs: 120, label_img: 600, label_doc: 200, rev_img: 3000, rev_doc: 600, audit: 0.01, audit_min: 100, audit_max: 500 },
  deep: { sheets: 40, docs: 300, label_img: 1500, label_doc: 600, rev_img: 1e9, rev_doc: 1e9, audit: 0.02, audit_min: 200, audit_max: 2000 },
};
const imgTok = (n, ocr = SCREENISH) => (n / PER_SHEET) * SHEET_TOK + n * ocr * OCR_TOK;

/** New input tokens and images per task kind for an organization of these counts, at a depth and a consent level. */
export function kindTokens(counts, depth, level = 'samples') {
  const t = DEPTH_SIZES[depth] ?? DEPTH_SIZES.thorough;
  const imgs = counts.images ?? 0;
  const docs = counts.documents ?? 0;
  const n = imgs + docs + (counts.other ?? 0);
  const content = rank(level) >= rank('samples');
  const sheets = content ? Math.min(t.sheets, Math.ceil(imgs / PER_SHEET)) : 0;
  const pdocs = content ? Math.min(docs, t.docs) : 0;
  const rImg = Math.min(imgs * (UNSURE.image + IMPACT), t.rev_img);
  const rDoc = Math.min(docs * (UNSURE.doc + IMPACT), t.rev_doc);
  const a = t.audit ? Math.min(Math.max(n * t.audit, t.audit_min), t.audit_max, n) : 0;
  const out = {
    profile: { tokens: sheets * SHEET_TOK + pdocs * SNIPPET_TOK + 15000, images: sheets * PER_SHEET, snippets: pdocs },
    structure: { tokens: 3 * 6000, images: 0, snippets: 0 },
    label: { tokens: content ? imgTok(Math.min(imgs, t.label_img), 0.2) + Math.min(docs, t.label_doc) * SNIPPET_TOK : 0, images: content ? Math.min(imgs, t.label_img) : 0, snippets: content ? Math.min(docs, t.label_doc) : 0 },
    review: { tokens: content ? imgTok(rImg) + rDoc * SNIPPET_TOK : 0, images: content ? Math.round(rImg) : 0, snippets: content ? Math.round(rDoc) : 0 },
    audit: { tokens: content ? imgTok(a * 0.78) + a * 0.22 * SNIPPET_TOK : 0, images: content ? Math.round(a * 0.78) : 0, snippets: content ? Math.round(a * 0.22) : 0 },
    narrative: { tokens: 10000, images: 0, snippets: 0 },
    revise: { tokens: 20000, images: 0, snippets: 0 },
  };
  return out;
}

/** API-equivalent USD for new tokens on one price row ({in, out, cache_read, cache_write} per million), and the runs. */
function costOf(newTokens, price) {
  const runs = Math.max(1, Math.ceil(newTokens / RUN_NEW_MAX));
  const perRun = newTokens / runs;
  const reads = runs * TURNS_PER_RUN * (BASE_TOK + perRun / 2);
  const writes = newTokens + runs * BASE_TOK;
  const out = newTokens * OUT_RATIO + runs * 3000;
  if (!price) return { usd: null, runs, tokens_out: Math.round(out), cache_read: Math.round(reads) };
  const cw = price.cache_write ?? price.in * 1.25;
  const cr = price.cache_read ?? price.in * 0.1;
  return { usd: (reads * cr + writes * cw + out * price.out) / 1e6, runs, tokens_out: Math.round(out), cache_read: Math.round(reads) };
}
const amount = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null && !(typeof v === 'number' && !Number.isFinite(v))));
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);

// ------------------------------------------------------------------ the module

export function createAgentWork(conn, deps) {
  const { orgs, content, settings, db, leases, backends, events, broadcast, deliverToAgents, pushThread, pushPending, titleFrom, counts: countsOf, repoDir, now = () => Date.now(), log = console, worker = null } = deps;
  const q = {
    queue: conn.prepare('SELECT * FROM agent_queue WHERE org = ?'),
    queues: conn.prepare("SELECT * FROM agent_queue WHERE state IN ('running', 'paused')"),
    putQueue: conn.prepare(`INSERT INTO agent_queue (org, depth, state, limit_usd, consent_level, consent_rev, by, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(org) DO UPDATE SET depth = excluded.depth, state = excluded.state, limit_usd = excluded.limit_usd, consent_level = excluded.consent_level,
        consent_rev = excluded.consent_rev, by = excluded.by, started_at = excluded.started_at, updated_at = excluded.updated_at`),
    queueState: conn.prepare('UPDATE agent_queue SET state = ?, updated_at = ? WHERE org = ?'),
    queueLimit: conn.prepare('UPDATE agent_queue SET limit_usd = ?, updated_at = ? WHERE org = ?'),
    tasks: conn.prepare("SELECT data FROM agent_tasks WHERE org = ? ORDER BY created_at, json_extract(data, '$.position'), id"),
    task: conn.prepare('SELECT data FROM agent_tasks WHERE id = ?'),
    insTask: conn.prepare('INSERT INTO agent_tasks (id, org, kind, state, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    updTask: conn.prepare('UPDATE agent_tasks SET state = ?, data = ?, updated_at = ? WHERE id = ?'),
    retryGet: conn.prepare('SELECT at FROM agent_task_retry WHERE id = ?'),
    retrySet: conn.prepare('INSERT INTO agent_task_retry (id, at) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET at = excluded.at'),
    retryDel: conn.prepare('DELETE FROM agent_task_retry WHERE id = ?'),
    spendIns: conn.prepare(`INSERT INTO agent_spend (at, day, thread, org, task, run, provider, model, tier, usd, usd_reported, tokens_in, tokens_out, cache_read, images, turns, billing)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    spendSum: (col) => conn.prepare(`SELECT count(*) AS runs, sum(coalesce(usd, 0)) AS usd, sum(usd_reported) AS reported, sum(tokens_in) AS tokens_in, sum(tokens_out) AS tokens_out,
      sum(cache_read) AS cache_read, sum(images) AS images, max(at) AS last, group_concat(DISTINCT billing) AS billing FROM agent_spend WHERE ${col} = ?`),
    spendTier: (col) => conn.prepare(`SELECT tier, count(*) AS runs, sum(coalesce(usd, 0)) AS usd, sum(tokens_in) AS tokens_in, sum(tokens_out) AS tokens_out FROM agent_spend WHERE ${col} = ? GROUP BY tier`),
  };
  const sums = { thread: q.spendSum('thread'), organization: q.spendSum('org'), task: q.spendSum('task'), day: q.spendSum('day'), run: q.spendSum('run') };
  const tiersBy = { thread: q.spendTier('thread'), organization: q.spendTier('org'), task: q.spendTier('task'), day: q.spendTier('day'), run: q.spendTier('run') };

  // ---- routing (manifests/model-routing.json; the easy gate's state can be recorded in app.db meta routing:easy_gate)
  function loadRouting() {
    for (const d of [process.env.AFS_MANIFESTS_DIR, repoDir && path.join(repoDir, 'manifests'), new URL('../manifests', import.meta.url).pathname, new URL('../../manifests', import.meta.url).pathname].filter(Boolean)) {
      try {
        return JSON.parse(fs.readFileSync(path.join(d, 'model-routing.json'), 'utf8')).routing;
      } catch {}
    }
    return { kinds: { profile: 'normal' }, escalate: {}, easy_gate: { passed: null, fallback: 'normal' } };
  }
  const ROUTING = loadRouting();
  function easyGate() {
    let rec = null;
    try {
      rec = JSON.parse(db.getMeta('routing:easy_gate') || 'null');
    } catch {}
    return { ...(ROUTING.easy_gate || {}), ...(rec && typeof rec === 'object' ? { passed: rec.passed ?? null, at: rec.at ?? null, report: rec.report ?? null } : {}) };
  }
  const chosen = () => backends.chosenSummary();
  /** The tier and model for a task kind at its measured difficulty, on the chosen agent tool, and why. */
  function route(kind, difficulty = {}, provider = null) {
    const p = provider ?? chosen();
    const e = ROUTING.escalate || {};
    let tier = ROUTING.kinds?.[kind] || 'normal';
    const why = [`${kind} starts at ${tier}`];
    const d = difficulty || {};
    if (d.agreement != null && e.agreement_below != null && d.agreement < e.agreement_below) (tier = up(tier)), why.push(`sources agree on only ${Math.round(d.agreement * 100)} %`);
    if (d.margin != null && e.margin_below != null && d.margin < e.margin_below) (tier = up(tier)), why.push('the local models are not sure');
    if (d.impact != null && e.impact_over != null && d.impact > e.impact_over) (tier = up(tier)), why.push('high impact');
    if (d.sensitive_borderline && e.sensitive_borderline) (tier = e.sensitive_borderline), why.push('a sensitive borderline case');
    if (d.disagreement && e.disagreement) (tier = e.disagreement), why.push('the checks disagree');
    if (kind === 'structure' && e.structure_items_over != null && (d.items ?? 0) > e.structure_items_over) (tier = 'hard'), why.push(`a big library (${d.items.toLocaleString('en-US')} items)`);
    // A re-check of the easy tier's disagreements is the normal tier's (Haiku-first, WP-C12b).
    if (d.recheck && tier === 'easy') (tier = 'normal'), why.push('a re-check of the easy tier\'s disagreements');
    const gate = easyGate();
    if (tier === 'easy' && gate.passed !== true) {
      tier = gate.fallback || 'normal';
      why.push('the easy tier is off until it passes the labelled-image test as well as the normal tier');
    }
    const tiers = p.tiers || {};
    return { provider: p.backend, model: String(tiers[tier] || 'default').slice(0, 120), tier, why };
  }
  /** Price rows per tier for the chosen tool (manifests/agents.json prices); null where the tool reports tokens only. */
  const prices = () => backends.pricesFor(chosen().backend);

  // ---- tasks
  const read = (r) => (r ? JSON.parse(r.data) : null);
  const tasksOf = (org) => q.tasks.all(org).map(read);
  const getTask = (id) => read(q.task.get(id));
  function saveTask(t) {
    t.updated_at = now();
    q.updTask.run(t.state, JSON.stringify(t), t.updated_at, t.id);
    broadcast('organizations', { id: t.org, task: t.id, task_state: t.state });
    return t;
  }
  const newId = () => 't' + crypto.randomBytes(6).toString('hex');
  const queueOf = (org) => q.queue.get(org) ?? null;

  async function countsFor(o) {
    try {
      return (await countsOf(o)) ?? { images: 0, documents: 0, other: 0 };
    } catch {
      return { images: 0, documents: 0, other: 0 };
    }
  }
  /** spend.v1 amounts for each depth (and the whole design's steps), at the organization's current level. */
  async function estimates(o, level) {
    const c = await countsFor(o);
    const pr = prices();
    const r = route('profile');
    const out = {};
    for (const depth of DEPTHS) {
      const kt = kindTokens(c, depth, level);
      const now$ = { tokens: 0, images: 0, usd: 0, runs: 0, out: 0 };
      const all = { tokens: 0, images: 0, usd: 0, runs: 0, out: 0 };
      let unknown = false;
      for (const k of PLAN[depth]) {
        const tr = route(k, { items: c.images + c.documents + c.other });
        const cost = costOf(kt[k].tokens, pr?.[tr.tier] ?? null);
        if (cost.usd == null) unknown = true;
        for (const acc of KINDS[k].available ? [now$, all] : [all]) {
          acc.tokens += kt[k].tokens;
          acc.images += kt[k].images;
          acc.usd += cost.usd ?? 0;
          acc.runs += cost.runs;
          acc.out += cost.tokens_out;
        }
      }
      const fmt = (a) => amount({ usd: unknown ? null : r2(a.usd), low: unknown ? null : r2(a.usd / 2), high: unknown ? null : r2(a.usd * 2), tokens_in: Math.round(a.tokens), tokens_out: Math.round(a.out), images: a.images, runs: a.runs });
      out[depth] = { now: fmt(now$), all: fmt(all), kinds: PLAN[depth].filter((k) => KINDS[k].available) };
    }
    return { counts: c, by_depth: out, provider: r.provider, priced: !!pr, api_equivalent: true };
  }

  function limits(org) {
    const qu = queueOf(org);
    return {
      organization: qu?.limit_usd ?? settings.get('agent.runner.max_usd_org') ?? null,
      day: settings.get('agent.runner.max_usd_day') ?? null,
      run: settings.get('agent.runner.max_usd_run') ?? null,
    };
  }
  const today = (t = now()) => {
    const d = new Date(t);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  /** What blocks a task now (in plain words), or null. */
  function gate(t, o) {
    const qu = queueOf(o.id);
    if (!qu || qu.state === 'cancelled') return 'not started';
    if (qu.state === 'paused') return 'paused by you';
    const c = content.effective(o);
    if (c.level === 'local_only') return `Local only: the agent sees nothing of ${o.title}`;
    const lim = limits(o.id);
    const spentOrg = sums.organization.get(o.id)?.usd ?? 0;
    if (lim.organization != null && spentOrg >= lim.organization) return `this organization's limit ($${lim.organization}) is spent`;
    const spentDay = sums.day.get(today())?.usd ?? 0;
    if (lim.day != null && spentDay >= lim.day) return `today's limit ($${lim.day}) is spent; it goes on after midnight`;
    const cap = chosen().capabilities || {};
    if (t.kind === 'profile' && rank(c.level) >= rank('samples') && o.lenses.includes('photos') && cap.vision === false)
      return `${chosen().backend_title} can't look at images: pick an agent that can in Settings -> Assistant`;
    // A task that looks at items (labels, reviews, audits) needs Samples: at Names it waits, and the next one goes ahead.
    if (KINDS[t.kind]?.needs === 'samples' && t.kind !== 'profile' && rank(c.level) < rank('samples'))
      return { skip: true, why: `needs Samples: the owner allows thumbnails and snippets on the Claude card (now ${WHAT[c.level].title})` };
    if (['label', 'review', 'audit'].includes(t.kind) && ['label', 'review', 'audit'].includes(t.kind) && cap.vision === false && o.lenses.includes('photos'))
      return { skip: true, why: `${chosen().backend_title} can't look at images: pick an agent that can in Settings -> Assistant` };
    const retry = q.retryGet.get(t.id)?.at;
    if (retry && retry > now()) return `trying again at ${new Date(retry).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
    // Deep work runs at night (WP-C12b), outside the host's busy windows (the nightly update, the index crawl).
    if (queueOf(o.id)?.depth === 'deep') {
      const w = night();
      if (!w.open) return w.why;
    }
    return null;
  }
  /** The night window now (settings agent.night.*, the crawl at index.schedule). */
  function night() {
    const g = (k, d) => {
      try {
        return settings.get(k) ?? d;
      } catch {
        return d;
      }
    };
    return nightWindow(now(), { start: g('agent.night.start', '22:00'), end: g('agent.night.end', '07:00'), avoid: g('agent.night.avoid', '01:45-02:45'), crawlTime: g('index.schedule', '03:30') });
  }
  /** Background runs at a time: the setting, or the night's (two) while a Deep queue has work and the night is open. */
  function concurrency() {
    let c = 1;
    try {
      c = Number(settings.get('agent.runner.concurrency')) || 1;
    } catch {}
    const deep = q.queues.all().some((r) => r.depth === 'deep' && r.state === 'running');
    if (deep && night().open) {
      let n = 2;
      try {
        n = Number(settings.get('agent.night.concurrency')) || 2;
      } catch {}
      c = Math.max(c, n);
    }
    return Math.min(4, c);
  }

  /** The organization's conversation (made if it has none), the offering message, and the offer to the agents. */
  function offer(t, o) {
    const c = content.effective(o);
    const k = KINDS[t.kind];
    t.consent = { level: c.level, rev: c.rev };
    t.route = (({ provider, model, tier }) => ({ provider, model, tier }))(route(t.kind, t.difficulty));
    t.tier = t.route.tier;
    const text = `Agent task for “${o.title}”: ${k.title.toLowerCase()} (${t.depth}; the agent may see ${WHAT[c.level].title.toLowerCase()}). Read it with afs task show ${t.id}`;
    const msg = { role: 'user', text, selection: [...o.scope.folders], action: { type: 'agent_task', task: t.id, organization: o.id, kind: t.kind, level: c.level } };
    let thread;
    let message;
    if (o.thread_id && db.getThreadRow(o.thread_id)) {
      message = db.addMessage(o.thread_id, msg);
      db.setStatus(o.thread_id, 'queued');
      thread = db.getSummary(o.thread_id);
    } else {
      ({ thread, message } = db.createThread({ ...msg, title: titleFrom(`Organize ${o.title}`) }));
      orgs.patchQuiet(o.id, { thread_id: thread.id });
    }
    t.thread = thread.id;
    t.message = message.id;
    t.state = 'offered';
    t.waiting = null;
    saveTask(t);
    pushThread(thread.id);
    broadcast('message', { thread_id: thread.id, message });
    deliverToAgents([message]);
    pushPending();
    events.publish('agent.task.offered', { task: t.id, org: o.id, kind: t.kind, tier: t.tier }, { subject: { kind: 'organization', id: o.id }, actor: { kind: 'system', id: 'queue' } });
  }

  const OFFER_IDLE_MS = 15 * 60_000; // an offer nobody claimed (no lease) for this long is offered again
  const MAX_ATTEMPTS = 3;
  /** Look at one organization's queue: settle what ended, offer the next task when nothing is in flight. */
  function pump(orgId) {
    const o = orgs.get(orgId);
    const qu = queueOf(orgId);
    if (!o || !qu || qu.state === 'cancelled' || qu.state === 'done') return;
    const list = tasksOf(orgId);
    for (const t of list.filter((x) => x.state === 'offered' || x.state === 'claimed')) {
      const l = t.thread ? leases.holder(t.thread) : null;
      if (t.state === 'claimed' && (!l || (t.lease?.token != null && l.token !== t.lease.token))) settle(t, false, 'the agent ended without posting its result');
      else if (t.state === 'offered' && !l && now() - t.updated_at > OFFER_IDLE_MS) settle(t, false, 'nobody picked it up', { noAttempt: true });
    }
    const fresh = tasksOf(orgId);
    const flying = fresh.filter((x) => x.state === 'offered' || x.state === 'claimed');
    // One task at a time; at night a Deep queue runs its look-at-items tasks two at a time (they don't depend on each other).
    const BULK = ['label', 'review', 'audit'];
    const roomy = qu.depth === 'deep' && flying.length && flying.every((x) => BULK.includes(x.kind)) && flying.length < concurrency() && night().open;
    if (flying.length && !roomy) return;
    const open = fresh.filter((x) => (x.state === 'pending' || x.state === 'paused') && (!roomy || BULK.includes(x.kind)));
    if (!open.length) {
      if (fresh.length && fresh.every((x) => ['done', 'cancelled', 'failed'].includes(x.state)) && qu.state === 'running') q.queueState.run('done', now(), orgId);
      return;
    }
    for (const next of open) {
      const g = gate(next, o);
      const why = g && typeof g === 'object' ? g.why : g;
      if (why) {
        const st = /limit|paused/.test(why) ? 'paused' : 'pending';
        if (next.waiting !== why || next.state !== st) {
          next.waiting = why;
          next.state = st;
          saveTask(next);
        }
        if (g && typeof g === 'object' && g.skip) continue;   // this one waits; the next may go ahead
        return;
      }
      if (next.state === 'paused') next.state = 'pending';
      q.retryDel.run(next.id);
      offer(next, o);
      return;
    }
  }
  function pumpAll() {
    for (const r of q.queues.all()) {
      try {
        pump(r.org);
      } catch (e) {
        log.error('agent queue:', r.org, e.message);
      }
    }
  }
  const timer = setInterval(pumpAll, 20_000);
  timer.unref?.();

  /** An attempt ended without its result: back to the queue (with a pause before the next offer), or failed. */
  function settle(t, ok, reason, { noAttempt = false } = {}) {
    if (t.state === 'done' || t.state === 'cancelled') return t;
    if (ok) return t;
    if (!noAttempt && (t.attempts ?? 0) >= MAX_ATTEMPTS) {
      t.state = 'failed';
      t.waiting = null;
      t.reason = String(reason || 'it did not finish').slice(0, 300);
    } else {
      t.state = 'pending';
      t.reason = String(reason || '').slice(0, 300) || null;
      q.retrySet.run(t.id, now() + 60_000 * Math.max(1, t.attempts ?? 1));
      t.waiting = 'trying again in a minute or two';
    }
    t.lease = null;
    saveTask(t);
    return t;
  }

  // ---- the owner's side
  async function start(o, { depth, limit_usd, by = 'admin' }) {
    if (!DEPTHS.includes(depth)) throw Object.assign(new Error('depth is quick, thorough or deep'), { status: 400 });
    const c = content.effective(o);
    if (c.level === 'local_only') throw Object.assign(new Error(`${o.title} is Local only: the agent is not used here`), { status: 409, code: 'local_only' });
    const t0 = now();
    // No limit given: the organization keeps the one it has (none by default).
    const limit = limit_usd === undefined ? queueOf(o.id)?.limit_usd ?? null : limit_usd;
    q.putQueue.run(o.id, depth, 'running', limit, c.level, c.rev, by, t0, t0);
    // A new start replaces what had not run yet; finished tasks stay (their results are kept).
    for (const t of tasksOf(o.id)) if (['pending', 'paused', 'failed'].includes(t.state)) (t.state = 'cancelled'), (t.waiting = 'replaced by a new start'), saveTask(t);
    const done = new Set(tasksOf(o.id).filter((t) => t.state === 'done' && t.depth === depth).map((t) => t.kind));
    const inFlight = new Set(tasksOf(o.id).filter((t) => ['offered', 'claimed'].includes(t.state)).map((t) => t.kind));
    const cn = await countsFor(o);
    const est = (await estimates(o, c.level)).by_depth[depth];
    const kt = kindTokens(cn, depth, c.level);
    const pr = prices();
    let pos = tasksOf(o.id).length;
    // Measured difficulty (agreement between the image reading and the text's vote, the local models' margin) for the
    // tasks that look at items: from the worker's readings of the organization's review band.
    let measured = {};
    if (worker && PLAN[depth].some((k) => ['label', 'review', 'audit'].includes(k))) {
      try {
        measured = (await worker('POST', '/agent/difficulty', { org: o.id, folders: o.scope.folders, local_only: c.local_only ?? [] }, 120_000)) ?? {};
      } catch {
        measured = {};
      }
    }
    for (const kind of PLAN[depth].filter((k) => KINDS[k].available && !done.has(k) && !inFlight.has(k))) {
      const difficulty = { items: cn.images + cn.documents + cn.other, ...(['label', 'review'].includes(kind) ? amount({ agreement: measured.agreement, margin: measured.margin }) : {}) };
      const r = route(kind, difficulty);
      const cost = costOf(kt[kind].tokens, pr?.[r.tier] ?? null);
      const t = {
        id: newId(), org: o.id, kind, title: KINDS[kind].title, depth, position: ++pos, state: 'pending', waiting: null, reason: null, inputs: {},
        output: KINDS[kind].output, consent: { level: c.level, rev: c.rev }, needs: KINDS[kind].needs, thread: o.thread_id ?? null, message: null,
        difficulty, tier: r.tier, route: { provider: r.provider, model: r.model, tier: r.tier },
        estimate: amount({ usd: r2(cost.usd), low: r2(cost.usd == null ? null : cost.usd / 2), high: r2(cost.usd == null ? null : cost.usd * 2), tokens_in: Math.round(kt[kind].tokens), images: kt[kind].images, runs: cost.runs }),
        spent: { usd: 0, runs: 0 }, result: null, lease: null, attempts: 0, steps: 0, created_at: now(), updated_at: now(),
      };
      q.insTask.run(t.id, t.org, t.kind, t.state, JSON.stringify(t), t.created_at, t.updated_at);
    }
    events.publish('agent.queue.started', { org: o.id, depth, level: c.level, estimate_usd: est.now.usd ?? null, limit_usd: limit }, { subject: { kind: 'organization', id: o.id }, actor: { kind: 'user', id: by } });
    pump(o.id);
    return view(o);
  }
  function control(o, action) {
    const qu = queueOf(o.id);
    if (!qu) throw Object.assign(new Error('the agent has not been started on this organization'), { status: 409, code: 'not_started' });
    if (action === 'pause') q.queueState.run('paused', now(), o.id);
    if (action === 'resume') q.queueState.run('running', now(), o.id);
    if (action === 'cancel') {
      q.queueState.run('cancelled', now(), o.id);
      // What nobody has claimed yet is cancelled; a run in progress finishes (its result is still kept).
      for (const t of tasksOf(o.id)) if (['pending', 'paused', 'offered'].includes(t.state)) (t.state = 'cancelled'), (t.waiting = null), saveTask(t);
    }
    if (action === 'retry') {
      q.queueState.run('running', now(), o.id);
      for (const t of tasksOf(o.id)) if (t.state === 'failed') (t.state = 'pending'), (t.attempts = 0), (t.reason = null), q.retryDel.run(t.id), saveTask(t);
    }
    pump(o.id);
    return view(o);
  }
  function setLimit(o, limit) {
    if (!queueOf(o.id)) {
      const c = content.effective(o);
      q.putQueue.run(o.id, 'thorough', 'cancelled', limit, c.level, c.rev, 'admin', now(), now());
    } else q.queueLimit.run(limit, now(), o.id);
    pump(o.id);
  }

  // ---- the agent's side
  function forAgent(t) {
    const o = orgs.get(t.org);
    const c = o ? content.effective(o) : null;
    const k = KINDS[t.kind];
    return {
      task: t,
      organization: o ? { id: o.id, title: o.title, scope: o.scope, lenses: o.lenses, state: o.state, thread_id: o.thread_id ?? null } : null,
      consent: c ? { level: c.level, rev: c.rev, sees: c.what.sees, never: c.what.never, local_only: c.local_only.length } : null,
      skill: k?.skill ?? null, steps: (k?.steps ?? []).map((s) => s.replace(/<org>/g, t.org)), output: k?.output,
      limits: limits(t.org), spent: spend('task', t.id).spent,
    };
  }
  function claim(id, ctx) {
    const t = getTask(id);
    if (!t) throw Object.assign(new Error(`task ${id} not found`), { status: 404 });
    if (!['offered', 'claimed', 'pending'].includes(t.state)) throw Object.assign(new Error(`task ${id} is ${t.state}`), { status: 409, code: 'not_open' });
    if (!t.thread) throw Object.assign(new Error(`task ${id} has not been offered yet`), { status: 409, code: 'not_offered' });
    const l = leases.check(t.thread, ctx);
    t.state = 'claimed';
    t.attempts = (t.attempts ?? 0) + 1;
    t.lease = { agent_id: l.agent_id, mode: l.mode, token: l.token };
    t.waiting = null;
    if (ctx.route) t.route = { ...t.route, ...ctx.route };
    saveTask(t);
    return forAgent(t);
  }
  function finish(id, { ok, reason }) {
    const t = getTask(id);
    if (!t) throw Object.assign(new Error(`task ${id} not found`), { status: 404 });
    if (t.state === 'done') return t;
    if (ok) return settle(t, false, reason || 'it said it finished, but no valid result was posted');
    const s = settle(t, false, reason);
    pump(t.org);
    return s;
  }
  /** A payload of this kind validated for the organization (afs org profile --set …): the open task of that kind is done. */
  function completed(orgId, kind, result, taskId = null) {
    const list = tasksOf(orgId);
    const t = (taskId && list.find((x) => x.id === taskId)) || list.find((x) => x.kind === kind && ['claimed', 'offered'].includes(x.state)) || list.find((x) => x.kind === kind && ['pending', 'paused'].includes(x.state));
    if (!t) return null;
    t.state = 'done';
    t.waiting = null;
    t.reason = null;
    t.result = result;
    t.lease = null;
    t.spent = spend('task', t.id).spent;
    saveTask(t);
    q.retryDel.run(t.id);
    events.publish('agent.task.done', { task: t.id, org: orgId, kind }, { subject: { kind: 'organization', id: orgId }, actor: { kind: 'agent', id: 'agent' } });
    setTimeout(() => pump(orgId), 0).unref?.();
    return t;
  }
  /** Another task of a kind (a review with more of the band left): queued after the open ones, same depth and consent. */
  function requeue(orgId, kind, why, difficulty = null) {
    const o = orgs.get(orgId);
    const qu = queueOf(orgId);
    if (!o || !qu || !KINDS[kind]?.available) return null;
    if (tasksOf(orgId).some((t) => t.kind === kind && ['pending', 'paused', 'offered', 'claimed'].includes(t.state))) return null;
    const c = content.effective(o);
    const d = { ...(difficulty ?? {}) };
    const r = route(kind, d);
    const t = {
      id: newId(), org: orgId, kind, title: KINDS[kind].title, depth: qu.depth, position: tasksOf(orgId).length + 1, state: 'pending', waiting: null, reason: why ?? null,
      inputs: {}, output: KINDS[kind].output, consent: { level: c.level, rev: c.rev }, needs: KINDS[kind].needs, thread: o.thread_id ?? null, message: null,
      difficulty: d, tier: r.tier, route: { provider: r.provider, model: r.model, tier: r.tier }, estimate: {}, spent: { usd: 0, runs: 0 }, result: null, lease: null,
      attempts: 0, steps: 0, created_at: now(), updated_at: now(),
    };
    q.insTask.run(t.id, t.org, t.kind, t.state, JSON.stringify(t), t.created_at, t.updated_at);
    if (qu.state === 'done') q.queueState.run('running', now(), orgId);
    setTimeout(() => pump(orgId), 0).unref?.();
    return t;
  }
  /** The open task an agent call belongs to (x-afs-task), if it is one of this organization's. */
  const taskFor = (id, orgId) => {
    const t = id ? getTask(id) : null;
    return t && (!orgId || t.org === orgId) ? t : null;
  };
  const stepped = (id, n) => {
    const t = getTask(id);
    if (t) (t.steps = (t.steps ?? 0) + n), saveTask(t);
  };

  // ---- spend
  function recordSpend(b, { images = 0 } = {}) {
    const t = now();
    let org = b.org ?? null;
    if (!org && b.task) org = getTask(b.task)?.org ?? null;
    q.spendIns.run(t, today(t), b.thread_id ?? null, org, b.task ?? null, b.run ?? null, b.backend ?? null, b.model ?? null, b.tier ?? null,
      b.usd ?? null, b.usd != null ? 1 : 0, b.tokens_in ?? 0, b.tokens_out ?? 0, b.cache_read ?? 0, images, b.turns ?? 0, b.billing ?? 'unknown');
    if (b.task) {
      const tk = getTask(b.task);
      if (tk) (tk.spent = spend('task', tk.id).spent), saveTask(tk);
    }
    if (b.thread_id) broadcast('thread_spend', { thread_id: b.thread_id, spend: spend('thread', String(b.thread_id)) });
    if (org) setTimeout(() => pump(org), 0).unref?.();
  }
  /** spend.v1 for a thread, an organization, a task, a run or a day. */
  function spend(kind, id) {
    const s = sums[kind].get(kind === 'thread' ? Number(id) : id) ?? {};
    const by = {};
    for (const r of tiersBy[kind].all(kind === 'thread' ? Number(id) : id)) if (TIERS.includes(r.tier)) by[r.tier] = amount({ usd: r2(r.usd ?? 0), tokens_in: r.tokens_in ?? 0, tokens_out: r.tokens_out ?? 0, runs: r.runs });
    const billing = String(s.billing ?? '').split(',').filter(Boolean);
    const out = {
      scope: { kind, id: String(id) },
      spent: amount({ usd: r2(s.usd ?? 0), tokens_in: s.tokens_in ?? 0, tokens_out: s.tokens_out ?? 0, cache_read: s.cache_read ?? 0, images: s.images ?? 0, runs: s.runs ?? 0 }),
      estimate: null, ...(Object.keys(by).length ? { by_tier: by } : {}),
      limit: kind === 'day' ? settings.get('agent.runner.max_usd_day') ?? null : kind === 'organization' ? limits(id).organization : kind === 'run' ? settings.get('agent.runner.max_usd_run') ?? null : null,
      api_equivalent: !billing.length || billing.some((x) => x !== 'api'), at: now(),
    };
    return out;
  }
  const reported = (kind, id) => (sums[kind].get(kind === 'thread' ? Number(id) : id)?.reported ?? 0) > 0;

  // ---- views
  function summary(orgId) {
    const qu = queueOf(orgId);
    if (!qu) return null;
    const list = tasksOf(orgId).filter((t) => t.state !== 'cancelled');
    const cur = list.find((t) => ['offered', 'claimed'].includes(t.state)) ?? list.find((t) => ['pending', 'paused', 'failed'].includes(t.state)) ?? null;
    const sp = sums.organization.get(orgId) ?? {};
    return {
      state: qu.state, depth: qu.depth, done: list.filter((t) => t.state === 'done').length, total: list.length,
      current: cur ? { id: cur.id, kind: cur.kind, title: cur.title, state: cur.state, waiting: cur.waiting ?? null } : null,
      spent_usd: r2(sp.usd ?? 0), limit_usd: limits(orgId).organization, estimate_usd: r2(list.reduce((a, t) => a + (t.estimate?.usd ?? 0), 0)),
      line: !cur ? (qu.state === 'done' ? 'Claude: done' : null)
        : `Claude: ${cur.title.toLowerCase()}${list.length > 1 ? ` (${list.indexOf(cur) + 1} of ${list.length})` : ''}${cur.state === 'claimed' ? ', working' : cur.state === 'offered' ? ', offered' : cur.waiting ? `, waiting: ${cur.waiting}` : cur.state === 'failed' ? ', failed' : ''}`,
    };
  }
  async function view(o) {
    const c = content.effective(o);
    const est = await estimates(o, c.level);
    const sp = spend('organization', o.id);
    const qu = queueOf(o.id);
    const lim = limits(o.id);
    return {
      queue: qu ? { state: qu.state, depth: qu.depth, limit_usd: qu.limit_usd ?? null, consent: { level: qu.consent_level, rev: qu.consent_rev }, started_at: qu.started_at, by: qu.by } : null,
      tasks: tasksOf(o.id), summary: summary(o.id),
      spend: { ...sp, estimate: qu ? est.by_depth[qu.depth].now : est.by_depth.thorough.now },
      estimates: est, limits: lim, reported_usd: reported('organization', o.id),
      kinds: Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [k, { title: v.title, available: v.available, wave: v.wave ?? null, output: v.output }])),
      routing: routingView(),
      consent: { level: c.level, rev: c.rev },
    };
  }
  function routingView() {
    const p = chosen();
    const gate = easyGate();
    return {
      provider: p.backend, provider_title: p.backend_title, capabilities: { vision: !!p.capabilities?.vision, structured_output: !!p.capabilities?.structured_output },
      tiers: TIERS.map((t) => ({ tier: t, model: p.tiers?.[t] || 'default', on: t !== 'easy' || gate.passed === true })),
      kinds: Object.fromEntries(Object.keys(KINDS).map((k) => [k, route(k).tier])),
      easy_gate: { set: gate.set ?? null, passed: gate.passed ?? null, at: gate.at ?? null, max_drop: gate.max_drop ?? null, report: gate.report ?? null,
        // Why it is off and how to run it (WP-C12b): the test sends small thumbnails of the owner's labelled images, so it
        // needs Samples on the organization of that folder; then both tiers review the same batches and are scored.
        why: gate.passed === true ? null : gate.passed === false ? `it ran and did not pass (${gate.report?.why ?? 'below the normal tier or the gate'})`
          : 'it has not run: the test sends small thumbnails of your labelled images to the model, so it needs Samples on the organization of that folder, and none has it',
        how: 'Choose Samples on the Claude card of the labelled folder\'s organization, then from an interactive session review the same batches once per tier (AFS_AGENT_MODEL=haiku, then sonnet), score both with tests/bench/labelled_set.py and record it: afs routing easy-gate --from report.json (docs/agent.md, "The easy tier\'s gate")' },
      night: (({ open, label, next }) => ({ open, label, next: next ?? null }))(night()),
      routing: ROUTING,
    };
  }
  /** Record the easy tier's gate from the two tiers' scores on the owner's labelled set (afs routing easy-gate): it passes when
   * the easy tier meets the labelled-set gate (EVAL.md §2) and is within max_drop of the normal tier's accuracy. The server
   * decides from the numbers; a boolean in the report is ignored. */
  function recordEasyGate(report, by = 'interactive') {
    const G = { screenshots_precision: 0.95, P: 0.9, D: 0.9, F: 0.85, wrong_at_auto_max: 0.01 };
    const e = report?.easy;
    const n = report?.normal;
    const num = (x) => typeof x === 'number' && Number.isFinite(x);
    if (!e || !n || !num(e.accuracy) || !num(n.accuracy)) throw Object.assign(new Error('the report needs {easy: {accuracy, screenshots_precision, recall: {P, D, F}, wrong_at_auto}, normal: {accuracy, …}}'), { status: 400 });
    const drop = (ROUTING.easy_gate?.max_drop ?? 0.02);
    const misses = [];
    if (n.accuracy - e.accuracy > drop) misses.push(`accuracy ${Math.round(e.accuracy * 1000) / 10} % vs ${Math.round(n.accuracy * 1000) / 10} % (more than ${drop * 100} points below)`);
    if (num(e.screenshots_precision) && e.screenshots_precision < G.screenshots_precision) misses.push(`Screenshots precision ${e.screenshots_precision}`);
    for (const k of ['P', 'D', 'F']) if (num(e.recall?.[k]) && e.recall[k] < G[k]) misses.push(`${k} recall ${e.recall[k]}`);
    if (num(e.wrong_at_auto) && e.wrong_at_auto > G.wrong_at_auto_max) misses.push(`wrong at auto ${e.wrong_at_auto}`);
    const rec = { passed: misses.length === 0, at: now(), by, report: { easy: e, normal: n, n: report.n ?? null, set: report.set ?? ROUTING.easy_gate?.set ?? null, why: misses.join('; ') || null } };
    db.setMeta('routing:easy_gate', JSON.stringify(rec));
    events.publish('routing.easy_gate', { passed: rec.passed, why: rec.report.why }, { subject: { kind: 'routing', id: 'easy' }, actor: { kind: 'agent', id: by } });
    return rec;
  }

  return {
    KINDS, start, control, setLimit, pump, pumpAll, claim, finish, completed, requeue, taskFor, stepped, getTask, tasksOf, forAgent, recordSpend, spend, summary, view, night, concurrency,
    route, routingView, recordEasyGate, estimates, limits, today, stop: () => clearInterval(timer),
  };
}

export { DEPTHS, TIERS, LEVELS };
