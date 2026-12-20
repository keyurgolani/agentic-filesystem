// Structure (WP-P2, PRODUCT.md §5.3-§5.4, mockup 08): what the photos have in common (facets with counts and
// samples), a stack of folder levels built by dragging a facet in (or with the + buttons: every drag has a twin),
// the live preview tree under it, the global options, and on the left 2-4 ready schemes for this library with why
// each fits. "Use this structure" saves it (a rule for this folder; "Save as a scheme" keeps it for other folders).
import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { Icon } from '../../icons';
import { Button, IconButton, Pill, Segmented, Switch, Tree, type TreeNode } from '../../ui';
import { fade, snappy, useReduced } from '../../motion';
import { toast } from '../../store';
import type { Organization } from '../../shell/v2store';
import { act, plural, postJ, primeShared, thumb, useResource, type Facet, type Level, type Proposal, type Scheme, type TreeN } from './api';
import { catColor } from './MiniTree';

const FACET_LEVEL: Record<string, Level> = {
  year: { facet: 'year' },
  event: { facet: 'event', otherwise: 'Everyday' },
  place: { facet: 'place', granularity: 'city' },
  people: { facet: 'people' },
  camera: { facet: 'camera' },
  content: { facet: 'content', threshold: 60 },
  source: { facet: 'source' },
};
const FACET_ICON: Record<string, string> = { year: 'calendar', event: 'sparkles', place: 'pin', people: 'users', camera: 'camera', lens: 'eye', content: 'tag', source: 'image', quality: 'eyeScan', orientation: 'grid', folder: 'folder' };

function levelTitle(L: Level) {
  switch (L.facet) {
    case 'year':
      return { year: 'Year', year_month: 'Year and month', month_name: 'Month', season: 'Season' }[L.granularity ?? 'year'] ?? 'Year';
    case 'month':
      return 'Month';
    case 'event':
      return `Event, otherwise “${L.otherwise ?? 'Everyday'}”`;
    case 'content':
      return 'What’s in them';
    case 'place':
      return { city: 'Place: town or city', country: 'Place: country', home_away: 'Home or away' }[L.granularity ?? 'city'] ?? 'Place';
    case 'camera':
      return 'Camera';
    case 'source':
      return 'Kind and source';
    case 'people':
      return 'With or without people';
    case 'type':
      return 'Kind of event';
    case 'fixed':
      return `A folder “${L.name ?? 'Photos'}”`;
    default:
      return L.facet;
  }
}

function levelDetail(L: Level, f: Record<string, Facet>, p: Proposal) {
  switch (L.facet) {
    case 'year': {
      const ys = (f.year?.rows ?? []).map((r) => r.label);
      return ys.length ? `${ys[0]} to ${ys[ys.length - 1]} · ${plural(ys.length, 'folder')} · from the capture date` : 'From the capture date';
    }
    case 'event':
      return `${plural(p.events.length, 'event')} · ${plural(p.everyday, 'photo')} ${p.everyday === 1 ? 'is' : 'are'} in no event${L.group ? ' · events by year under “' + L.group + '”' : ''}`;
    case 'content':
      return `${L.threshold ? `Only for groups over ${L.threshold} photos` : 'Always'} · always has Other`;
    case 'place':
      return `${(f.place?.total ?? 0).toLocaleString()} located; the rest go to “${L.missing ?? 'No place'}”`;
    case 'camera':
      return (f.camera?.rows ?? []).slice(0, 3).map((r) => r.label).join(' · ');
    default:
      return '';
  }
}

