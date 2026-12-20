// Propose and Refine for photos (PRODUCT.md §5, mockups 07, 08, 09, 19): the proposal as the folders you will end
// up with, events first. Tabs: Folders (the After tree, or Before, with an event's content groups, facts and "why
// one event"), Structure (the hierarchy builder and Claude's schemes), Duplicates (keep the best of each group) and
// Categories. Direct edits apply at once and are rules for this library: rename, merge, split (by day or at a photo),
// not an event, and photos dragged to another event or group. The first time the proposal shows, its photos fly
// from the heap into their events (motion clip 01); any input skips to the end; reduced motion shows them in place.
import { lazy, Suspense, useContext, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { animate } from 'motion/react';
import { Icon } from '../../icons';
import { Button, ByClaude, ChangeBadge, ClaudeSay, CountUp, DrillTree, IconButton, Segmented, Sheet, Tabs, Tree, type TreeNode } from '../../ui';
import { bouncy, useReduced } from '../../motion';
import { Spring } from '../../springs';
import { toast } from '../../store';
import { longPress, openMenu } from '../../menu';
import type { StageFrameProps } from '../../shell/registry';
import { lsGet, lsSet } from '../../util';
import { useV2, type Organization } from '../../shell/v2store';
import { act, datesLabel, fmtBytes, jobOf, plural, postJ, primeShared, thumb, useResource, useShared, type Card, type EventDetail, type EventSum, type Proposal, type TreeN } from './api';
import { HeadSlot } from './slots';
import { catColor } from './MiniTree';
import { PhonePropose } from './PhonePropose';
import { RevisionNote } from './fallbacks';
import { InlineQuestion, questionFor, useOrgQuestions } from './Inline';
import { MoveCtx, type Mover } from './movectx';

const Structure = lazy(() => import('./Structure'));
const Duplicates = lazy(() => import('./Duplicates'));
const Categories = lazy(() => import('./Categories'));

type Tab = 'folders' | 'structure' | 'duplicates' | 'categories';
const TYPE_LABEL: Record<string, string> = { trip: 'Trip', outing: 'Outing', occasion: 'Occasion', day: 'Day' };

export function PhotosProposeFrame({ org }: StageFrameProps) {
  const job = jobOf(org);
  const narrow = useV2((s) => s.narrow);
  const url = job ? `/api/photos/jobs/${job}/proposal` : null;
  const { data: p, error } = useShared<Proposal>(url);
  const [tab, setTab] = useState<Tab>(() => lsGet(`afs.ws.tab.${org.id}`, 'folders') as Tab);
  const choose = (t: Tab) => {
    setTab(t);
    lsSet(`afs.ws.tab.${org.id}`, t);
  };
  if (!job) return <div className="ws-pad ui-muted">This organization has no photos section.</div>;
  if (!p) return <div className="ws-pad">{error ? <p className="ui-muted">{error}</p> : <div className="ui-skel" style={{ height: 240, borderRadius: 14 }} />}</div>;
  if (narrow) return <PhoneFrame org={org} p={p} job={job} url={url!} />;
  const cats = new Set(p.tree.children?.flatMap((c) => (c.children ?? []).filter((x) => x.kind === 'content').map((x) => x.category)) ?? []).size;
  return (
    <>
      <HeadSlot>
        <Tabs
          label="Proposal views"
          idBase="ws-prop"
          value={tab}
          onChange={choose}
          tabs={[
            { value: 'folders', label: <><Icon name="folder" size={14} /> Folders</> },
            { value: 'structure', label: <><Icon name="layers" size={14} /> Structure</> },
            { value: 'duplicates', label: <><Icon name="copy" size={14} /> Duplicates</>, count: (p.dupes.recycle || '').toLocaleString() },
            { value: 'categories', label: <><Icon name="tag" size={14} /> Categories</>, count: cats || '' },
          ]}
        />
      </HeadSlot>
      <div className="ws-tabpanel" id={`ws-prop-panel-${tab}`} role="tabpanel" aria-labelledby={`ws-prop-tab-${tab}`}>
        <Suspense fallback={<div className="ws-pad"><div className="ui-skel" style={{ height: 240, borderRadius: 14 }} /></div>}>
          {tab === 'folders' && (
            <PhotoMover job={job} p={p} url={url!}>
              <Folders org={org} job={job} p={p} url={url!} />
            </PhotoMover>
          )}
          {tab === 'structure' && <Structure org={org} job={job} p={p} onUsed={() => choose('folders')} />}
          {tab === 'duplicates' && <Duplicates org={org} job={job} onBack={() => choose('folders')} />}
          {tab === 'categories' && <Categories org={org} job={job} p={p} />}
        </Suspense>
      </div>
    </>
  );
}

// ------------------------------------------------------------------ Folders: the tree and the detail pane

function toNodes(t: TreeN, q: string, before: boolean): TreeNode[] {
  const kids = t.children ?? [];
  const icon = (n: TreeN) =>
    before ? 'folder' : n.kind === 'event' ? 'calendar' : n.kind === 'recycle' ? 'recycle' : n.kind === 'shoots' || n.kind === 'shoot' ? 'camera' : n.kind === 'kind' ? 'receipt' : n.kind === 'stay' ? 'pin' : 'folder';
  const match = (n: TreeN): boolean => !q || n.name.toLowerCase().includes(q) || (n.children ?? []).some(match);
  return kids.filter(match).map((n) => ({
    id: n.id,
    label: n.kind === 'content' ? (
      <span className="ws-tn-c">
        <span className="ui-dot" style={{ background: catColor(n.category) }} aria-hidden="true" />
        {n.name}
      </span>
    ) : (
      n.name
    ),
    text: n.name,
    icon: icon(n),
    change: !before && n.new ? 'new' : undefined,
    meta: <span className="ui-num">{n.kind === 'recycle' ? `${n.count.toLocaleString()} · ${fmtBytes(n.bytes ?? 0)}` : n.count.toLocaleString()}</span>,
    children: n.children?.length ? toNodes(n, q, before) : undefined,
  }));
}
function findNode(t: TreeN, id: string): TreeN | null {
  if (t.id === id) return t;
  for (const c of t.children ?? []) {
    const f = findNode(c, id);
    if (f) return f;
  }
  return null;
}
const cssId = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, (c) => '_' + c.charCodeAt(0).toString(16));

