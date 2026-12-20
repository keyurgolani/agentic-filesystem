// Leases (AGENT.md §4): two agents never answer the same thread. A lease has a fencing token that
// grows on every claim and takeover; a mutating agent call carrying an older token gets 409
// lease_lost. Leases renew on every agent call on the thread (10 min TTL); done/failed free them;
// needs_input keeps a soft lease for 24 h (the next message goes back to the same agent, and anyone
// may take it); when an agent disconnects its hard leases turn soft for 2 minutes.
import * as db from './appdb.js';

export const TTL_MS = 10 * 60_000;
export const SOFT_MS = 24 * 3600_000;
export const GONE_MS = 2 * 60_000;
const c = db.conn;
const q = {
  get: c.prepare('SELECT * FROM leases WHERE thread_id = ?'),
  del: c.prepare('DELETE FROM leases WHERE thread_id = ?'),
  put: c.prepare(`INSERT INTO leases (thread_id, agent_id, mode, token, state, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(thread_id) DO UPDATE SET agent_id = excluded.agent_id, mode = excluded.mode, token = excluded.token,
      state = excluded.state, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at`),
  renew: c.prepare("UPDATE leases SET expires_at = ?, state = 'hard' WHERE thread_id = ? AND token = ?"),
  soften: c.prepare('UPDATE leases SET state = ?, expires_at = ? WHERE thread_id = ?'),
  seq: c.prepare('SELECT token FROM lease_seq WHERE thread_id = ?'),
  setSeq: c.prepare('INSERT INTO lease_seq (thread_id, token) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET token = excluded.token'),
  gone: c.prepare("UPDATE leases SET state = 'soft', expires_at = min(expires_at, ?) WHERE agent_id = ? AND state = 'hard'"),
  all: c.prepare('SELECT * FROM leases WHERE expires_at > ? ORDER BY thread_id'),
};

export class LeaseError extends Error {
  constructor(status, message, code, holder) {
    super(message);
    this.status = status;
    this.code = code;
    this.holder = holder;
  }
}

/** The thread's lease while it is live, else null. */
export function get(threadId, now = Date.now()) {
  const r = q.get.get(threadId);
  if (!r) return null;
  if (r.expires_at <= now) {
    q.del.run(threadId);
    return null;
  }
  return r;
}
export const holder = (threadId) => {
  const r = get(threadId);
  return r ? { mode: r.mode, agent_id: r.agent_id, state: r.state, token: r.token, expires_at: r.expires_at } : null;
};
export const live = () => q.all.all(Date.now());

function issue(threadId, agentId, mode, now) {
  const token = (q.seq.get(threadId)?.token ?? 0) + 1;
  q.setSeq.run(threadId, token);
  q.put.run(threadId, agentId, mode, token, 'hard', now, now + TTL_MS);
  return q.get.get(threadId);
}

/** Claim a thread. 409 (lease_held) while another agent holds a hard lease. */
export function claim(threadId, { agent_id, mode }) {
  return db.tx(() => {
    const now = Date.now();
    const cur = get(threadId, now);
    if (cur && cur.state === 'hard' && cur.agent_id !== agent_id)
      throw new LeaseError(409, `thread ${threadId} is being answered by the ${cur.mode} agent`, 'lease_held', { mode: cur.mode });
    if (cur && cur.agent_id === agent_id) {
      q.put.run(threadId, agent_id, mode, cur.token, 'hard', cur.acquired_at, now + TTL_MS);
      return q.get.get(threadId);
    }
    return issue(threadId, agent_id, mode, now);
  });
}

/**
 * Before a mutating agent call on a thread (reply, status, propose, ask). With a token: it must be
 * the current one (fencing), and the lease renews. Without one (an interactive CLI that did not
 * claim): allowed unless another agent holds a hard lease, and the call claims the thread for it.
 */
export function check(threadId, { token = null, agent_id = null, mode = 'interactive' } = {}) {
  return db.tx(() => {
    const now = Date.now();
    const cur = get(threadId, now);
    if (token != null) {
      if (!cur || cur.token !== Number(token)) throw new LeaseError(409, `lease lost on thread ${threadId}: another agent took it over`, 'lease_lost', cur ? { mode: cur.mode } : null);
      q.renew.run(now + TTL_MS, threadId, cur.token);
      return q.get.get(threadId);
    }
    if (cur && cur.state === 'hard' && (cur.mode !== mode || (mode === 'runner' && cur.agent_id !== agent_id)))
      throw new LeaseError(409, `thread ${threadId} is being answered by the ${cur.mode} agent (lease_lost); take it over with afs lease takeover ${threadId}`, 'lease_lost', { mode: cur.mode });
    if (cur && cur.mode === mode) {
      q.put.run(threadId, cur.agent_id, mode, cur.token, 'hard', cur.acquired_at, now + TTL_MS);
      return q.get.get(threadId);
    }
    return issue(threadId, agent_id || `${mode}-cli`, mode, now);
  });
}

/** After a reply with a final status: done/failed free the lease; needs_input keeps it soft for 24 h. */
export function settle(threadId, status) {
  const cur = get(threadId);
  if (!cur) return null;
  if (status === 'done' || status === 'failed') q.del.run(threadId);
  else if (status === 'needs_input') q.soften.run('soft', Date.now() + SOFT_MS, threadId);
  return get(threadId);
}

export function release(threadId, token = null) {
  const cur = get(threadId);
  if (!cur) return false;
  if (token != null && cur.token !== Number(token)) throw new LeaseError(409, 'lease lost', 'lease_lost', { mode: cur.mode });
  q.del.run(threadId);
  return true;
}

/** The admin's explicit takeover from an interactive session: a new token; the old holder is fenced. */
export function takeover(threadId, { agent_id, mode = 'interactive' }) {
  return db.tx(() => issue(threadId, agent_id || `${mode}-cli`, mode, Date.now()));
}

/** An agent's stream closed: its hard leases turn soft for 2 minutes. */
export const agentGone = (agentId) => Number(q.gone.run(Date.now() + GONE_MS, agentId).changes);
