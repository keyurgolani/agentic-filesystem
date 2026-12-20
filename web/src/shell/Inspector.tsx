// The inspector (Lagoon 2, COMPONENTS §7): for the selection (or the open folder) a preview hero (a folder that peeks
// at what's inside, a document's page, the photo), the name with kind · count · size, Open / Quick Look / Ask, What
// Claude understands (a clay card with its source; WP-F1's Understanding plugs in through registerInspectorPanel),
// notes, What's inside (a meter by kind, from the folder's own listing), Details (where as a place-relative path,
// dates, protection) and Recent changes with Undo. Several selected: a fanned stack and totals. ⌘I toggles it.
import { useEffect, useMemo, useState } from 'react';
import { api, thumbUrl, type Annotation, type Entry } from '../api';
import { ClaudeMark, Icon, KindGlyph, bandOf } from '../icons';
import { Button, ClaudeAvatar, IconButton, Legend, Meter, Status, Tag, TextArea } from '../ui';
import { askClaude, entryMap, openEntry, set, toast, toggleFavorite, undoPlan, useStore } from '../store';
import { baseName, fmtBytes, fmtLong, kindLabel, parentOf, placePath, plural, timeAgo } from '../util';
import { FolderPeek, PageThumb } from '../browse/common';
import { isPhoto } from '../browse/common';
import { inspectorPanels } from './registry';
import { browse, organize, setInspector, useV2 } from './v2store';

interface Protection {
  host_path: string;
  label: string;
  integration: string;
  kind?: string;
}
let protCache: { at: number; owned: Protection[]; in_use: Protection[] } | null = null;
async function protections() {
  if (protCache && Date.now() - protCache.at < 60_000) return protCache;
  try {
    const r = await fetch('/api/v1/integrations');
    const d = await r.json();
    protCache = { at: Date.now(), owned: d.protections?.owned ?? [], in_use: d.protections?.in_use ?? [] };
  } catch {
    protCache = { at: Date.now(), owned: [], in_use: [] };
  }
  return protCache;
}
const within = (p: string, root: string) => p === root || p.startsWith(root.replace(/\/+$/, '') + '/');

const AUTHOR = (a: string) => (a === 'claude' ? 'Claude' : a.startsWith('local-model:') ? `${a.slice(12)} · local` : a === 'system' ? 'This app' : a);

