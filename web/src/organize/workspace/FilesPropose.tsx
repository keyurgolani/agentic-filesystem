// Propose and Refine for files (WP-F2, WP-R1; PRODUCT.md §4.3, §6.3-6.5; mockups 11 and 12). One proposal from one
// analysis: the folders you will end up with (After, or Before and after side by side, or Changes only), a reason on
// every change, and the changes grouped by reason in the rail (Versions, Structure, Duplicates, Unwrapped and extracted,
// Junk and empty folders, Rebuildable caches; Photos and Left whole as facts). Direct edits apply at once and are kept
// for the folder (a rule for this organization): turn a change off or on, keep a different version, leave an item
// where it is, drag it onto another folder, double-click a new folder to rename it. Notes for Claude collect in the
// rail; Revise sends them, and Claude's revision comes back as the next one, its differences marked (added, changed,
// removed: a bar, a colour and the word). The totals are always in the bottom bar.
import { useContext, useEffect, useMemo, useState, type DragEvent, type ReactNode } from 'react';
import { Icon } from '../../icons';
import { Button, ByClaude, CountUp, ChangeBadge, ClaudeSay, DrillTree, Segmented, Sheet, Switch, Tree, type TreeNode } from '../../ui';
import { cssId } from '../../ui/Tree';
import { openMenu } from '../../menu';
import { toast } from '../../store';
import { lsGet, lsSet } from '../../util';
import type { StageFrameProps } from '../../shell/registry';
import { go, orgAction, useV2, type Organization } from '../../shell/v2store';
import { act, fmtBytes, getJ, plural, postJ, setOrg, useResource, useShared } from './api';
import { HeadSlot, SlotCtx, useBar } from './slots';
import { InlineQuestion, questionFor, useOrgQuestions } from './Inline';
import { NotesRail, RevisionSwitch } from './Notes';
import { StructureChoice } from './StructureChoice';
import { NarrativeCard } from './Explain';
import { diffTrees, editProposal, folderOf, propUrl, runOf, TREAT_ICON, type ChangeGroup, type ChangeItem, type FNode, type FProposal } from './files';
import './files.css';

type View = 'after' | 'both' | 'changes';
interface RevRes {
  revision: { n: number; summary: string | null; by: string };
  trees: { section: string; tree: FNode; before: FNode | null; totals: Record<string, number> | null; state: { decisions?: Record<string, unknown> } | null }[];
}

