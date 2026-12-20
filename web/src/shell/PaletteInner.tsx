// The command palette (Lagoon 2, COMPONENTS §8, mockup 05): ⌘K. A scope chip (this folder, everywhere, photos; Tab
// cycles it, Backspace on an empty query removes it), results in groups (Best match, Files, Places, Photos by meaning as
// a thumbnail strip, Actions) with Ask Claude about the query always last, and a preview of the highlighted result on
// the right. Raycast's footer: ↵ Open · ⌘↵ Show in folder · ⌘K More actions (the item's menu) · ↑↓ Move · Tab Scope.
// Later waves add commands with registerCommand().
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { m } from 'motion/react';
import { api, thumbUrl, type Entry } from '../api';
import { ClaudeMark, Icon, KindGlyph } from '../icons';
import { ClaudeAvatar, Kbd, MOD, Status, Tag } from '../ui';
import { snappy } from '../motion';
import { askClaudeText, entryMap, getState, set, setTheme, undoFromToast, useStore } from '../store';
import { baseName, fmtBytes, fmtDate, kindLabel, lsGet, lsSet, parentOf, placePath, plural } from '../util';
import { setShell } from '../shellpref';
import { SETTINGS_SECTIONS } from '../settings2/sections';
import { isPhoto } from '../browse/common';
import { FolderPeek, PageThumb } from '../browse/common';
import { allCommands, type Command } from './registry';
import { browse, go, organize, setInspector, getV2, setV2, useV2 } from './v2store';
import { folderIcon, lensIcon } from './Sidebar';

type Scope = 'here' | 'everywhere' | 'photos';
interface Item {
  id: string;
  title: string;
  sub?: string;
  icon?: string;
  tile?: ReactNode;
  group: string;
  kbd?: string;
  right?: string;
  entry?: Entry;
  clay?: boolean;
  run: () => void;
}

function score(q: string, text: string) {
  if (!q) return 1;
  const t = text.toLowerCase();
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  let s = 0;
  for (const w of words) {
    const i = t.indexOf(w);
    if (i < 0) return 0;
    s += i === 0 ? 3 : t[i - 1] === ' ' || t[i - 1] === '/' ? 2 : 1;
  }
  return s;
}

/** The title with the query's words highlighted. */
function Hl({ text, q }: { text: string; q: string }) {
  const words = q.toLowerCase().split(/\s+/).filter((w) => w.length > 0);
  if (!words.length) return <>{text}</>;
  const t = text.toLowerCase();
  const marks: [number, number][] = [];
  for (const w of words) {
    const i = t.indexOf(w);
    if (i >= 0) marks.push([i, i + w.length]);
  }
  marks.sort((a, b) => a[0] - b[0]);
  const out: ReactNode[] = [];
  let at = 0;
  marks.forEach(([a, b], k) => {
    if (a < at) return;
    out.push(text.slice(at, a), <mark key={k}>{text.slice(a, b)}</mark>);
    at = b;
  });
  out.push(text.slice(at));
  return <>{out}</>;
}


const fileTile = (e: Entry) =>
  e.type !== 'dir' && isPhoto(e) ? (
    <img src={thumbUrl(e.path, e.mtime)} alt="" className="pal-thumb" loading="lazy" />
  ) : (
    <KindGlyph kind={e.type === 'dir' ? 'folder' : e.kind} ext={e.ext} size={22} />
  );

