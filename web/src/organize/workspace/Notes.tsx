// Refine with Claude (WP-R1, PRODUCT.md §4.3, mockup 12): notes for Claude on a node or on the whole proposal. A note
// is saved at once (pending) and waits; Revise sends the pending ones together (one message to Claude, an interactive
// session first, the background agent after its grace period). Claude's reply is the next revision with a short summary,
// shown here in clay with the spark; the notes it answers are resolved. Direct edits never wait for Claude.
import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { ClaudeMark, Icon } from '../../icons';
import { Button, Chip, Segmented } from '../../ui';
import { snappy, fade, useReduced } from '../../motion';
import { toast, useStore } from '../../store';
import { orgAction, type Organization } from '../../shell/v2store';
import { act, postJ, setOrg } from './api';
import { ClaudeWork } from './ClaudeWork';

type Comment = Organization['comments'][number] & { label?: string | null; sent_at?: number };

const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** The revision switcher of the header: "Revision 1 | Revision 2 · latest" and Compare (the diff to the previous one). */
export function RevisionSwitch({ org, shown, onShow, compare, onCompare }: { org: Organization; shown: number; onShow: (n: number) => void; compare: boolean; onCompare: (v: boolean) => void }) {
  const revs = org.revisions.slice(-4);
  if (revs.length < 2) return null;
  const latest = org.revisions.at(-1)!.n;
  return (
    <div className="ws-revs">
      <Segmented
        label="Revision shown"
        value={String(shown)}
        onChange={(v) => onShow(Number(v))}
        options={revs.map((r) => ({ value: String(r.n), label: r.n === latest ? `Revision ${r.n} · latest` : `Revision ${r.n}` }))}
      />
      <Button size="sm" variant={compare ? 'secondary' : 'ghost'} icon="columns" aria-pressed={compare} onClick={() => onCompare(!compare)}>
        Compare
      </Button>
    </div>
  );
}

