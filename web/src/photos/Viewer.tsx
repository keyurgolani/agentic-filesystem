// Photo viewer, folder editor, and the overlays the Photos organizer adds to the shell.
import { useEffect, useState } from 'react';
import type React from 'react';
import { ApiError } from '../api';
import { Icon } from '../icons';
import { reveal, setFeature, toast } from '../store';
import { fmtBytes } from '../util';
import { papi, previewSrc, thumbSrc, type PCategory } from './papi';
import { assign, getP, loadBoard, loadCategories, setP, useP } from './pstore';
import { catColor, catName, CatChip, keyToFolder, pct } from './ui';
import { PlanDialog } from './Plan';

export function PhotosOverlays() {
  return (
    <>
      <PlanDialog />
      <Viewer />
      <ManageFolders />
    </>
  );
}

function Viewer() {
  const v = useP((s) => s.viewer);
  const cats = useP((s) => s.categories);
  const [loaded, setLoaded] = useState<number | null>(null);
  const p = v ? v.items[v.index] : null;
  useEffect(() => {
    if (!v) return;
    const onKey = (e: KeyboardEvent) => {
      const s = getP().viewer;
      if (!s) return;
      if ((e.target as HTMLElement).closest('input, textarea')) return;
      e.stopPropagation();
      if (e.key === 'Escape' || e.key === ' ') {
        e.preventDefault();
        setP({ viewer: null });
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const i = Math.max(0, Math.min(s.items.length - 1, s.index + (e.key === 'ArrowRight' ? 1 : -1)));
        setP({ viewer: { ...s, index: i }, focus: s.items[i]?.id ?? null });
      } else {
        const key = !e.metaKey && !e.ctrlKey ? keyToFolder(e.key, getP().categories) : null;
        const cur = s.items[s.index];
        if (key && cur) {
          e.preventDefault();
          void assign([cur.id], key, 'review').then((ok) => {
            if (!ok) return;
            const items = s.items.map((x) => (x.id === cur.id ? { ...x, category: key, assigned: key, labelled: true, suggestion: key, confidence: 1, source: 'label' } : x));
            setP({ viewer: { items, index: Math.min(s.index + 1, items.length - 1) } });
          });
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [v]);
  if (!v || !p) return null;
  const close = () => setP({ viewer: null });
  const step = (d: number) => setP({ viewer: { ...v, index: Math.max(0, Math.min(v.items.length - 1, v.index + d)) } });
  return (
    <div className="ql-layer p-viewer-layer" onMouseDown={close}>
      <div className="p-viewer" role="dialog" aria-label={p.name} onMouseDown={(e) => e.stopPropagation()}>
        <div className="p-viewer-img">
          <img className="p-viewer-low" src={thumbSrc(p.sha1)} alt="" />
          <img key={p.id} className={'p-viewer-hi' + (loaded === p.id ? ' ready' : '')} src={previewSrc(p.id)} alt={p.name} onLoad={() => setLoaded(p.id)} />
          <button className="p-viewer-nav prev" disabled={v.index === 0} onClick={() => step(-1)} aria-label="Previous">
            <Icon name="back" />
          </button>
          <button className="p-viewer-nav next" disabled={v.index >= v.items.length - 1} onClick={() => step(1)} aria-label="Next">
            <Icon name="forward" />
          </button>
        </div>
        <aside className="p-viewer-side">
          <div className="p-viewer-top">
            <strong title={p.name}>{p.name}</strong>
            <button className="icon-btn sm" onClick={close} aria-label="Close">
              <Icon name="x" />
            </button>
          </div>
          <div className="p-viewer-cat">
            <CatChip k={p.assigned} cats={cats} />
            <span className="p-muted small">
              {p.source === 'label' ? 'your label' : p.source === 'rule' ? 'by a rule' : p.source === 'screen' ? 'screen check' : p.source === 'head' ? 'trained classifier' : 'zero-shot'} · {pct(p.confidence)}
            </span>
          </div>
          {p.alternatives.length > 0 && p.source !== 'label' && (
            <ul className="p-alts">
              {p.alternatives.map(([k, x]) => (
                <li key={k}>
                  <span>{catName(k, cats)}</span>
                  <span className="p-alt-bar">
                    <span style={{ width: pct(x), background: catColor(k, cats) }} />
                  </span>
                  <span className="mono">{pct(x)}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="p-viewer-tags">
            {p.tags.map((t) => (
              <span key={t} className="p-tagchip static">
                {t}
              </span>
            ))}
            {p.vlm?.tags.map((t) => (
              <span key={'v' + t} className="p-tagchip static vlm" title={`From ${p.vlm?.model}`}>
                <Icon name="eyeScan" size={10} /> {t}
              </span>
            ))}
          </div>
          <dl className="info-grid p-viewer-facts">
            <dt>Taken</dt>
            <dd className="mono">
              {p.taken ?? '—'} <span className="p-muted">({p.taken_src})</span>
            </dd>
            {p.camera && (
              <>
                <dt>Camera</dt>
                <dd>{p.camera}</dd>
              </>
            )}
            <dt>Size</dt>
            <dd className="mono">
              {p.width}×{p.height} · {fmtBytes(p.size)}
            </dd>
            {p.faces > 0 && (
              <>
                <dt>Faces</dt>
                <dd className="mono">{p.faces}</dd>
              </>
            )}
            {p.dup && (
              <>
                <dt>Copies</dt>
                <dd>{p.dup === 'keep' ? 'Best copy (kept)' : 'Spare copy (set aside)'}</dd>
              </>
            )}
            {p.stack > 1 && (
              <>
                <dt>Stack</dt>
                <dd>
                  {p.stack} similar shots{p.stack_top ? ' · top pick' : ''}
                </dd>
              </>
            )}
            <dt>Path</dt>
            <dd className="mono p-viewer-path">{p.path}</dd>
          </dl>
          <div className="p-viewer-move">
            <span className="p-opt-label">File into</span>
            <div className="p-viewer-cats">
              {cats.map((c) => (
                <button
                  key={c.key}
                  className={'p-rail-item' + (p.assigned === c.key ? ' current' : '')}
                  style={{ '--c': c.color } as React.CSSProperties}
                  onClick={() => void assign([p.id], c.key, 'review').then(() => close())}
                >
                  <i />
                  <span>{c.name}</span>
                  {c.hotkey != null && <kbd>{c.hotkey}</kbd>}
                </button>
              ))}
            </div>
          </div>
          <div className="p-viewer-actions">
            <button
              className="btn sm ghost"
              onClick={() => {
                close();
                setFeature('files');
                reveal(p.path);
              }}
            >
              <Icon name="open" size={13} /> Show in Files
            </button>
            <span className="p-muted small mono">
              {v.index + 1} / {v.items.length}
            </span>
          </div>
        </aside>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ folder editor

function ManageFolders() {
  const open = useP((s) => s.manageOpen);
  const cats = useP((s) => s.categories);
  if (!open) return null;
  return (
    <div className="sheet-layer" onMouseDown={() => setP({ manageOpen: false })}>
      <div className="sheet p-manage" role="dialog" aria-label="Folders" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === 'Escape' && setP({ manageOpen: false })}>
        <div className="sheet-head">
          <span className="sheet-icon">
            <Icon name="sliders" size={15} />
          </span>
          <div className="sheet-title">
            <strong>Photo folders</strong>
            <span className="sheet-sub">Rename a folder, or describe it in a few words: the description becomes the prompts the model compares photos with.</span>
          </div>
          <button className="icon-btn sm" onClick={() => setP({ manageOpen: false })} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        <div className="p-manage-list">
          {cats.map((c) => (
            <FolderRow key={c.key} c={c} />
          ))}
          <NewFolder />
        </div>
      </div>
    </div>
  );
}

const err = (e: unknown) => (e instanceof ApiError ? e.message : 'Failed');

function FolderRow({ c }: { c: PCategory }) {
  const [name, setName] = useState(c.name);
  const [desc, setDesc] = useState(c.description);
  const [busy, setBusy] = useState(false);
  const dirty = name.trim() !== c.name || desc.trim() !== c.description;
  const save = async () => {
    setBusy(true);
    try {
      const r = await papi.editCategory(c.key, { name: name.trim(), description: desc.trim() });
      setP((s) => ({ categories: r.categories, rev: s.rev + 1 }));
      toast(`Saved ${name.trim()}`, { tone: 'ok', detail: 'Photos are re-scored with the new prompts.', ms: 2600 });
      void loadBoard();
    } catch (e) {
      toast(err(e), { tone: 'warn' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="p-manage-row" style={{ '--c': c.color } as React.CSSProperties}>
      <span className="p-manage-swatch">{c.hotkey != null ? c.hotkey : ''}</span>
      <div className="p-manage-fields">
        <input className="text-input" value={name} onChange={(e) => setName(e.target.value)} aria-label="Folder name" />
        <textarea className="text-input" rows={2} value={desc} onChange={(e) => setDesc(e.target.value)} aria-label="Description" />
        <span className="p-muted small">
          {c.builtin ? 'Built in' : 'Added by you'} · {c.labels} labelled
        </span>
      </div>
      <div className="p-manage-actions">
        <button className="btn sm primary" disabled={!dirty || busy || !name.trim()} onClick={() => void save()}>
          Save
        </button>
        {!c.builtin && (
          <button
            className="btn sm ghost"
            onClick={async () => {
              try {
                const r = await papi.deleteCategory(c.key);
                setP((s) => ({ categories: r.categories, rev: s.rev + 1 }));
                void loadBoard();
              } catch (e) {
                toast(err(e), { tone: 'warn' });
              }
            }}
          >
            Remove
          </button>
        )}
      </div>
    </div>
  );
}

function NewFolder() {
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <div className="p-manage-row new">
      <span className="p-manage-swatch">
        <Icon name="plus" size={13} />
      </span>
      <div className="p-manage-fields">
        <input className="text-input" placeholder="New folder name, e.g. Cars" value={name} onChange={(e) => setName(e.target.value)} />
        <textarea
          className="text-input"
          rows={2}
          placeholder="What goes in it, e.g. cars, bikes and road trips"
          value={desc}
          onChange={(e) => setDesc(e.target.value)}
        />
      </div>
      <div className="p-manage-actions">
        <button
          className="btn sm primary"
          disabled={busy || !name.trim() || desc.trim().length < 3}
          onClick={async () => {
            setBusy(true);
            try {
              const r = await papi.addCategory(name.trim(), desc.trim());
              setP((s) => ({ categories: r.categories, rev: s.rev + 1 }));
              setName('');
              setDesc('');
              toast('Folder added', { tone: 'ok', detail: 'Photos are re-scored, so some may move into it.' });
              void loadBoard();
              void loadCategories();
            } catch (e) {
              toast(err(e), { tone: 'warn' });
            } finally {
              setBusy(false);
            }
          }}
        >
          Add
        </button>
      </div>
    </div>
  );
}
