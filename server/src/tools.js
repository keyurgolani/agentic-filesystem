// Tools and models (TOOLS.md §4): the trusted manifests, install requests and consents.
// A consent covers one manifest entry hash (sha256 of its canonical JSON, the same bytes the
// worker's installer hashes) and is created only from a signed-in admin session in the app.
// Agents may ask (a pending request with the reason and evidence shown on the card); the installer
// (worker token) may only read approved requests and report on them.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as db from './appdb.js';
import { canonical } from './plans.js';

const DIRS = [process.env.AFS_MANIFESTS_DIR, new URL('../manifests', import.meta.url).pathname, new URL('../../manifests', import.meta.url).pathname].filter(Boolean);
export const MANIFESTS_DIR = DIRS.find((d) => fs.existsSync(path.join(d, 'models.json'))) ?? DIRS[0];
const c = db.conn;

export class ToolError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const load = (f) => JSON.parse(fs.readFileSync(path.join(MANIFESTS_DIR, f), 'utf8'));
export const models = () => load('models.json').models;
export const toolEntries = () => load('tools.json').tools;
export const entrySha256 = (e) => crypto.createHash('sha256').update(canonical(e), 'utf8').digest('hex');
export function find(id) {
  const m = models().find((x) => x.id === id);
  if (m) return { kind: 'model', entry: m };
  const t = toolEntries().find((x) => x.id === id);
  if (t) return { kind: 'tool', entry: t };
  return null;
}
const platform = process.arch === 'arm64' ? 'linux-arm64' : 'linux-amd64';
export function describe(kind, e) {
  const size = kind === 'model' ? e.files.reduce((a, f) => a + f.size, 0) : e.platforms?.[platform]?.size ?? 0;
  const url = kind === 'model' ? `https://huggingface.co/${e.repo}` : e.platforms?.[platform]?.url ?? '';
  let host = '';
  try {
    host = new URL(url).host;
  } catch {}
  return {
    id: e.id, kind, title: e.title, size, licence: e.licence, source_host: host, source: kind === 'model' ? `${e.repo}@${e.revision}` : url,
    unlocks: e.unlocks ?? [], entry_sha256: entrySha256(e), homepage: e.homepage, version: e.revision ?? e.version, recommend: e.recommend !== false,
    files: kind === 'model' ? e.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })) : [{ url, size, sha256: e.platforms?.[platform]?.sha256 }],
  };
}
export const catalog = () => [...models().map((e) => describe('model', e)), ...toolEntries().map((e) => describe('tool', e))];