export default function Structure({ job, p, onUsed }: { org: Organization; job: number; p: Proposal; onUsed: () => void }) {
  const facets = useResource<{ facets: Facet[] }>(`/api/photos/jobs/${job}/facets`, [job]);
  const schemes = useResource<{ schemes: Scheme[]; default: string; in_use: string | null }>(`/api/photos/jobs/${job}/schemes`, [job]);
  const [levels, setLevels] = useState<Level[]>(p.levels);
  const [opts, setOpts] = useState<{ name_format: string; small_to_other: number; max_folder: number }>({
    name_format: String(p.options.name_format ?? 'place_month'),
    small_to_other: Number(p.options.small_to_other ?? 10),
    max_folder: Number(p.options.max_folder ?? 500),
  });
  const [preview, setPreview] = useState<{ tree: TreeN; warnings: { level: number; text: string }[]; ms: number } | null>(null);
  const [over, setOver] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const [scheme, setScheme] = useState<string | null>(null);
  const reduced = useReduced();
  const f = useMemo(() => Object.fromEntries((facets.data?.facets ?? []).map((x) => [x.key, x])), [facets.data]);
  const dirty = JSON.stringify(levels) !== JSON.stringify(p.levels) || opts.name_format !== p.options.name_format;

  // The live preview: debounced, never ahead of what the worker compiled.
  const seq = useRef(0);
  useEffect(() => {
    const my = ++seq.current;
    const t = setTimeout(() => {
      void postJ<{ tree: TreeN; warnings: { level: number; text: string }[]; ms: number }>(`/api/photos/jobs/${job}/structure/preview`, { levels, options: opts })
        .then((r) => my === seq.current && setPreview(r))
        .catch((e) => my === seq.current && toast('The preview failed', { tone: 'warn', detail: e instanceof Error ? e.message : String(e) }));
    }, 120);
    return () => clearTimeout(t);
  }, [job, levels, opts]);

  const add = (key: string) => {
    const L = FACET_LEVEL[key];
    if (!L || levels.length >= 5) return;
    setLevels([...levels, { ...L }]);
    setScheme(null);
  };
  const use = async () => {
    const r = await act(() => postJ<{ proposal: Proposal }>(`/api/photos/jobs/${job}/structure`, { levels, options: opts, scheme: scheme ?? 'custom' }), 'Couldn’t use this structure');
    if (r) {
      primeShared(`/api/photos/jobs/${job}/proposal`, r.proposal);
      toast('The proposal uses this structure', { tone: 'ok', detail: `${r.proposal.totals.moves.toLocaleString()} moves into ${plural(r.proposal.totals.new_folders, 'new folder')}.` });
      onUsed();
    }
  };
  const [naming, setNaming] = useState<string | null>(null);
  const saveAs = async (name: string) => {
    const r = await act(() => postJ(`/api/photos/jobs/${job}/structure`, { levels, options: opts, scheme: scheme ?? 'custom', save_as: name }), 'Couldn’t save it');
    if (r) {
      setNaming(null);
      toast(`Saved “${name}”`, { tone: 'ok', detail: 'Settings → Assistant lists it with what I’ve learned.' });
    }
  };
  const missingDate = levels.find((L) => L.facet === 'year')?.missing ?? 'Undated';
  const inUse = schemes.data?.in_use ?? p.scheme;
  return (
    <div className="ws-struct">
      <section className="ws-schemes" aria-label="Suggested for this library">
        <div className="ws-col-h">
          <span className="ui-cav sm" aria-hidden="true">
            <Icon name="spark" size={13} />
          </span>
          <h3>Suggested for this library</h3>
        </div>
        {!schemes.data && <div className="ui-skel" style={{ height: 300, borderRadius: 14 }} />}
        {schemes.data?.schemes.map((s) => (
          <button
            key={s.id}
            type="button"
            className={'ws-scheme' + ((scheme ?? (dirty ? null : inUse)) === s.id ? ' on' : '') + (s.available ? '' : ' off')}
            disabled={!s.available || !s.levels}
            onClick={() => {
              if (!s.levels) return;
              setLevels(s.levels);
              setScheme(s.id);
            }}
          >
            <div className="h">
              <b>{s.title}</b>
              {inUse === s.id && !dirty && <Pill tone="ok" icon={null}>In use</Pill>}
            </div>
            <p>
              {s.why}
              {s.why_by === 'model' && <span className="ws-by" title="Worded by the local model from the same numbers"> · by Claude, locally</span>}
              {s.why_by === 'claude' && <span className="ws-by" title="Claude designed this structure for this library (the structure task)"> · Claude’s structure</span>}
            </p>
            {s.sample.length > 0 && <pre className="ws-sample">{s.sample.join('\n')}</pre>}
            {s.available ? (
              <div className="ws-fit">
                <span>Fits</span>
                <span className="ws-fitbar">
                  <i style={{ transform: `scaleX(${Math.max(0.04, Math.min(1, s.fit.value))})` }} />
                </span>
                <span className="ui-num">{s.fit.label}</span>
              </div>
            ) : (
              <span className="ui-pill clay" style={{ alignSelf: 'flex-start' }}>
                <Icon name="question" size={12} />
                {s.fit.label}
              </span>
            )}
          </button>
        ))}
      </section>

      <section className="ws-facets" aria-label="What your photos have in common">
        <div className="ws-col-h">
          <h3>What your photos have in common</h3>
          <span className="ui-muted">drag one into the structure</span>
        </div>
        {!facets.data && <div className="ui-skel" style={{ height: 300, borderRadius: 14 }} />}
        <div className="ws-fgrid">
          {(facets.data?.facets ?? []).filter((x) => x.key !== 'orientation').map((x) => (
            <FacetCard key={x.key} f={x} canDrag={!!FACET_LEVEL[x.key] && !levels.some((L) => L.facet === FACET_LEVEL[x.key].facet && x.key !== 'place')} onAdd={() => add(x.key)} />
          ))}
        </div>
      </section>

      <section className="ws-builder" aria-label="Folder structure">
        <div className="ws-col-h">
          <h3>Folder structure</h3>
          <span style={{ flex: 1 }} />
          <Button size="xs" variant="ghost" icon="undo" onClick={() => (setLevels(p.levels), setScheme(null))} disabled={!dirty}>
            Reset
          </Button>
        </div>
        <ol className="ws-levels">
          <AnimatePresence initial={false}>
            {levels.map((L, i) => (
              <m.li key={i + L.facet} initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={reduced ? fade : snappy} className={'ws-level' + (preview?.warnings.some((w) => w.level === i) ? ' warn' : '')}>
                <div className="ws-lrow">
                  <Icon name="grip" size={14} />
                  <span className="n ui-num">{i + 1}</span>
                  <div className="b">
                    <b>{levelTitle(L)}</b>
                    <span>{levelDetail(L, f, p)}</span>
                  </div>
                  <IconButton icon="chevronUp" label="Move up" size="xs" disabled={i === 0} onClick={() => setLevels(move(levels, i, i - 1))} />
                  <IconButton icon="chevronDown" label="Move down" size="xs" disabled={i === levels.length - 1} onClick={() => setLevels(move(levels, i, i + 1))} />
                  <IconButton icon={open === i ? 'chevronUp' : 'sliders'} label="Options" size="xs" onClick={() => setOpen(open === i ? null : i)} />
                  <IconButton icon="x" label="Remove this level" size="xs" disabled={levels.length === 1} onClick={() => (setLevels(levels.filter((_, j) => j !== i)), setOpen(null))} />
                </div>
                {open === i && <LevelOptions L={L} onChange={(n) => setLevels(levels.map((x, j) => (j === i ? n : x)))} />}
              </m.li>
            ))}
          </AnimatePresence>
        </ol>
        {levels.length < 5 && (
          <div
            className={'ws-drop' + (over ? ' over' : '')}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes('application/x-afs-facet')) {
                e.preventDefault();
                setOver(true);
              }
            }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setOver(false);
              add(e.dataTransfer.getData('application/x-afs-facet'));
            }}
          >
            <Icon name="plus" size={14} /> {over ? `Drop to add level ${levels.length + 1}` : `Drag a card here for level ${levels.length + 1}`}
          </div>
        )}
        {preview?.warnings.map((w) => (
          <div key={w.text} className="ws-warnline" role="status">
            <Icon name="alert" size={14} /> {w.text}
          </div>
        ))}
        <div className="ws-opts-list">
          <div className="ws-optrow">
            <span>Folder names</span>
            <Segmented
              label="Event folder names"
              value={opts.name_format}
              onChange={(v) => setOpts({ ...opts, name_format: v })}
              options={[{ value: 'place_month', label: 'Tahoe · Jul 2024' }, { value: 'date_first', label: '2024-07 Tahoe' }]}
            />
          </div>
          <div className="ws-optrow">
            <span>Groups under 10 photos go to Other</span>
            <Switch checked={opts.small_to_other > 0} onChange={(v) => setOpts({ ...opts, small_to_other: v ? 10 : 0 })} aria-label="Groups under 10 photos go to Other" />
          </div>
          <div className="ws-optrow">
            <span>Folders over 500 photos split by date</span>
            <Switch checked={opts.max_folder > 0} onChange={(v) => setOpts({ ...opts, max_folder: v ? 500 : 0 })} aria-label="Split big folders by date" />
          </div>
          <div className="ws-optrow">
            <span>Photos with no date</span>
            <span className="ui-chip">{missingDate}</span>
          </div>
        </div>
        <div className="ws-preview" aria-live="polite">
          {preview ? <PreviewTree t={preview.tree} /> : <div className="ui-skel" style={{ height: 160, borderRadius: 12 }} />}
        </div>
        {preview && <div className="ui-muted ws-preview-ms">Preview of {plural(p.photos, 'photo')} in {Math.round(preview.ms)} ms</div>}
        <div className="ws-builder-acts">
          {naming === null ? (
            <Button variant="ghost" size="sm" icon="star" onClick={() => setNaming('My photo structure')}>
              Save as a scheme
            </Button>
          ) : (
            <form className="ws-typename" onSubmit={(e) => (e.preventDefault(), naming.trim() && void saveAs(naming.trim()))}>
              <input className="ui-input" autoFocus value={naming} maxLength={60} onChange={(e) => setNaming(e.target.value)} aria-label="A name for this structure" onKeyDown={(e) => e.key === 'Escape' && setNaming(null)} />
              <Button size="sm" type="submit" disabled={!naming.trim()}>
                Save
              </Button>
            </form>
          )}
          <Button variant="primary" block onClick={() => void use()} disabled={!dirty && inUse !== 'custom' && scheme === null}>
            Use this structure
          </Button>
        </div>
      </section>
    </div>
  );
}

