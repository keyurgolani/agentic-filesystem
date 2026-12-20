import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import { api, fileUrl, thumbUrl, type Action, type Entry } from '../api';
import { canDrop } from '../dnd';
import { ClaudeMark, Icon, KindGlyph, KindIcon } from '../icons';
import { analyse } from '../photos/pstore';
import { openFilesOrganizer } from '../organize/fstore';
import { MenuView, type MGroups, type MItem } from '../menu';
import { Thumb } from '../ui/vocab';
import {
  ancestors,
  askClaude,
  dismissToast,
  entryMap,
  getState,
  loadListing,
  nav,
  navigate,
  openEntry,
  requestRename,
  reveal,
  sendMessage,
  set,
  setSearch,
  setShowHidden,
  setView,
  requestSummary,
  toast,
  toggleFavorite,
  useStore,
  recycleBinOf,
  shellHooks,
  type SheetState,
} from '../store';
import { baseName, copyText, fmtBytes, fmtCount, fmtLong, isShare, kindLabel, modKey, parentOf, placePath, shareOf, shortPath, sortEntries } from '../util';

// ------------------------------------------------------------------ context menu

function commonParent(paths: string[]): string {
  let p = parentOf(paths[0]);
  while (!paths.every((x) => x.startsWith(p + '/'))) p = parentOf(p);
  return p;
}

/** The item menu. The new design (a shell that organizes) gets Lagoon 2's 13-item menu with submenus; v1 keeps its own. */
export function ContextMenu() {
  return shellHooks.organize ? <ContextMenuV2 /> : <ContextMenuV1 />;
}

/** Lagoon 2's item menu (COMPONENTS §9): Open · Quick Look · Info — Ask Claude · Organize ▸ · Summarize ▸ — Rename ·
 * Move to… · Copy path · Add to Favorites · More ▸ — Move to Recycle Bin. A title row names the item. Variants live in
 * submenus; every item shows its shortcut; disabled items stay visible with the reason. */
