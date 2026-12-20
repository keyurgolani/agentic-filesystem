import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import type { Action, Message, Status } from '../api';
import { ClaudeMark, Icon, KindIcon } from '../icons';
import { ActionProposalCard, ConsentCard, IntegrationKeyCard, ProposalCard } from './Cards';
import { api } from '../api';
import { askClaude, deleteThread, entryMap, openThread, planEvents, reveal, sendMessage, set, setClaudeOpen, setFeature, toast, undoPlan, useStore } from '../store';
import { ctxProps, openMenu, type MGroups } from '../menu';
import { openJob } from '../photos/pstore';
import { openFilesOrganizer } from '../organize/fstore';
import { baseName, copyText, fmtLong, fmtTime, modKey, shortPath, timeAgo } from '../util';

const STATUS_LABEL: Record<Status, string> = {
  queued: 'Queued',
  seen: 'Seen',
  working: 'Working',
  needs_input: 'Needs you',
  done: 'Done',
  failed: 'Failed',
  undone: 'Undone',
};

export function StatusPill({ status, dot }: { status: Status; dot?: boolean }) {
  if (dot) return <span className={`status-dot st-${status}`} title={STATUS_LABEL[status]} />;
  return (
    <span className={`status-pill st-${status}`}>
      <span className="pill-dot" />
      {STATUS_LABEL[status]}
    </span>
  );
}

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

export function renderMarkdown(text: string): string {
  const html = DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true, breaks: true }) as string);
  // NAS paths in inline code become links that reveal the item.
  return html.replace(/<code>(\/mnt\/nas\/[^<]*)<\/code>/g, '<code class="path-link" title="Show in browser">$1</code>');
}

export function ClaudePanel() {
  const open = useStore((s) => s.claudeOpen);
  const isMobile = useStore((s) => s.isMobile);
  const openId = useStore((s) => s.openThread);
  return (
    <>
      {isMobile && open && <div className="drawer-scrim" onClick={() => setClaudeOpen(false)} />}
      <aside className={'claude' + (open ? ' open' : '')} aria-label="Claude" aria-hidden={!open}>
        <header className="claude-head">
          <span className="claude-avatar lg">
            <ClaudeMark size={15} />
          </span>
          <div className="claude-id">
            <h2>Claude</h2>
            <Presence />
          </div>
          <button className="icon-btn sm" title="Hide panel" onClick={() => setClaudeOpen(false)}>
            <Icon name={isMobile ? 'x' : 'panelRight'} />
          </button>
        </header>
        {openId ? <ThreadView id={openId} /> : <ThreadList />}
        <Composer />
      </aside>
    </>
  );
}

export function Presence() {
  const online = useStore((s) => s.agentOnline);
  const connected = useStore((s) => s.connected);
  if (!connected)
    return (
      <span className="presence off" title="Reconnecting to the server">
        <span className="presence-dot" />
        Server unreachable
      </span>
    );
  return (
    <span className={'presence' + (online ? ' on' : ' off')} title={online ? 'A Claude session is listening for requests' : 'Requests wait in the queue until a Claude session connects'}>
      <span className="presence-dot" />
      {online ? 'Claude is online' : 'Claude is offline: requests wait in the queue'}
    </span>
  );
}

/** One conversation: the sidebar row and the thread header share this menu. */
export function threadMenu(t: { id: number; title: string; unread_for_user?: boolean | number }): MGroups {
  return [
    [
      { label: 'Open', icon: 'chat', run: () => openThread(t.id) },
      ...(t.unread_for_user
        ? [{ label: 'Mark as read', icon: 'check', run: () => (set((s) => ({ threads: s.threads.map((x) => (x.id === t.id ? { ...x, unread_for_user: false } : x)) })), void api.markRead(t.id).catch(() => {})) }]
        : []),
      { label: 'Copy title', icon: 'clipboard', run: () => toast(copyText(t.title) ? 'Title copied' : 'Could not copy', { tone: 'ok', ms: 2000 }) },
      { label: `Copy reference (thread ${t.id})`, icon: 'clipboard', run: () => toast(copyText(`thread ${t.id}`) ? 'Copied' : 'Could not copy', { tone: 'ok', ms: 2000 }) },
    ],
    [{ label: 'Delete conversation', icon: 'trash', danger: true, run: () => window.confirm(`Delete “${t.title}”? This cannot be undone.`) && void deleteThread(t.id) }],
  ];
}

