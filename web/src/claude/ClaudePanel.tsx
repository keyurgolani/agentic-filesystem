// The Claude panel (Lagoon 2, COMPONENTS §13, mockup 07): Claude at work, not a message log. One header (the avatar,
// the conversation's title from the request, a status line: "Working · step 3 of 5", "Waiting for your approval",
// "Done", "Offline: requests wait in the queue"; History, New, Close). Messages: yours as a bubble with the attached
// items as chips; Claude's words as tight Markdown with paths as place-relative chips; Claude's work as a step list;
// plans as approval cards; Claude's questions as question cards; results with Undo. The composer: context chips, what
// Claude sees, the request, + to attach the open folder, the cost so far (only when API spend applies), Send.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AgentStep, Message, SpendV1, ThreadSummary } from '../api';
import { Icon, KindGlyph } from '../icons';
import { Button, ClaudeAvatar, ClaudeTag, IconButton, Popover, StepList, Tag, Thumb, type Anchor, type Step } from '../ui';
import { ActionProposalCard, ConsentCard, IntegrationKeyCard } from '../components/Cards';
import { deleteThread, entryMap, getState, openThread, reveal, sendMessage, set, setClaudeOpen, setFeature, undoPlan, useStore } from '../store';
import { baseName, fmtLong, fmtTime, placePath, timeAgo } from '../util';
import { ThreadQuestions } from '../shell/ThreadQuestions';
import { PlanCard } from './PlanCard';
import { ChatConsentCard, SeesChip } from './ChatConsent';
import { humanize, renderClaude } from './text';
import './claude.css';

const STATUS_LINE: Record<string, [string, 'run' | 'clay' | 'ok' | 'warn' | 'off' | 'bad']> = {
  queued: ['Queued: waiting for Claude to pick it up', 'off'],
  seen: ['Claude has it', 'run'],
  working: ['Working', 'run'],
  needs_input: ['Waiting for you', 'clay'],
  done: ['Done', 'ok'],
  failed: ['Couldn’t finish', 'bad'],
  undone: ['Undone', 'off'],
};

/** The header's status line: what Claude is doing in this conversation (or whether it's online). */
function StatusLine({ thread }: { thread?: ThreadSummary | null }) {
  const online = useStore((s) => s.agentOnline);
  const connected = useStore((s) => s.connected);
  if (!connected) return <span className="cl-status warn">Server unreachable: reconnecting</span>;
  if (!online && (!thread || ['queued', 'seen', 'working'].includes(thread.status))) return <span className="cl-status warn">Offline: requests wait in the queue</span>;
  if (!thread) return <span className="cl-status ok">Online</span>;
  const [text, tone] = STATUS_LINE[thread.status] ?? [thread.status, 'off'];
  const waitingPlan = thread.status === 'needs_input' && thread.last_action === 'proposal';
  return <span className={'cl-status ' + tone}>{waitingPlan ? 'Waiting for your approval' : text}</span>;
}

export function ClaudePanelV2({ onClose }: { onClose: () => void }) {
  const id = useStore((s) => s.openThread);
  const thread = useStore((s) => (id ? s.threads.find((t) => t.id === id) : null));
  const [hist, setHist] = useState<Anchor | null>(null);
  return (
    <div className="cl">
      <header className="cl-head">
        <ClaudeAvatar />
        <div className="tx">
          <h2 className="ui-ell" title={thread ? humanize(thread.title) : undefined}>
            {thread ? humanize(thread.title) : 'Ask Claude'}
          </h2>
          <StatusLine thread={thread} />
        </div>
        <IconButton
          icon="history"
          label="Conversations"
          size="sm"
          iconSize={18}
          aria-haspopup="dialog"
          onClick={(e) => {
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            setHist({ x: r.right - 340, y: r.bottom + 6, placement: 'below' });
          }}
        />
        <IconButton
          icon="plus"
          label="New conversation"
          size="sm"
          iconSize={18}
          onClick={() => {
            openThread(null);
            set((s) => ({ composerMode: 'new', composerFocus: s.composerFocus + 1 }));
          }}
        />
        <IconButton icon="x" label="Close" size="sm" iconSize={18} onClick={onClose} />
      </header>
      <Popover open={!!hist} anchor={hist} onClose={() => setHist(null)} label="Conversations" className="cl-hist">
        <History onPick={() => setHist(null)} />
      </Popover>
      {id ? <Thread id={id} /> : <Welcome />}
      <ThreadQuestions threadId={id} />
      <Composer />
    </div>
  );
}