function ContextMenuV2() {
  const menu = useStore((s) => s.menu);
  const favorites = useStore((s) => s.favorites);
  const view = useStore((s) => s.view);
  const copied = useStore((s) => s.copiedPaths);
  const showHidden = useStore((s) => s.showHidden);
  const roots = useStore((s) => s.roots);

  const built = useMemo(() => {
    if (!menu) return null;
    const close = () => set({ menu: null });
    const { paths, folder, background } = menu;
    const single = paths.length === 1;
    const e = entryMap.get(paths[0]);
    const isDir = background || e?.type === 'dir' || isShare(paths[0]);
    const anyRoot = paths.some(isShare);
    const fav = favorites.includes(paths[0]);
    const target = background ? folder : single && isDir ? paths[0] : null;
    const dirs = paths.filter((p) => entryMap.get(p)?.type === 'dir');
    const root = [...roots].sort((a, b) => b.path.length - a.path.length).find((r) => folder === r.path || folder.startsWith(r.path + '/'));
    const readOnly = root?.writable === false;
    const ro = readOnly ? 'Read-only: plans never change this place' : undefined;
    const org = shellHooks.organize;
    const photoish = !!target && (() => {
      const l = getState().listings[target]?.data?.entries;
      if (!l?.length) return /photo|camera|dcim|picture|image/i.test(baseName(target));
      return l.filter((x) => x.kind === 'image' || x.kind === 'video').length / l.length >= 0.6;
    })();
    const what = background ? 'this folder' : single ? 'this' : `these ${paths.length}`;
    const g1: MItem[] = [];
    if (!background) {
      g1.push({ label: 'Open', icon: 'open', hint: '↵', run: () => (close(), e ? openEntry(e) : navigate(paths[0])) });
      if (single) g1.push({ label: 'Quick Look', icon: 'eye', hint: 'Space', run: () => set({ menu: null, quickLook: paths[0] }) });
      if (shellHooks.info) {
        const info = shellHooks.info;
        g1.push({ label: 'Info', icon: 'info', hint: `${modKey}I`, run: () => (close(), info(paths)) });
      }
    } else {
      g1.push({ label: 'Refresh', icon: 'refresh', run: () => (close(), void loadListing(folder, { force: true })) });
      g1.push({
        label: 'View',
        icon: view === 'icons' ? 'grid' : view === 'columns' ? 'columns' : 'list',
        run: () => {},
        sub: [
          [
            { label: 'List', checked: view === 'list', run: () => (close(), setView('list')) },
            { label: 'Icons', checked: view === 'icons', run: () => (close(), setView('icons')) },
            { label: 'Columns', checked: view === 'columns', run: () => (close(), setView('columns')) },
          ],
          [{ label: 'Show system folders', checked: showHidden, run: () => (close(), setShowHidden(!showHidden)) }],
        ],
      });
    }
    const g2: MItem[] = [{ label: `Ask Claude about ${what}`, icon: 'spark', claude: true, hint: `${modKey}J`, run: () => (close(), askClaude(paths)) }];
    if (org && target && !isShare(target)) {
      g2.push({
        label: 'Organize',
        icon: 'wand',
        run: () => {},
        disabled: readOnly,
        why: ro,
        subTitle: `Organize ${baseName(target)}`,
        subNote: 'Nothing changes until you approve a plan.',
        sub: [
          [
            { label: 'As photos', icon: 'image', tag: photoish ? 'Suggested' : undefined, run: () => (close(), org([target], 'photos')) },
            { label: 'As files', icon: 'folder', tag: photoish ? undefined : 'Suggested', run: () => (close(), org([target], 'files')) },
            { label: 'Both', icon: 'layers', run: () => (close(), org([target], 'both')) },
          ],
          [{ label: 'Tell Claude how…', icon: 'spark', claude: true, run: () => set({ menu: null, sheet: { action: { type: 'organize', folder: target } } }) }],
        ],
      });
    } else if (org && !single && dirs.length && !anyRoot) {
      g2.push({ label: `Organize these ${dirs.length} folders`, icon: 'wand', disabled: readOnly, why: ro, run: () => (close(), org(dirs, 'auto')) });
    }
    g2.push({
      label: 'Summarize',
      icon: 'lines',
      run: () => {},
      subTitle: 'Summarize with Claude',
      sub: [
        [
          { label: background ? 'This folder' : single ? (isDir ? 'This folder' : 'This file') : `These ${paths.length} items`, run: () => (close(), void requestSummary('selected', background ? [folder] : paths, false)) },
          !!target && { label: 'Every file here', run: () => (close(), void requestSummary('files', [target], false)) },
          !!target && { label: '… and below', run: () => (close(), void requestSummary('files', [target], true)) },
          !!target && { label: 'Every folder here', run: () => (close(), void requestSummary('folders', [target], false)) },
        ],
      ],
    });
    const g3: MItem[] = [];
    if (!background && single && !anyRoot) g3.push({ label: 'Rename', icon: 'pencil', hint: 'F2', disabled: readOnly, why: ro, run: () => requestRename(paths[0]) });
    if (!background && !anyRoot) g3.push({ label: 'Move to…', icon: 'move', hint: `⇧${modKey}M`, disabled: readOnly, why: ro, run: () => set({ menu: null, dialog: { kind: 'picker', sources: paths } }) });
    g3.push({
      label: single ? 'Copy path' : `Copy ${paths.length} paths`,
      icon: 'copy',
      hint: `⌥${modKey}C`,
      run: () => {
        close();
        set({ copiedPaths: paths });
        toast(copyText(paths.join('\n')) ? 'Path copied' : 'Copied for pasting here', { tone: 'ok', detail: single ? placePath(paths[0]) : undefined, ms: 2500 });
      },
    });
    if (single && isDir && !background) g3.push({ label: fav ? 'Remove from Favorites' : 'Add to Favorites', icon: 'star', run: () => (close(), toggleFavorite(paths[0])) });
    const bin = target ? recycleBinOf(target) : '';
    const more: MGroups = [
      [
        { label: 'New folder…', icon: 'folderPlus', disabled: readOnly, why: ro, run: () => set({ menu: null, sheet: { action: { type: 'mkdir', parent: isDir && single ? paths[0] : folder, name: '' } } }) },
        background && copied.length > 0 && { label: copied.length === 1 ? 'Paste the copied path as a reference' : `Paste ${copied.length} copied paths as a reference`, icon: 'clipboard', run: () => (close(), askClaude(copied)) },
        background && single && isDir && { label: fav ? 'Remove from Favorites' : 'Add to Favorites', icon: 'star', run: () => (close(), toggleFavorite(paths[0])) },
      ],
      [
        single && { label: 'Show in index', icon: 'index', run: () => set({ menu: null, dialog: { kind: 'info', path: paths[0] } }) },
        !!target && { label: 'Re-index this folder', icon: 'refresh', run: () => (close(), void reindexFolder(target)) },
        !!bin && { label: 'Open the Recycle Bin', icon: 'trash', run: () => (close(), navigate(bin)) },
      ],
    ];
    if (more.some((g) => g.some(Boolean))) g3.push({ label: 'More', icon: 'more', run: () => {}, sub: more });
    const g4: MItem[] = [];
    if (!background && !anyRoot)
      g4.push({ label: 'Move to Recycle Bin', icon: 'trash', hint: `${modKey}⌫`, danger: true, disabled: readOnly, why: ro, run: () => set({ menu: null, sheet: { action: { type: 'trash', sources: paths } } }) });
    const groups = [g1, g2, g3, g4].filter((g) => g.length);
    const kind = background ? 'Folder' : single ? (isDir ? 'Folder' : kindLabel(e!)) : `${paths.length} items`;
    const count = isDir && single ? getState().listings[background ? folder : paths[0]]?.data?.entries.length : undefined;
    const name = background ? baseName(folder) || folder : single ? baseName(paths[0]) : `${paths.length} items`;
    const thumb = single && e && !background ? <Thumb path={e.path} kind={e.kind} ext={e.ext} mtime={e.mtime} size={30} glyph={26} /> : <KindGlyph kind="folder" size={26} />;
    return { groups, head: { name, meta: count != null ? `${kind} · ${count.toLocaleString()} item${count === 1 ? '' : 's'}` : kind, thumb } };
  }, [menu, favorites, view, copied, showHidden, roots]);

  if (!menu || !built) return null;
  return <MenuView m={{ x: menu.x, y: menu.y, head: built.head, groups: built.groups }} onClose={() => set({ menu: null })} />;
}

