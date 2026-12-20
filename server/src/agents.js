// The agent stream (AGENT.md §4): who is connected (interactive sessions, the background runner) and
// which agent each new user message is offered to.
//   - a thread with a live lease: only its holder (if connected);
//   - otherwise interactive agents first; when none claims it within agent.interactive_grace_s
//     (60 s), the runner; with no interactive agent connected, the runner at once;
//   - nobody connected: the message waits and is offered on the next connect.
// Lines keep the phase 1 shape ({type: 'message', thread, message}) plus `offer`, so an old listener
// keeps working; pings every 15 s.
// Agent tasks (messages with action agent_task, Claude-first wave 2) are the background runner's work: they go to the
// runner at once, and to an interactive session only when its stream opted in (?agent_tasks=1, afs-listen
// --agent-tasks); then it gets the usual grace period first.
import * as leases from './leases.js';

export function createAgentHub({ db, graceMs, onPresence = () => {}, onDelivered = () => {} }) {
  const agents = new Map(); // res -> {id, mode, connected_at}
  const offered = new Map(); // message id -> {thread_id, at, modes:Set}
  const timers = new Map();

  const list = (mode) => [...agents.entries()].filter(([res, a]) => a.mode === mode && !res.destroyed && !res.writableEnded);
  const presence = () => ({ interactive: list('interactive').length, runner: list('runner').length });

  function write(entries, m, thread, mode) {
    const line = JSON.stringify({ type: 'message', thread: { id: thread.id, title: thread.title, status: thread.status }, message: m, offer: { mode, grace_s: Math.round(graceMs() / 1000) } }) + '\n';
    let sent = 0;
    for (const [res] of entries) {
      res.write(line);
      sent++;
    }
    return sent;
  }

  function offerOne(m, { runnerOnly = false } = {}) {
    const thread = db.getThreadRow(m.thread_id);
    if (!thread) return 0;
    const lease = leases.get(thread.id);
    const isTask = m.action?.type === 'agent_task';
    // Who may take it: for an agent task, the runner and the interactive sessions that opted in.
    const eligible = (a) => !isTask || a.mode === 'runner' || a.tasks;
    const interactive = () => list('interactive').filter(([, a]) => eligible(a));
    let sent = 0;
    if (lease) {
      // Its holder; or, for an interactive lease (an `afs` call without a listener claimed it), any
      // interactive session. A runner's hard lease waits for the runner (or expires).
      const mine = [...agents.entries()].filter(([res, a]) => a.id === lease.agent_id && !res.destroyed && eligible(a));
      const targets = mine.length ? mine : lease.mode === 'interactive' ? interactive() : [];
      if (targets.length) sent = write(targets, m, thread, lease.mode);
      else if (lease.state === 'hard') return 0;
    }
    if (!sent && !runnerOnly) {
      const inter = interactive();
      if (inter.length) {
        sent = write(inter, m, thread, 'interactive');
        const o = offered.get(m.id) ?? { thread_id: thread.id, at: Date.now(), modes: new Set() };
        o.modes.add('interactive');
        offered.set(m.id, o);
        if (!timers.has(m.id)) {
          const t = setTimeout(() => {
            timers.delete(m.id);
            if (!leases.get(thread.id)) offerOne(m, { runnerOnly: true });
          }, graceMs());
          t.unref?.();
          timers.set(m.id, t);
        }
      }
    }
    if (!sent && (runnerOnly || !interactive().length)) {
      const run = list('runner');
      // A soft lease (an interactive session's needs_input, a disconnected holder) does not hold an agent task back.
      const l = leases.get(thread.id);
      if (run.length && (!l || (isTask && l.state !== 'hard'))) sent = write(run, m, thread, 'runner');
    }
    if (sent && db.markDelivered(m.id)) {
      if (thread.status === 'queued') db.setStatus(thread.id, 'seen');
      onDelivered(thread.id);
    }
    return sent;
  }

  return {
    presence,
    count: () => agents.size,
    add(res, { id, mode, tasks = false }) {
      agents.set(res, { id, mode, tasks: !!tasks, connected_at: Date.now() });
      onPresence();
      // Waiting messages: never delivered, or offered to an interactive session that let the grace pass.
      for (const m of db.undeliveredMessages()) offerOne(m);
      if (mode === 'runner') {
        const now = Date.now();
        for (const [mid, o] of offered) {
          if (now - o.at < graceMs() || leases.get(o.thread_id)) continue;
          const msg = db.getMessages(o.thread_id).find((x) => x.id === mid);
          if (msg) offerOne(msg, { runnerOnly: true });
          offered.delete(mid);
        }
      }
    },
    remove(res) {
      const a = agents.get(res);
      agents.delete(res);
      if (a && ![...agents.values()].some((x) => x.id === a.id)) leases.agentGone(a.id);
      onPresence();
    },
    offer(messages) {
      for (const m of messages) offerOne(m);
    },
    ping() {
      const line = JSON.stringify({ type: 'ping', t: Date.now() }) + '\n';
      for (const [res] of agents) res.write(line);
    },
    send(mode, obj) {
      const line = JSON.stringify(obj) + '\n';
      for (const [res, a] of agents) if (!mode || a.mode === mode) res.write(line);
    },
    endAll() {
      for (const [res] of agents) res.end();
    },
  };
}