function Folders({ org, job, p, url }: { org: Organization; job: number; p: Proposal; url: string }) {
  const [side, setSide] = useState<'after' | 'before'>('after');
  const [sel, setSel] = useState<string>('#root');
  const [q, setQ] = useState('');
  const [hover, setHover] = useState<string | null>(null);
  const tree = side === 'after' ? p.tree : p.before;
  const nodes = useMemo(() => toNodes(tree, q.trim().toLowerCase(), side === 'before'), [tree, q, side]);
  const ids = useMemo(() => {
    const m = new Map<string, string>();
    const walk = (n: TreeN) => {
      m.set('tn-' + cssId(n.id), n.id);
      (n.children ?? []).forEach(walk);
    };
    walk(tree);
    return m;
  }, [tree]);
  const defaultOpen = useMemo(() => {
    const ev = p.tree.children?.find((c) => c.kind === 'events');
    return [ev?.id, ev?.children?.[0]?.id].filter(Boolean) as string[];
  }, [p.tree]);
  const node = findNode(tree, sel) ?? tree;
  // Drag a photo onto an event or a group in the tree: a direct edit (a rule for this library).
  const targetOf = (e: DragEvent) => {
    const row = (e.target as HTMLElement).closest('[role="treeitem"]');
    const id = row ? ids.get(row.id) : null;
    const n = id ? findNode(p.tree, id) : null;
    return n && (n.kind === 'event' || n.kind === 'content' || n.kind === 'everyday') ? n : null;
  };
  const onDrop = async (e: DragEvent) => {
    e.preventDefault();
    setHover(null);
    const raw = e.dataTransfer.getData('application/x-afs-photos');
    const n = targetOf(e);
    if (!raw || !n) return;
    const photoIds = JSON.parse(raw) as number[];
    const target = n.kind === 'event' ? { event: n.event } : n.kind === 'content' ? { category: n.category } : { everyday: true };
    const r = await act(() => postJ<{ proposal: Proposal }>(`/api/photos/jobs/${job}/photos/move`, { ids: photoIds, target }), 'Couldn’t move the photos');
    if (r) {
      primeShared(url, r.proposal);
      toast(`${plural(photoIds.length, 'photo')} moved to “${n.name}”`, { tone: 'ok', detail: 'It’s a rule for this library; Look again keeps it.' });
    }
  };
  return (
    <div className="ws-split ws-folders">
      <HeadSlot>
        <span />
      </HeadSlot>
      <aside className="ws-treepane" aria-label="The folders you will end up with">
        <div className="ws-tree-tools">
          <label className="ws-filter">
            <Icon name="search" size={14} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter folders" aria-label="Filter folders" />
          </label>
          <Segmented label="Before or after" value={side} onChange={setSide} options={[{ value: 'before', label: 'Before' }, { value: 'after', label: 'After' }]} />
        </div>
        <div
          className="ws-tree"
          onDragOver={(e) => {
            const n = targetOf(e);
            if (n) {
              e.preventDefault();
              setHover(n.id);
            }
          }}
          onDragLeave={() => setHover(null)}
          onDrop={(e) => void onDrop(e)}
          data-hover={hover ?? undefined}
        >
          <div className="ws-tree-root">
            <button type="button" className={'ws-root' + (sel === '#root' ? ' on' : '')} onClick={() => setSel('#root')}>
              <Icon name="folder" size={15} /> <b>{tree.name}</b> <span className="ui-num ui-muted">{p.photos.toLocaleString()}</span>
            </button>
          </div>
          <Tree key={side} nodes={nodes} label={side === 'after' ? 'After' : 'Before'} selected={sel} onSelect={setSel} defaultExpanded={defaultOpen} />
          {hover && <style>{`#tn-${cssId(hover)} { box-shadow: inset 0 0 0 2px var(--accent); background: var(--accent-soft-2); }`}</style>}
        </div>
      </aside>
      <section className="ws-detail" aria-label="Details">
        <RevisionNote org={org} />
        {side === 'before' ? (
          <BeforeDetail p={p} node={node} />
        ) : node.kind === 'event' && node.event ? (
          <EventPane key={node.event} org={org} job={job} id={node.event} url={url} events={p.events} onGone={() => setSel('#root')} />
        ) : node.id === '#root' || node.kind === 'events' || node.kind === 'year' ? (
          <Overview org={org} p={p} only={node.kind === 'year' ? node : null} onOpen={setSel} />
        ) : (
          <NodePane job={job} node={node} />
        )}
      </section>
    </div>
  );
}