function ContextMenuV1() {
  const menu = useStore((s) => s.menu);
  const favorites = useStore((s) => s.favorites);
  const view = useStore((s) => s.view);
  const copied = useStore((s) => s.copiedPaths);
  const showHidden = useStore((s) => s.showHidden);

  const groups = useMemo<MItem[][]>(() => {
    if (!menu) return [];
    const close = () => set({ menu: null });
    const { paths, folder, background } = menu;
    const single = paths.length === 1;
    const e = entryMap.get(paths[0]);
    const isDir = background || e?.type === 'dir' || isShare(paths[0]);
    const anyRoot = paths.some(isShare);
    const fav = favorites.includes(paths[0]);
    const what = background ? 'this folder' : single ? 'this' : `these ${paths.length} items`;
    const target = background ? folder : single && isDir ? paths[0] : null;
    const g1: MItem[] = [{ label: `Ask Claude about ${what}…`, icon: 'chat', run: () => (close(), askClaude(paths)) }];
    if (!background) {
      if (single && isDir) g1.push({ label: 'Open', icon: 'open', hint: `${modKey}↓`, run: () => (close(), e ? openEntry(e) : navigate(paths[0])) });
      if (single) g1.push({ label: 'Quick Look', icon: 'eye', hint: 'Space', run: () => set({ menu: null, quickLook: paths[0] }) });
      if (shellHooks.info) {
        const info = shellHooks.info;
        g1.push({ label: 'Info', icon: 'info', hint: `${modKey}I`, run: () => (close(), info(paths)) });
      }
    }
    g1.push({
      label: single ? 'Copy path' : `Copy ${paths.length} paths`,
      icon: 'clipboard',
      run: () => {
        close();
        set({ copiedPaths: paths });
        toast(copyText(paths.join('\n')) ? 'Path copied' : 'Copied for pasting here', { tone: 'ok', detail: single ? paths[0] : undefined, ms: 2500 });
      },
    });
    if (background && copied.length)
      g1.push({
        label: `Paste ${copied.length === 1 ? 'the copied path' : `${copied.length} copied paths`} as a reference`,
        icon: 'clipboard',
        run: () => (close(), askClaude(copied)),
      });
    const g2: MItem[] = [];
    if (!background && single && !anyRoot) g2.push({ label: 'Rename…', icon: 'pencil', hint: 'Enter', run: () => requestRename(paths[0]) });
    g2.push({
      label: 'New folder…',
      icon: 'folderPlus',
      run: () => set({ menu: null, sheet: { action: { type: 'mkdir', parent: isDir && single ? paths[0] : folder, name: '' } } }),
    });
    if (!background && !anyRoot) {
      g2.push({ label: 'Move to…', icon: 'move', run: () => set({ menu: null, dialog: { kind: 'picker', sources: paths } }) });
      g2.push({ label: 'Move to Recycle…', icon: 'trash', hint: `${modKey}⌫`, danger: true, run: () => set({ menu: null, sheet: { action: { type: 'trash', sources: paths } } }) });
    }
    const g3: MItem[] = [];
    if (target && !isShare(target)) {
      if (shellHooks.organize) {
        // The new shell: one entry to the flow (the lens is chosen from what is there), and the two lenses by name.
        const org = shellHooks.organize;
        g3.push({ label: 'Organize…', icon: 'wand', run: () => (close(), org([target], 'auto')) });
        g3.push({ label: 'Organize as photos…', icon: 'photo', run: () => (close(), org([target], 'photos')) });
        g3.push({ label: 'Organize as files…', icon: 'folders', run: () => (close(), org([target], 'files')) });
      } else {
        g3.push({ label: 'Organize photos here…', icon: 'photo', run: () => (close(), void analyse(target)) });
        g3.push({ label: 'Organize files here…', icon: 'folders', run: () => (close(), void openFilesOrganizer(target)) });
      }
    } else if (!single && !anyRoot) {
      const dirs = paths.filter((p) => entryMap.get(p)?.type === 'dir');
      if (shellHooks.organize && dirs.length) {
        const org = shellHooks.organize;
        g3.push({ label: `Organize these ${dirs.length} folders…`, icon: 'wand', run: () => (close(), org(dirs, 'auto')) });
      } else if (!shellHooks.organize) g3.push({ label: `Organize photos in these ${paths.length}…`, icon: 'photo', run: () => (close(), void analyse(commonParent(paths), paths)) });
    }
    if (single && isDir) g3.push({ label: 'Ask Claude to organize…', icon: 'wand', run: () => set({ menu: null, sheet: { action: { type: 'organize', folder: paths[0] } } }) });
    const g4: MItem[] = [];
    g4.push({ label: background ? 'Summarize this folder' : single ? 'Summarize' : `Summarize ${paths.length} items`, icon: 'lines', run: () => (close(), void requestSummary('selected', background ? [folder] : paths, false)) });
    if (target) {
      g4.push({ label: 'Summarize every file here', icon: 'lines', run: () => (close(), void requestSummary('files', [target], false)) });
      g4.push({ label: 'Summarize every file here and below', icon: 'lines', run: () => (close(), void requestSummary('files', [target], true)) });
      g4.push({ label: 'Summarize every folder here', icon: 'folders', run: () => (close(), void requestSummary('folders', [target], false)) });
    }
    const g5: MItem[] = [];
    if (single) g5.push({ label: 'Show in index', icon: 'index', run: () => set({ menu: null, dialog: { kind: 'info', path: paths[0] } }) });
    if (target) g5.push({ label: 'Re-index this folder', icon: 'refresh', run: () => (close(), void reindexFolder(target)) });
    if (single && isDir) g5.push({ label: fav ? 'Remove from Favorites' : 'Add to Favorites', icon: 'star', run: () => (close(), toggleFavorite(paths[0])) });
    const g6: MItem[] = [];
    if (background) {
      g6.push({ label: 'Refresh', icon: 'refresh', run: () => (close(), void loadListing(folder, { force: true })) });
      g6.push({ label: 'List', checked: view === 'list', run: () => (close(), setView('list')) });
      g6.push({ label: 'Columns', checked: view === 'columns', run: () => (close(), setView('columns')) });
      g6.push({ label: 'Icons', checked: view === 'icons', run: () => (close(), setView('icons')) });
      g6.push({ label: 'Show system folders', checked: showHidden, run: () => (close(), setShowHidden(!showHidden)) });
    }
    return [g1, g2, g3, g4, g5, g6].filter((g) => g.length);
  }, [menu, favorites, view, copied, showHidden]);

  if (!menu) return null;
  return <MenuView m={{ x: menu.x, y: menu.y, title: menu.paths.length === 1 ? baseName(menu.paths[0]) : `${menu.paths.length} items`, groups }} onClose={() => set({ menu: null })} />;
}