export function NotesRail({ org, node, onClearNode, focusKey }: { org: Organization; node?: { id: string; label: string } | null; onClearNode?: () => void; focusKey?: number }) {
  const reduced = useReduced();
  const online = useStore((s) => s.agentOnline);
  const comments = org.comments as Comment[];
  const pending = comments.filter((c) => c.state === 'pending');
  const done = comments.filter((c) => c.state === 'resolved').length;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (focusKey) ta.current?.focus();
  }, [focusKey]);
  const refining = org.state === 'refining';
  const add = async () => {
    const t = text.trim();
    if (!t) return null;
    setBusy(true);
    const r = await act(() => postJ<{ organization: Organization }>(`/api/v1/organizations/${org.id}/comments`, { text: t, node: node?.id ?? null, label: node?.label ?? null }), 'Couldn’t save the note');
    setBusy(false);
    if (r) {
      setOrg(r.organization);
      setText('');
    }
    return r;
  };
  const revise = async () => {
    if (text.trim() && !(await add())) return;
    setBusy(true);
    const r = await orgAction(org.id, 'revise', {});
    setBusy(false);
    if (r) toast(online ? 'Sent to Claude' : 'Saved for Claude', { tone: 'info', detail: online ? `Claude is writing revision ${(org.revisions.at(-1)?.n ?? 1) + 1}. You can keep editing meanwhile.` : 'Claude is offline: your notes wait, and it picks them up when it connects.' });
  };
  const remove = async (c: Comment) => {
    const r = await act(() => postJ<{ organization: Organization }>(`/api/v1/organizations/${org.id}/comments`, { id: c.id, delete: true }), 'Couldn’t delete the note');
    if (r) setOrg(r.organization);
  };
  // The conversation: notes in order, Claude's revisions between them.
  const items: ({ kind: 'note'; c: Comment; at: number } | { kind: 'rev'; r: Organization['revisions'][number]; at: number })[] = [
    ...comments.map((c) => ({ kind: 'note' as const, c, at: c.at })),
    ...org.revisions.filter((r) => r.by === 'claude' || r.by === 'you').map((r) => ({ kind: 'rev' as const, r, at: r.at })),
  ].sort((a, b) => a.at - b.at);
  return (
    <div className="ws-notes">
      <div className="ws-rail-h big">
        <span className="ui-cav sm" aria-hidden="true">
          <Icon name="spark" size={13} />
        </span>
        <h3>Notes for Claude</h3>
        <span style={{ flex: 1 }} />
        {comments.length > 0 && (
          <span className="ui-muted" style={{ fontSize: 12 }}>
            {comments.length} note{comments.length === 1 ? '' : 's'} · {done} done
          </span>
        )}
      </div>
      <div className="ws-notes-list" aria-live="polite">
        <AnimatePresence initial={false}>
          {items.map((it) =>
            it.kind === 'note' ? (
              <m.div key={it.c.id} className={'ws-nnote ' + it.c.state} layout={!reduced} initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={reduced ? fade : snappy}>
                <div className="h">
                  <b>You</b>
                  {(it.c.label || it.c.node) && (
                    <>
                      <span className="ui-muted">on</span> <code className="ui-ell">{it.c.label || it.c.node}</code>
                    </>
                  )}
                  <span style={{ flex: 1 }} />
                  {it.c.state === 'resolved' && <span className="ok" title="Done"><Icon name="check" size={13} /></span>}
                  {it.c.state === 'sent' && <span className="ui-muted">sent</span>}
                  {it.c.state === 'pending' && (
                    <>
                      <span className="ui-muted">not sent</span>
                      <button type="button" className="ws-link" onClick={() => void remove(it.c)} aria-label="Delete this note">
                        <Icon name="x" size={12} />
                      </button>
                    </>
                  )}
                </div>
                <p>{it.c.text}</p>
                {it.c.resolution && (
                  <p className="ws-nres clay-text">
                    <Icon name="spark" size={12} /> {it.c.resolution}
                  </p>
                )}
              </m.div>
            ) : (
              <m.div key={'r' + it.r.n} className={'ws-nrev' + (it.r.by === 'you' ? ' you' : '')} initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={reduced ? fade : snappy}>
                <div className="h">
                  {it.r.by === 'claude' ? (
                    <>
                      <span className="ui-cav sm" aria-hidden="true"><ClaudeMark size={11} /></span>
                      <b>Claude</b>
                    </>
                  ) : (
                    <b>You</b>
                  )}
                  <span className="ui-muted">· revision {it.r.n} · {time(it.r.at)}</span>
                </div>
                <p>{it.r.summary ?? (it.r.by === 'claude' ? 'A new revision is ready.' : 'Went back to an earlier revision.')}</p>
                {it.r.counts && (it.r.counts as Record<string, number>).changes != null && (
                  <p className="ui-muted" style={{ fontSize: 12 }}>{(it.r.counts as Record<string, number>).changes.toLocaleString()} changes in this revision</p>
                )}
              </m.div>
            ),
          )}
        </AnimatePresence>
        {!items.length && <p className="ws-railp ui-muted">Comment on any folder (its ⋯ menu, or select it and write here), or on the whole proposal. Claude gets them together when you press Revise.</p>}
        {refining && (
          <div className="ws-nwriting" role="status">
            {online ? <span className="ui-spin" aria-hidden="true" /> : <Icon name="clock" size={14} />}
            {online ? `Claude is writing revision ${(org.revisions.at(-1)?.n ?? 1) + 1}…` : 'Claude is offline: your notes wait. Direct edits still work.'}
            <button type="button" className="ws-link" onClick={() => void orgAction(org.id, 'revise', { cancel: true })}>
              Cancel
            </button>
          </div>
        )}
      </div>
      <div className="ws-ncompose">
        <textarea
          ref={ta}
          className="ui-input"
          rows={3}
          value={text}
          maxLength={4000}
          placeholder={node ? `A note about ${node.label}…` : 'A note about the whole proposal…'}
          aria-label="A note for Claude"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
              e.preventDefault();
              void add();
            }
          }}
        />
        <div className="ws-ncompose-row">
          {node ? (
            <Chip outline icon="folder" onRemove={onClearNode} removeLabel="Note about the whole proposal instead">
              {node.label}
            </Chip>
          ) : (
            <span className="ui-muted" style={{ fontSize: 12 }}>Whole proposal</span>
          )}
          <span style={{ flex: 1 }} />
          <span className="ui-muted" style={{ fontSize: 12 }}>
            {pending.length + (text.trim() ? 1 : 0)} note{pending.length + (text.trim() ? 1 : 0) === 1 ? '' : 's'}
          </span>
          <Button size="sm" variant="claude" icon="send" disabled={busy || refining || !(pending.length || text.trim()) || !['ready', 'stale'].includes(org.state)} onClick={() => void revise()}>
            Revise
          </Button>
        </div>
      </div>
      <p className="ws-railp ui-muted" style={{ fontSize: 11.5 }}>
        Renames and drags you make yourself apply at once. Notes go to Claude together when you press Revise.
      </p>
      <ClaudeWork org={org} compact />
    </div>
  );
}