const copied = (ok: boolean, what = 'Copied') => toast(ok ? what : 'Could not copy', { tone: ok ? 'ok' : 'warn', ms: 2000 });

/** A path inside a message: reveal it, copy it, or ask about it. */
function pathMenu(p: string): MGroups {
  return [
    [
      { label: 'Show in Files', icon: 'open', run: () => (setFeature('files'), reveal(p)) },
      { label: 'Copy path', icon: 'clipboard', run: () => copied(copyText(p), 'Path copied') },
      { label: 'Ask Claude about this…', icon: 'chat', run: () => askClaude([p]) },
    ],
  ];
}

/** Right-click on rendered Markdown: a path link gets the path menu, anything else the message menu. */
function mdContext(e: React.MouseEvent, m: Message) {
  const t = e.target as HTMLElement;
  e.preventDefault();
  e.stopPropagation();
  if (t.classList.contains('path-link')) openMenu(e, pathMenu(t.textContent ?? ''), shortPath(t.textContent ?? '', 2));
  else openMenu(e, messageMenu(m), m.role === 'claude' ? 'Claude' : 'You');
}

const quoteBus = new Set<(text: string) => void>();

function messageMenu(m: Message): MGroups {
  const sel = typeof window !== 'undefined' ? String(window.getSelection() ?? '').trim() : '';
  const g: MGroups = [
    [
      ...(sel ? [{ label: 'Copy selection', icon: 'clipboard', run: () => copied(copyText(sel)) }] : []),
      { label: m.role === 'claude' ? 'Copy as Markdown' : 'Copy text', icon: 'clipboard', run: () => copied(copyText(m.text)) },
      { label: 'Quote in reply', icon: 'chat', run: () => quoteBus.forEach((fn) => fn((sel || m.text).split('\n').map((l) => '> ' + l).join('\n') + '\n\n')) },
    ],
  ];
  if (m.selection.length)
    g.push([
      { label: m.selection.length === 1 ? 'Show the attached item' : `Show the ${m.selection.length} attached items`, icon: 'open', run: () => (setFeature('files'), reveal(m.selection[0])) },
      { label: m.selection.length === 1 ? 'Copy its path' : 'Copy their paths', icon: 'clipboard', run: () => copied(copyText(m.selection.join('\n')), 'Paths copied') },
    ]);
  return g;
}