export async function reindexFolder(p: string) {
  try {
    const r = await fetch('/api/reindex', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paths: [p] }) });
    toast(r.ok ? 'Re-indexing' : 'Could not re-index', { tone: r.ok ? 'ok' : 'warn', detail: p, ms: 2500 });
  } catch {
    toast('Could not reach the server', { tone: 'warn' });
  }
}

// ------------------------------------------------------------------ request sheet (drop popover and menu actions)

const sheetSelection = (a: SheetState['action']): string[] => ('sources' in a ? a.sources : 'parent' in a ? [a.parent] : [a.folder]);

function items(paths: string[]) {
  return paths.length === 1 ? `“${baseName(paths[0])}”` : `${paths.length} items`;
}

export function RequestSheet() {
  const sheet = useStore((s) => s.sheet);
  if (!sheet) return null;
  return <SheetInner key={JSON.stringify(sheet.action)} sheet={sheet} />;
}

function SheetInner({ sheet }: { sheet: SheetState }) {
  const openId = useStore((s) => s.openThread);
  const openTitle = useStore((s) => s.threads.find((t) => t.id === s.openThread)?.title);
  const online = useStore((s) => s.agentOnline);
  const a = sheet.action;
  const [kind, setKind] = useState(a.type);
  const [note, setNote] = useState('');
  const [name, setName] = useState('');
  const [target, setTarget] = useState<'new' | 'continue'>('new');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (sheet.x == null || sheet.y == null || window.innerWidth < 640) return setPos(null);
    const r = el.getBoundingClientRect();
    setPos({
      left: Math.max(12, Math.min(sheet.x + 8, window.innerWidth - r.width - 12)),
      top: Math.max(12, Math.min(sheet.y + 8, window.innerHeight - r.height - 12)),
    });
  }, [sheet]);

  useEffect(() => {
    const el = ref.current?.querySelector<HTMLElement>('[data-autofocus]');
    el?.focus();
  }, []);

  let title = '';
  if (a.type === 'move' || a.type === 'copy') title = `${kind === 'copy' ? 'Copy' : 'Move'} ${items(a.sources)} to ${shortPath(a.dest, 2)}`;
  else if (a.type === 'mkdir') title = `New folder in ${shortPath(a.parent, 2)}`;
  else if (a.type === 'trash') title = `Move ${items(a.sources)} to the Recycle Bin`;
  else if (a.type === 'organize') title = `Organize ${baseName(a.folder)}`;

  const copyOk = a.type === 'move' || a.type === 'copy' ? canDrop(a.dest, a.sources, kind === 'copy') : true;
  const ready = (a.type !== 'mkdir' || (name.trim() && !name.includes('/'))) && copyOk && !busy;
  // Auto mode: moves, renames, new folders and trash are applied by the applier, not sent to Claude.
  const applierMode = useStore((s) => s.applierMode);
  const applyDirect = applierMode === 'auto' && ((a.type === 'move' && kind !== 'copy') || a.type === 'mkdir' || a.type === 'trash');

  const submit = async () => {
    if (!ready) return;
    let action: Action;
    if (a.type === 'move' || a.type === 'copy') action = { type: kind as 'move' | 'copy', sources: a.sources, dest: a.dest };
    else if (a.type === 'mkdir') action = { type: 'mkdir', parent: a.parent, name: name.trim() };
    else action = a;
    setBusy(true);
    const ok = await sendMessage(note.trim(), action, { mode: openId && target === 'continue' ? 'continue' : 'new', selection: sheetSelection(a) });
    setBusy(false);
    if (ok) set({ sheet: null });
  };

  const onKey = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Escape') set({ sheet: null });
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || (e.target as HTMLElement).tagName === 'INPUT')) {
      e.preventDefault();
      void submit();
    }
  };

  const altName = modKey === '⌘' ? 'Option' : 'Alt';
  return (
    <div className={'sheet-layer' + (pos ? ' anchored' : '')} onMouseDown={() => set({ sheet: null })}>
      <div
        className={'sheet' + (a.type === 'trash' ? ' is-trash' : '')}
        ref={ref}
        style={pos ? { left: pos.left, top: pos.top } : undefined}
        role="dialog"
        aria-label={title}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onKey}
      >
        <div className="sheet-head">
          <span className={'sheet-icon act-' + kind}>
            <Icon name={{ move: 'move', copy: 'copy', mkdir: 'folderPlus', trash: 'trash', organize: 'wand' }[kind] ?? 'chat'} size={15} />
          </span>
          <div className="sheet-title">
            <strong>{title}</strong>
            <span className="sheet-sub">{applyDirect ? 'The applier makes this change now; a note shows what it did, with Undo.' : online ? 'Claude will do this and reply in the chat.' : 'Claude is offline. The request waits in the queue.'}</span>
          </div>
        </div>
        {(a.type === 'move' || a.type === 'copy') && (
          <>
            <div className="sheet-row">
              <div className="seg sm">
                <button className={kind === 'move' ? 'on' : ''} onClick={() => setKind('move')}>
                  Move
                </button>
                <button className={kind === 'copy' ? 'on' : ''} onClick={() => setKind('copy')}>
                  Copy
                </button>
              </div>
              <span className="sheet-hint">Hold {altName} while dropping to copy</span>
            </div>
            <ul className="sheet-items">
              {a.sources.slice(0, 4).map((p) => (
                <li key={p}>
                  <KindIcon kind={entryMap.get(p)?.kind ?? 'other'} size={14} />
                  <span>{baseName(p)}</span>
                </li>
              ))}
              {a.sources.length > 4 && <li className="muted">and {a.sources.length - 4} more</li>}
              <li className="sheet-dest">
                <Icon name="move" size={13} />
                <span className="mono" title={a.dest}>
                  {a.dest}
                </span>
              </li>
            </ul>
            {!copyOk && <div className="sheet-warn">These items are already in that folder.</div>}
          </>
        )}
        {a.type === 'mkdir' && (
          <input className="text-input" data-autofocus placeholder="Folder name" value={name} onChange={(e) => setName(e.target.value)} spellCheck={false} />
        )}
        {a.type === 'trash' && (
          <div className="sheet-explain">
            {a.sources.length === 1 ? 'It moves' : 'They move'} into <span className="mono">{recycleBinOf(a.sources[0])}</span>{applyDirect ? '' : ' (Claude does it)'}. Nothing is deleted
            outright, and the Recycle Bin can restore it.
          </div>
        )}
        <textarea
          className="text-input note"
          data-autofocus={a.type === 'mkdir' ? undefined : true}
          rows={a.type === 'organize' ? 3 : 2}
          placeholder={a.type === 'organize' ? 'How should Claude organize it? For example: group episodes by season, sort by year…' : 'Add a note for Claude (optional)'}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        {openId && (
          <div className="sheet-row">
            <div className="seg sm">
              <button className={target === 'new' ? 'on' : ''} onClick={() => setTarget('new')}>
                New conversation
              </button>
              <button className={target === 'continue' ? 'on' : ''} onClick={() => setTarget('continue')} title={openTitle}>
                Continue this one
              </button>
            </div>
          </div>
        )}
        <div className="sheet-actions">
          <button className="btn ghost" onClick={() => set({ sheet: null })}>
            Cancel
          </button>
          <button className={'btn ' + (a.type === 'trash' ? 'danger' : 'primary')} disabled={!ready} onClick={() => void submit()}>
            {applyDirect ? <Icon name="check" size={13} /> : <ClaudeMark size={13} />} {applyDirect ? (a.type === 'trash' ? 'Move to Recycle Bin' : 'Apply') : 'Send to Claude'} <kbd>{modKey}↵</kbd>
          </button>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ dialogs: folder picker and index info