const move = <T,>(a: T[], i: number, j: number) => {
  const b = [...a];
  const [x] = b.splice(i, 1);
  b.splice(j, 0, x);
  return b;
};

function LevelOptions({ L, onChange }: { L: Level; onChange: (L: Level) => void }) {
  return (
    <div className="ws-level-opts">
      {L.facet === 'year' && (
        <Segmented
          label="Granularity"
          value={L.granularity ?? 'year'}
          onChange={(v) => onChange({ ...L, granularity: v })}
          options={[{ value: 'year', label: 'Year' }, { value: 'year_month', label: 'Year-month' }, { value: 'month_name', label: 'Month' }, { value: 'season', label: 'Season' }]}
        />
      )}
      {L.facet === 'place' && (
        <Segmented
          label="Place"
          value={L.granularity ?? 'city'}
          onChange={(v) => onChange({ ...L, granularity: v })}
          options={[{ value: 'city', label: 'Town or city' }, { value: 'country', label: 'Country' }, { value: 'home_away', label: 'Home or away' }]}
        />
      )}
      {L.facet === 'content' && (
        <Segmented
          label="Only for groups over"
          value={String(L.threshold ?? 0)}
          onChange={(v) => onChange({ ...L, threshold: Number(v) })}
          options={[{ value: '0', label: 'Always' }, { value: '30', label: 'Over 30' }, { value: '60', label: 'Over 60' }, { value: '100', label: 'Over 100' }]}
        />
      )}
      {L.facet === 'event' && (
        <>
          <label className="ws-inline">
            Otherwise
            <input className="ui-input" value={L.otherwise ?? 'Everyday'} maxLength={40} onChange={(e) => onChange({ ...L, otherwise: e.target.value || 'Everyday' })} />
          </label>
          <Switch checked={!!L.group} onChange={(v) => onChange({ ...L, group: v ? 'Events' : undefined, by_year: v })} label="Events by year, inside an Events folder" />
        </>
      )}
      {['year', 'place', 'camera'].includes(L.facet) && (
        <label className="ws-inline">
          When it’s missing
          <input className="ui-input" value={L.missing ?? (L.facet === 'year' ? 'Undated' : L.facet === 'place' ? 'No place' : 'No camera info')} maxLength={40} onChange={(e) => onChange({ ...L, missing: e.target.value || undefined })} />
        </label>
      )}
    </div>
  );
}

