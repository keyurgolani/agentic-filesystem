// "The proposal so far" (Clarify's rail, mockup 06): the top of the proposal tree in a few lines. Events by name
// (a name that is still a guess shows in Claude's colour with "?"), Everyday by what's in it, the other kinds, and
// what goes to the Recycle Bin. A row whose count changed flashes once.
import { useEffect, useRef } from 'react';
import { Icon } from '../../icons';
import { fmtBytes, type EventSum, type TreeN } from './api';

const CAT_VAR: Record<string, string> = {
  selfies: 'var(--c-people)', family: 'var(--c-people)', food: 'var(--c-food)', nature: 'var(--c-nature)', places: 'var(--c-travel)',
  pets: 'var(--c-pets)', screenshots: 'var(--c-screens)', memes: 'var(--c-memes)', docs: 'var(--c-docs)', things: 'var(--c-things)', other: 'var(--c-other)',
};
export const catColor = (k?: string) => (k && CAT_VAR[k]) || 'var(--c-other)';

function eventsOf(t: TreeN): TreeN[] {
  const out: TreeN[] = [];
  const walk = (n: TreeN) => {
    if (n.kind === 'event') out.push(n);
    (n.children ?? []).forEach(walk);
  };
  walk(t);
  return out;
}

export function MiniTree({ tree, events, max = 3 }: { tree: TreeN; events: EventSum[]; max?: number }) {
  const prev = useRef(new Map<string, number>());
  const flashes = new Set<string>();
  const now = new Map<string, number>();
  const walk = (n: TreeN) => {
    now.set(n.id, n.count);
    if (prev.current.size && prev.current.get(n.id) !== n.count && n.kind !== 'root') flashes.add(n.id);
    (n.children ?? []).forEach(walk);
  };
  walk(tree);
  useEffect(() => {
    prev.current = now;
  });
  const guess = new Set(events.filter((e) => e.confidence < 0.6 && e.name_source !== 'you').map((e) => e.id));
  const top = tree.children ?? [];
  const evTop = top.find((n) => n.kind === 'events');
  const evs = evTop ? eventsOf(evTop).sort((a, b) => b.count - a.count) : [];
  const row = (n: TreeN, icon: string | null, label: React.ReactNode, ind = false, dot?: string) => (
    <div key={n.id} className={'ws-mt-r' + (ind ? ' ind' : '') + (flashes.has(n.id) ? ' flash' : '')}>
      {dot ? <span className="ui-dot" style={{ background: dot }} aria-hidden="true" /> : icon && <Icon name={icon} size={14} />}
      <span className="ui-ell">{label}</span>
      <span className="c ui-num">{n.count.toLocaleString()}</span>
    </div>
  );
  return (
    <div className="ws-mt" role="group" aria-label="The proposal so far">
      {evTop && (
        <>
          <div className="ws-mt-r">
            <Icon name="folder" size={14} />
            <b>Events</b>
            <span className="c ui-num">
              {evs.length} · {evTop.count.toLocaleString()}
            </span>
          </div>
          {evs.slice(0, max).map((n) =>
            row(n, 'calendar', guess.has(n.event ?? '') ? <span className="clay-text">{n.name}?</span> : n.name, true),
          )}
          {evs.length > max && <div className="ws-mt-r ind ui-muted">+ {evs.length - max} more</div>}
        </>
      )}
      {top
        .filter((n) => n.kind !== 'events')
        .map((n) =>
          n.kind === 'recycle' ? (
            <div key={n.id} className={'ws-mt-r muted' + (flashes.has(n.id) ? ' flash' : '')}>
              <Icon name="recycle" size={14} />
              <span>Recycle Bin: {n.count.toLocaleString()} {n.detail ?? 'copies'}</span>
              <span className="c ui-num">{fmtBytes(n.bytes ?? 0)}</span>
            </div>
          ) : (
            <div key={n.id}>
              {row(n, n.kind === 'shoots' ? 'camera' : n.kind === 'stay' ? 'pin' : 'folder', <b>{n.name}</b>)}
              {n.kind === 'everyday' && (n.children ?? []).slice(0, 5).map((c) => row(c, null, c.name, true, catColor(c.category)))}
            </div>
          ),
        )}
    </div>
  );
}