export function Dialogs() {
  const d = useStore((s) => s.dialog);
  if (!d) return null;
  return (
    <div className="sheet-layer" onMouseDown={() => set({ dialog: null })}>
      <div className="sheet dialog" role="dialog" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === 'Escape' && set({ dialog: null })}>
        {d.kind === 'picker' ? <FolderPicker sources={d.sources} /> : <IndexInfo path={d.path} />}
      </div>
    </div>
  );
}

function FolderPicker({ sources }: { sources: string[] }) {
  const roots = useStore((s) => s.roots);
  const [dir, setDir] = useState(() => parentOf(sources[0]));
  const listing = useStore((s) => s.listings[dir]);
  useEffect(() => void loadListing(dir), [dir]);
  const folders = useMemo(() => (listing?.data ? sortEntries(listing.data.entries.filter((e) => e.type === 'dir'), 'name', 1) : []), [listing?.data]);
  const blocked = (p: string) => sources.some((s) => p === s || p.startsWith(s + '/'));
  const ok = canDrop(dir, sources, false);
  return (
    <>
      <div className="sheet-head">
        <span className="sheet-icon act-move">
          <Icon name="move" size={15} />
        </span>
        <div className="sheet-title">
          <strong>Move {items(sources)} to…</strong>
          <span className="sheet-sub">Pick a folder, then confirm the request.</span>
        </div>
      </div>
      <div className="picker-roots seg sm">
        {roots.map((r) => (
          <button key={r.path} className={shareOf(dir) === r.path ? 'on' : ''} onClick={() => setDir(r.path)}>
            {r.name}
          </button>
        ))}
      </div>
      <div className="picker-crumbs">
        {ancestors(dir).map((p, i) => (
          <span key={p}>
            {i > 0 && <Icon name="chevron" size={10} />}
            <button onClick={() => setDir(p)}>{baseName(p)}</button>
          </span>
        ))}
      </div>
      <div className="picker-list">
        {!listing?.data && <div className="column-note"><span className="spinner" /></div>}
        {listing?.data && folders.length === 0 && <div className="column-note">No sub-folders</div>}
        {folders.map((f) => (
          <button key={f.path} className="picker-item" disabled={blocked(f.path)} onClick={() => setDir(f.path)}>
            <KindIcon kind="folder" size={16} />
            <span>{f.name}</span>
            <Icon name="chevron" size={11} />
          </button>
        ))}
      </div>
      <div className="sheet-actions">
        <span className="sheet-hint mono" title={dir}>{shortPath(dir, 3)}</span>
        <button className="btn ghost" onClick={() => set({ dialog: null })}>
          Cancel
        </button>
        <button className="btn primary" disabled={!ok} onClick={() => set({ dialog: null, sheet: { action: { type: 'move', sources, dest: dir } } })}>
          Move here
        </button>
      </div>
    </>
  );
}