function BeforeDetail({ p, node }: { p: Proposal; node: TreeN }) {
  return (
    <div className="ws-detail-in">
      <h2 className="ws-h">{node.id === '#root' ? p.before.name : node.name}</h2>
      <p className="ui-muted">
        {plural(node.count, 'photo')} here now{node.loose ? `, ${node.loose.toLocaleString()} of them loose at this level` : ''}. Switch to After to see where they go.
      </p>
    </div>
  );
}

// ------------------------------------------------------------------ an event

function EventPane({ org, job, id, url, events, onGone }: { org: Organization; job: number; id: string; url: string; events: EventSum[]; onGone: () => void }) {
  const { data: d, error } = useResource<EventDetail>(`/api/photos/jobs/${job}/events/${id}`, [id]);
  // A question about this event (its name after a split, one event or two) shows here, where it matters.
  const { data: qs } = useOrgQuestions(org);
  const iq = d ? questionFor(qs, { event: d.event.sig }) ?? questionFor(qs, { event: d.event.id }) : null;
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState('');
  const [splitting, setSplitting] = useState(false);
  if (error) return <div className="ws-detail-in ui-muted">{/not found/.test(error) ? 'This event changed. Pick it again in the tree.' : error}</div>;
  if (!d) return <div className="ws-detail-in"><div className="ui-skel" style={{ height: 200, borderRadius: 14 }} /></div>;
  const e = d.event;
  const edit = async (action: string, body: Record<string, unknown> = {}, ok?: string) => {
    const r = await act(() => postJ<{ proposal: Proposal }>(`/api/photos/jobs/${job}/events/${id}`, { action, ...body }), 'Couldn’t change the event');
    if (r) {
      primeShared(url, r.proposal);
      if (ok) toast(ok, { tone: 'ok', detail: 'It’s a rule for this library: Look again keeps it.' });
      if (action !== 'rename') onGone();
    }
  };
  const mergeMenu = (ev: React.MouseEvent<HTMLButtonElement>) => {
    const r = ev.currentTarget.getBoundingClientRect();
    const near = [...d.neighbours, ...events.filter((x) => x.id !== e.id && !d.neighbours.some((n) => n.id === x.id))].slice(0, 8);
    openMenu({ x: r.left, y: r.bottom + 4 }, [near.map((x) => ({ label: x.name, hint: datesLabel(x.start, x.end), icon: 'merge', run: () => void edit('merge', { with: [x.id] }, `Merged into one event`) }))], 'Merge with…');
  };
  const splitMenu = (ev: React.MouseEvent<HTMLButtonElement>) => {
    const r = ev.currentTarget.getBoundingClientRect();
    openMenu({ x: r.left, y: r.bottom + 4 }, [[
      { label: 'One event per day', icon: 'split', disabled: e.days < 2, run: () => void edit('split', { by: 'day' }, 'Split by day') },
      { label: 'At a photo…', hint: 'click the first photo of the second part', icon: 'split', run: () => setSplitting(true) },
    ]], 'Split');
  };
  const place = e.place?.city ? [e.place.city, e.place.admin1].filter(Boolean).join(', ') : null;
  return (
    <div className="ws-detail-in">
      <div className="ws-ev-head">
        {renaming ? (
          <form
            className="ws-rename"
            onSubmit={(ev) => {
              ev.preventDefault();
              if (name.trim()) void edit('rename', { name: name.trim() }, `Renamed to “${name.trim()}”`).then(() => setRenaming(false));
            }}
          >
            <input className="ui-input" autoFocus value={name} onChange={(ev) => setName(ev.target.value)} maxLength={80} aria-label="Event name" onKeyDown={(ev) => ev.key === 'Escape' && setRenaming(false)} />
            <Button size="sm" variant="primary" type="submit">
              Rename
            </Button>
          </form>
        ) : (
          <h1 className="ws-ev-title">
            <button type="button" onClick={() => (setName(e.title && e.name_source === 'you' ? e.title : e.name), setRenaming(true))} title="Rename">
              {e.name}
              <Icon name="pencil" size={15} />
            </button>
          </h1>
        )}
        <span className="ui-chip ws-type">
          <Icon name="calendar" size={12} />
          {TYPE_LABEL[e.type]}
        </span>
        <span style={{ flex: 1 }} />
        <IconButton icon="merge" label="Merge with another event" size="sm" onClick={mergeMenu} />
        <IconButton icon="split" label="Split this event" size="sm" onClick={splitMenu} />
        <IconButton icon="x" label="Not an event: sort these photos by what's in them" size="sm" onClick={() => void edit('not', {}, `“${e.name}” is no longer an event`)} />
      </div>
      <div className="ws-facts">
        <span className="ui-chip">
          <Icon name="calendar" size={12} />
          {datesLabel(e.start, e.end)}
          {e.days > 1 ? ` · ${e.days} days` : ''}
        </span>
        {place && (
          <span className="ui-chip">
            <Icon name="pin" size={12} />
            {place}
            {e.away_km && e.away_km > 50 ? ` · ${e.away_km.toLocaleString()} km from home` : ''}
          </span>
        )}
        {e.people_share > 0.2 && (
          <span className="ui-chip">
            <Icon name="users" size={12} />
            people in {Math.round(e.people_share * 100)} %
          </span>
        )}
        <span className="ui-chip">
          <Icon name="image" size={12} />
          {plural(e.count, 'photo')}
        </span>
      </div>
      <ClaudeSay className="ws-why">
        <ByClaude>Why one event:</ByClaude> <span>{d.why}</span>
      </ClaudeSay>
      {iq && <InlineQuestion org={org} q={iq} />}
      {splitting && (
        <div className="ws-splitbar" role="status">
          <Icon name="split" size={14} /> Click the first photo of the second event.
          <Button size="xs" variant="ghost" onClick={() => setSplitting(false)}>
            Cancel
          </Button>
        </div>
      )}
      {d.groups.map((g) => (
        <div key={g.category} className="ws-group">
          <div className="ws-group-h">
            <span className="ui-dot" style={{ background: catColor(g.category) }} aria-hidden="true" />
            <b>{g.name}</b>
            <span className="ui-num ui-muted">{g.count.toLocaleString()}</span>
            {g.category === 'other' && <span className="ui-muted">Didn’t fit a category; stays with the {e.type === 'trip' ? 'trip' : 'event'}</span>}
          </div>
          <Grid photos={g.photos} more={g.count - g.photos.length} onPick={splitting ? (c) => (setSplitting(false), void edit('split', { at: c.sha1 }, 'Split in two')) : undefined} />
        </div>
      ))}
      {!d.grouped && d.groups.length > 1 && <p className="ui-muted" style={{ fontSize: 12 }}>Small events stay flat on disk; the groups here are only for looking.</p>}
    </div>
  );
}