export function ThreadList() {
  const threads = useStore((s) => s.threads);
  const loaded = useStore((s) => s.threadsLoaded);
  return (
    <div className="threads">
      <div className="threads-head">
        <h3>Conversations</h3>
        <button
          className="btn sm ghost"
          onClick={() => {
            openThread(null);
            set((s) => ({ composerFocus: s.composerFocus + 1 }));
          }}
        >
          <Icon name="plus" size={13} /> New
        </button>
      </div>
      <div className="threads-scroll">
        {threads.map((t) => (
          <button key={t.id} className={'thread-item' + (t.unread_for_user ? ' unread' : '')} onClick={() => openThread(t.id)} {...ctxProps(() => threadMenu(t), t.title)}>
            <span className="ti-top">
              <span className="ti-title">{t.title}</span>
              <span className="ti-time mono">{timeAgo(t.updated_at)}</span>
            </span>
            <span className="ti-bottom">
              <StatusPill status={t.status} />
              <span className="ti-preview">
                {t.last_message ? (t.last_message.role === 'claude' ? 'Claude: ' : '') + t.last_message.text.replace(/\s+/g, ' ') : ''}
              </span>
              {t.unread_for_user && <span className="unread-dot" />}
            </span>
          </button>
        ))}
        {loaded && threads.length === 0 && (
          <div className="threads-empty">
            <div className="te-mark">
              <ClaudeMark size={22} />
            </div>
            <p>Select files or folders, then ask Claude a question or tell it what to do.</p>
            <ul>
              <li>Drag items onto a folder to move them; hold {modKey === '⌘' ? 'Option' : 'Alt'} to copy.</li>
              <li>Right-click for rename, new folder, recycle and organize.</li>
              <li>Changes are plans you approve; Claude answers questions here.</li>
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

export function ThreadView({ id }: { id: number }) {
  const thread = useStore((s) => s.threads.find((t) => t.id === id));
  const messages = useStore((s) => s.threadData[id]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const stick = useRef(true);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages?.length, id]);
  useEffect(() => setConfirmDelete(false), [id]);

  return (
    <div className="thread">
      <div className="thread-head">
        <button className="icon-btn sm" title="All conversations" onClick={() => openThread(null)}>
          <Icon name="back" />
        </button>
        <div className="thread-title" {...(thread ? ctxProps(() => threadMenu(thread), thread.title) : {})}>
          <span className="tt-text" title={thread?.title}>
            {thread?.title ?? 'Conversation'}
          </span>
          {thread && <StatusPill status={thread.status} />}
        </div>
        {confirmDelete ? (
          <button className="btn sm danger" onClick={() => void deleteThread(id)} onBlur={() => setConfirmDelete(false)} autoFocus>
            Delete
          </button>
        ) : (
          <button className="icon-btn sm" title="Delete conversation" onClick={() => setConfirmDelete(true)}>
            <Icon name="trash" />
          </button>
        )}
      </div>
      <div
        className="messages"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {!messages && (
          <div className="messages-loading">
            <span className="spinner" />
          </div>
        )}
        {messages?.map((m) => <MessageView key={m.id} m={m} />)}
        {thread && (thread.status === 'queued' || thread.status === 'seen' || thread.status === 'working') && messages && messages[messages.length - 1]?.role === 'user' && (
          <div className={'typing st-' + thread.status}>
            <span className="typing-dots">
              <i />
              <i />
              <i />
            </span>
            {thread.status === 'queued' ? 'Waiting for Claude to pick this up' : thread.status === 'seen' ? 'Claude has seen this' : 'Claude is working on it'}
          </div>
        )}
      </div>
    </div>
  );
}

async function openPlanSource(planId: string) {
  try {
    const r = await fetch(`/api/photos/plans/${planId}`);
    const j = await r.json();
    if (j.plan?.organizer === 'photos' && j.plan.job_id) {
      setFeature('photos');
      openJob(j.plan.job_id);
    } else if (j.plan?.organizer === 'files') void openFilesOrganizer(j.plan.folder);
  } catch {
    /* ignore */
  }
}

const ACTION_ICON: Record<string, string> = { move: 'move', copy: 'copy', rename: 'pencil', mkdir: 'folderPlus', trash: 'trash', organize: 'wand', apply_plan: 'sparkle', summarize: 'lines', answer: 'question', proposal: 'sparkle', action_proposal: 'sparkle', consent_request: 'key' };
const ACTION_VERB: Record<string, string> = { move: 'Move', copy: 'Copy', rename: 'Rename', mkdir: 'New folder', trash: 'Recycle', organize: 'Organize', apply_plan: 'Plan', summarize: 'Summarize', answer: 'Answer', proposal: 'Plan', action_proposal: 'Send', consent_request: 'Download' };

function actionTarget(a: Action): string {
  switch (a.type) {
    case 'move':
    case 'copy':
      return '→ ' + shortPath(a.dest, 2);
    case 'rename':
      return '→ ' + a.newName;
    case 'mkdir':
      return a.name;
    case 'trash':
      return `${a.sources.length} item${a.sources.length > 1 ? 's' : ''}`;
    case 'organize':
      return shortPath(a.folder, 2);
    case 'apply_plan':
      return `${a.organizer} · ${a.plan} · ${Object.values(a.counts).reduce((x, y) => x + y, 0)} files`;
    case 'answer':
      return a.state === 'answered' ? `question ${a.question}` : `${a.state} · question ${a.question}`;
    case 'proposal':
    case 'action_proposal':
      return a.plan;
    case 'consent_request':
      return a.entry;
    case 'summarize':
      return `${a.mode === 'selected' ? `${a.paths.length} item${a.paths.length > 1 ? 's' : ''}` : `${a.mode} in ${shortPath(a.paths[0], 1)}`}${a.recursive ? ' · recursive' : ''}`;
    default:
      return '';
  }
}

interface PlanState {
  state: string;
  undoable?: boolean;
  undo_requested?: boolean;
  undo_online?: boolean;
}

/** Under the applier's status line: Undo for an applied plan (the applier service puts it back). */
function PlanStatusLine({ planId, threadId }: { planId: string; threadId: number }) {
  const [p, setP] = useState<PlanState | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch(`/api/v1/plans/${planId}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { plan?: PlanState } | null) => alive && d?.plan && setP(d.plan))
        .catch(() => {});
    void load();
    const on = (e: { id: string }) => e.id === planId && void load();
    planEvents.add(on);
    return () => {
      alive = false;
      planEvents.delete(on);
    };
  }, [planId]);
  if (!p?.undoable) return null;
  const waiting = busy || p.undo_requested;
  return (
    <div className="msg-actions">
      <button
        className="btn sm"
        disabled={waiting || !p.undo_online}
        title={p.undo_online ? 'Put everything this plan moved back where it was' : `The applier service is not running: on the host, afs-apply undo ${planId}`}
        onClick={async () => {
          setBusy(true);
          await undoPlan(planId, threadId);
          setBusy(false);
        }}
      >
        {waiting ? <span className="spinner xs" /> : <Icon name="undo" size={12} />} {waiting ? 'Undoing…' : 'Undo'}
      </button>
    </div>
  );
}

const MessageView = memo(function MessageView({ m }: { m: Message }) {
  const [showPaths, setShowPaths] = useState(m.selection.length <= 3);
  const html = useMemo(() => (m.role === 'claude' ? renderMarkdown(m.text) : ''), [m.role, m.text]);
  if (m.role === 'system') {
    if (m.action?.type === 'consent_request')
      return (
        <div className="msg msg-system">
          <ConsentCard installId={m.action.install} />
        </div>
      );
    if (m.action?.type === 'integration_key')
      return (
        <div className="msg msg-system">
          <div>{m.text.split('. ')[0]}.</div>
          <IntegrationKeyCard id={m.action.integration} />
        </div>
      );
    if (m.action?.type === 'plan_status')
      return (
        <div className="msg msg-system">
          {m.text}
          <PlanStatusLine planId={m.action.plan} threadId={m.thread_id} />
        </div>
      );
    return <div className="msg msg-system">{m.text}</div>;
  }
  if (m.role === 'claude')
    return (
      <div className="msg msg-claude">
        <div className="msg-meta">
          <span className="claude-avatar sm">
            <ClaudeMark size={11} />
          </span>
          Claude <span className="msg-time mono" title={fmtLong(m.created_at)}>{fmtTime(m.created_at)}</span>
        </div>
        <div
          className="md"
          dangerouslySetInnerHTML={{ __html: html }}
          onContextMenu={(e) => mdContext(e, m)}
          onClick={(e) => {
            const t = e.target as HTMLElement;
            if (t.classList.contains('path-link')) (setFeature('files'), reveal(t.textContent ?? ''));
          }}
        />
        {m.action?.type === 'proposal' && <ProposalCard planId={m.action.plan} />}
        {m.action?.type === 'action_proposal' && <ActionProposalCard planId={m.action.plan} />}
      </div>
    );
  const a = m.action && m.action.type !== 'chat' ? m.action : null;
  const planHtml = a?.type === 'apply_plan' ? renderMarkdown(m.text) : '';
  return (
    <div className="msg msg-user">
      <div className="msg-meta">
        You <span className="msg-time mono" title={fmtLong(m.created_at)}>{fmtTime(m.created_at)}</span>
        <span className={'delivery' + (m.delivered_at ? ' ok' : '')} title={m.delivered_at ? `Delivered ${fmtLong(m.delivered_at)}` : 'Not yet delivered to Claude'}>
          <Icon name={m.delivered_at ? 'check' : 'clock'} size={11} />
        </span>
      </div>
      <div className="bubble" {...ctxProps(() => messageMenu(m), 'You')}>
        {a && (
          <div
            className={'action-chip act-' + a.type + (a.type === 'apply_plan' ? ' clickable' : '')}
            role={a.type === 'apply_plan' ? 'button' : undefined}
            title={a.type === 'apply_plan' ? 'Open the organizer this plan came from' : undefined}
            onClick={a.type === 'apply_plan' ? () => void openPlanSource(a.plan) : undefined}
          >
            <Icon name={ACTION_ICON[a.type]} size={12} />
            <b>{ACTION_VERB[a.type]}</b>
            <span className="mono">{actionTarget(a)}</span>
          </div>
        )}
        {a?.type === 'apply_plan' ? (
          <div
            className="bubble-text md"
            dangerouslySetInnerHTML={{ __html: planHtml }}
            onContextMenu={(e) => mdContext(e, m)}
            onClick={(e) => {
              const t = e.target as HTMLElement;
              if (t.classList.contains('path-link')) (setFeature('files'), reveal(t.textContent ?? ''));
            }}
          />
        ) : (
          <div className="bubble-text">{m.text}</div>
        )}
        {m.selection.length > 0 && (
          <div className="attached">
            <button className="attached-toggle" onClick={() => setShowPaths(!showPaths)}>
              <Icon name="chevron" size={10} className={showPaths ? 'rot' : ''} />
              {m.selection.length} attached item{m.selection.length > 1 ? 's' : ''}
            </button>
            {showPaths && (
              <ul className="attached-list">
                {m.selection.slice(0, 200).map((p) => (
                  <li key={p}>
                    <button className="mono" onClick={() => (setFeature('files'), reveal(p))} title={`Show ${p}`} {...ctxProps(() => pathMenu(p), shortPath(p, 2))}>
                      {p}
                    </button>
                  </li>
                ))}
                {m.selection.length > 200 && <li className="muted">…and {m.selection.length - 200} more</li>}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

export function Composer() {
  const selection = useStore((s) => s.selection);
  const openId = useStore((s) => s.openThread);
  const mode = useStore((s) => s.composerMode);
  const focusTick = useStore((s) => s.composerFocus);
  const online = useStore((s) => s.agentOnline);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const effectiveMode = openId ? mode : 'new';

  useEffect(() => {
    if (focusTick) setTimeout(() => ta.current?.focus(), 30);
  }, [focusTick]);
  useEffect(() => {
    const onQuote = (q: string) => {
      setText((t) => (t ? t.replace(/\s*$/, '\n\n') : '') + q);
      setTimeout(() => ta.current?.focus(), 30);
    };
    quoteBus.add(onQuote);
    return () => void quoteBus.delete(onQuote);
  }, []);

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 180) + 'px';
  }, [text]);

  const items = [...selection];
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    const ok = await sendMessage(text.trim(), { type: 'chat' }, { mode: effectiveMode, fromChat: true });
    setBusy(false);
    if (ok) setText('');
  };

  return (
    <div className="composer">
      <div className={'chips' + (items.length ? '' : ' empty')}>
        {items.slice(0, 8).map((p) => {
          const e = entryMap.get(p);
          return (
            <span
              key={p}
              className="chip"
              title={p}
              {...ctxProps(
                () => [
                  [
                    {
                      label: 'Remove from the message',
                      icon: 'x',
                      run: () =>
                        set((s) => {
                          const sel = new Set(s.selection);
                          sel.delete(p);
                          return { selection: sel };
                        }),
                    },
                    { label: 'Remove all', icon: 'x', run: () => set({ selection: new Set() }) },
                  ],
                  ...pathMenu(p),
                ],
                baseName(p),
              )}
            >
              <KindIcon kind={e?.kind ?? 'other'} size={14} />
              <span className="chip-name">{baseName(p)}</span>
              <button
                aria-label={`Remove ${baseName(p)}`}
                onClick={() =>
                  set((s) => {
                    const sel = new Set(s.selection);
                    sel.delete(p);
                    return { selection: sel };
                  })
                }
              >
                <Icon name="x" size={10} />
              </button>
            </span>
          );
        })}
        {items.length > 8 && <span className="chip more">+{items.length - 8} more</span>}
        {items.length === 0 && <span className="chips-hint">No items attached. Select files to include them.</span>}
      </div>
      <textarea
        ref={ta}
        value={text}
        rows={2}
        placeholder={items.length ? `Ask about ${items.length === 1 ? baseName(items[0]) : `these ${items.length} items`}, or tell Claude what to do…` : 'Message Claude…'}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <div className="composer-foot">
        <div className="seg sm" role="radiogroup" aria-label="Conversation">
          <button role="radio" aria-checked={effectiveMode === 'new'} className={effectiveMode === 'new' ? 'on' : ''} onClick={() => set({ composerMode: 'new' })}>
            New conversation
          </button>
          <button
            role="radio"
            aria-checked={effectiveMode === 'continue'}
            className={effectiveMode === 'continue' ? 'on' : ''}
            disabled={!openId}
            title={openId ? undefined : 'Open a conversation to continue it'}
            onClick={() => set({ composerMode: 'continue' })}
          >
            Continue this one
          </button>
        </div>
        <button className="btn primary send" disabled={!text.trim() || busy} onClick={() => void send()} title={`Send (${modKey}↵)`}>
          <Icon name="send" size={14} />
          <span>{online ? 'Send' : 'Queue'}</span>
        </button>
      </div>
    </div>
  );
}