function IndexInfo({ path }: { path: string }) {
  const [info, setInfo] = useState<Awaited<ReturnType<typeof api.indexEntry>> | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api.indexEntry(path).then(setInfo, (e) => setErr(String(e.message || e)));
  }, [path]);
  const e = info?.entry;
  return (
    <>
      <div className="sheet-head">
        <span className="sheet-icon">
          <Icon name="index" size={15} />
        </span>
        <div className="sheet-title">
          <strong>{baseName(path)}</strong>
          <span className="sheet-sub mono">{path}</span>
        </div>
      </div>
      {err && <div className="sheet-warn">{err}</div>}
      {!info && !err && <div className="column-note"><span className="spinner" /></div>}
      {info && !info.indexed && <div className="sheet-explain">Not in the index yet. The crawler adds it on its next pass.</div>}
      {e && (
        <dl className="info-grid">
          <dt>Kind</dt>
          <dd>{kindLabel(e)}</dd>
          {e.type === 'dir' ? (
            <>
              <dt>Total size</dt>
              <dd className="mono">{e.totalSize != null ? `${fmtBytes(e.totalSize)} (${e.totalSize.toLocaleString()} bytes)` : 'not yet added up'}</dd>
              <dt>Files inside</dt>
              <dd className="mono">{e.fileCount != null ? e.fileCount.toLocaleString() : '—'}</dd>
            </>
          ) : (
            <>
              <dt>Size</dt>
              <dd className="mono">{fmtBytes(e.size)}</dd>
            </>
          )}
          <dt>Modified</dt>
          <dd className="mono">{fmtLong(e.mtime)}</dd>
          <dt>Last full crawl</dt>
          <dd className="mono">{fmtLong(info?.lastFullAt)}</dd>
        </dl>
      )}
      <div className="sheet-actions">
        {e?.type === 'dir' && (
          <button
            className="btn ghost"
            onClick={() => {
              set({ dialog: null });
              navigate(path);
              setSearch(getState().searchQ, { searchScope: 'here' });
              setTimeout(() => document.querySelector<HTMLInputElement>('.search input')?.focus(), 50);
            }}
          >
            <Icon name="search" size={13} /> Search in this folder
          </button>
        )}
        <button className="btn primary" onClick={() => set({ dialog: null })}>
          Done
        </button>
      </div>
    </>
  );
}