export function FilesProposeFrame({ org, stage }: StageFrameProps) {
  const run = runOf(org);
  const narrow = useV2((s) => s.narrow);
  const { data, error } = useShared<{ proposal: FProposal }>(propUrl(run));
  const refine = stage === 'refine';
  const [view, setView] = useState<View>(() => lsGet(`afs.ws.fview.${org.id}`, refine ? 'after' : 'both') as View);
  const [rail, setRail] = useState<'changes' | 'notes' | 'structure'>(refine || org.comments.some((c) => c.state === 'pending') ? 'notes' : 'changes');
  const [noteNode, setNoteNode] = useState<{ id: string; label: string } | null>(null);
  const [focusKey, setFocusKey] = useState(0);
  const latest = org.revisions.at(-1)?.n ?? 1;
  const [shown, setShown] = useState(latest);
  const [compare, setCompare] = useState(refine);
  useEffect(() => setShown(latest), [latest]);
  const old = shown !== latest;
  const shownRev = useResource<RevRes>(old ? `/api/v1/organizations/${org.id}/revisions/${shown}` : null, [shown]);
  const prevRev = useResource<RevRes>(compare && shown > 1 ? `/api/v1/organizations/${org.id}/revisions/${shown - 1}` : null, [shown, compare, org.revisions.length]);
  const p = data?.proposal ?? null;
  const tree = old ? shownRev.data?.trees.find((t) => t.section === 'files')?.tree ?? null : p?.tree ?? null;
  const prevTree = compare ? prevRev.data?.trees.find((t) => t.section === 'files')?.tree ?? null : null;
  const diff = useMemo(() => diffTrees(prevTree, tree), [prevTree, tree]);
  const prevTotals = prevRev.data?.trees.find((t) => t.section === 'files')?.totals as FProposal['totals'] | undefined;
  const choose = (v: View) => {
    setView(v);
    lsSet(`afs.ws.fview.${org.id}`, v);
  };
  // On a phone the rail is two bottom sheets: Changes, by reason and Notes for Claude (PRODUCT.md §12).
  const [phoneSheet, setPhoneSheet] = useState<'changes' | 'notes' | null>(null);
  const suggest = (n?: { id: string; label: string } | null) => {
    setRail('notes');
    if (n !== undefined) setNoteNode(n);
    setFocusKey((k) => k + 1);
    if (narrow) setPhoneSheet('notes');
  };
  const pendingN = org.comments.filter((c) => c.state === 'pending').length;
  const t = p?.totals;
  const live = ['ready', 'stale', 'refining'].includes(org.state);
  useBar(
    t && live
      ? {
          facts: (
            <>
              <span>
                <Icon name="arrowRight" size={14} /> <b><CountUp value={t.changes} /></b> changes
                {compare && prevTotals?.changes != null && prevTotals.changes !== t.changes && (
                  <span className="ui-muted ui-num"> ({t.changes - prevTotals.changes > 0 ? '+' : '−'}{Math.abs(t.changes - prevTotals.changes).toLocaleString()})</span>
                )}
              </span>
              {t.recycle > 0 && (
                <span>
                  <Icon name="recycle" size={14} /> <b><CountUp value={t.recycle} /></b> to the bin · {fmtBytes(t.recycle_bytes)}
                </span>
              )}
              <span className="ws-safe">
                <Icon name="undo" size={14} /> {narrow ? 'undoable' : 'Nothing deleted · undo anytime'}
              </span>
            </>
          ),
          actions: (
            <>
              <Button variant="claude" icon="comment" className="ws-suggest" onClick={() => suggest()}>
                {org.state === 'refining' ? 'Claude is revising…' : 'Suggest changes'}
                {pendingN ? ` (${pendingN})` : ''}
              </Button>
              {old ? (
                <Button variant="primary" icon="undo" onClick={() => void orgAction(org.id, 'restore', { revision: shown })}>
                  Go back to revision {shown}
                </Button>
              ) : (
                <Button variant="primary" icon="check" className="ws-approve" disabled={!['ready', 'stale'].includes(org.state) || !t.changes} onClick={() => void orgAction(org.id, 'approve', {})}>
                  {narrow ? 'Approve' : refine || org.revisions.at(-1)?.by === 'claude' ? `Approve revision ${latest} and apply` : org.lenses.length > 1 ? 'Approve both parts and apply' : 'Approve and apply'}
                </Button>
              )}
            </>
          ),
          main: () => (['ready', 'stale'].includes(org.state) && !old && t.changes ? void orgAction(org.id, 'approve', {}) : undefined),
        }
      : null,
    [t?.changes, t?.recycle, org.state, narrow, old, shown, latest, compare, prevTotals?.changes, refine, pendingN],
  );

  if (!run) return <div className="ws-pad ui-muted">This organization has no files section.</div>;
  if (!p) return <div className="ws-pad">{error ? <p className="ui-muted">{/finished|409/.test(error) ? 'The proposal appears when reading is done.' : error}</p> : <div className="ui-skel" style={{ height: 240, borderRadius: 14 }} />}</div>;
  const changed = tree ? countChanged(tree) : 0;
  return (
    <>
      <HeadSlot>
        {refine || org.revisions.length > 1 ? <RevisionSwitch org={org} shown={shown} onShow={setShown} compare={compare} onCompare={setCompare} /> : null}
        {!narrow && !refine && (
          <Segmented label="How to show the proposal" value={view} onChange={choose} options={[{ value: 'after', label: 'After' }, { value: 'both', label: 'Before and after' }, { value: 'changes', label: 'Changes only' }]} />
        )}
      </HeadSlot>
      {narrow && (
        <div className="ws-pfbar">
          <Button size="sm" icon="layers" onClick={() => setPhoneSheet('changes')}>
            Changes, by reason
          </Button>
          <Button size="sm" variant="claude" icon="comment" onClick={() => setPhoneSheet('notes')}>
            Notes for Claude{pendingN ? ` (${pendingN})` : ''}
          </Button>
        </div>
      )}
      {narrow && (
        <>
          <Sheet open={phoneSheet === 'changes'} onClose={() => setPhoneSheet(null)} title="Changes, by reason">
            <Changes org={org} p={p} />
          </Sheet>
          <Sheet open={phoneSheet === 'notes'} onClose={() => setPhoneSheet(null)} title="Notes for Claude">
            <NotesRail org={org} node={noteNode} onClearNode={() => setNoteNode(null)} focusKey={phoneSheet === 'notes' ? focusKey : 0} />
          </Sheet>
        </>
      )}
      <div className={'ws-split ws-fprop' + (view === 'both' && !narrow && !refine ? ' both' : '')}>
        {view === 'both' && !narrow && !refine && <TreeCol org={org} p={p} run={run} side="before" tree={p.before} />}
        <TreeCol
          org={org}
          p={p}
          run={run}
          side="after"
          tree={tree ?? p.tree}
          onlyChanges={view === 'changes' && !refine}
          diff={compare ? diff : null}
          readOnly={old}
          head={
            compare && prevTree ? (
              <span className="ws-legend" aria-label="Differences from the revision before">
                <span><i className="added" /> Added</span>
                <span><i className="changed" /> Changed</span>
                <span><i className="removed" /> Removed</span>
                <span><i className="note" /> Your note</span>
              </span>
            ) : undefined
          }
          title={compare && prevTree ? `After, revision ${shown}` : 'After'}
          sub={compare && prevTree ? `${plural(diff.added.size + diff.changed.size + diff.removed.length, 'change')} since revision ${shown - 1}` : `${plural((tree ?? p.tree).children?.filter((c) => c.kind !== 'recycle').length ?? 0, 'item')} at the top · ${plural(p.totals.changes, 'change')}`}
          onComment={(n) => suggest(n)}
          changed={changed}
        />
        {!narrow && (
          <aside className="ws-rail ws-frail" aria-label={rail === 'notes' ? 'Notes for Claude' : 'Changes, by reason'}>
            <div className="ws-railtabs" role="tablist" aria-label="Rail">
              <button role="tab" aria-selected={rail === 'changes'} className={rail === 'changes' ? 'on' : ''} onClick={() => setRail('changes')}>
                Changes, by reason
              </button>
              <button role="tab" aria-selected={rail === 'structure'} className={rail === 'structure' ? 'on' : ''} onClick={() => setRail('structure')}>
                Structure
              </button>
              <button role="tab" aria-selected={rail === 'notes'} className={rail === 'notes' ? 'on' : ''} onClick={() => setRail('notes')}>
                Notes for Claude{org.comments.filter((c) => c.state === 'pending').length ? <span className="ui-pill clay sm">{org.comments.filter((c) => c.state === 'pending').length}</span> : null}
              </button>
            </div>
            {rail === 'changes' ? (
              <>
                <NarrativeCard org={org} compact />
                <Changes org={org} p={p} />
              </>
            ) : rail === 'structure' ? <StructureChoice org={org} /> : <NotesRail org={org} node={noteNode} onClearNode={() => setNoteNode(null)} focusKey={focusKey} />}
          </aside>
        )}
      </div>
    </>
  );
}