// What's inside: a folder's files by kind (bytes), everything below it (the server's breakdown from the index); its
// own listing's top level until that arrives or when the index doesn't cover it yet.
const INSIDE: { key: string; label: string; color: string }[] = [
  { key: 'pdf', label: 'PDF', color: 'var(--kind-pdf)' },
  { key: 'doc', label: 'Docs', color: 'var(--kind-doc)' },
  { key: 'sheet', label: 'Sheets', color: 'var(--kind-sheet)' },
  { key: 'image', label: 'Photos', color: 'var(--kind-image)' },
  { key: 'video', label: 'Video', color: 'var(--kind-video)' },
  { key: 'audio', label: 'Audio', color: 'var(--kind-audio)' },
  { key: 'code', label: 'Code', color: 'var(--kind-code)' },
  { key: 'archive', label: 'Archives', color: 'var(--kind-archive)' },
  { key: 'folder', label: 'Folders', color: 'var(--kind-folder)' },
  { key: 'other', label: 'Other', color: 'var(--kind-other)' },
];
interface Breakdown {
  files: number;
  bytes: number;
  bands: Record<string, { files: number; bytes: number }>;
  capped: boolean;
}
function useInside(path: string | null, isDir: boolean, at?: number) {
  const own = useStore((s) => (path ? s.listings[path]?.data?.entries : undefined));
  const [fetched, setFetched] = useState<Entry[] | null>(null);
  const [deep, setDeep] = useState<Breakdown | null>(null);
  useEffect(() => {
    setDeep(null);
    if (!path || !isDir) return;
    let live = true;
    fetch(`/api/v1/index/breakdown?path=${encodeURIComponent(path)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => live && d?.breakdown && setDeep(d.breakdown))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [path, isDir, at]);
  useEffect(() => {
    setFetched(null);
    if (!path || !isDir || own || deep) return;
    let live = true;
    api.list(path).then((l) => live && setFetched(l.entries), () => {});
    return () => {
      live = false;
    };
  }, [path, isDir, own, deep]);
  const entries = own ?? fetched;
  return useMemo(() => {
    if (deep && deep.bytes > 0) {
      const segs = INSIDE.filter((i) => (deep.bands[i.key === 'video' ? 'video' : i.key]?.bytes ?? 0) > 0 || (i.key === 'video' && deep.bands.subtitle))
        .map((i) => ({ value: (deep.bands[i.key]?.bytes ?? 0) + (i.key === 'video' ? deep.bands.subtitle?.bytes ?? 0 : 0), color: i.color, label: i.label }))
        .filter((x) => x.value > 0)
        .sort((a, b) => b.value - a.value);
      return { segs, total: deep.bytes, count: entries?.length, files: deep.files, recursive: true, capped: deep.capped };
    }
    if (!entries?.length) return null;
    const by = new Map<string, number>();
    for (const e of entries) {
      const k = e.type === 'dir' ? 'folder' : bandOf(e.kind, e.ext) === 'subtitle' ? 'video' : bandOf(e.kind, e.ext);
      by.set(k, (by.get(k) ?? 0) + (e.type === 'dir' ? e.totalSize ?? 0 : e.size));
    }
    const total = [...by.values()].reduce((a, b) => a + b, 0);
    if (!total) return null;
    const segs = INSIDE.filter((i) => (by.get(i.key) ?? 0) > 0)
      .map((i) => ({ value: by.get(i.key)!, color: i.color, label: i.label }))
      .sort((a, b) => b.value - a.value);
    return { segs, total, count: entries.length, files: undefined as number | undefined, recursive: false, capped: false };
  }, [entries, deep]);
}

/** Your own note on a file or folder ("Your note", beside Claude's): one per path; saved with the button, removable. */
function YourNote({ path, note, onSaved }: { path: string; note: Annotation | null; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(note?.body || note?.title || '');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setEditing(false);
    setText(note?.body || note?.title || '');
  }, [path, note?.id, note?.updated_at]);
  const save = async (del = false) => {
    setBusy(true);
    try {
      const r = await fetch(del ? `/api/v1/notes?path=${encodeURIComponent(path)}` : '/api/v1/notes', {
        method: del ? 'DELETE' : 'PUT',
        headers: del ? undefined : { 'content-type': 'application/json' },
        body: del ? undefined : JSON.stringify({ path, text }),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`);
      setEditing(false);
      onSaved();
    } catch (e) {
      toast('Couldn’t save your note', { tone: 'warn', detail: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="insp-sec" aria-label="Your note">
      <h3 className="insp-h">
        <Icon name="comment" size={14} /> Your note
      </h3>
      {editing ? (
        <>
          <TextArea rows={3} value={text} maxLength={20000} aria-label="Your note" placeholder="What this is, who it’s for, what to keep in mind…" onChange={(ev) => setText(ev.target.value)} />
          <div className="insp-note-acts">
            <Button size="sm" variant="primary" disabled={busy || !text.trim()} onClick={() => void save()}>
              Save
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => (setEditing(false), setText(note?.body || note?.title || ''))}>
              Cancel
            </Button>
            {note && (
              <Button size="sm" variant="ghost" icon="trash" disabled={busy} onClick={() => void save(true)}>
                Remove
              </Button>
            )}
          </div>
        </>
      ) : note ? (
        <button type="button" className="insp-note mine" onClick={() => setEditing(true)} title="Edit your note">
          <p>{note.body || note.title}</p>
          <span className="ui-muted ui-num">{timeAgo(note.updated_at)}</span>
        </button>
      ) : (
        <Button size="sm" variant="ghost" icon="plus" onClick={() => setEditing(true)}>
          Add a note
        </Button>
      )}
    </section>
  );
}

export function Inspector({ sheet }: { sheet?: boolean } = {}) {
  const selection = useStore((s) => s.selection);
  const cwd = useStore((s) => s.cwd);
  const roots = useStore((s) => s.roots);
  const favorites = useStore((s) => s.favorites);
  const listing = useStore((s) => s.listings[s.cwd]);
  const history = useV2((s) => s.activity?.history);
  const paths = selection.size ? [...selection] : cwd ? [cwd] : [];
  const one = paths.length === 1 ? paths[0] : null;
  const e: Entry | undefined = one ? entryMap.get(one) : undefined;
  const [anns, setAnns] = useState<Annotation[]>([]);
  const [prot, setProt] = useState<{ owned: Protection[]; in_use: Protection[] } | null>(null);
  const [totals, setTotals] = useState<{ totalSize?: number | null; fileCount?: number | null } | null>(null);
  const [imgOk, setImgOk] = useState(true);
  const [annAt, setAnnAt] = useState(0);

  useEffect(() => {
    let live = true;
    setAnns([]);
    setTotals(null);
    setImgOk(true);
    if (!one) return;
    fetch(`/api/annotations?path=${encodeURIComponent(one)}`)
      .then((r) => r.json())
      .then((d) => live && setAnns((d.annotations ?? []).filter((a: Annotation) => !a.dismissed)))
      .catch(() => {});
    if (!e || e.type === 'dir')
      fetch(`/api/index/entry?path=${encodeURIComponent(one)}`)
        .then((r) => r.json())
        .then((d) => live && setTotals(d.entry ?? null))
        .catch(() => {});
    void protections().then((p) => live && setProt(p));
    return () => {
      live = false;
    };
  }, [one, e?.mtime, listing?.at, annAt]);

  const root = one ? [...roots].sort((a, b) => b.path.length - a.path.length).find((r) => within(one, r.path === '/' ? '/' : r.path) || r.path === '/') : null;
  const isDir = e ? e.type === 'dir' : true;
  const kind = e?.kind ?? 'folder';
  const size = e ? (isDir ? e.totalSize ?? totals?.totalSize : e.size) : totals?.totalSize;
  const fileCount = e ? e.fileCount ?? totals?.fileCount : totals?.fileCount;
  const owned = one && prot ? prot.owned.find((o) => within(one, o.host_path)) : null;
  const inUse = one && prot ? prot.in_use.find((o) => within(one, o.host_path)) : null;
  const understanding = anns.find((a) => (a.kind === 'summary' || a.kind === 'info') && (a.author === 'claude' || a.author.startsWith('local-model:')));
  const mine = anns.find((a) => a.kind === 'note' && a.author.startsWith('user:')) ?? null;
  const notes = anns.filter((a) => a !== understanding && a !== mine);
  const title = one ? baseName(one) || one : `${paths.length} items`;
  const inside = useInside(one, isDir, listing?.at);
  const fav = one ? favorites.includes(one) : false;
  const name = one ? baseName(one) : '';
  const recent = one ? (history ?? []).filter((h) => name && h.title.includes(name)).slice(0, 3) : [];
  const sel = paths.map((p) => entryMap.get(p)).filter((x): x is Entry => !!x);
  const selBytes = sel.reduce((a, x) => a + ((x.type === 'dir' ? x.totalSize : x.size) ?? 0), 0);

  const Wrap = sheet ? 'div' : 'aside';
  return (
    <Wrap className={'v2-insp' + (sheet ? ' in-sheet' : '')} aria-label={sheet ? undefined : 'Inspector'}>
      <div className="v2-insp-body">
        <div className="insp-hero">
          <div className="pv">
            {one ? (
              isDir ? (
                <FolderPeek path={one} w={150} count={inside?.count} />
              ) : e && isPhoto(e) && imgOk ? (
                <img src={thumbUrl(e.path, e.mtime)} alt={`Preview of ${e.name}`} onError={() => setImgOk(false)} />
              ) : e && /^(pdf|docx?|xlsx?|pptx?|odt|ods|csv|txt|md|rtf|epub)$/i.test(e.ext) ? (
                <PageThumb e={e} h={150} />
              ) : (
                <KindGlyph kind={kind} ext={e?.ext} size={84} />
              )
            ) : (
              <span className="stack" aria-hidden="true">
                {sel.slice(0, 3).map((x, i) => (
                  <span key={x.path} style={{ transform: `rotate(${(i - 1) * 6}deg) translateX(${(i - 1) * 18}px)` }}>
                    {x.type === 'dir' ? <KindGlyph kind="folder" size={64} /> : isPhoto(x) ? <img src={thumbUrl(x.path, x.mtime)} alt="" /> : <KindGlyph kind={x.kind} ext={x.ext} size={64} />}
                  </span>
                ))}
              </span>
            )}
          </div>
          {!sheet && <IconButton icon="x" label="Close the inspector" size="sm" className="insp-close" onClick={() => setInspector(false)} />}
        </div>
        <div className="insp-title">
          <div className="tx">
            <h2 className="ui-ell" title={one ?? undefined}>
              {title}
            </h2>
            <p className="ui-num">
              {one ? (e ? (isDir ? 'Folder' : kindLabel(e)) : 'Folder') : `${plural(sel.filter((x) => x.type === 'dir').length, 'folder')}, ${plural(sel.filter((x) => x.type !== 'dir').length, 'file')}`}
              {isDir && one && fileCount != null && ` · ${plural(fileCount, 'file')}`}
              {one ? size != null && ` · ${fmtBytes(size)}` : selBytes > 0 && ` · ${fmtBytes(selBytes)}`}
            </p>
          </div>
          {one && isDir && (
            <IconButton icon="star" label={fav ? 'Remove from Favorites' : 'Add to Favorites'} size="sm" on={fav} onClick={() => toggleFavorite(one)} />
          )}
          {one && (
            <IconButton
              icon="more"
              label="More"
              size="sm"
              onClick={(ev) => {
                const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
                set({ menu: { x: r.left - 200, y: r.bottom + 4, paths, folder: isDir ? one : parentOf(one), background: one === cwd } });
              }}
            />
          )}
        </div>
        <div className="insp-actions">
          {e ? (
            <>
              <Button size="sm" icon="open" onClick={() => (isDir ? browse(e.path) : openEntry(e))}>
                Open
              </Button>
              <Button size="sm" icon="eye" onClick={() => set({ quickLook: e.path })}>
                Quick Look
              </Button>
            </>
          ) : (
            isDir &&
            one &&
            !owned && (
              <Button size="sm" icon="wand" onClick={() => void organize([one])}>
                Organize
              </Button>
            )
          )}
          <Button size="sm" variant="claude" icon="spark" onClick={() => askClaude(paths)}>
            Ask
          </Button>
        </div>

        {one && (
          <section className={'insp-sec v2-understand' + (understanding ? '' : ' empty-u')} aria-label="What Claude understands">
            {understanding ? (
              <div className="insp-claude">
                <h3>
                  <ClaudeAvatar size="sm" />
                  What Claude understands
                </h3>
                <p className="lead">{understanding.title}</p>
                {understanding.body && <p>{understanding.body.slice(0, 480)}</p>}
                <div className="foot">
                  <Tag tone={understanding.stale ? 'warn' : undefined}>{understanding.stale ? 'May be out of date' : AUTHOR(understanding.author)}</Tag>
                  <span className="ui-muted">{timeAgo(understanding.updated_at)}</span>
                </div>
              </div>
            ) : (
              <div className="insp-claude empty">
                <h3>
                  <ClaudeMark size={14} />
                  What Claude understands
                </h3>
                <p>{isDir ? 'Nothing yet. Organize reads it first and says what this folder is (a project, a photo dump, a backup copy) and why.' : 'Nothing yet. Ask about it, or summarize it from its menu.'}</p>
              </div>
            )}
          </section>
        )}

        {inspectorPanels().map(({ id, C }) => (
          <C key={id} paths={paths} />
        ))}

        {notes.length > 0 && (
          <section className="insp-sec">
            <h3 className="insp-h">
              <Icon name="comment" size={14} /> Notes
            </h3>
            <div className="insp-notes">
              {notes.slice(0, 6).map((a) => (
                <div key={a.id} className={'insp-note' + (a.author === 'claude' || a.author.startsWith('local-model:') ? ' clay' : '')}>
                  <b className="ui-ell">
                    {a.author === 'claude' || a.author.startsWith('local-model:') ? <ClaudeMark size={12} /> : <Icon name="comment" size={12} />}
                    {a.title}
                  </b>
                  {a.body && <p>{a.body.slice(0, 220)}</p>}
                  {a.stale && <Tag tone="warn">changed since</Tag>}
                </div>
              ))}
            </div>
          </section>
        )}

        {one && <YourNote path={one} note={mine} onSaved={() => setAnnAt(Date.now())} />}

        {isDir && inside && (
          <section className="insp-sec">
            <h3 className="insp-h">
              What’s inside
              {inside.recursive && inside.files != null && (
                <span className="ui-muted ui-num" style={{ marginLeft: 'auto', fontWeight: 400 }} title={inside.capped ? 'Added up as far as the index allowed' : 'Every file below this folder'}>
                  {plural(inside.files, 'file')}
                  {inside.capped ? '+' : ''}
                </span>
              )}
            </h3>
            <Meter height={8} segs={inside.segs} total={inside.total} />
            <Legend items={inside.segs.slice(0, 4).map((s) => ({ color: s.color, label: `${s.label} ${Math.round((100 * s.value) / inside.total)}%` }))} />
          </section>
        )}

        {one && (
          <section className="insp-sec">
            <h3 className="insp-h">Details</h3>
            <dl className="v2-kv">
              <dt>Where</dt>
              <dd className="ui-ell" title={parentOf(one)}>
                <Icon name="drive" size={13} /> {placePath(parentOf(one))}
              </dd>
              {e?.mtime != null && (
                <>
                  <dt>Modified</dt>
                  <dd className="ui-num">{fmtLong(e.mtime)}</dd>
                </>
              )}
              <dt>Protection</dt>
              <dd>
                {owned ? (
                  <Status tone="claude">{owned.label || 'Another app’s folder'}</Status>
                ) : inUse ? (
                  <Status tone="warn">{inUse.label || 'In use by another app'}</Status>
                ) : root?.writable === false ? (
                  <Status tone="off">Read-only place</Status>
                ) : (
                  <Status tone="ok">Writable</Status>
                )}
              </dd>
            </dl>
            {owned && (
              <p className="ui-muted insp-fine">
                <Icon name="shield" size={12} /> Managed by another app: plans leave it alone.
              </p>
            )}
          </section>
        )}

        {recent.length > 0 && (
          <section className="insp-sec">
            <h3 className="insp-h">Recent changes</h3>
            {recent.map((h) => (
              <div key={h.id} className="insp-recent">
                <span className="ui-ell" title={h.title}>
                  {h.title}
                </span>
                <span className="ui-muted ui-num">{timeAgo(h.at)}</span>
                {h.undoable && h.plan_id && (
                  <Button size="xs" variant="ghost" disabled={!h.undo_online} onClick={() => void undoPlan(h.plan_id!, h.thread_id ?? null)}>
                    Undo
                  </Button>
                )}
              </div>
            ))}
          </section>
        )}
      </div>
    </Wrap>
  );
}