export default function PaletteInner() {
  const roots = useStore((s) => s.roots);
  const favorites = useStore((s) => s.favorites);
  const cwd = useStore((s) => s.cwd);
  const orgs = useV2((s) => s.orgs);
  const route = useV2((s) => s.route);
  const [q, setQ] = useState('');
  const [scope, setScope] = useState<Scope>(route.view === 'browse' && cwd ? 'here' : 'everywhere');
  const [active, setActive] = useState(0);
  const [found, setFound] = useState<Entry[]>([]);
  const [photos, setPhotos] = useState<{ path: string; name: string; parent: string }[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const close = () => setV2({ paletteOpen: false });
  const recent = lsGet<string[]>('afs.v2.recent', []);
  const here = route.view === 'browse' && cwd ? cwd : null;

  useEffect(() => {
    const t = setTimeout(() => input.current?.focus(), 0);
    return () => clearTimeout(t);
  }, []);
  // Files from the index (names), after a short pause; scoped to this folder when the chip says so.
  useEffect(() => {
    if (q.trim().length < 2 || scope === 'photos') return setFound([]);
    const t = setTimeout(() => {
      api.search(q.trim(), scope === 'here' && here ? here : undefined, undefined, 12).then((r) => setFound(r.results), () => setFound([]));
    }, 160);
    return () => clearTimeout(t);
  }, [q, scope, here]);

  // Photos by meaning ("dog at the beach"): the photo model's search in the photos organizations' analyses.
  useEffect(() => {
    const t0 = q.trim();
    const jobs = [...new Set(orgs.flatMap((o) => o.sections.filter((x) => x.source?.kind === 'photos_job').map((x) => Number(x.source!.id))))].slice(0, 2);
    if (t0.length < 3 || !jobs.length) return setPhotos([]);
    let live = true;
    const t = setTimeout(() => {
      void Promise.all(
        jobs.map((j) =>
          fetch(`/api/photos/jobs/${j}/search?q=${encodeURIComponent(t0)}&mode=meaning`)
            .then((r) => (r.ok ? r.json() : { items: [] }))
            .then((d: { items?: { path: string }[] }) => d.items ?? [])
            .catch(() => []),
        ),
      ).then((lists) => {
        if (!live) return;
        const seen = new Set<string>();
        const out: { path: string; name: string; parent: string }[] = [];
        for (const it of lists.flat()) {
          if (seen.has(it.path) || out.length >= 8) continue;
          seen.add(it.path);
          const i = it.path.lastIndexOf('/');
          out.push({ path: it.path, name: it.path.slice(i + 1), parent: it.path.slice(0, i) || '/' });
        }
        setPhotos(out);
      });
    }, 320);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, orgs]);

  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    if (scope !== 'photos') {
      for (const e of found)
        out.push({
          id: 'file:' + e.path,
          title: e.name,
          sub: placePath(e.parent ?? parentOf(e.path)),
          tile: fileTile(e),
          group: 'Files',
          right: e.mtime ? fmtDate(e.mtime).replace(/, \d{1,2}:\d{2}.*$/, '').replace(/^(Today|Yesterday) .*/, '$1') : undefined,
          entry: e,
          run: () => (e.type === 'dir' ? browse(e.path) : browse(e.parent ?? parentOf(e.path), [e.path])),
        });
      for (const r of roots) out.push({ id: 'place:' + r.path, title: r.name, sub: r.writable === false ? 'Read-only place' : 'Place', icon: r.kind === 'share' ? 'server' : 'drive', group: 'Places', run: () => browse(r.path) });
      for (const f of favorites) out.push({ id: 'fav:' + f, title: baseName(f) || f, sub: placePath(f), icon: folderIcon(f), group: 'Places', run: () => browse(f) });
      for (const o of orgs) out.push({ id: 'orgo:' + o.id, title: o.title, sub: o.status.text, icon: lensIcon(o), group: 'Organizing', run: () => go({ view: 'org', id: o.id }) });
      if (here) out.push({ id: 'org-here', title: `Organize ${baseName(here) || here}`, sub: 'Nothing changes until you approve', icon: 'wand', group: 'Actions', kbd: `${MOD}O`, run: () => void organize([here]) });
      for (const f of favorites) if (f !== here) out.push({ id: 'org:' + f, title: `Organize ${baseName(f)}`, sub: placePath(f), icon: 'wand', group: 'Actions', run: () => void organize([f]) });
      out.push({ id: 'go-home', title: 'Home', icon: 'home', group: 'Actions', kbd: 'G H', run: () => go({ view: 'home' }) });
      out.push({ id: 'go-activity', title: 'Activity', icon: 'activity', group: 'Actions', kbd: 'G A', run: () => go({ view: 'activity' }) });
      for (const s of SETTINGS_SECTIONS) out.push({ id: 'set:' + s.key, title: `Go to Settings: ${s.title}`, icon: s.icon, group: 'Actions', kbd: s.key === 'general' ? 'G S' : undefined, run: () => go({ view: 'settings', section: s.key }) });
      out.push({ id: 'undo', title: 'Undo the last change', icon: 'undo', group: 'Actions', kbd: `${MOD}Z`, run: () => undoFromToast() || go({ view: 'activity' }) });
      out.push({ id: 'insp', title: getV2().inspectorOpen ? 'Hide the inspector' : 'Show the inspector', icon: 'panelRight', group: 'Actions', kbd: `${MOD}I`, run: () => setInspector(!getV2().inspectorOpen) });
      out.push({ id: 'theme', title: 'Switch theme (system, light, dark)', icon: 'moon', group: 'Actions', run: () => setTheme((['system', 'light', 'dark'] as const)[((['system', 'light', 'dark'] as const).indexOf(getState().theme) + 1) % 3]) });
      out.push({ id: 'v1', title: 'Switch back to the previous design', icon: 'refresh', group: 'Actions', run: () => void setShell('v1').then(() => location.reload()) });
      for (const c of allCommands()) out.push({ id: 'cmd:' + c.id, title: c.title, sub: c.keywords, icon: c.icon ?? 'command', group: 'Actions', kbd: c.kbd, run: (c as Command).run });
    }
    return out;
  }, [roots, favorites, here, orgs, found, scope]);

  const ask: Item = { id: 'ask', title: q.trim() ? `Ask Claude about “${q.trim()}”` : 'Ask Claude…', tile: <ClaudeAvatar size="sm" />, group: 'Ask', kbd: `${MOD}J`, clay: true, run: () => askClaudeText(q.trim()) };

  const shown = useMemo(() => {
    const scored = items.map((it) => ({ it, s: it.group === 'Files' ? 2 : score(q, `${it.title} ${it.sub ?? ''}`) })).filter((x) => x.s > 0);
    let list: Item[];
    if (!q) {
      const rec = recent.map((id) => scored.find((x) => x.it.id === id)).filter(Boolean).map((x) => ({ ...x!.it, group: 'Recent' }));
      list = [...rec, ...scored.filter((x) => !recent.includes(x.it.id) && x.it.group !== 'Files').map((x) => x.it)].slice(0, 30);
    } else {
      const best = [...scored].sort((a, b) => b.s - a.s)[0];
      const ordered = ['Files', 'Places', 'Organizing', 'Actions'].flatMap((g) => scored.filter((x) => x.it.group === g && x !== best).sort((a, b) => b.s - a.s).map((x) => x.it));
      list = [...(best ? [{ ...best.it, group: 'Best match' }] : []), ...ordered].slice(0, 30);
    }
    return [...list, ask];
  }, [items, q]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setActive(0), [q, scope]);
  useEffect(() => {
    listRef.current?.querySelector('.pal-row.on')?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const remember = (it: Item) => lsSet('afs.v2.recent', [it.id, ...recent.filter((x) => x !== it.id)].slice(0, 5));
  const run = (it: Item) => {
    if (it.id !== 'ask') remember(it);
    close();
    it.run();
  };
  const showInFolder = (it: Item) => {
    if (!it.entry) return run(it);
    remember(it);
    close();
    browse(it.entry.parent ?? parentOf(it.entry.path), [it.entry.path]);
  };
  const moreActions = (it: Item) => {
    if (!it.entry) return;
    const e = it.entry;
    close();
    browse(e.parent ?? parentOf(e.path), [e.path]);
    setTimeout(() => set({ menu: { x: window.innerWidth / 2 - 120, y: 140, paths: [e.path], folder: e.type === 'dir' ? e.path : parentOf(e.path), background: false } }), 120);
  };
  const SCOPES: Scope[] = here ? ['here', 'everywhere', 'photos'] : ['everywhere', 'photos'];
  const onKey = (e: KeyboardEvent) => {
    const cur = shown[active];
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => Math.min(shown.length - 1, a + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (!cur) return;
      if (e.metaKey || e.ctrlKey) showInFolder(cur);
      else run(cur);
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && cur?.entry) {
      e.preventDefault();
      e.stopPropagation();
      moreActions(cur);
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
      e.preventDefault();
      e.stopPropagation();
      run(ask);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      setScope((s) => SCOPES[(SCOPES.indexOf(s) + (e.shiftKey ? SCOPES.length - 1 : 1)) % SCOPES.length]);
    } else if (e.key === 'Backspace' && !q && scope === 'here') {
      setScope('everywhere');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (q) setQ('');
      else close();
    }
  };
  const cur = shown[active];
  const scopeChip =
    scope === 'here' && here ? (
      <span className="pal-scope">
        <Icon name="folder" size={13} />
        {baseName(here) || here}
        <button type="button" aria-label="Search everywhere instead" onClick={() => setScope('everywhere')} tabIndex={-1}>
          <Icon name="x" size={11} />
        </button>
      </span>
    ) : scope === 'photos' ? (
      <span className="pal-scope">
        <Icon name="image" size={13} />
        Photos
      </span>
    ) : null;
  let lastGroup = '';
  return (
    <>
      <m.div className="ui-scrim pal-scrim" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }} onClick={close} />
      <m.div
        className="v2-pal ui-root"
        role="dialog"
        aria-modal="true"
        aria-label="Search or command"
        style={{ x: '-50%' }}
        initial={{ opacity: 0, scale: 0.97, y: -8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.1 } }}
        transition={snappy}
        onKeyDown={onKey}
      >
        <div className="v2-pal-in">
          <Icon name="search" size={18} />
          {scopeChip}
          <input
            ref={input}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={scope === 'photos' ? 'Describe a photo: dog on the beach, receipts, snow' : 'Find a file, go to a place, or do something'}
            aria-label="Search or command"
            role="combobox"
            aria-expanded="true"
            aria-controls="v2-pal-list"
            aria-activedescendant={cur ? `pal-${active}` : undefined}
          />
          <Kbd>esc</Kbd>
        </div>
        <div className="v2-pal-main">
          <div className="v2-pal-list" id="v2-pal-list" role="listbox" ref={listRef} aria-label="Results">
            {scope !== 'photos' && q.trim().length >= 2 && found.length === 0 && <div className="pal-none">No files named “{q.trim()}”{scope === 'here' && here ? ` in ${baseName(here)}` : ''}.</div>}
            {photos.length > 0 && (
              <div className="pal-photos">
                <div className="v2-pal-g">
                  Photos by meaning <Tag icon="sparkle">on this machine</Tag>
                </div>
                <div className="strip">
                  {photos.map((ph) => (
                    <button key={ph.path} type="button" tabIndex={-1} title={ph.name} onClick={() => (close(), browse(ph.parent, [ph.path]))}>
                      <img src={thumbUrl(ph.path)} alt={ph.name} loading="lazy" />
                    </button>
                  ))}
                </div>
              </div>
            )}
            {shown.map((it, i) => {
              const head = it.group !== lastGroup && it.group !== 'Ask' ? it.group : null;
              const sep = it.group === 'Ask' && i > 0;
              lastGroup = it.group;
              return (
                <div key={it.id + i}>
                  {head && <div className="v2-pal-g">{head}</div>}
                  {sep && <div className="pal-sep" />}
                  <button
                    id={`pal-${i}`}
                    role="option"
                    aria-selected={i === active}
                    className={'pal-row' + (i === active ? ' on' : '') + (it.clay ? ' clay' : '')}
                    onMouseMove={() => setActive(i)}
                    onClick={() => run(it)}
                    tabIndex={-1}
                  >
                    <span className="tile">{it.tile ?? <Icon name={it.icon ?? 'command'} size={16} />}</span>
                    <span className="tx">
                      <span className="t ui-ell">
                        <Hl text={it.title} q={it.group === 'Files' || it.group === 'Best match' ? q : ''} />
                      </span>
                      {it.sub && <span className="s ui-ell">{it.sub}</span>}
                    </span>
                    {it.right && <span className="r ui-num">{it.right}</span>}
                    {it.kbd && <Kbd>{it.kbd}</Kbd>}
                  </button>
                </div>
              );
            })}
          </div>
          <Preview it={cur} />
        </div>
        <div className="v2-pal-foot">
          <span>
            <Kbd>↵</Kbd> Open
          </span>
          <span>
            <Kbd>{MOD}↵</Kbd> Show in folder
          </span>
          <span>
            <Kbd>{MOD}K</Kbd> More actions
          </span>
          <span className="sp" />
          <span>
            <Kbd>↑↓</Kbd> Move
          </span>
          <span>
            <Kbd>Tab</Kbd> Scope
          </span>
        </div>
      </m.div>
    </>
  );
}

