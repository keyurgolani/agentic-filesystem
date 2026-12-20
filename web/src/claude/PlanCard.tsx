// The plan and approval card (Lagoon 2, COMPONENTS §14): a plan Claude proposed, in the conversation. A clay hairline
// and wash, the title and revision, the changes as tags (new folders, moved, renamed, to the Recycle Bin), Why, and the
// footer: Approve and apply (primary, bound to the sha256 the server shows; session + CSRF in the fetch wrapper), Review
// (the organization at Propose, when the plan is one) and Not now; the fine print says what the approval covers. States:
// applying (the button counts), applied (Undo), superseded, refused (look again). ⌘↵ approves the focused card.
import { useEffect, useState } from 'react';
import { Icon } from '../icons';
import { Button, ChangeTag, Tag } from '../ui';
import { planEvents, undoPlan } from '../store';
import { placePath } from '../util';
import { SafetyFacts } from '../components/SafetyFacts';
import { go, useV2 } from '../shell/v2store';
import { humanize } from './text';

interface PlanInfo {
  id: string;
  title: string | null;
  state: string;
  sha256: string;
  ops: number;
  approved: boolean;
  folder: string | null;
  counts?: Record<string, number>;
  text?: string;
  summary?: { why?: string; action?: string } | null;
  result?: unknown;
  undoable?: boolean;
  undo_online?: boolean;
  undo_requested?: boolean;
}

const N = (c: Record<string, number>, ...k: string[]) => k.reduce((a, x) => a + (c[x] ?? 0), 0);

export function PlanCard({ planId, threadId }: { planId: string; threadId: number }) {
  const [p, setP] = useState<PlanInfo | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [later, setLater] = useState(false);
  const org = useV2((s) => s.orgs.find((o) => o.plan_id === planId || o.revisions.some((r) => r.plan_id === planId)));
  const rev = org?.revisions.find((r) => r.plan_id === planId);
  const newer = org && rev && org.revisions.some((r) => r.n > rev.n);
  const load = () =>
    fetch(`/api/v1/plans/${planId}`)
      .then((r) => r.json())
      .then((d: { plan?: PlanInfo; error?: string }) => (d.plan ? setP(d.plan) : setErr(d.error ?? 'not found')))
      .catch(() => setErr('Couldn’t load the plan'));
  useEffect(() => {
    void load();
    const on = (e: { id: string }) => e.id === planId && void load();
    planEvents.add(on);
    const t = setInterval(() => void load(), 6000);
    return () => {
      planEvents.delete(on);
      clearInterval(t);
    };
  }, [planId]); // eslint-disable-line react-hooks/exhaustive-deps
  const approve = async () => {
    if (!p || p.state !== 'proposed') return;
    setBusy(true);
    setErr('');
    try {
      const r = await fetch(`/api/v1/plans/${planId}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sha256: p.sha256 }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Couldn’t approve');
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Couldn’t approve');
    } finally {
      setBusy(false);
    }
  };
  if (err && !p) return <div className="cl-plan error">The plan couldn’t be loaded: {err}</div>;
  if (!p) return <div className="cl-plan loading" aria-busy="true" />;
  if (newer)
    return (
      <div className="cl-plan superseded">
        <Icon name="history" size={14} /> Revision {rev!.n} · replaced by revision {Math.max(...org!.revisions.map((r) => r.n))}
      </div>
    );
  const c = p.counts ?? {};
  const added = N(c, 'mkdir', 'folders', 'created');
  const moved = N(c, 'move', 'moves', 'moved');
  const renamed = N(c, 'rename', 'renames', 'renamed');
  const recycled = N(c, 'recycle', 'recycled', 'trash');
  const applying = p.state === 'approved' || p.state === 'applying' || busy;
  const done = p.state === 'applied' || p.state === 'partial';
  const why = p.summary?.why ?? (p.text && p.text !== p.title ? p.text : null);
  return (
    <section
      className={'cl-plan' + (done ? ' done' : '') + (p.state === 'refused' ? ' refused' : '')}
      tabIndex={0}
      aria-label={`Plan: ${humanize(p.title ?? 'a plan')}`}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          void approve();
        }
        if (e.key === 'Escape') setLater(true);
      }}
    >
      <header>
        <h4 className="ui-ell">{done ? 'Applied' : 'Plan'}: {humanize(p.title ?? 'tidy this folder')}</h4>
        {rev && <Tag outline>Revision {rev.n}</Tag>}
        {org && (
          <button type="button" className="ui-ibtn xs" aria-label="Open in Organize" title="Open in Organize" onClick={() => go({ view: 'org', id: org.id, stage: 'propose' })}>
            <Icon name="open" size={14} />
          </button>
        )}
      </header>
      <div className="chips">
        {!!added && <ChangeTag kind="added" count={added}>{added === 1 ? 'folder' : 'folders'}</ChangeTag>}
        {!!moved && <ChangeTag kind="moved" count={moved}>moved</ChangeTag>}
        {!!renamed && <ChangeTag kind="renamed" count={renamed}>renamed</ChangeTag>}
        {!!recycled && <ChangeTag kind="recycled" count={recycled}>to Recycle Bin</ChangeTag>}
        {!added && !moved && !renamed && !recycled && <Tag>{p.ops === 1 ? '1 change' : `${p.ops.toLocaleString()} changes`}</Tag>}
      </div>
      {p.folder && (
        <p className="where">
          <Icon name="folder" size={13} /> {placePath(p.folder)}
        </p>
      )}
      {why && (
        <p className="why">
          <b>Why:</b> {humanize(why)}
        </p>
      )}
      {p.state === 'proposed' && <SafetyFacts planId={p.id} />}
      {p.state === 'refused' && <p className="refused-line">Something changed since this plan was made. Look again for a fresh one.</p>}
      {err && <p className="refused-line">{err}</p>}
      <footer>
        {p.state === 'proposed' && !later ? (
          <>
            <Button variant="primary" icon="check" busy={busy} onClick={() => void approve()} title="Approve and apply this exact plan">
              Approve and apply
            </Button>
            {org && (
              <Button onClick={() => go({ view: 'org', id: org.id, stage: 'propose' })} disabled={busy}>
                Review
              </Button>
            )}
            <span className="sp" />
            <Button variant="ghost" onClick={() => setLater(true)} disabled={busy}>
              Not now
            </Button>
          </>
        ) : p.state === 'proposed' ? (
          <>
            <span className="ui-muted">Waiting for your approval</span>
            <span className="sp" />
            <Button size="sm" variant="ghost" onClick={() => setLater(false)}>
              Show the buttons
            </Button>
          </>
        ) : applying ? (
          <span className="state">
            <span className="ui-spin" /> Applying…
          </span>
        ) : done ? (
          <>
            <span className="state ok">
              <Icon name="circleCheck" size={16} weight="fill" /> {p.state === 'partial' ? 'Applied, some items skipped' : 'Applied'}
            </span>
            <span className="sp" />
            {p.undoable && (
              <Button size="sm" icon="undo" disabled={!p.undo_online || p.undo_requested} onClick={() => void undoPlan(p.id, threadId)}>
                {p.undo_requested ? 'Undoing…' : 'Undo'}
              </Button>
            )}
          </>
        ) : (
          <span className="state">{p.state === 'undone' ? 'Undone: everything is back' : p.state === 'refused' ? 'Not applied' : p.state}</span>
        )}
      </footer>
      {p.state === 'proposed' && (
        <p className="fine">
          <Icon name="shieldCheck" size={13} /> Your approval covers this exact plan. Every change can be undone.
        </p>
      )}
    </section>
  );
}