// ------------------------------------------------------------------ Quick Look

const IMG = new Set('gif bmp svg ico'.split(' '));
const IMG_THUMB = new Set('jpg jpeg png webp avif tif tiff heic heif jxl'.split(' '));
const VID = new Set('mp4 m4v webm mov mkv ogv'.split(' '));
const AUD = new Set('mp3 m4a m4b aac ogg oga opus wav flac'.split(' '));
const TXT = new Set(
  'txt md markdown log nfo srt vtt ass ssa csv tsv json yaml yml toml ini cfg conf xml sh bash zsh py js mjs ts tsx jsx css scss html htm sql go rs java kt c h cpp hpp rb php lua pl swift dart vue svelte gradle'.split(' '),
);

type Cat = 'image' | 'thumb' | 'video' | 'audio' | 'pdf' | 'text' | 'dir' | 'none';
const catOf = (e: Entry): Cat =>
  e.type === 'dir' ? 'dir' : IMG.has(e.ext) ? 'image' : IMG_THUMB.has(e.ext) ? 'thumb' : VID.has(e.ext) ? 'video' : AUD.has(e.ext) ? 'audio' : e.ext === 'pdf' ? 'pdf' : TXT.has(e.ext) ? 'text' : 'none';

export function QuickLook() {
  const path = useStore((s) => s.quickLook);
  if (!path) return null;
  const e = entryMap.get(path);
  if (!e) return null;
  return <QuickLookInner key={path} e={e} />;
}

