// Categories (PRODUCT.md §5.2, decision 3): what the photos are, by category, with the counts in this library. The
// defaults are Selfies, Family & friends, Food, Nature & views, Places & sights, Pets & animals, Things, the kinds
// that never make events (Screenshots, Forwards & memes, Receipts & docs) and Other, which is always there. A custom
// category is a name and a one-line description; a live preview says how many photos it would take before saving.
// Unsure photos (the model isn't confident) are reviewed here with the keys 1-0 (the classifier learns from them).
import { useEffect, useState } from 'react';
import { Button } from '../../ui';
import { toast } from '../../store';
import type { Organization } from '../../shell/v2store';
import { openJob } from '../../photos/pstore';
import { Review } from '../../photos/Review';
import { act, invalidate, plural, postJ, thumb, useResource, type Proposal } from './api';
import { catColor } from './MiniTree';

interface Folder {
  key: string;
  name: string;
  description: string;
  color: string;
  builtin: boolean;
  count: number;
  samples: { sha1: string }[];
}
interface Board {
  folders: Folder[];
  unsure: { count: number; samples: { sha1: string }[] };
}

export default function Categories({ job, p }: { org: Organization; job: number; p: Proposal }) {
  const { data, reload } = useResource<Board>(`/api/photos/jobs/${job}/board`, [job]);
  const [reviewing, setReviewing] = useState(false);
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [preview, setPreview] = useState<{ count: number; samples: string[]; from: Record<string, number> } | null>(null);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    if (!name.trim() || desc.trim().length < 3) return setPreview(null);
    setChecking(true);
    const t = setTimeout(() => {
      void postJ<{ count: number; samples: string[]; from: Record<string, number> }>('/api/photos/categories/preview', { job, name, description: desc })
        .then(setPreview)
        .catch(() => setPreview(null))
        .finally(() => setChecking(false));
    }, 450);
    return () => clearTimeout(t);
  }, [name, desc, job]);
  if (reviewing)
    return (
      <div className="ws-pad ws-review">
        <div className="ws-review-h">
          <Button size="sm" icon="chevronLeft" onClick={() => (setReviewing(false), invalidate())}>
            Back to categories
          </Button>
          <span className="ui-muted">Each answer labels a photo and teaches the classifier; the proposal follows.</span>
        </div>
        <Review />
      </div>
    );
  const save = async () => {
    const r = await act(() => postJ('/api/photos/categories', { name: name.trim(), description: desc.trim() }), 'Couldn’t add the category');
    if (r) {
      toast(`Added “${name.trim()}”`, { tone: 'ok', detail: preview ? `It takes ${plural(preview.count, 'photo')} here.` : undefined });
      setName('');
      setDesc('');
      setPreview(null);
      void reload();
    }
  };
  return (
    <div className="ws-split">
      <div className="ws-main" role="region" aria-label="Categories" tabIndex={0}>
        <div className="ws-intro">
          <h2>What’s in the photos</h2>
          <p>
            Inside an event and in Everyday, photos are grouped by these. <b>Other</b> holds what fits none of them; it isn’t the same as <b>Unsure</b>, where the model isn’t confident.
          </p>
        </div>
        {!data && <div className="ui-skel" style={{ height: 240, borderRadius: 14 }} />}
        <div className="ws-cats">
          {data?.folders.map((f) => (
            <div key={f.key} className="ws-cat">
              <div className="h">
                <span className="ui-dot" style={{ background: catColor(f.key) === 'var(--c-other)' && f.key !== 'other' ? f.color : catColor(f.key) }} aria-hidden="true" />
                <b>{f.name}</b>
                <span className="ui-num ui-muted">{f.count.toLocaleString()}</span>
                {!f.builtin && <span className="ui-chip">yours</span>}
              </div>
              <p>{f.description}</p>
              <div className="ws-thumbs">{f.samples.slice(0, 5).map((s) => <img key={s.sha1} src={thumb(s.sha1)} alt="" loading="lazy" />)}</div>
            </div>
          ))}
        </div>
      </div>
      <aside className="ws-rail" aria-label="Unsure and custom categories">
        <div className="ws-rail-h big">
          <h3>Unsure</h3>
          <span className="ui-num ui-muted">{(data?.unsure.count ?? p.unsure).toLocaleString()}</span>
        </div>
        <p className="ws-railp">
          {data?.unsure.count
            ? `${plural(data.unsure.count, 'photo')} the model isn’t sure about. Until you review them they go to ${p.assumptions.find((a) => a.key === 'unsure')?.value === 'stay' ? 'nowhere: they stay where they are' : 'Other'}.`
            : 'Nothing unsure.'}
        </p>
        {!!data?.unsure.count && (
          <>
            <div className="ws-thumbs" style={{ margin: '0 16px 10px' }}>{data.unsure.samples.slice(0, 6).map((s) => <img key={s.sha1} src={thumb(s.sha1)} alt="" loading="lazy" />)}</div>
            <div style={{ margin: '0 16px 16px' }}>
              <Button icon="eye" onClick={() => (openJob(job, 'review'), setReviewing(true))}>
                Review them
              </Button>
            </div>
          </>
        )}
        <div className="ws-rail-h big">
          <h3>Add a category</h3>
        </div>
        <form className="ws-addcat" onSubmit={(e) => (e.preventDefault(), void save())}>
          <label>
            Name
            <input className="ui-input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="Garden" />
          </label>
          <label>
            In one line, what goes in it
            <input className="ui-input" value={desc} maxLength={300} onChange={(e) => setDesc(e.target.value)} placeholder="Plants, flowers and vegetables we grew" />
          </label>
          <div className="ws-catprev" aria-live="polite">
            {checking ? (
              <span className="ui-muted">Looking…</span>
            ) : preview ? (
              <>
                <span>
                  This would take <b className="ui-num">{plural(preview.count, 'photo')}</b>
                  {Object.keys(preview.from).length ? `, from ${Object.entries(preview.from).map(([k, v]) => `${k} (${v})`).join(', ')}` : ''}.
                </span>
                <div className="ws-thumbs">{preview.samples.slice(0, 6).map((s) => <img key={s} src={thumb(s)} alt="" loading="lazy" />)}</div>
              </>
            ) : (
              <span className="ui-muted">A name and a line describing it show a preview here.</span>
            )}
          </div>
          <Button type="submit" variant="primary" icon="plus" disabled={!name.trim() || desc.trim().length < 3}>
            Add the category
          </Button>
        </form>
      </aside>
    </div>
  );
}