const q = {
  insReq: c.prepare(`INSERT INTO installs (kind, entry_id, entry_sha256, state, requested_by, thread_id, reason, evidence, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`),
  get: c.prepare('SELECT * FROM installs WHERE id = ?'),
  byState: c.prepare('SELECT * FROM installs WHERE state = ? ORDER BY id'),
  recent: c.prepare('SELECT * FROM installs ORDER BY id DESC LIMIT ?'),
  openFor: c.prepare("SELECT * FROM installs WHERE entry_id = ? AND entry_sha256 = ? AND state IN ('pending', 'approved', 'installing', 'needs_checksum') ORDER BY id DESC LIMIT 1"),
  setAccept: c.prepare('UPDATE installs SET accept = ?, state = ?, result = ?, updated_at = ? WHERE id = ?'),
  lastFor: c.prepare('SELECT * FROM installs WHERE entry_id = ? ORDER BY id DESC LIMIT 1'),
  setState: c.prepare('UPDATE installs SET state = ?, updated_at = ? WHERE id = ?'),
  setDecision: c.prepare('UPDATE installs SET state = ?, consent_id = ?, updated_at = ? WHERE id = ?'),
  setProgress: c.prepare('UPDATE installs SET state = ?, progress = ?, updated_at = ? WHERE id = ?'),
  setResult: c.prepare('UPDATE installs SET state = ?, result = ?, progress = ?, updated_at = ? WHERE id = ?'),
  setEvidence: c.prepare('UPDATE installs SET evidence = ?, reason = coalesce(?, reason), updated_at = ? WHERE id = ?'),
  insConsent: c.prepare('INSERT INTO consents (id, kind, entry_id, entry_sha256, decision, user_id, at, ip, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  never: c.prepare("SELECT 1 FROM consents WHERE entry_id = ? AND entry_sha256 = ? AND decision = 'never' LIMIT 1"),
  consent: c.prepare('SELECT * FROM consents WHERE id = ?'),
};
const out = (r) => (r ? { ...r, requested_by: JSON.parse(r.requested_by || 'null'), evidence: r.evidence ? JSON.parse(r.evidence) : null, result: r.result ? JSON.parse(r.result) : null, accept: r.accept ? JSON.parse(r.accept) : null } : null);
export const getInstall = (id) => out(q.get.get(id));
export const installsIn = (state) => q.byState.all(state).map(out);
export const recentInstalls = (n = 50) => q.recent.all(n).map(out);

/** An agent (or the admin) asks to install an entry: a pending request (one per entry hash). */
export function request(entryId, { by, thread_id = null, reason = null, evidence = null } = {}) {
  const f = find(entryId);
  if (!f) throw new ToolError(404, `${entryId} is not in the manifests`, 'unknown_entry');
  const sha = entrySha256(f.entry);
  if (q.never.get(entryId, sha)) throw new ToolError(409, `the admin chose "Never ask" for ${entryId}`, 'never');
  const open = q.openFor.get(entryId, sha);
  if (open) {
    if (evidence || reason) q.setEvidence.run(evidence ? JSON.stringify(evidence) : open.evidence, reason, Date.now(), open.id);
    return { install: getInstall(open.id), created: false };
  }
  const t = Date.now();
  const r = q.insReq.get(f.kind, entryId, sha, 'pending', JSON.stringify(by ?? { kind: 'user', id: 'admin' }), thread_id, reason, evidence ? JSON.stringify(evidence) : null, t, t);
  return { install: out(r), created: true };
}

/** The admin's answer on a consent card (UI session + CSRF only; the caller checks that). */
export function decide(id, decision, { user_id = 'admin', ip = null } = {}) {
  if (!['approved', 'declined', 'never'].includes(decision)) throw new ToolError(400, 'decision must be approved, declined or never');
  const r = getInstall(id);
  if (!r) throw new ToolError(404, 'no such request');
  if (r.state !== 'pending') throw new ToolError(409, `the request is ${r.state}`);
  const f = find(r.entry_id);
  if (!f || entrySha256(f.entry) !== r.entry_sha256) throw new ToolError(409, 'the manifest entry changed since this was asked; ask again', 'entry_changed');
  const cid = 'c' + crypto.randomBytes(8).toString('hex');
  db.tx(() => {
    q.insConsent.run(cid, r.kind, r.entry_id, r.entry_sha256, decision, user_id, Date.now(), ip, 'ui');
    q.setDecision.run(decision, cid, Date.now(), id);
  });
  return getInstall(id);
}

/** The installer reports (worker token): installing (+progress), done (+receipt) or failed (+error). */
export function report(id, body) {
  const r = getInstall(id);
  if (!r) throw new ToolError(404, 'no such request');
  const st = body.state;
  if (st === 'installing') {
    if (!['approved', 'installing'].includes(r.state)) throw new ToolError(409, `the request is ${r.state}`);
    const pct = Number.isFinite(body.progress) ? Math.max(0, Math.min(100, body.progress)) : r.progress ?? 0;
    // Live numbers for the page (bytes, total, speed, time left, a retry note) ride in `result` while it runs.
    const live = { ...(r.result ?? {}) };
    for (const k of ['bytes', 'total', 'rate', 'eta_s']) if (Number.isFinite(body[k])) live[k] = body[k];
    if (typeof body.note === 'string') live.note = body.note.slice(0, 300);
    q.setResult.run('installing', JSON.stringify(live), pct, Date.now(), id);
  } else if (st === 'done' || st === 'failed') {
    if (!['approved', 'installing'].includes(r.state)) throw new ToolError(409, `the request is ${r.state}`);
    const res = st === 'done' ? { receipt: body.receipt ?? null } : { error: String(body.error ?? 'failed').slice(0, 1000) };
    q.setResult.run(st, JSON.stringify(res), st === 'done' ? 100 : r.progress, Date.now(), id);
  } else if (st === 'needs_checksum') {
    // A republished file that no longer matches its pin: nothing was installed; the admin decides on this exact file.
    if (!['approved', 'installing'].includes(r.state)) throw new ToolError(409, `the request is ${r.state}`);
    const o = body.observed ?? {};
    if (!/^[0-9a-f]{64}$/.test(o.sha256 ?? '')) throw new ToolError(400, 'observed.sha256 is required');
    q.setResult.run('needs_checksum', JSON.stringify({ observed: { sha256: o.sha256, size: o.size ?? null, last_modified: o.last_modified ?? null, url: o.url ?? null, at: Date.now() } }), null, Date.now(), id);
  } else if (st === 'removed') {
    if (r.state !== 'remove') throw new ToolError(409, `the request is ${r.state}`);
    q.setResult.run('removed', JSON.stringify({ removed: (body.removed || []).slice(0, 50) }), null, Date.now(), id);
  } else throw new ToolError(400, 'state must be installing, done, failed, needs_checksum or removed');
  return getInstall(id);
}

/**
 * The admin approves the exact file a republished source published (its sha256 must be the one the installer saw and the
 * page showed), or declines it. Approved: the request is approved again with that checksum; the installer verifies the
 * download (or its kept copy) against it. The manifest's own pin is never changed by this.
 */
export function acceptChecksum(id, decision, sha256) {
  const r = getInstall(id);
  if (!r) throw new ToolError(404, 'no such request');
  if (r.state !== 'needs_checksum') throw new ToolError(409, `the request is ${r.state}`);
  const o = r.result?.observed;
  if (decision === 'decline') {
    q.setAccept.run(null, 'declined', JSON.stringify({ declined_file: o ?? null }), Date.now(), id);
    return getInstall(id);
  }
  if (!o || sha256 !== o.sha256) throw new ToolError(409, 'that is not the file the installer saw; look again', 'checksum_mismatch');
  q.setAccept.run(JSON.stringify({ sha256: o.sha256, size: o.size ?? null, at: Date.now(), last_modified: o.last_modified ?? null }), 'approved', JSON.stringify({ accepted: o }), Date.now(), id);
  return getInstall(id);
}

/**
 * The admin's click hands an approved request to the installer service (a new Install, or Install now on one
 * approved earlier): only handed-off requests are the service's. An approval from before is never started on its own.
 */
export function handOff(id, to = 'service') {
  const r = getInstall(id);
  if (!r || r.state !== 'approved') return r;
  q.setResult.run('approved', JSON.stringify({ ...(r.result ?? {}), handoff: { to, at: Date.now() } }), r.progress ?? null, Date.now(), id);
  return getInstall(id);
}

/**
 * An installer takes an approved request (installing, claimed_by): only one runner ever runs it. The always-on
 * installer service and the host applier's runner both claim; the second gets 409.
 */
export function claim(id, runner) {
  const r = getInstall(id);
  if (!r) throw new ToolError(404, 'no such request');
  if (r.state !== 'approved' || !r.consent_id) throw new ToolError(409, `the request is ${r.state}`, 'taken');
  if (runner === 'service' && !r.result?.handoff) throw new ToolError(409, 'not handed to the installer service: Install now in the app starts it', 'not_handed_off');
  return db.tx(() => {
    const cur = getInstall(id);
    if (cur.state !== 'approved') throw new ToolError(409, `the request is ${cur.state}`, 'taken');
    q.setResult.run('installing', JSON.stringify({ claimed_by: runner, claimed_at: Date.now() }), 0, Date.now(), id);
    return getInstall(id);
  });
}

/** Remove an installed entry (the admin's Remove button): a request the installer carries out. */
export function requestRemoval(entryId, { user_id = 'admin' } = {}) {
  const f = find(entryId);
  if (!f) throw new ToolError(404, `${entryId} is not in the manifests`);
  const t = Date.now();
  return out(q.insReq.get(f.kind, entryId, entrySha256(f.entry), 'remove', JSON.stringify({ kind: 'user', id: user_id }), null, 'removal', null, t, t));
}

/** The approved request for an entry, or null (afs tools install checks this before running the installer). */
export function approvedFor(entryId) {
  const r = q.lastFor.get(entryId);
  return r && ['approved', 'installing'].includes(r.state) ? out(r) : null;
}
export const lastFor = (entryId) => out(q.lastFor.get(entryId));
export const consent = (id) => q.consent.get(id) ?? null;
