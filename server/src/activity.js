// The Activity feed (WP-S2, PRODUCT.md §9): one server-side list of everything running, waiting for the person,
// and done, built from the organizations' state machine, plans, installs, the worker's other jobs and the
// integrations. Every status the UI shows comes from here or from an organization's status line; nothing is
// a local "busy" flag.
//   now:       running organizations (with progress), installs, plans applying, the worker's other jobs
//   needs_you: organizations waiting (questions, a proposal, stale, failed, not responding), plans an agent
//              proposed, download questions, connections that need a key or can't connect
//   history:   applied, partial, refused and undone plans (Undo while the applier can), finished installs,
//              organizations archived or done; paged with ?before=<ms>
import { statusLine, RUNNING } from './organizations.js';

const HEARTBEAT_MS = 60_000;
const nItems = (k, one, many = one + 's') => `${Number(k).toLocaleString('en-US')} ${k === 1 ? one : many}`;

/** "418 moves, 22 to the Recycle Bin" from the applier's per-op counts. */
export function countsLine(c = {}) {
  const parts = [];
  if (c.moved) parts.push(nItems(c.moved, 'move'));
  if (c.renamed) parts.push(nItems(c.renamed, 'rename'));
  if (c.created) parts.push(nItems(c.created, 'new folder'));
  if (c.recycled) parts.push(`${Number(c.recycled).toLocaleString('en-US')} to the Recycle Bin`);
  if (c.moved_back) parts.push(`${nItems(c.moved_back, 'item')} put back`);
  if (c.skipped) parts.push(`${Number(c.skipped).toLocaleString('en-US')} skipped`);
  return parts.join(', ');
}

/** A plan's title in plain words ("Moved 3 items", "Sorted Documents"). */
function planTitle(p, org) {
  const t = p.title || '';
  const done = ['applied', 'partial'].includes(p.state);
  if (org) return `${done ? 'Organized' : p.state === 'undone' ? 'Undone:' : p.state === 'refused' ? 'Couldn’t organize' : 'Organizing'} ${org.title}`;
  if (p.state === 'undone') return `Undone: ${t.replace(/^./, (c) => c.toLowerCase())}`;
  return t || (p.organizer === 'photos' ? 'Sorted photos' : p.organizer === 'files' ? 'Tidied a folder' : 'A change');
}