function FacetCard({ f, canDrag, onAdd }: { f: Facet; canDrag: boolean; onAdd: () => void }) {
  const max = Math.max(1, ...f.rows.map((r) => r.count));
  return (
    <div
      className={'ws-facet' + (canDrag ? ' drag' : '')}
      draggable={canDrag}
      onDragStart={(e) => {
        e.dataTransfer.setData('application/x-afs-facet', f.key);
        e.dataTransfer.effectAllowed = 'copy';
      }}
    >
      <div className="h">
        <Icon name={FACET_ICON[f.key] ?? 'tag'} size={14} />
        <b>{f.title}</b>
        <span className="ui-muted">{f.summary}</span>
        <span style={{ flex: 1 }} />
        {canDrag && <IconButton icon="plus" label={`Add ${f.title} as a level`} size="xs" onClick={onAdd} />}
      </div>
      {f.key === 'year' ? (
        <div className="ws-hist" aria-label="Photos per year">
          {f.rows.map((r) => (
            <span key={r.label} title={`${r.label}: ${r.count.toLocaleString()}`}>
              <i style={{ height: `${Math.max(6, (r.count / max) * 100)}%` }} />
              <em>{r.label}</em>
            </span>
          ))}
        </div>
      ) : f.key === 'content' ? (
        <div className="ws-chips">
          {f.rows.map((r) => (
            <span key={r.label} className="ui-chip">
              <span className="ui-dot" style={{ background: catColor(String((f.extra?.colors as Record<string, string>)?.[r.label] ?? 'other')) }} aria-hidden="true" />
              {r.label} {r.count.toLocaleString()}
            </span>
          ))}
        </div>
      ) : f.key === 'people' ? (
        <>
          <div className="ws-frows">
            {f.rows.map((r) => (
              <div key={r.label} className="ws-frow">
                <span className="ui-ell">{r.label}</span>
                <span className="ui-num">{r.count.toLocaleString()}</span>
              </div>
            ))}
          </div>
          {f.note && <p className="ui-muted ws-fnote">{f.note}</p>}
        </>
      ) : (
        <>
          <div className="ws-frows">
            {f.rows.slice(0, 5).map((r) => (
              <div key={r.label} className="ws-frow">
                <span className="ui-ell">{r.label}</span>
                {f.key === 'place' && <span className="ws-mini"><i style={{ transform: `scaleX(${r.count / max})` }} /></span>}
                <span className="ui-num">{r.count.toLocaleString()}</span>
              </div>
            ))}
            {!f.rows.length && <span className="ui-muted">None</span>}
          </div>
          {f.note && <p className="ui-muted ws-fnote">{f.note}</p>}
          {f.key === 'event' && f.rows[0]?.samples?.length ? (
            <div className="ws-thumbs" style={{ marginTop: 6 }}>
              {f.rows[0].samples.slice(0, 5).map((s) => <img key={s} src={thumb(s)} alt="" loading="lazy" />)}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

function PreviewTree({ t }: { t: TreeN }) {
  const conv = (n: TreeN): TreeNode => ({
    id: n.id,
    label: n.kind === 'content' ? (
      <span className="ws-tn-c">
        <span className="ui-dot" style={{ background: catColor(n.category) }} aria-hidden="true" />
        {n.name}
      </span>
    ) : n.name,
    text: n.name,
    icon: n.kind === 'event' ? 'calendar' : n.kind === 'recycle' ? 'recycle' : 'folder',
    meta: <span className="ui-num">{n.count.toLocaleString()}</span>,
    children: n.children?.length ? n.children.map(conv) : undefined,
  });
  const nodes = (t.children ?? []).map(conv);
  const open = (t.children ?? []).slice(0, 2).flatMap((c) => [c.id, c.children?.[0]?.id]).filter(Boolean) as string[];
  return <Tree key={JSON.stringify(open)} nodes={nodes} label="Preview" defaultExpanded={open} />;
}