/** The highlighted result, larger: a folder that peeks inside, a photo, a document's page; its place and dates. */
function Preview({ it }: { it?: Item }) {
  const e = it?.entry ?? (it?.id.startsWith('place:') || it?.id.startsWith('fav:') ? entryMap.get(it.id.slice(it.id.indexOf(':') + 1)) : undefined);
  if (!it) return <aside className="v2-pal-pv" aria-hidden="true" />;
  if (it.clay)
    return (
      <aside className="v2-pal-pv" aria-label="Preview">
        <div className="pv-claude">
          <ClaudeMark size={22} />
          <p>Claude looks for it by meaning, inside files too, and answers in the panel. Nothing changes without your approval.</p>
        </div>
      </aside>
    );
  if (!e)
    return (
      <aside className="v2-pal-pv" aria-label="Preview">
        <div className="pv-hero sm">
          <Icon name={it.icon ?? 'command'} size={34} weight="duotone" />
        </div>
        <h3 className="ui-ell">{it.title}</h3>
        {it.sub && <p className="ui-muted">{it.sub}</p>}
        {it.kbd && (
          <p className="ui-muted">
            Shortcut <Kbd>{it.kbd}</Kbd>
          </p>
        )}
      </aside>
    );
  const isDir = e.type === 'dir';
  return (
    <aside className="v2-pal-pv" aria-label="Preview">
      <div className="pv-hero">
        {isDir ? <FolderPeek path={e.path} w={120} /> : isPhoto(e) ? <img src={thumbUrl(e.path, e.mtime)} alt="" /> : /^(pdf|docx?|xlsx?|pptx?|odt|csv|txt|md|rtf)$/i.test(e.ext) ? <PageThumb e={e} h={128} /> : <KindGlyph kind={e.kind} ext={e.ext} size={64} />}
      </div>
      <h3 className="ui-ell" title={e.name}>
        {e.name}
      </h3>
      <p className="ui-muted ui-num">
        {isDir ? 'Folder' : kindLabel(e)}
        {(isDir ? e.totalSize : e.size) != null ? ` · ${fmtBytes((isDir ? e.totalSize : e.size) ?? 0)}` : ''}
        {e.mtime ? ` · modified ${fmtDate(e.mtime).replace(/, \d{1,2}:\d{2}.*$/, '').toLowerCase()}` : ''}
      </p>
      <dl className="v2-kv">
        <dt>Where</dt>
        <dd className="ui-ell">{placePath(e.parent ?? parentOf(e.path))}</dd>
        {isDir && e.fileCount != null && (
          <>
            <dt>Contains</dt>
            <dd className="ui-num">{plural(e.fileCount, 'file')}</dd>
          </>
        )}
        <dt>Status</dt>
        <dd>
          <Status tone="ok">Indexed</Status>
        </dd>
      </dl>
    </aside>
  );
}
