// Duplicates and similar shots (WP-P3, PRODUCT.md §5.5, mockup 09). "Keep the best of all N" sets every group in one
// click; each group has Keep best / Keep all (copies) or Keep top pick / Keep 2 / Keep all (similar shots); each photo
// has Keep this, Recycle and Not a duplicate (a rule: never grouped again, it survives a re-analysis). Keys: K keep,
// R recycle, N not a duplicate (the focused photo), ←/→ between groups. Every group keeps one photo whatever is chosen.
// The rail: what's left after the cleanup, how the best copy is picked, and the not-duplicates.
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../icons';
import { Button, Segmented, Tabs } from '../../ui';
import { orgAction, type Organization } from '../../shell/v2store';
import { act, fmtBytes, plural, postJ, thumb, useResource, type DupGroup, type DupMember, type Dupes, type Totals } from './api';
import { useBar } from './slots';

type Tab = 'exact' | 'similar' | 'not';
const BADGE: Record<string, [string, string]> = { date: ['DATE', 'ok'], gps: ['GPS', 'ok'], whatsapp: ['WHATSAPP', 'warn'], copy: ['COPY', 'warn'], event: ['IN AN EVENT', 'ok'], raw: ['RAW', 'ok'] };

export default function Duplicates({ org, job, onBack }: { org: Organization; job: number; onBack: () => void }) {
  const { data, setData } = useResource<Dupes>(`/api/photos/jobs/${job}/dupes`, [job]);
  const [tab, setTab] = useState<Tab>('exact');
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const change = async (body: Record<string, unknown>) => {
    setBusy(true);
    const r = await act(() => postJ<{ dupes: Dupes; totals: Totals }>(`/api/photos/jobs/${job}/dupes`, body), 'Couldn’t change that');
    setBusy(false);
    if (r) setData(r.dupes);
    return r;
  };
  useBar(
    data
      ? {
          facts: (
            <span>
              <Icon name="recycle" size={14} /> <b className="ui-num">{data.summary.recycle.toLocaleString()}</b> to the Recycle Bin · {fmtBytes(data.summary.freed)} · Nothing deleted
            </span>
          ),
          actions: (
            <>
              <Button onClick={onBack}>Back to folders</Button>
              <Button variant="primary" icon="check" disabled={!['ready', 'stale'].includes(org.state)} onClick={() => void orgAction(org.id, 'approve')}>
                Approve and apply
              </Button>
            </>
          ),
        }
      : null,
    [data?.summary.recycle, data?.summary.freed, org.state],
  );
  // K / R / N on the focused photo; ←/→ move between groups.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
      const tile = t.closest<HTMLElement>('[data-sha1]');
      const k = e.key.toLowerCase();
      if (tile && (k === 'k' || k === 'r' || k === 'n')) {
        e.preventDefault();
        const sha1 = tile.dataset.sha1!;
        void change(k === 'n' ? { action: 'not', sha1 } : { action: 'item', sha1, decision: k === 'k' ? 'keep' : 'recycle' });
      }
      if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && t.closest('.ws-dgroup')) {
        const groups = [...(listRef.current?.querySelectorAll<HTMLElement>('.ws-dgroup') ?? [])];
        const i = groups.indexOf(t.closest('.ws-dgroup') as HTMLElement);
        const next = groups[i + (e.key === 'ArrowRight' ? 1 : -1)];
        if (next) {
          e.preventDefault();
          next.querySelector<HTMLElement>('[data-sha1]')?.focus();
        }
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  });
  if (!data) return <div className="ws-pad"><div className="ui-skel" style={{ height: 260, borderRadius: 14 }} /></div>;
  const s = data.summary;
  const n = s.groups + s.stacks;
  const list = tab === 'exact' ? data.groups : tab === 'similar' ? data.stacks : [];
  return (
    <div className="ws-split">
      <div className="ws-main" role="region" aria-label="Duplicates" tabIndex={0} ref={listRef}>
        <section className="ws-dhero">
          <div className="big">
            <b className="ui-num">{fmtBytes(s.best_all_frees)}</b>
            <span>you’d free</span>
          </div>
          <div className="txt">
            <h3>Keep the best of each group</h3>
            <p>
              {plural(s.groups, 'group')} of copies and {plural(s.stacks, 'burst')} of similar shots. I keep one best photo per group; the rest go to the Recycle Bin, where you can restore them.
            </p>
          </div>
          <div className="acts">
            <Button variant="primary" icon="check" busy={busy} disabled={!n} onClick={() => void change({ action: 'best_all' })}>
              Keep the best of all {n.toLocaleString()}
            </Button>
            <span className="ui-muted">or go through them one by one below</span>
          </div>
        </section>
        <div className="ws-dtabs">
          <Tabs
            label="Kinds of duplicates"
            idBase="ws-dup"
            value={tab}
            onChange={setTab}
            tabs={[
              { value: 'exact', label: 'Copies', count: s.groups },
              { value: 'similar', label: 'Similar shots', count: s.stacks },
              { value: 'not', label: 'Not duplicates', count: data.not_dupes.length },
            ]}
          />
          <span style={{ flex: 1 }} />
          <span className="ui-muted" style={{ fontSize: 12 }}>
            Sorted by space freed · keys <kbd>K</kbd> keep, <kbd>R</kbd> recycle, <kbd>N</kbd> not a duplicate
          </span>
        </div>
        <div id={`ws-dup-panel-${tab}`} role="tabpanel" aria-labelledby={`ws-dup-tab-${tab}`} className="ws-dlist">
          {tab === 'not' ? (
            data.not_dupes.length ? (
              data.not_dupes.map((p) => (
                <div key={p.sha1s.join()} className="ws-notdup">
                  {p.sha1s.map((sh) => <img key={sh} src={thumb(sh)} alt="" loading="lazy" />)}
                  <span>
                    {p.a?.name ?? 'a photo'} and {p.b?.name ?? 'a photo'}: you said they aren’t duplicates.
                  </span>
                  <Button size="xs" variant="ghost" onClick={() => void change({ action: 'undo_not', sha1: p.sha1s[0] })}>
                    Group them again
                  </Button>
                </div>
              ))
            ) : (
              <p className="ui-muted">Nothing here. “Not a duplicate” on a photo keeps it out of its group for good.</p>
            )
          ) : list.length ? (
            list.map((g) => <Group key={g.sig} g={g} onChange={change} />)
          ) : (
            <p className="ui-muted">{tab === 'exact' ? 'No copies found.' : 'No bursts or near-identical frames.'}</p>
          )}
        </div>
      </div>
      <aside className="ws-rail" aria-label="After the cleanup">
        <div className="ws-rail-h big">
          <h3>After the cleanup</h3>
        </div>
        <div className="ws-stats">
          <div>
            <b className="ui-num">{s.after.toLocaleString()}</b>
            <span>photos (−{s.recycle.toLocaleString()})</span>
          </div>
          <div>
            <b className="ui-num accent">{fmtBytes(s.freed)}</b>
            <span>freed</span>
          </div>
          <div>
            <b className="ui-num">{s.by_rules.toLocaleString()}</b>
            <span>decided by the rules</span>
          </div>
          <div>
            <b className="ui-num">{s.by_you.toLocaleString()}</b>
            <span>decided by you</span>
          </div>
        </div>
        <div className="ws-rail-h">How I pick the best copy</div>
        <ul className="ws-rules">
          {data.rules.map((r) => (
            <li key={r}>
              <Icon name="check" size={13} /> {r}
            </li>
          ))}
        </ul>
        <div className="ws-note">
          <Icon name="shieldCheck" size={14} />
          <span>
            Nothing is deleted. Recycled photos keep their folder path inside the Recycle Bin, and <b>Undo</b> puts them back.
          </span>
        </div>
      </aside>
    </div>
  );
}