function QuickLookInner({ e }: { e: Entry }) {
  const cat = catOf(e);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  useEffect(() => {
    if (cat === 'dir' || cat === 'none') return;
    const url = cat === 'thumb' ? thumbUrl(e.path, e.mtime, 1600) : fileUrl(e.path);
    const ctrl = new AbortController();
    if (cat === 'text') {
      fetch(url, { headers: { Range: 'bytes=0-262143' }, signal: ctrl.signal })
        .then(async (r) => {
          if (!r.ok) {
            const j = await r.json().catch(() => null);
            setRefusal(j?.error ?? `Preview failed (${r.status})`);
            return;
          }
          const t = await r.text();
          setTruncated(r.status === 206 && e.size > 262144);
          setText(t);
        })
        .catch(() => {});
    } else {
      fetch(url, { method: cat === 'thumb' ? 'GET' : 'HEAD', signal: ctrl.signal })
        .then(async (r) => {
          if (!r.ok) {
            const j = cat === 'thumb' ? await r.json().catch(() => null) : null;
            setRefusal(
              r.status === 403 ? 'Preview refused: this name looks sensitive' : j?.error ?? (r.status === 415 ? 'No preview for this file type' : `Preview failed (${r.status})`),
            );
          }
        })
        .catch(() => {});
    }
    return () => ctrl.abort();
  }, [e, cat]);

  const close = () => set({ quickLook: null });
  let body: React.ReactNode;
  if (refusal)
    body = (
      <div className="ql-empty">
        <KindIcon kind={e.kind} size={88} />
        <p>{refusal}</p>
      </div>
    );
  else if (cat === 'image') body = <img className="ql-media" src={fileUrl(e.path)} alt={e.name} decoding="async" />;
  else if (cat === 'thumb') body = <img className="ql-media" src={thumbUrl(e.path, e.mtime, 1600)} alt={e.name} decoding="async" />;
  else if (cat === 'video') body = <video className="ql-media" src={fileUrl(e.path)} controls autoPlay preload="metadata" />;
  else if (cat === 'audio')
    body = (
      <div className="ql-audio">
        <KindIcon kind="audio" size={96} />
        <audio src={fileUrl(e.path)} controls autoPlay preload="metadata" />
      </div>
    );
  else if (cat === 'pdf') body = <iframe className="ql-pdf" src={fileUrl(e.path)} title={e.name} />;
  else if (cat === 'text')
    body = text == null ? <div className="ql-empty"><span className="spinner" /></div> : <pre className="ql-text">{text}{truncated ? '\n\n… (first 256 KB)' : ''}</pre>;
  else if (cat === 'dir')
    body = (
      <div className="ql-empty">
        <KindIcon kind="folder" size={104} />
        <p className="mono">
          {e.fileCount != null ? `${fmtCount(e.fileCount)} files · ${fmtBytes(e.totalSize)}` : 'Size not indexed yet'}
        </p>
      </div>
    );
  else
    body = (
      <div className="ql-empty">
        <KindIcon kind={e.kind} size={88} />
        <p>No preview for {kindLabel(e)}</p>
      </div>
    );

  return (
    <div className="ql-layer" onMouseDown={close}>
      <div className={'ql ql-' + cat} onMouseDown={(ev) => ev.stopPropagation()} role="dialog" aria-label={`Quick Look: ${e.name}`}>
        <div className="ql-head">
          <KindIcon kind={e.kind} size={18} />
          <div className="ql-title">
            <strong>{e.name}</strong>
            <span className="mono">
              {kindLabel(e)} · {e.type === 'dir' ? fmtBytes(e.totalSize) : fmtBytes(e.size)}
            </span>
          </div>
          <button className="btn sm ghost" onClick={() => (close(), askClaude([e.path]))}>
            <ClaudeMark size={12} /> Ask Claude
          </button>
          {cat === 'thumb' && e.ext !== 'heic' && e.ext !== 'heif' && e.ext !== 'tif' && e.ext !== 'tiff' && (
            <a className="btn sm ghost hide-sm" href={fileUrl(e.path)} target="_blank" rel="noreferrer">
              Original
            </a>
          )}
          <button className="btn sm ghost hide-sm" onClick={() => (close(), reveal(e.path))}>
            <Icon name="open" size={13} /> Show
          </button>
          <button className="icon-btn sm" onClick={close} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        <div className="ql-body">{body}</div>
        <Filmstrip e={e} />
        <div className="ql-foot">
          <span title={e.path}>{placePath(parentOf(e.path))}</span>
          <span>{fmtLong(e.mtime)}</span>
        </div>
      </div>
    </div>
  );
}

/** Quick Look's filmstrip: thumbnails of the photos around this one in the folder's order (← and → move through them). */
function Filmstrip({ e }: { e: Entry }) {
  const order = nav.order;
  const i = order.indexOf(e.path);
  const strip = useMemo(() => {
    if (i < 0) return [];
    const near = order.slice(Math.max(0, i - 8), i + 9).map((p) => entryMap.get(p)).filter((x): x is Entry => !!x && x.type === 'file' && (x.kind === 'image' || x.kind === 'video'));
    return near.length > 1 ? near : [];
  }, [order, i]);
  if (!strip.length || !(e.kind === 'image' || e.kind === 'video')) return null;
  return (
    <div className="ql-strip" role="listbox" aria-label="Photos in this folder">
      {strip.map((x) => (
        <button key={x.path} type="button" role="option" aria-selected={x.path === e.path} aria-label={x.name} className={x.path === e.path ? 'on' : ''} onClick={() => set({ quickLook: x.path, focus: x.path, selection: new Set([x.path]), anchor: x.path })}>
          {x.kind === 'image' ? <img src={thumbUrl(x.path, x.mtime)} alt="" loading="lazy" /> : <Icon name="film" size={18} />}
        </button>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ toasts and hints

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={'toast tone-' + (t.tone ?? 'info')}>
          <span className="toast-icon">
            {t.busy ? <span className="spinner xs" /> : t.tone === 'claude' ? <ClaudeMark size={14} /> : <Icon name={t.tone === 'warn' ? 'alert' : t.tone === 'ok' ? 'check' : 'info'} size={14} />}
          </span>
          <span className="toast-body">
            <strong>{t.text}</strong>
            {t.detail && <span className="toast-detail">{t.detail}</span>}
          </span>
          {[...(t.action ? [t.action] : []), ...(t.actions ?? [])].map((a) => (
            <button
              key={a.label}
              className="btn sm ghost"
              onClick={() => {
                a.run();
                if (!a.keep) dismissToast(t.id);
              }}
            >
              {a.label}
            </button>
          ))}
          <button className="icon-btn xs" onClick={() => dismissToast(t.id)} aria-label="Dismiss">
            <Icon name="x" size={11} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function ExternalDropHint() {
  const on = useStore((s) => s.externalDrag);
  return (
    <div className={'external-hint' + (on ? ' show' : '')} aria-hidden={!on}>
      <Icon name="info" size={14} /> Only items from this browser can be dropped here
    </div>
  );
}