function countChanged(t: FNode): number {
  let n = t.tag && t.tag !== 'kept' ? 1 : 0;
  for (const c of t.children ?? []) n += countChanged(c);
  return n;
}

// ------------------------------------------------------------------ a tree column (Before or After)

const ICON: Record<string, string> = { folder: 'folder', file: 'doc', unit: 'box', recycle: 'recycle', recycled: 'doc', more: 'more' };

function TreeCol({ org, p, run, side, tree, onlyChanges, diff, readOnly, head, title, sub, onComment, changed }: {
  org: Organization; p: FProposal; run: number; side: 'before' | 'after'; tree: FNode; onlyChanges?: boolean; diff?: ReturnType<typeof diffTrees> | null;
  readOnly?: boolean; head?: ReactNode; title?: string; sub?: string; onComment?: (n: { id: string; label: string }) => void; changed?: number;
}) {
  const [extra, setExtra] = useState<Map<string, FNode[]>>(new Map());
  const [sel, setSel] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<FNode | null>(null);
  const narrow = useV2((s) => s.narrow);
  const { data: qs } = useOrgQuestions(org);
  const folder = folderOf(org);
  const abs = (rel: string) => (rel === '#root' || !rel ? folder : `${folder}/${rel}`);
  const notes = new Set(org.comments.filter((c) => c.state !== 'resolved').map((c) => c.node));
  const byId = useMemo(() => {
    const m = new Map<string, FNode>();
    const walk = (n: FNode) => {
      m.set(n.id, n);
      (extra.get(n.id) ?? n.children ?? []).forEach(walk);
    };
    walk(tree);
    return m;
  }, [tree, extra]);
  /** Where a node of the After tree is now on disk (the source of a move). */
  const srcOf = (n: FNode) => {
    if (n.src) return n.src;
    if (n.tag === 'moved' || n.tag === 'unwrapped') return n.was ?? n.id;
    if (n.tag === 'renamed' && n.was) return n.id.includes('/') ? `${n.id.slice(0, n.id.lastIndexOf('/'))}/${n.was}` : n.was;
    return n.id;
  };
  const toNodes = (list: FNode[], keepAll: boolean): TreeNode[] =>
    list
      .filter((n) => !onlyChanges || keepAll || hasChange(n) || n.kind === 'recycle')
      .map((n) => {
        const kids = extra.get(n.id) ?? n.children;
        const dtone = diff ? (diff.added.has(n.id) ? 'added' : diff.changed.has(n.id) ? 'changed' : undefined) : undefined;
        const why = side === 'after' ? n.why : undefined;
        const note =
          side === 'after' && (n.was || why) ? (
            <>
              {n.tag === 'renamed' && n.was ? `was “${n.was}”${why && !why.startsWith('was') ? ', ' + why : ''}` : n.tag === 'moved' && n.kind !== 'unit' && !why ? (n.was?.includes('/') ? `from ${n.was.slice(0, n.was.lastIndexOf('/'))}` : null) : why}
            </>
          ) : side === 'before' && n.out ? (
            <>{n.out === 'recycle' ? 'to the Recycle Bin' : n.out === 'renamed' ? 'renamed' : 'moves'}</>
          ) : undefined;
        return {
          id: n.id,
          label: (
            <>
              {n.name}
              {notes.has(n.id) && <span className="ws-notedot" title="Your note for Claude" aria-label="has your note" />}
            </>
          ),
          text: n.name,
          icon: ICON[n.kind] ?? 'folder',
          change: side === 'after' && n.tag ? n.tag : undefined,
          note,
          tone: dtone ?? (n.kind === 'recycled' || (side === 'before' && n.out === 'recycle') ? 'struck' : side === 'before' && n.out ? 'hl' : side === 'after' && n.tag === 'renamed' && n.kind === 'file' ? 'hl' : undefined),
          meta:
            n.kind === 'recycle' ? <span className="ui-num">{plural(n.count, 'item')} · {fmtBytes(n.bytes ?? 0)}</span> : n.kind === 'folder' || n.kind === 'unit' ? <span className="ui-num">{n.count ? n.count.toLocaleString() : ''}</span> : undefined,
          children: n.folded && !extra.has(n.id) ? [{ id: n.id + '/#loading', label: <span className="ui-muted">Opening…</span>, text: 'Opening', icon: 'more' }] : kids?.length ? toNodes(kids, keepAll || (onlyChanges ? !!n.tag && n.tag !== 'kept' : false)) : undefined,
        };
      });
  const removedNodes: TreeNode[] = (diff?.removed ?? []).map((n) => ({ id: '#removed/' + n.id, label: n.name, text: n.name, icon: ICON[n.kind] ?? 'folder', tone: 'removed', note: 'removed in this revision' }));
  const nodes = [...toNodes(tree.children ?? [], false), ...removedNodes];
  const defaultOpen = useMemo(() => {
    const out: string[] = [];
    for (const c of tree.children ?? []) if (c.tag === 'new' || c.kind === 'recycle' || (c.children?.length && side === 'after' && (c.children ?? []).some((x) => x.tag))) out.push(c.id);
    return out;
  }, [tree, side]);
  const onExpand = (next: Set<string>) => {
    for (const id of next) {
      const n = byId.get(id);
      if (n?.folded && !extra.has(id)) {
        void getJ<{ node: FNode }>(`/api/organize/runs/${run}/node?side=${side}&id=${encodeURIComponent(id)}`).then((r) => setExtra((m) => new Map(m).set(id, r.node.children ?? [])));
      }
    }
  };
  // Drag a file or a folder onto another folder: a direct edit (it goes there instead).
  const targetOf = (e: DragEvent) => {
    const row = (e.target as HTMLElement).closest('[role="treeitem"]');
    if (!row) return null;
    const id = [...byId.keys()].find((k) => 'tn-' + cssId(k) === row.id);
    const n = id ? byId.get(id) : null;
    return n && (n.kind === 'folder' || n.id === '#root') && !n.id.startsWith('#') ? n : null;
  };
  const move = async (srcRel: string, to: FNode, name: string) => {
    const r = await editProposal(org, { edits: [{ op: 'move', paths: [abs(srcRel)], to: abs(to.id) }] }, 'Couldn’t move it');
    if (r) toast(`“${name}” goes to ${to.name} instead`, { tone: 'ok', detail: 'A direct edit: it applies at once and stays for this folder.' });
  };
  // A node's menu (right-click, Shift+F10, a long press, or the ⋯ button on a phone). Move to… is the twin of dragging
  // a node onto a folder, so moving never needs a drag.
  const canMove = (n: FNode) => (n.kind === 'file' || n.kind === 'folder' || n.kind === 'unit') && !n.id.startsWith('#');
  const menu = (at: { x: number; y: number }, n: FNode) => {
    if (readOnly || side !== 'after' || n.kind === 'more' || n.id.startsWith('#') || n.id === '#root') return false;
    const src = srcOf(n);
    const changedHere = n.tag && n.tag !== 'kept' && n.tag !== 'asis' && n.tag !== 'photos';
    openMenu(at, [
      [
        { label: 'Comment for Claude…', icon: 'comment', run: () => onComment?.({ id: n.id, label: n.id }) },
        canMove(n) && { label: 'Move to…', hint: narrow ? undefined : 'or drag it onto a folder', icon: 'move', run: () => setMoving(n) },
        n.kind === 'folder' && n.tag === 'new' && { label: 'Rename this folder', hint: narrow ? undefined : 'or double-click it', icon: 'pencil', run: () => setRenaming(n) },
      ],
      [
        changedHere && { label: 'Leave it where it is', hint: 'a direct edit', icon: 'pin', run: () => void editProposal(org, { edits: [{ op: 'leave', paths: [abs(src)] }] }) },
      ],
    ], n.name);
    return true;
  };
  const recycledMenu = (at: { x: number; y: number }, n: FNode) => {
    if (readOnly || n.kind !== 'recycled' || !n.was) return false;
    openMenu(at, [[
      { label: 'Keep it (not to the Recycle Bin)', icon: 'undo', run: () => void editProposal(org, { edits: [{ op: 'leave', paths: [abs(n.was!)] }] }) },
      { label: 'Comment for Claude…', icon: 'comment', run: () => onComment?.({ id: n.was!, label: n.was! }) },
    ]], n.name);
    return true;
  };
  const nodeMenu = (at: { x: number; y: number }, n: FNode) => (n.kind === 'recycled' ? recycledMenu(at, n) : menu(at, n));
  const [moving, setMoving] = useState<FNode | null>(null);
  const folders = useMemo(() => {
    if (!moving) return [];
    const out: FNode[] = [];
    const walk = (n: FNode, depth: number) => {
      // The folders inside the organized folder (the same targets as a drag; the folder itself is not one).
      if (n.kind === 'folder' && !n.id.startsWith('#') && n.id !== moving.id && !n.id.startsWith(moving.id + '/')) out.push({ ...n, count: depth });
      for (const c of extra.get(n.id) ?? n.children ?? []) if (c.kind === 'folder') walk(c, depth + 1);
    };
    for (const c of extra.get(tree.id) ?? tree.children ?? []) if (c.kind === 'folder') walk(c, 0);
    return out;
  }, [moving, tree, extra]);
  const selNode = sel ? byId.get(sel) : null;
  const q = selNode && side === 'after' ? questionFor(qs, { path: abs(srcOf(selNode)) }) : null;
  return (
    <section className={'ws-fcol ' + side} aria-label={side === 'after' ? 'After' : 'Before'}>
      <div className="ws-fcol-h">
        <Icon name={side === 'after' ? 'sparkles' : 'history'} size={14} />
        <b>{title ?? (side === 'after' ? 'After' : 'Before')}</b>
        <span className="ui-muted">{sub ?? `${plural(tree.children?.length ?? 0, 'item')} at the top`}</span>
        <span style={{ flex: 1 }} />
        {head ?? (side === 'after' && !readOnly && !narrow ? <span className="ui-muted ws-hint">Drag to move · double-click to rename · right-click for more</span> : null)}
      </div>
      <div className="ws-ftree"
        onDragOver={(e) => {
          if (side !== 'after' || readOnly) return;
          const n = targetOf(e);
          if (n) {
            e.preventDefault();
            setHover(n.id);
          }
        }}
        onDragLeave={() => setHover(null)}
        onDrop={(e) => {
          const raw = e.dataTransfer.getData('application/x-afs-node');
          const n = targetOf(e);
          setHover(null);
          if (!raw || !n) return;
          e.preventDefault();
          const d = JSON.parse(raw) as { src: string; name: string };
          if (n.id === d.src || n.id.startsWith(d.src + '/')) return;
          void move(d.src, n, d.name);
        }}
      >
        {narrow ? (
          <DrillTree
            nodes={nodes}
            rootLabel={tree.name}
            label={side === 'after' ? 'The folders you will end up with' : 'The folders as they are now'}
            onOpen={(id) => onExpand(new Set([id]))}
            onSelect={setSel}
            onMenu={side === 'after' && !readOnly ? (id, at) => {
              const n = byId.get(id) ?? byId.get(id.replace(/^#removed\//, ''));
              return n ? nodeMenu(at, n) : false;
            } : undefined}
          />
        ) : (
        <>
        <button type="button" className={'ws-root' + (sel === '#root' ? ' on' : '')} onClick={() => setSel('#root')}>
          <Icon name="folder" size={15} /> <b>{tree.name}</b> <span className="ui-num ui-muted">{tree.count.toLocaleString()}</span>
        </button>
        <Tree
          key={side + (diff ? ':diff' : '')}
          nodes={nodes}
          label={side === 'after' ? 'The folders you will end up with' : 'The folders as they are now'}
          selected={sel}
          onSelect={setSel}
          defaultExpanded={defaultOpen}
          onExpandedChange={undefined}
          onActivate={(id) => {
            const n = byId.get(id);
            if (n && side === 'after' && n.kind === 'folder' && n.tag === 'new' && !readOnly) setRenaming(n);
          }}
          rowProps={(tn) => {
            const n = byId.get(tn.id);
            if (!n) return undefined;
            const draggable = side === 'after' && !readOnly && (n.kind === 'file' || n.kind === 'folder' || n.kind === 'unit') && !n.id.startsWith('#');
            return {
              draggable,
              onDragStart: draggable ? (e) => e.dataTransfer.setData('application/x-afs-node', JSON.stringify({ src: srcOf(n), name: n.name })) : undefined,
              onContextMenu: (e) => {
                if (nodeMenu({ x: e.clientX, y: e.clientY }, n)) e.preventDefault();
              },
              title: n.why ?? undefined,
              onClick: () => {
                if (n.folded) onExpand(new Set([n.id]));
              },
            };
          }}
        />
        </>
        )}
        {hover && <style>{`#tn-${cssId(hover)} { box-shadow: inset 0 0 0 2px var(--accent); background: var(--accent-soft-2); }`}</style>}
        {onlyChanges && changed === 0 && <p className="ws-railp ui-muted">Nothing changes here.</p>}
      </div>
      {q && <div className="ws-fq"><InlineQuestion org={org} q={q} /></div>}
      {renaming && (
        <form
          className="ws-frename"
          onSubmit={(e) => {
            e.preventDefault();
            const v = (new FormData(e.currentTarget).get('name') as string).trim();
            const n = renaming;
            setRenaming(null);
            if (v && v !== n.name)
              void editProposal(org, { edits: [{ op: 'rename', folder: abs(n.id), to: v }] }, 'Couldn’t rename it').then((r) => r && toast(`Renamed to “${v}”`, { tone: 'ok', detail: 'A direct edit: everything inside follows.' }));
          }}
        >
          <label>
            Rename “{renaming.name}”
            <input className="ui-input" name="name" defaultValue={renaming.name} autoFocus maxLength={120} onKeyDown={(e) => e.key === 'Escape' && setRenaming(null)} />
          </label>
          <Button size="sm" variant="primary" type="submit">Rename</Button>
          <Button size="sm" variant="ghost" onClick={() => setRenaming(null)}>Cancel</Button>
        </form>
      )}
      <Sheet open={!!moving} onClose={() => setMoving(null)} title={moving ? `Move “${moving.name}” to…` : 'Move to…'} width={460}>
        <p className="ui-muted" style={{ margin: '0 0 8px', fontSize: 12.5 }}>A direct edit: it applies to the proposal at once and stays for this folder.</p>
        <ul className="ws-moveto" aria-label="Folders">
          {folders.map((f) => (
            <li key={f.id}>
              <button
                type="button"
                style={{ paddingLeft: 10 + Math.min(f.count, 6) * 16 }}
                onClick={() => {
                  const n = moving;
                  if (!n) return;
                  setMoving(null);
                  void move(srcOf(n), f, n.name);
                }}
              >
                <Icon name="folder" size={16} /> <span className="ui-ell">{f.name}</span>
                {f.tag === 'new' && <ChangeBadge change="new" />}
              </button>
            </li>
          ))}
        </ul>
      </Sheet>
    </section>
  );
}

function hasChange(n: FNode): boolean {
  if (n.tag && n.tag !== 'kept' && n.tag !== 'asis') return true;
  return (n.children ?? []).some(hasChange);
}

// ------------------------------------------------------------------ the rail: changes by reason

function Changes({ org, p }: { org: Organization; p: FProposal }) {
  const [open, setOpen] = useState<string | null>(() => p.groups[0]?.key ?? null);
  return (
    <div className="ws-changes">
      {p.groups.map((g) => (
        <Group key={g.key} org={org} g={g} open={open === g.key} onToggle={() => setOpen(open === g.key ? null : g.key)} />
      ))}
      {p.photos.map((ph) => (
        <PhotosPart key={ph.path} org={org} ph={ph} />
      ))}
      {p.whole.count > 0 && (
        <div className="ws-cgroup static">
          <span className="ws-cic"><Icon name="box" size={15} /></span>
          <div>
            <b>Left whole</b>
            <p>{summarizeWhole(p)}</p>
          </div>
        </div>
      )}
      {p.syncthing.length > 0 && (
        <p className="ws-warnline" style={{ margin: '0 12px' }}>
          <Icon name="sync" size={13} /> This folder syncs to other devices: approving asks first.
        </p>
      )}
    </div>
  );
}

function summarizeWhole(p: FProposal) {
  const c: Record<string, number> = {};
  for (const w of p.whole.parts) c[w.kind_label] = (c[w.kind_label] ?? 0) + 1;
  return Object.entries(c).map(([k, n]) => `${n} ${k.toLowerCase()}${n === 1 ? '' : 's'}`).join(' · ');
}

function Group({ org, g, open, onToggle }: { org: Organization; g: ChangeGroup; open: boolean; onToggle: () => void }) {
  const offAll = g.items.length > 0 && g.items.every((i) => !i.on);
  const head = g.key === 'versions' ? `Versions: ${plural(g.items.length, 'set')}` : g.key === 'duplicates' ? `Duplicates: ${plural(g.ops, 'copy', 'copies')}` : g.title;
  return (
    <section className={'ws-cgroup' + (open ? ' open' : '') + (offAll ? ' off' : '') + ' r-' + g.key} aria-label={head}>
      <div className="ws-cgroup-row">
        <button type="button" className="ws-cgroup-h" aria-expanded={open} onClick={onToggle}>
          <span className="ws-cic"><Icon name={g.icon} size={16} /></span>
          <span className="t">
            <b>{head}</b>
            <span>{offAll ? (g.key === 'caches' ? `Off by default · ${fmtBytes(g.items.reduce((a, i) => a + (i.bytes_total ?? 0), 0))}` : 'Off: you said not to') : g.summary}</span>
          </span>
          <Icon name={open ? 'chevronUp' : 'chevronDown'} size={12} className="chev" />
        </button>
        {g.key !== 'caches' && (
          <Switch checked={!offAll} aria-label={`Do this: ${head}`} onChange={(v) => void editProposal(org, { key: 'off:reason:' + g.key, value: v ? null : true })} />
        )}
      </div>
      {open && (
        <div className="ws-cgroup-b">
          {g.key === 'versions' ? (
            <Versions org={org} g={g} />
          ) : g.key === 'caches' ? (
            <CachesGroup org={org} g={g} />
          ) : (
            g.items.slice(0, 40).map((it) => <Item key={it.id} org={org} it={it} />)
          )}
          {g.items.length > 40 && <p className="ui-muted" style={{ fontSize: 12, margin: '4px 0 0' }}>…and {g.items.length - 40} more</p>}
        </div>
      )}
    </section>
  );
}

function Item({ org, it }: { org: Organization; it: ChangeItem }) {
  return (
    <div className={'ws-citem' + (it.on ? '' : ' off')}>
      <div className="h">
        <b className="ui-ell">{it.title}</b>
        <span className="ui-muted ui-num">{it.count ? it.count.toLocaleString() : ''}</span>
      </div>
      <p>{it.why}</p>
      {it.on && it.ops.length > 0 && (
        <ul className="ws-cops">
          {it.ops.slice(0, 3).map((o, i) => (
            <li key={i} className="ui-mono">
              {o.op === 'recycle' ? <Icon name="recycle" size={11} /> : <Icon name="arrowRight" size={11} />} {o.src.split('/').pop()}
              {o.dst && o.op !== 'recycle' ? <> → {o.dst.length > 42 ? '…' + o.dst.slice(-40) : o.dst}</> : null}
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="ws-link" onClick={() => void editProposal(org, { edits: [{ op: 'change', id: it.id, on: !it.on }] })}>
        {it.on ? 'Don’t do this' : 'Do it after all'}
      </button>
    </div>
  );
}

function Versions({ org, g }: { org: Organization; g: ChangeGroup }) {
  const d = (ms: number) => new Date(ms * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  return (
    <>
      {g.items.slice(0, 20).map((it) => {
        const keeper = it.files?.find((f) => f.path === it.keeper);
        return (
          <div key={it.id} className={'ws-citem' + (it.on ? '' : ' off')}>
            <p>
              “{(it.original ?? '').replace(/\.[^.]+$/, '')}” had {plural(it.files?.length ?? 0, 'version')}. I keep {it.keeper === it.files?.[0]?.path ? 'the newest' : 'the one you chose'}
              {keeper ? ` (${d(keeper.mtime)})` : ''} and give it the plain name; the older {(it.files?.length ?? 1) - 1 === 1 ? 'one goes' : 'ones go'} to <code>_versions/</code> with their dates.
            </p>
            {it.on && (
              <ul className="ws-cops">
                {it.ops.map((o, i) => (
                  <li key={i} className="ui-mono">
                    {o.src.split('/').pop()} <Icon name="arrowRight" size={11} /> <b>{(o.dst ?? '').split('/').slice(-2).join('/')}</b>
                  </li>
                ))}
              </ul>
            )}
            {it.unsure && <p className="ui-muted" style={{ fontSize: 12 }}>Their dates are close; check which is newest.</p>}
            <div className="acts">
              <button
                type="button"
                className="ws-link"
                onClick={(e) =>
                  openMenu(e, [(it.files ?? []).map((f) => ({ label: f.name, hint: `${d(f.mtime)} · ${fmtBytes(f.size)}`, checked: f.path === it.keeper, run: () => void editProposal(org, { key: 'ver:' + it.id, value: { keep: f.path } }) }))], 'Keep under the plain name')
                }
              >
                Keep a different one
              </button>
              <button type="button" className="ws-link" onClick={() => void editProposal(org, { edits: [{ op: 'change', id: it.id, on: !it.on }] })}>
                {it.on ? 'Don’t touch these' : 'Tidy these after all'}
              </button>
            </div>
          </div>
        );
      })}
      <button type="button" className="ws-link" onClick={() => void editProposal(org, { key: 'off:reason:versions', value: g.items.some((i) => i.on) ? true : null })}>
        {g.items.some((i) => i.on) ? 'Don’t touch versions' : 'Tidy versions again'}
      </button>
    </>
  );
}

function CachesGroup({ org, g }: { org: Organization; g: ChangeGroup }) {
  const on = g.items.some((i) => i.on);
  return (
    <div className="ws-citem">
      <Switch checked={on} label="Include the rebuildable caches" hint={`${plural(g.items.length, 'cache')}, ${fmtBytes(g.items.reduce((a, i) => a + (i.bytes_total ?? i.bytes ?? 0), 0))}; rebuilt from the lockfile when needed`}
        onChange={(v: boolean) => void editProposal(org, { key: 'offer:caches', value: v ? true : null })} />
    </div>
  );
}

function PhotosPart({ org, ph }: { org: Organization; ph: FProposal['photos'][number] }) {
  const orgs = useV2((s) => s.orgs);
  const { setLens } = useContext(SlotCtx);
  const theirs = orgs.find((o) => o.scope.folders.length === 1 && o.scope.folders[0] === ph.path && o.lenses.includes('photos'));
  // An organization with both lenses organizes these photos itself, in its Photos part.
  if (setLens && org.lenses.includes('photos'))
    return (
      <div className="ws-cgroup static photos">
        <span className="ws-cic"><Icon name={TREAT_ICON.photos} size={15} /></span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <b className="ui-ell">Photos: {ph.name}</b>
          <p>{plural(ph.files, 'photo')} · in the Photos part of this organization</p>
        </div>
        <Button size="sm" variant="secondary" iconRight="chevron" onClick={() => setLens('photos')}>
          Show
        </Button>
      </div>
    );
  const start = async () => {
    const r = await act(() => postJ<{ organization: Organization }>('/api/v1/organizations', { folders: [ph.path], lens: 'photos' }), 'Couldn’t start it');
    if (r) {
      setOrg(r.organization);
      go({ view: 'org', id: r.organization.id });
    }
  };
  return (
    <div className="ws-cgroup static photos">
      <span className="ws-cic"><Icon name={TREAT_ICON.photos} size={15} /></span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <b className="ui-ell">Photos: {ph.name}</b>
        <p>{plural(ph.files, 'photo')} · {theirs ? theirs.status.text : 'organized as photos, trips first'}</p>
      </div>
      <Button size="sm" variant={theirs ? 'ghost' : 'secondary'} iconRight="chevron" onClick={() => (theirs ? go({ view: 'org', id: theirs.id }) : void start())} title={theirs ? 'Open its photos organization' : 'Start a photos organization for this folder'}>
        {theirs ? 'Open' : 'Start'}
      </Button>
    </div>
  );
}

export function RevisedBy({ org }: { org: Organization }) {
  const r = org.revisions.at(-1);
  if (!r || r.by !== 'claude') return null;
  return (
    <ClaudeSay className="ws-revnote">
      <ByClaude>Revision {r.n}</ByClaude>
      <p style={{ margin: '6px 0 0' }}>{r.summary ?? 'A new revision is ready.'}</p>
    </ClaudeSay>
  );
}