function Group({ g, onChange }: { g: DupGroup; onChange: (b: Record<string, unknown>) => Promise<unknown> }) {
  const similar = g.kind === 'burst' || g.kind === 'similar';
  const title =
    g.kind === 'screen_copy'
      ? 'A screenshot of a photo you have'
      : g.kind === 'exact'
      ? `${plural(g.members.length, 'file')}`
      : g.kind === 'near'
        ? `${plural(g.members.length, 'copy', 'copies')}, re-saved`
        : g.kind === 'burst'
          ? `${g.members.length} shots in ${Math.max(1, g.span_s ?? 1)} second${(g.span_s ?? 1) === 1 ? '' : 's'}`
          : `${g.members.length} shots of one view, ${Math.max(1, Math.round((g.span_s ?? 60) / 60))} minutes apart`;
  const frees = similar ? (g.mode === 'all' ? `frees ${fmtBytes(g.frees_if_one ?? 0)} if you keep 1` : `frees ${fmtBytes(g.bytes)}`) : `frees ${fmtBytes(g.bytes)}`;
  return (
    <section role="group" className={'ws-dgroup' + (g.by_you ? ' mine' : '')} aria-label={title}>
      <div className="h">
        <span className={'ui-chip ' + (similar ? 'clay' : '')}>
          <Icon name={similar ? 'layers' : 'copy'} size={12} />
          {g.kind === 'screen_copy' ? 'Screenshot copy' : g.kind === 'exact' ? 'Exact copies' : g.kind === 'near' ? 'Near copies' : g.kind === 'burst' ? 'Burst' : 'Similar'}
        </span>
        <b>{title}</b>
        <span className="ui-muted">· {frees}</span>
        <span style={{ flex: 1 }} />
        {g.by_you && <span className="ui-pill ok">You chose</span>}
        {similar ? (
          <Segmented
            label="Keep"
            value={g.mode === 'best' ? 'top' : g.mode}
            onChange={(v) => void onChange({ action: 'group', sig: g.sig, mode: v })}
            options={[{ value: 'top', label: 'Keep top pick' }, { value: 'keep2', label: 'Keep 2' }, { value: 'all', label: 'Keep all' }]}
          />
        ) : (
          <Segmented
            label="Keep"
            value={g.mode === 'all' ? 'all' : 'best'}
            onChange={(v) => void onChange({ action: 'group', sig: g.sig, mode: v })}
            options={[{ value: 'all', label: 'Keep all' }, { value: 'best', label: 'Keep best' }]}
          />
        )}
      </div>
      <div className="ws-dtiles">
        {g.members.map((c) => (
          <Tile key={c.id} c={c} best={c.id === (g.best ?? g.top)} top={!!c.top} similar={similar} onChange={onChange} />
        ))}
      </div>
    </section>
  );
}