function Grid({ photos, more = 0, onPick }: { photos: Card[]; more?: number; onPick?: (c: Card) => void }) {
  const mover = useContext(MoveCtx);
  return (
    <div className="ws-grid">
      {photos.map((c) => (
        <button
          key={c.id}
          type="button"
          className={'ws-tile' + (onPick ? ' pick' : '')}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData('application/x-afs-photos', JSON.stringify([c.id]));
            e.dataTransfer.effectAllowed = 'move';
          }}
          aria-haspopup={mover ? 'menu' : undefined}
          {...(mover ? longPress((x, y) => mover.menu([c.id], { x, y })) : {})}
          onContextMenu={(e) => {
            if (!mover) return;
            e.preventDefault();
            mover.menu([c.id], { x: e.clientX, y: e.clientY });
          }}
          onClick={() => onPick?.(c)}
          title={[c.name, c.taken?.slice(0, 16)].filter(Boolean).join(' · ')}
        >
          <img src={thumb(c.sha1)} alt={[c.category, c.taken?.slice(0, 10)].filter(Boolean).join(', ') || c.name} loading="lazy" draggable={false} />
        </button>
      ))}
      {more > 0 && <span className="ws-tile more">+{more.toLocaleString()}</span>}
    </div>
  );
}

function NodePane({ job, node }: { job: number; node: TreeN }) {
  const { data } = useResource<{ total: number; items: Card[] }>(`/api/photos/jobs/${job}/node?id=${encodeURIComponent(node.id)}&limit=60`, [node.id]);
  return (
    <div className="ws-detail-in">
      <div className="ws-ev-head">
        <h1 className="ws-ev-title plain">{node.name}</h1>
        {node.new && <ChangeBadge change="new" />}
      </div>
      <p className="ui-muted" style={{ margin: '0 0 14px' }}>
        {node.kind === 'recycle'
          ? `${plural(node.count, 'photo')} (${fmtBytes(node.bytes ?? 0)}) go to the Recycle Bin: spare copies whose best copy stays. Nothing is deleted; you empty the bin yourself.`
          : node.kind === 'stay'
            ? `${plural(node.count, 'photo')} stay where they are.`
            : `${plural(node.count, 'photo')} · ${fmtBytes(node.bytes ?? 0)}`}
      </p>
      {node.children?.length ? (
        <div className="ws-subs">
          {node.children.slice(0, 12).map((c) => (
            <div key={c.id} className="ws-sub">
              <div className="ws-thumbs">{(c.samples ?? []).slice(0, 4).map((s) => <img key={s} src={thumb(s)} alt="" loading="lazy" />)}</div>
              <div>
                <b>{c.name}</b>
                <div className="ui-muted ui-num">{c.count.toLocaleString()}</div>
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {data ? <Grid photos={data.items} more={data.total - data.items.length} /> : <div className="ui-skel" style={{ height: 160, borderRadius: 12 }} />}
    </div>
  );
}

// ------------------------------------------------------------------ the overview, with the flight from the heap

interface Group {
  key: string;
  title: string;
  placeholder: string;
  sub: string;
  count: number;
  samples: string[];
  color: string;
  icon: string;
  open: string;
}

function groupsOf(p: Proposal, only: TreeN | null): Group[] {
  const out: Group[] = [];
  const evs = [...p.events].sort((a, b) => b.count - a.count).filter((e) => !only || (only.children ?? []).some((c) => c.event === e.id));
  const evNode = (id: string) => {
    let hit: TreeN | null = null;
    const walk = (n: TreeN) => {
      if (n.event === id) hit = n;
      (n.children ?? []).forEach(walk);
    };
    walk(p.tree);
    return hit as TreeN | null;
  };
  evs.slice(0, only ? 12 : 5).forEach((e, i) => {
    const n = evNode(e.id);
    out.push({ key: e.id, title: e.name, placeholder: `Event ${i + 1}`, sub: `${datesLabel(e.start, e.end)}${e.place?.city ? ' · ' + e.place.city : ''}`, count: n?.count ?? e.count,
      samples: n?.samples?.length ? n.samples : e.samples, color: e.type === 'trip' ? 'var(--c-travel)' : e.type === 'occasion' ? 'var(--c-people)' : 'var(--c-events)', icon: 'calendar', open: n?.id ?? '#root' });
  });
  if (!only)
    for (const n of p.tree.children ?? []) {
      if (n.kind === 'events') continue;
      out.push({ key: n.id, title: n.kind === 'everyday' ? 'Everyday · by what’s in them' : n.name, placeholder: n.kind === 'everyday' ? 'No event' : n.name,
        sub: n.kind === 'everyday' ? (n.children ?? []).slice(0, 3).map((c) => c.name).join(', ') : n.kind === 'recycle' ? fmtBytes(n.bytes ?? 0) : '', count: n.count,
        samples: n.samples ?? [], color: n.kind === 'recycle' ? 'var(--text-3)' : 'var(--c-food)', icon: n.kind === 'recycle' ? 'recycle' : 'folder', open: n.id });
    }
  return out;
}

function Overview({ org, p, only, onOpen }: { org: Organization; p: Proposal; only: TreeN | null; onOpen: (id: string) => void }) {
  const reduced = useReduced();
  const groups = groupsOf(p, only);
  const key = `afs.ws.flown.${org.id}`;
  const [fly] = useState(() => !only && !reduced && !sessionStorage.getItem(key) && groups.some((g) => g.samples.length));
  const stage = useRef<HTMLDivElement>(null);
  const [landed, setLanded] = useState<number[] | null>(fly ? groups.map(() => 0) : null);
  const [named, setNamed] = useState(!fly);
  useEffect(() => {
    if (!fly || !stage.current) return;
    sessionStorage.setItem(key, '1');
    const root = stage.current;
    const box = root.getBoundingClientRect();
    const heapEl = root.querySelector<HTMLElement>('.ws-heap');
    const heap = heapEl!.getBoundingClientRect();
    // Up to 40 photos fly (MOTION.md §5): round-robin across the groups so every group fills at once.
    const items: { el: HTMLImageElement; x: Spring; y: Spring; r: Spring; s: Spring; gi: number; tx: number; ty: number; at: number; done: boolean }[] = [];
    const per = groups.map((g) => g.samples.slice(0, 8));
    let k = 0;
    for (let slot = 0; slot < 8 && items.length < 40; slot++)
      groups.forEach((g, gi) => {
        const sha = per[gi][slot];
        if (!sha || items.length >= 40) return;
        const target = root.querySelectorAll<HTMLElement>(`[data-g="${gi}"] .ws-slot`)[slot];
        if (!target) return;
        const t = target.getBoundingClientRect();
        const el = document.createElement('img');
        el.src = thumb(sha);
        el.className = 'ws-flyer';
        el.alt = '';
        root.appendChild(el);
        const hx = heap.left - box.left + 30 + ((k * 97) % Math.max(40, heap.width - 120));
        const hy = heap.top - box.top + 40 + ((k * 53) % Math.max(40, heap.height - 110));
        items.push({ el, x: new Spring(hx, 'flight'), y: new Spring(hy, 'flight'), r: new Spring(((k * 37) % 30) - 15, 'flight'), s: new Spring(1, 'flight'), gi,
          tx: t.left - box.left, ty: t.top - box.top, at: 450 + k * 68, done: false });
        k++;
      });
    const counts = groups.map(() => 0);
    let start = 0;
    let raf = 0;
    let last = 0;
    const finish = () => {
      cancelAnimationFrame(raf);
      items.forEach((it) => it.el.remove());
      setLanded(null);
      setNamed(true);
      cleanup();
    };
    const tick = (now: number) => {
      if (!start) start = now;
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60;
      last = now;
      const t = now - start;
      if (t > 700) setNamed(true);
      let resting = true;
      for (const it of items) {
        if (t >= it.at && it.x.target !== it.tx) {
          it.x.to(it.tx);
          it.y.to(it.ty);
          it.r.to(0);
          it.s.to(0.667);
        }
        it.x.step(dt);
        it.y.step(dt);
        it.r.step(dt);
        it.s.step(dt);
        if (!it.done && t >= it.at && Math.hypot(it.x.x - it.tx, it.y.x - it.ty) < 3) {
          it.done = true;
          counts[it.gi]++;
          setLanded([...counts]);
        }
        if (t < it.at || !it.x.rest) resting = false;
        it.el.style.transform = `translate(${it.x.x}px, ${it.y.x}px) rotate(${it.r.x}deg) scale(${it.s.x})`;
      }
      // The heap dissolves as its photos leave (it covers the first column until then; nothing reflows).
      if (heapEl) heapEl.style.opacity = String(Math.max(0, 1 - items.filter((it) => t >= it.at).length / Math.max(1, items.length)));
      if (resting && t > 600) finish();
      else raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    // Any input skips to the end (MOTION.md §5).
    const skip = () => finish();
    const evs = ['pointerdown', 'keydown', 'wheel'];
    evs.forEach((e) => window.addEventListener(e, skip, { once: true, capture: true }));
    const cleanup = () => evs.forEach((e) => window.removeEventListener(e, skip, { capture: true }));
    return () => (cancelAnimationFrame(raf), items.forEach((it) => it.el.remove()), cleanup());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const flying = landed !== null;
  return (
    <div className={'ws-detail-in ws-overview' + (flying ? ' flying' : '')} ref={stage}>
      <div className="ws-ov-head">
        <span className="ui-cav sm" aria-hidden="true">
          <Icon name="spark" size={14} />
        </span>
        <h2 className="ws-h">{only ? `${only.name}: ${plural((only.children ?? []).length, 'event')}` : `${plural(p.events.length, 'event')}, then everyday by what’s in them`}</h2>
      </div>
      <p className="ui-muted ws-ov-sub">
        {only ? 'Pick one to see what’s in it.' : `${p.in_events.toLocaleString()} photos in events, ${p.everyday.toLocaleString()} everyday. Drag photos onto a folder on the left to re-file them.`}
      </p>
      <div className="ws-ov">
        {flying && (
          <div className="ws-heap" aria-hidden="true">
            <span>Not sorted yet</span>
          </div>
        )}
        <div className="ws-ov-grid">
          {groups.map((g, gi) => (
            <Pulse key={g.key} n={landed?.[gi] ?? 0}>
              <button type="button" className="ws-gc" data-g={gi} onClick={() => onOpen(g.open)}>
                <div className="t">
                  <span style={{ color: g.color }}>
                    <Icon name={g.icon} size={15} />
                  </span>
                  <span className="nm">
                    <span className={'a' + (named ? ' out' : '')}>{g.placeholder}</span>
                    <span className={'b' + (named ? ' in' : '')}>{g.title}</span>
                  </span>
                  <span className="cnt ui-num">{landed ? landed[gi] : <CountUp value={g.count} />}</span>
                </div>
                <div className={'s' + (named ? ' in' : '')}>{g.sub}</div>
                <div className="ws-slots">
                  {Array.from({ length: 8 }, (_, i) => (
                    <span key={i} className="ws-slot">{!flying && g.samples[i] ? <img src={thumb(g.samples[i])} alt="" loading="lazy" /> : null}</span>
                  ))}
                </div>
              </button>
            </Pulse>
          ))}
        </div>
      </div>
    </div>
  );
}

/** A 2 % pulse when a photo lands in a group (bouncy). */
function Pulse({ n, children }: { n: number; children: ReactNode }) {
  const reduced = useReduced();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (n && !reduced && ref.current) void animate(ref.current, { scale: [1.02, 1] }, bouncy);
  }, [n, reduced]);
  return <div ref={ref}>{children}</div>;
}

// ------------------------------------------------------------------ Move to… (the twin of dragging photos onto a folder)


/** Move photos to another event, group or Everyday without dragging: a menu on each photo, then a sheet of targets. */
export function PhotoMover({ job, p, url, children }: { job: number; p: Proposal; url: string; children: ReactNode }) {
  const [ids, setIds] = useState<number[] | null>(null);
  const targets = useMemo(() => {
    const out: { key: string; label: string; sub: string; depth: number; target: Record<string, unknown> }[] = [];
    const walk = (n: TreeN, depth: number) => {
      if (n.kind === 'event') out.push({ key: n.id, label: n.name, sub: plural(n.count, 'photo'), depth, target: { event: n.event } });
      else if (n.kind === 'content') out.push({ key: n.id, label: n.name, sub: plural(n.count, 'photo'), depth, target: { category: n.category } });
      else if (n.kind === 'everyday') out.push({ key: n.id, label: n.name, sub: plural(n.count, 'photo'), depth, target: { everyday: true } });
      for (const c of n.children ?? []) walk(c, depth + 1);
    };
    walk(p.tree, 0);
    return out;
  }, [p.tree]);
  const mover = useMemo<Mover>(
    () => ({
      menu: (list, at) => openMenu(at, [[{ label: list.length === 1 ? 'Move to…' : `Move ${list.length} photos to…`, hint: 'or drag onto a folder', icon: 'move', run: () => setIds(list) }]]),
    }),
    [],
  );
  const go = async (t: (typeof targets)[number]) => {
    const list = ids;
    if (!list) return; // a second tap while the sheet closes
    setIds(null);
    const r = await act(() => postJ<{ proposal: Proposal }>(`/api/photos/jobs/${job}/photos/move`, { ids: list, target: t.target }), 'Couldn’t move the photos');
    if (r) {
      primeShared(url, r.proposal);
      toast(`${plural(list.length, 'photo')} moved to “${t.label}”`, { tone: 'ok', detail: 'It’s a rule for this library; Look again keeps it.' });
    }
  };
  return (
    <MoveCtx.Provider value={mover}>
      {children}
      <Sheet open={!!ids} onClose={() => setIds(null)} title={ids && ids.length > 1 ? `Move ${ids.length} photos to…` : 'Move this photo to…'} width={460}>
        <ul className="ws-moveto" aria-label="Events and groups">
          {targets.map((t) => (
            <li key={t.key}>
              <button type="button" style={{ paddingLeft: 10 + Math.min(t.depth, 5) * 14 }} onClick={() => void go(t)}>
                <Icon name={'event' in t.target ? 'calendar' : 'category' in t.target ? 'tag' : 'image'} size={16} />
                <span className="ui-ell" style={{ flex: 1 }}>{t.label}</span>
                <span className="ui-muted ui-num" style={{ fontSize: 12 }}>{t.sub}</span>
              </button>
            </li>
          ))}
        </ul>
      </Sheet>
    </MoveCtx.Provider>
  );
}

// ------------------------------------------------------------------ the phone (mockup 19): After as event cards, Before as a
// drill-down list, and the other views as tabs under the stepper.

type PTab = 'after' | 'before' | 'duplicates' | 'categories' | 'structure';
function PhoneFrame({ org, p, job, url }: { org: Organization; p: Proposal; job: number; url: string }) {
  const [tab, setTab] = useState<PTab>(() => lsGet(`afs.ws.ptab.${org.id}`, 'after') as PTab);
  const choose = (t: PTab) => {
    setTab(t);
    lsSet(`afs.ws.ptab.${org.id}`, t);
  };
  const before = useMemo(() => toNodes(p.before, '', true), [p.before]);
  return (
    <>
      <HeadSlot>
        <Tabs
          label="Proposal views"
          idBase="ws-pprop"
          value={tab}
          onChange={choose}
          tabs={[
            { value: 'after', label: 'After' },
            { value: 'before', label: 'Before' },
            { value: 'duplicates', label: 'Duplicates', count: (p.dupes.recycle || '').toLocaleString() },
            { value: 'categories', label: 'Categories' },
            { value: 'structure', label: 'Structure' },
          ]}
        />
      </HeadSlot>
      <div className="ws-tabpanel" id={`ws-pprop-panel-${tab}`} role="tabpanel" aria-labelledby={`ws-pprop-tab-${tab}`}>
        <PhotoMover job={job} p={p} url={url}>
          <Suspense fallback={<div className="ws-pad"><div className="ui-skel" style={{ height: 240, borderRadius: 14 }} /></div>}>
            {tab === 'after' && <PhonePropose org={org} p={p} job={job} />}
            {tab === 'before' && (
              <div className="ws-pad">
                <p className="ui-muted" style={{ margin: '0 0 6px', fontSize: 12.5 }}>
                  The folders as they are now: {plural(p.photos, 'photo')}. Nothing changes until you approve.
                </p>
                <DrillTree nodes={before} rootLabel={p.before.name} label="The folders as they are now" />
              </div>
            )}
            {tab === 'duplicates' && <Duplicates org={org} job={job} onBack={() => choose('after')} />}
            {tab === 'categories' && <Categories org={org} job={job} p={p} />}
            {tab === 'structure' && <Structure org={org} job={job} p={p} onUsed={() => choose('after')} />}
          </Suspense>
        </PhotoMover>
      </div>
    </>
  );
}
