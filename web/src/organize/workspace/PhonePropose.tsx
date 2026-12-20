// Propose on a phone (mockup 19): chips for the top folders, events as cards with a cover mosaic (one big, two
// small), smaller events as rows, and the totals with Approve in the sticky bar below. Tapping a card opens its
// photos as a list; the pencil renames (the same rule as on the desktop).
import { useContext, useState } from 'react';
import { Icon } from '../../icons';
import { Button, IconButton } from '../../ui';
import { toast } from '../../store';
import type { Organization } from '../../shell/v2store';
import { act, datesLabel, plural, postJ, primeShared, thumb, useResource, type EventDetail, type Proposal, type TreeN } from './api';
import { MoveCtx } from './movectx';

export function PhonePropose({ p, job }: { org: Organization; p: Proposal; job: number }) {
  const [chip, setChip] = useState<string>('events');
  const [open, setOpen] = useState<string | null>(null);
  const top = p.tree.children ?? [];
  const chips = [{ id: 'events', label: `Events ${p.events.length}` }, ...top.filter((n) => n.kind !== 'events' && n.kind !== 'recycle').map((n) => ({ id: n.id, label: `${n.name} ${n.count.toLocaleString()}` }))];
  const evs = [...p.events].sort((a, b) => b.start.localeCompare(a.start));
  const node = top.find((n) => n.id === chip);
  if (open) return <PhoneEvent job={job} id={open} onBack={() => setOpen(null)} />;
  return (
    <div className="ws-phone-prop">
      <div className="ws-chiprow" role="tablist" aria-label="Folders">
        {chips.map((c) => (
          <button key={c.id} role="tab" aria-selected={chip === c.id} className={'ws-pchip' + (chip === c.id ? ' on' : '')} onClick={() => setChip(c.id)}>
            {c.id === 'events' && <Icon name="calendar" size={14} />}
            {c.label}
          </button>
        ))}
      </div>
      {chip === 'events' ? (
        <div className="ws-pcards">
          {evs.map((e, i) =>
            i < 2 || e.count >= 100 ? (
              <button key={e.id} className="ws-pcard" onClick={() => setOpen(e.id)}>
                <div className="mosaic">
                  {e.samples.slice(0, 3).map((s, k) => (
                    <img key={s} src={thumb(s)} alt="" className={k ? 'small' : 'big'} loading="lazy" />
                  ))}
                </div>
                <div className="b">
                  <b>{e.name}</b>
                  <span className="ui-muted">
                    {plural(e.count, 'photo')} · {e.days > 1 ? `${e.days} days` : datesLabel(e.start, e.end)}
                  </span>
                </div>
              </button>
            ) : (
              <button key={e.id} className="ws-prow" onClick={() => setOpen(e.id)}>
                <span className="stack">
                  {e.samples.slice(0, 3).map((s) => (
                    <img key={s} src={thumb(s)} alt="" loading="lazy" />
                  ))}
                </span>
                <span className="b">
                  <b>{e.name}</b>
                  <span className="ui-muted">{plural(e.count, 'photo')} · {datesLabel(e.start, e.end)}</span>
                </span>
                <Icon name="chevron" size={16} />
              </button>
            ),
          )}
        </div>
      ) : node ? (
        <PhoneNode n={node} />
      ) : null}
    </div>
  );
}

function PhoneNode({ n }: { n: TreeN }) {
  return (
    <div className="ws-pcards">
      {(n.children?.length ? n.children : [n]).map((c) => (
        <div key={c.id} className="ws-prow static">
          <span className="stack">{(c.samples ?? []).slice(0, 3).map((s) => <img key={s} src={thumb(s)} alt="" loading="lazy" />)}</span>
          <span className="b">
            <b>{c.name}</b>
            <span className="ui-muted ui-num">{c.count.toLocaleString()}</span>
          </span>
        </div>
      ))}
    </div>
  );
}

function PhoneEvent({ job, id, onBack }: { job: number; id: string; onBack: () => void }) {
  const { data } = useResource<EventDetail>(`/api/photos/jobs/${job}/events/${id}`, [id]);
  const mover = useContext(MoveCtx);
  const [name, setName] = useState<string | null>(null);
  if (!data) return <div className="ws-pad"><div className="ui-skel" style={{ height: 200, borderRadius: 14 }} /></div>;
  const e = data.event;
  const rename = async () => {
    if (!name?.trim()) return;
    const r = await act(() => postJ<{ proposal: Proposal }>(`/api/photos/jobs/${job}/events/${id}`, { action: 'rename', name: name.trim() }), 'Couldn’t rename it');
    if (r) {
      primeShared(`/api/photos/jobs/${job}/proposal`, r.proposal);
      toast(`Renamed to “${name.trim()}”`, { tone: 'ok' });
      onBack();
    }
  };
  return (
    <div className="ws-phone-ev">
      <Button size="sm" variant="subtle" icon="chevronLeft" onClick={onBack}>
        Events
      </Button>
      {name === null ? (
        <div className="ws-pev-h">
          <h2>{e.name}</h2>
          <IconButton icon="pencil" label="Rename" onClick={() => setName(e.name)} />
        </div>
      ) : (
        <form className="ws-typename" onSubmit={(ev) => (ev.preventDefault(), void rename())}>
          <input className="ui-input" autoFocus value={name} maxLength={80} onChange={(ev) => setName(ev.target.value)} aria-label="Event name" />
          <Button type="submit" size="sm" variant="primary">
            Rename
          </Button>
        </form>
      )}
      <p className="ui-muted">{datesLabel(e.start, e.end)} · {plural(e.count, 'photo')}</p>
      <p className="ws-why-p clay-text">
        <Icon name="spark" size={13} /> {data.why}
      </p>
      {data.groups.map((g) => (
        <div key={g.category}>
          <div className="ws-group-h">
            <b>{g.name}</b> <span className="ui-muted ui-num">{g.count}</span>
          </div>
          <div className="ws-grid phone">
            {g.photos.slice(0, 9).map((c) => (
              <button
                key={c.id}
                type="button"
                className="ws-ptile"
                aria-haspopup="menu"
                aria-label={`Photo${c.taken ? ', ' + c.taken.slice(0, 10) : ''}${g.name ? ', ' + g.name : ''}: move it`}
                onClick={(ev) => {
                  const r = ev.currentTarget.getBoundingClientRect();
                  mover?.menu([c.id], { x: r.left + r.width / 2, y: r.bottom });
                }}
              >
                <img src={thumb(c.sha1)} alt="" loading="lazy" />
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