function Tile({ c, best, top, similar, onChange }: { c: DupMember; best: boolean; top: boolean; similar: boolean; onChange: (b: Record<string, unknown>) => Promise<unknown> }) {
  const keep = c.decision === 'keep';
  return (
    <figure className={'ws-dtile' + (keep ? ' keep' : ' rec')} tabIndex={0} data-sha1={c.sha1} aria-label={`${c.name}: ${keep ? 'kept' : 'goes to the Recycle Bin'}`}>
      <div className="img">
        <img src={thumb(c.sha1)} alt="" loading="lazy" />
        <span className={'ui-pill ' + (keep ? 'ok' : '') + ' tag'}>
          <Icon name={keep ? (top ? 'star' : 'check') : 'recycle'} size={11} />
          {keep ? (best && !c.by_you ? (top || similar ? 'Top pick' : 'Best') : 'Keep') : 'Recycle'}
        </span>
        <div className="acts" role="group" aria-label="Choose">
          <button type="button" onClick={() => void onChange({ action: 'item', sha1: c.sha1, decision: 'keep' })} disabled={keep}>
            <Icon name="check" size={12} /> Keep this
          </button>
          <button type="button" onClick={() => void onChange({ action: 'item', sha1: c.sha1, decision: 'recycle' })} disabled={!keep}>
            <Icon name="recycle" size={12} /> Recycle
          </button>
          <button type="button" onClick={() => void onChange({ action: 'not', sha1: c.sha1 })}>
            <Icon name="x" size={12} /> Not a duplicate
          </button>
        </div>
      </div>
      <figcaption>
        <span className="ui-mono ui-ell">{c.name}</span>
        <span className="meta">
          {fmtBytes(c.size ?? 0)}
          {(c.badges ?? []).slice(0, 2).map((b) => (
            <span key={b} className={'ws-badge ' + (BADGE[b]?.[1] ?? '')}>
              {BADGE[b]?.[0] ?? b}
            </span>
          ))}
        </span>
        {c.note && <span className="ui-muted">{c.note}</span>}
        {c.by_you && <span className="ui-muted">you {keep ? 'kept' : 'recycled'} it</span>}
      </figcaption>
    </figure>
  );
}