export function buildActivity({ orgs, db, installs = [], catalog = () => null, integrations = [], workerJobs = [], undoOnline = false, now = Date.now(), before = null, limit = 50, metricsLine = () => null }) {
  const out = { now: [], needs_you: [], history: [], summary: null, at: now };
  const allOrgs = orgs.list({ includeArchived: true, limit: 500 });
  const planOrg = new Map();
  for (const o of allOrgs) for (const p of [...o.plans, ...o.history.flatMap((h) => h.plans ?? [])]) planOrg.set(p.id, o);

  // ---- organizations
  for (const o of allOrgs) {
    const st = statusLine(o, now);
    const base = { id: `org:${o.id}`, kind: 'organization', organization_id: o.id, title: o.title, status: st.text, tone: st.tone, at: o.updated_at, stage: o.stage, state: o.state, since: st.since ?? null };
    if (o.state === 'archived') continue;
    if (st.since) out.needs_you.push({ ...base, actions: ['open', 'look_again'], reason: 'not_responding' });
    else if (st.running) out.now.push({ ...base, progress: o.progress ?? null, actions: o.sections.some((s) => s.source?.kind === 'photos_job') && o.state === 'understanding' ? ['pause', 'open'] : ['open'] });
    else if (st.needs_you) out.needs_you.push({ ...base, questions: st.questions ?? 0, actions: [o.state === 'clarifying' ? 'answer' : o.state === 'ready' ? 'review' : o.state === 'stale' ? 'look_again' : 'details'] });
    else if (o.state === 'paused') out.now.push({ ...base, progress: o.progress ?? null, actions: ['resume', 'open'] });
  }

  // ---- plans: applying now; proposed by an agent (needs you); results (history)
  const plans = db.recentPlans(400);
  for (const p of plans) {
    const org = planOrg.get(p.id) ?? null;
    const c = p.result?.counts ?? {};
    if (p.state === 'approved' || p.state === 'applying') {
      if (org && RUNNING.includes(org.state)) continue; // the organization's line says it
      out.now.push({ id: `plan:${p.id}`, kind: 'plan', plan_id: p.id, thread_id: p.thread_id ?? null, title: p.title || 'Applying a change', status: p.state === 'applying' ? 'Applying' : 'Waiting for the applier', tone: 'run', at: p.updated_at, progress: null, actions: ['details'] });
    } else if (p.state === 'proposed' && JSON.parse(p.created_by || '{}').kind === 'agent' && p.thread_id && !org) {
      out.needs_you.push({ id: `plan:${p.id}`, kind: 'plan', plan_id: p.id, thread_id: p.thread_id, title: p.title || 'Claude proposed a change', status: `${nItems(p.ops, 'change')} to approve`, tone: 'claude', at: p.updated_at, actions: ['review'] });
    } else if (['applied', 'partial', 'refused', 'undone'].includes(p.state)) {
      if (before && p.updated_at >= before) continue;
      const undoable = ['applied', 'partial'].includes(p.state) && (p.route === 'applier' || p.result?.via === 'service');
      const failed = p.state === 'refused';
      out.history.push({
        id: `plan:${p.id}`, kind: 'plan', plan_id: p.id, thread_id: p.thread_id ?? null, organization_id: org?.id ?? null, title: planTitle(p, org),
        status: failed ? `Not applied: ${(p.result?.problems ?? [])[0] ?? 'the applier refused it'}` : countsLine(c) || (p.state === 'undone' ? 'everything put back' : `${nItems(p.ops, 'change')}`),
        tone: failed ? 'danger' : p.state === 'partial' ? 'warn' : p.state === 'undone' ? 'neutral' : 'ok', at: p.applied_at ?? p.updated_at, state: p.state,
        skipped: (c.skipped ?? 0) + (c.errors ?? 0), problems: (p.result?.problems ?? []).slice(0, 5), undoable, undo_online: undoable && undoOnline,
        // How the organization went (WP-C13b): the audit, corrections per 100 items, questions, revisions, cost.
        ...(org ? { metrics: metricsLine(org.id) } : {}),
        actions: [...(undoable ? ['undo'] : []), 'details'],
      });
    }
  }

  // ---- installs: running (bytes and percent), asked (needs you), finished (history)
  for (const r of installs) {
    const d = catalog(r) ?? {};
    const title = d.title ?? r.entry_id;
    if (r.state === 'approved' && !r.result?.handoff && !r.run) {
      // Approved earlier but never started: it waits for an Install now click (never started on its own).
      out.needs_you.push({ id: `install:${r.id}`, kind: 'install', install_id: r.id, title: `${title} is approved, not installed`, status: 'Install now starts it', tone: 'warn', at: r.updated_at, actions: ['review'] });
    } else if (r.state === 'installing' || r.state === 'approved') {
      const res = r.result ?? {};
      out.now.push({
        id: `install:${r.id}`, kind: 'install', install_id: r.id, title: `Installing ${title}`, status: r.state === 'approved' ? 'Waiting for the installer' : `${r.progress ?? 0}%`, tone: 'run', at: r.updated_at,
        progress: r.state === 'installing' ? { done: res.bytes ?? null, total: res.total ?? d.size ?? null, percent: r.progress ?? 0, rate: res.rate ?? null, eta_s: res.eta_s ?? null } : null, actions: ['details'],
      });
    } else if (r.state === 'pending') {
      out.needs_you.push({ id: `install:${r.id}`, kind: 'install', install_id: r.id, title: `Download ${title}?`, status: r.reason || 'Asked by Claude', tone: 'claude', at: r.updated_at, actions: ['review'] });
    } else if ((r.state === 'done' || r.state === 'failed') && !(before && r.updated_at >= before)) {
      out.history.push({ id: `install:${r.id}`, kind: 'install', install_id: r.id, title: r.state === 'done' ? `Installed ${title}` : `Couldn’t install ${title}`, status: r.state === 'done' ? 'Ready' : r.result?.error ?? 'failed', tone: r.state === 'done' ? 'ok' : 'danger', at: r.updated_at, actions: r.state === 'failed' ? ['retry', 'details'] : ['details'] });
    }
  }

  // ---- the worker's other jobs (summaries, re-embedding, vision tags): the organizations already cover analyses
  for (const j of workerJobs) {
    if (!['running', 'queued'].includes(j.status) || /^(photos|files)\.analyze$/.test(j.type)) continue;
    const silent = j.status === 'running' && now - (j.updated_at ?? now) > HEARTBEAT_MS * 2;
    const p = j.progress ?? {};
    const entry = {
      id: `job:${j.id}`, kind: 'job', job_id: j.id, title: JOB_TITLES[j.type] ?? j.type, tone: silent ? 'danger' : 'run', at: j.updated_at,
      status: silent ? 'Not responding' : j.status === 'queued' ? (p.waiting ?? 'Waiting for its turn') : p.detail ?? 'Running',
      progress: p.total ? { done: p.done ?? 0, total: p.total } : null, since: silent ? j.updated_at : null, waiting: p.waiting ?? null, actions: ['pause', 'stop'],
    };
    (silent ? out.needs_you : out.now).push(entry);
  }

  // ---- connections that need the person
  for (const i of integrations) {
    if (i.state === 'needs_key') out.needs_you.push({ id: `conn:${i.id}`, kind: 'connection', integration_id: i.id, title: `${i.title ?? i.kind} needs a key`, status: 'Add a key so I can ask it what it owns', tone: 'warn', at: i.updated_at ?? now, actions: ['settings'] });
    else if (i.state === 'enabled' && i.last_health && i.last_health.ok === false && (i.last_health.failures ?? 1) >= 2)
      out.needs_you.push({ id: `conn:${i.id}`, kind: 'connection', integration_id: i.id, title: `Can’t connect to ${i.title ?? i.kind}`, status: i.last_health.error ?? 'it did not answer', tone: 'danger', at: i.last_health.at ?? now, actions: ['settings'] });
  }

  out.now.sort((a, b) => b.at - a.at);
  out.needs_you.sort((a, b) => b.at - a.at);
  out.history.sort((a, b) => b.at - a.at);
  const more = out.history.length > limit;
  out.history = out.history.slice(0, limit);
  out.next_before = more ? out.history.at(-1).at : null;

  // The sidebar's Activity button: a ring for running work and one line ("1 running", "Applying 52%").
  const running = out.now.filter((e) => e.tone === 'run');
  const first = running[0];
  const ring = first?.progress?.total ? Math.min(1, (first.progress.done ?? 0) / first.progress.total) : first?.progress?.percent != null ? first.progress.percent / 100 : null;
  out.summary = {
    running: running.length, needs_you: out.needs_you.length, failed: out.needs_you.filter((e) => e.tone === 'danger').length, ring,
    line: !running.length ? 'Nothing running' : running.length > 1 ? `${running.length} running` : first.kind === 'install' && first.progress ? `Installing ${first.progress.percent}%` : /Applying/.test(first.status) && ring != null ? `Applying ${Math.round(ring * 100)}%` : '1 running',
  };
  return out;
}

const JOB_TITLES = {
  'summaries.run': 'Writing summaries', 'summarize': 'Writing summaries', 'embeddings.reembed': 'Re-reading photos with the new model', 'photos.vision': 'Describing photos',
  'files.sweep': 'Nightly check of your folders', 'integrations.health': 'Checking connections',
};