function History({ onPick }: { onPick: () => void }) {
  const threads = useStore((s) => s.threads);
  const cur = useStore((s) => s.openThread);
  return (
    <div className="cl-hist-list">
      {threads.length === 0 && <p className="ui-muted" style={{ padding: 12, margin: 0 }}>No conversations yet.</p>}
      {threads.slice(0, 40).map((t) => (
        <button
          key={t.id}
          type="button"
          aria-current={t.id === cur ? 'true' : undefined}
          className={'cl-hist-row' + (t.id === cur ? ' on' : '') + (t.unread_for_user ? ' unread' : '')}
          onClick={() => (openThread(t.id), onPick())}
        >
          <span className="t ui-ell">{humanize(t.title)}</span>
          <span className="s">
            <span className="ui-ell">{STATUS_LINE[t.status]?.[0] ?? t.status}</span>
            <span className="ui-num">{timeAgo(t.updated_at)}</span>
          </span>
          {t.unread_for_user && <span className="dot" aria-label="unread" />}
        </button>
      ))}
    </div>
  );
}

function Welcome() {
  const cwd = useStore((s) => s.cwd);
  const threads = useStore((s) => s.threads).slice(0, 3);
  const go = (text: string) => set((s) => ({ composerDraft: text, composerFocus: s.composerFocus + 1 }));
  return (
    <div className="cl-body cl-welcome">
      <div className="hello">
        <ClaudeAvatar size="lg" />
        <h3>What should we do?</h3>
        <p>Ask about anything on your disks, or tell me what to tidy. I read first; nothing changes until you approve a plan, and every change can be undone.</p>
      </div>
      <div className="ideas">
        {cwd && (
          <button type="button" onClick={() => go(`Tidy up ${baseName(cwd)}: keep what matters together, and recycle junk.`)}>
            <Icon name="wand" size={16} /> Tidy up {baseName(cwd)}
          </button>
        )}
        {cwd && (
          <button type="button" onClick={() => go(`What's in ${baseName(cwd)}? A short summary, please.`)}>
            <Icon name="lines" size={16} /> Summarize {baseName(cwd)}
          </button>
        )}
        <button type="button" onClick={() => go('Find duplicate photos and tell me how much space they take.')}>
          <Icon name="image" size={16} /> Find duplicate photos
        </button>
      </div>
      {threads.length > 0 && (
        <div className="recent">
          <h4>Recent</h4>
          {threads.map((t) => (
            <button key={t.id} type="button" onClick={() => openThread(t.id)}>
              <span className="ui-ell">{humanize(t.title)}</span>
              <span className="ui-muted ui-num">{timeAgo(t.updated_at)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const sec = (a: number, b: number) => `${Math.max(0.1, (b - a) / 1000).toFixed((b - a) / 1000 < 10 ? 1 : 0)} s`;

/** Claude's work on a request from its step events (agent.step): what it looked at, read and wrote, in order. */
function eventSteps(m: Message, thread: ThreadSummary, answered: Message | undefined, events: AgentStep[]): { steps: Step[]; head: string; running: boolean; model: string | null } | null {
  const end = answered ? answered.created_at + 8000 : Infinity;
  const mine = events.filter((e) => e.at >= m.created_at - 1000 && e.at <= end);
  if (!mine.length) return null;
  const last = mine[mine.length - 1];
  const finished = last.kind === 'done' || last.kind === 'failed' || (!!answered && !['queued', 'seen', 'working'].includes(thread.status));
  const steps: Step[] = mine.map((e, i) => ({
    state: e.kind === 'failed' ? 'fail' : e.kind === 'wait' ? 'wait' : i === mine.length - 1 && !finished ? 'run' : 'done',
    text: e.title,
    time: sec(m.created_at, e.at),
  }));
  const mm = [...mine].reverse().find((e) => e.model)?.model;
  const model = mm ? `${mm.model}${mm.tier ? ` · ${mm.tier}` : ''}` : null;
  const total = sec(m.created_at, answered?.created_at ?? last.at);
  return {
    steps,
    head: finished ? `Worked on it in ${steps.length} step${steps.length === 1 ? '' : 's'} · ${total}` : `Working · ${last.title}`,
    running: !finished && thread.status !== 'failed',
    model,
  };
}

/** Claude's work on a request as steps: the step events when there are some, else the coarse states the queue reports. */
function workSteps(m: Message, thread: ThreadSummary, answered: Message | undefined): { steps: Step[]; head: string; running: boolean } {
  const steps: Step[] = [];
  const delivered = m.delivered_at;
  steps.push({ state: delivered ? 'done' : 'run', text: 'Sent to Claude', time: delivered ? sec(m.created_at, delivered) : undefined });
  const done = !!answered;
  const st = thread.status;
  if (delivered) steps.push({ state: done || st !== 'queued' ? 'done' : 'run', text: 'Picked up the request' });
  if (delivered && (st === 'working' || st === 'seen') && !done) steps.push({ state: 'run', text: 'Looking at the items and working on it' });
  if (done) steps.push({ state: 'done', text: answered!.action?.type === 'proposal' ? 'Wrote a plan' : 'Answered', time: sec(m.created_at, answered!.created_at) });
  if (!done && st === 'needs_input') steps.push({ state: 'wait', text: 'Waiting for your answer' });
  if (!done && st === 'failed') steps.push({ state: 'fail', text: 'Couldn’t finish this request' });
  const total = done ? sec(m.created_at, answered!.created_at) : null;
  return { steps, head: done ? `Worked on it in ${steps.length} steps · ${total}` : `Working · step ${steps.length} of ${steps.length + 1}`, running: !done && st !== 'failed' };
}

function WorkCard({ m, thread, answered }: { m: Message; thread: ThreadSummary; answered?: Message }) {
  const events = useStore((s) => s.threadSteps[thread.id]);
  const ev = useMemo(() => (events?.length ? eventSteps(m, thread, answered, events) : null), [events, m, thread, answered]);
  const { steps, head, running } = ev ?? workSteps(m, thread, answered);
  const [open, setOpen] = useState(running);
  useEffect(() => setOpen(running), [running]);
  return (
    <div className={'cl-work' + (running ? ' running' : '')}>
      <button type="button" className="hd" aria-expanded={open} onClick={() => setOpen(!open)}>
        {running ? <span className="ui-spin" aria-hidden="true" /> : <Icon name="check" size={14} />}
        <span className="ui-ell">{head}</span>
        {ev?.model && <span className="cl-work-model ui-num">{ev.model}</span>}
        <Icon name={open ? 'chevronUp' : 'chevronDown'} size={14} />
      </button>
      {open && <StepList steps={steps} />}
    </div>
  );
}

function Thread({ id }: { id: number }) {
  const thread = useStore((s) => s.threads.find((t) => t.id === id));
  const messages = useStore((s) => s.threadData[id]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [confirm, setConfirm] = useState(false);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages?.length, id]);
  // For each request: the next reply from Claude (the end of its work).
  const replies = useMemo(() => {
    const m = new Map<number, Message | undefined>();
    if (!messages) return m;
    messages.forEach((x, i) => {
      if (x.role !== 'user') return;
      m.set(x.id, messages.slice(i + 1).find((y) => y.role === 'claude'));
    });
    return m;
  }, [messages]);
  return (
    <div
      className="cl-body"
      ref={scrollRef}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
    >
      {!messages && <div className="ui-skel" style={{ height: 80, margin: 16 }} aria-hidden="true" />}
      {messages?.map((m, i) => (
        <div key={m.id}>
          <MessageView m={m} />
          {m.role === 'user' && thread && (i === messages.length - 1 || replies.get(m.id)) && (m.action == null || ['chat', 'organize', 'summarize', 'agent_task', 'consent'].includes(m.action.type)) && (
            <WorkCard m={m} thread={thread} answered={replies.get(m.id)} />
          )}
        </div>
      ))}
      {thread && (
        <div className="cl-thread-foot">
          {confirm ? (
            <>
              <span className="ui-muted">Delete this conversation for good?</span>
              <Button size="xs" variant="danger" onClick={() => void deleteThread(id)}>
                Delete
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setConfirm(false)}>
                Keep
              </Button>
            </>
          ) : (
            <button type="button" className="v2-link" onClick={() => setConfirm(true)}>
              Delete conversation
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function revealPath(p: string) {
  setFeature('files');
  reveal(p);
}

const MessageView = memo(function MessageView({ m }: { m: Message }) {
  const html = useMemo(() => (m.role === 'claude' ? renderClaude(m.text) : ''), [m.role, m.text]);
  if (m.role === 'system') {
    if (m.action?.type === 'consent_request')
      return (
        <div className="cl-sys">
          <ConsentCard installId={m.action.install} />
        </div>
      );
    if (m.action?.type === 'integration_key')
      return (
        <div className="cl-sys">
          <p>{humanize(m.text.split('. ')[0])}.</p>
          <IntegrationKeyCard id={m.action.integration} />
        </div>
      );
    if (m.action?.type === 'plan_status') return <ResultLine m={m} planId={m.action.plan} />;
    return (
      <div className="cl-sys">
        <p>{humanize(m.text)}</p>
      </div>
    );
  }
  if (m.role === 'claude')
    return (
      <div className="cl-msg from-claude">
        <ClaudeAvatar size="sm" />
        <div className="col">
          {m.text.trim() && (
            <div
              className="cl-md"
              dangerouslySetInnerHTML={{ __html: html }}
              onClick={(e) => {
                const t = (e.target as HTMLElement).closest<HTMLElement>('.path-link');
                if (t?.dataset.path) revealPath(t.dataset.path);
              }}
            />
          )}
          {m.action?.type === 'proposal' && <PlanCard planId={m.action.plan} threadId={m.thread_id} />}
          {m.action?.type === 'content_consent' && <ChatConsentCard thread={m.thread_id} requestId={m.action.request} />}
          {m.action?.type === 'action_proposal' && <ActionProposalCard planId={m.action.plan} />}
          <span className="when ui-num" title={fmtLong(m.created_at)}>
            {fmtTime(m.created_at)}
          </span>
        </div>
      </div>
    );
  // A task of the organization's agent work queue, started from its card: the app's line, not a message you typed.
  if (m.action?.type === 'agent_task')
    return (
      <div className="cl-sys cl-task">
        <ClaudeTag icon="spark">Task for Claude</ClaudeTag>
        <p>{humanize(m.text.replace(/ Read it with afs task show t[0-9a-f]{12}$/, ''))}</p>
      </div>
    );
  const a = m.action && m.action.type !== 'chat' ? m.action : null;
  return (
    <div className="cl-msg from-you">
      <div className="bubble">
        {a && <Tag icon={a.type === 'trash' ? 'trash' : a.type === 'rename' ? 'pencil' : a.type === 'move' ? 'move' : a.type === 'organize' ? 'wand' : a.type === 'consent' ? 'eye' : 'spark'}>{ACTION_WORD[a.type] ?? a.type}</Tag>}
        <p>{humanize(m.text)}</p>
        {m.selection.length > 0 && (
          <span className="ctx">
            {m.selection.slice(0, 4).map((p) => (
              <button key={p} type="button" className="ui-obj" title={p} onClick={() => revealPath(p)}>
                <Icon name={entryMap.get(p)?.type === 'dir' ? 'folder' : 'file'} size={12} />
                {baseName(p)}
              </button>
            ))}
            {m.selection.length > 4 && <span className="ui-muted">+{m.selection.length - 4}</span>}
          </span>
        )}
      </div>
      <span className="when ui-num" title={m.delivered_at ? `Delivered ${fmtLong(m.delivered_at)}` : 'Not yet delivered to Claude'}>
        {fmtTime(m.created_at)} {m.delivered_at ? '· delivered' : '· waiting'}
      </span>
    </div>
  );
});
const ACTION_WORD: Record<string, string> = { move: 'Move', copy: 'Copy', rename: 'Rename', mkdir: 'New folder', trash: 'Recycle', organize: 'Organize', apply_plan: 'Plan', summarize: 'Summarize', answer: 'Answer', agent_task: 'Task', consent: 'Your answer' };

/** The composer's cost line: what this conversation's background runs spent (only when spend applies). */
function costLine(sp: SpendV1 | undefined): { text: string; title: string } | null {
  if (!sp || !(sp.spent.runs ?? 0)) return null;
  const usd = sp.spent.usd ?? 0;
  const tok = (sp.spent.tokens_in ?? 0) + (sp.spent.tokens_out ?? 0);
  if (usd > 0)
    return {
      text: `$${usd < 1 ? usd.toFixed(3) : usd.toFixed(2)} so far`,
      title: sp.api_equivalent ? 'What the background agent’s runs here would cost at API prices (your plan’s usage, not a bill)' : 'What the background agent’s runs here cost',
    };
  return tok ? { text: `${tok.toLocaleString()} tokens so far`, title: 'The chosen agent reports tokens, not money' } : null;
}

/** The applier's result for a plan: one line, with Undo while it can be undone. */
function ResultLine({ m, planId }: { m: Message; planId: string }) {
  const [p, setP] = useState<{ undoable?: boolean; undo_online?: boolean; undo_requested?: boolean; state: string } | null>(null);
  useEffect(() => {
    let live = true;
    fetch(`/api/v1/plans/${planId}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => live && d?.plan && setP(d.plan))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [planId, m.id]);
  const ok = p?.state === 'applied' || p?.state === 'partial';
  return (
    <div className={'cl-result' + (ok ? ' ok' : '')}>
      <Icon name={ok ? 'circleCheck' : p?.state === 'undone' ? 'undo' : 'info'} size={16} weight={ok ? 'fill' : 'regular'} />
      <span className="tx">{humanize(m.text)}</span>
      {p?.undoable && (
        <Button size="xs" variant="ghost" icon="undo" disabled={!p.undo_online || p.undo_requested} onClick={() => void undoPlan(planId, m.thread_id)}>
          Undo
        </Button>
      )}
    </div>
  );
}

function Composer() {
  const selection = useStore((s) => s.selection);
  const cwd = useStore((s) => s.cwd);
  const openId = useStore((s) => s.openThread);
  const mode = useStore((s) => s.composerMode);
  const focusTick = useStore((s) => s.composerFocus);
  const draft = useStore((s) => s.composerDraft);
  const online = useStore((s) => s.agentOnline);
  const spend = useStore((s) => (openId ? s.threadSpend[openId] : undefined));
  const cost = openId ? costLine(spend) : null;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [withFolder, setWithFolder] = useState(true);
  const ta = useRef<HTMLTextAreaElement>(null);
  const effectiveMode = openId ? mode : 'new';
  useEffect(() => {
    if (focusTick) setTimeout(() => ta.current?.focus(), 30);
  }, [focusTick]);
  useEffect(() => {
    if (draft == null) return;
    setText(draft);
    set({ composerDraft: null });
    setTimeout(() => ta.current?.focus(), 30);
  }, [draft]);
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 6 * 20 + 16) + 'px';
  }, [text]);
  const items = [...selection];
  const folderChip = items.length === 0 && withFolder && cwd ? cwd : null;
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    // The open folder goes with the request as context when nothing is selected (its chip says so).
    if (folderChip && !getState().selection.size) set({ selection: new Set([folderChip]) });
    const ok = await sendMessage(text.trim(), { type: 'chat' }, { mode: effectiveMode, fromChat: true });
    setBusy(false);
    if (ok) setText('');
  };
  const remove = (p: string) =>
    set((s) => {
      const sel = new Set(s.selection);
      sel.delete(p);
      return { selection: sel };
    });
  return (
    <div className="cl-composer">
      <div className="ctx">
        {items.slice(0, 5).map((p) => {
          const e = entryMap.get(p);
          return (
            <span key={p} className="ui-chip" title={placePath(p)}>
              {e && e.type !== 'dir' ? <Thumb path={p} kind={e.kind} ext={e.ext} mtime={e.mtime} size={14} glyph={14} /> : <KindGlyph kind="folder" size={14} />}
              <span className="ui-ell">{baseName(p)}</span>
              <button type="button" className="x" aria-label={`Remove ${baseName(p)}`} onClick={() => remove(p)}>
                <Icon name="x" size={11} />
              </button>
            </span>
          );
        })}
        {items.length > 5 && <span className="ui-chip">+{items.length - 5}</span>}
        {folderChip && (
          <span className="ui-chip" title={placePath(folderChip)}>
            <KindGlyph kind="folder" size={14} />
            <span className="ui-ell">{baseName(folderChip) || folderChip}</span>
            <button type="button" className="x" aria-label="Don’t include the open folder" onClick={() => setWithFolder(false)}>
              <Icon name="x" size={11} />
            </button>
          </span>
        )}
        <SeesChip thread={openId && effectiveMode === 'continue' ? openId : null} />
      </div>
      <textarea
        ref={ta}
        value={text}
        rows={1}
        aria-label="Message Claude"
        placeholder={items.length ? `Ask about ${items.length === 1 ? baseName(items[0]) : `these ${items.length}`}, or say what to do…` : 'Ask for changes, or say what to keep…'}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            setClaudeOpen(false);
          }
        }}
      />
      <div className="foot">
        <IconButton icon="plus" label={cwd ? `Attach ${baseName(cwd)}` : 'Attach the open folder'} size="sm" onClick={() => setWithFolder(true)} disabled={!cwd} />
        {openId && (
          <label className="cont">
            <input type="checkbox" className="ui-check" checked={effectiveMode === 'continue'} onChange={(e) => set({ composerMode: e.target.checked ? 'continue' : 'new' })} />
            In this conversation
          </label>
        )}
        <span className="sp" />
        {cost && (
          <span className="cl-cost ui-num" title={cost.title}>
            {cost.text}
          </span>
        )}
        <button type="button" className="send" disabled={!text.trim() || busy} onClick={() => void send()} aria-label={online ? 'Send (Enter)' : 'Queue (Enter): Claude is offline'} title={online ? 'Send (Enter; Shift+Enter for a new line)' : 'Claude is offline: the request waits in the queue'}>
          {busy ? <span className="ui-spin" /> : <Icon name="arrowRight" size={16} />}
        </button>
      </div>
    </div>
  );
}
