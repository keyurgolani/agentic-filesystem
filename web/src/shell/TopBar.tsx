// The top bar of the main surface (Lagoon 2, COMPONENTS §2): back/forward, the path bar, the view switch (list, icons,
// photos, columns), a scoped search, Organize (the one entry to the flow), the inspector toggle (⌘I) and Ask Claude
// (⌘J, clay). Under 1100 px of main width Organize is an icon and Ask Claude says "Ask". With two or more items
// selected it becomes the selection bar. Other views get a title and Ask Claude.
import type { ReactNode } from 'react';
import { Icon } from '../icons';
import { AppMark, Button, IconButton, Input, MOD, Segmented, Tooltip } from '../ui';
import { askClaude, back, clearSelection, entryMap, focusComposer, forward, getState, requestSummary, set, setAnnView, setSearch, setView, useStore, type ViewMode } from '../store';
import { dropProps } from '../dnd';
import { openMenu } from '../menu';
import { baseName, fmtBytes, isShare, plural } from '../util';
import { browse, go, organize, setInspector, setV2, useV2 } from './v2store';

export function AskClaude({ compact, short }: { compact?: boolean; short?: boolean }) {
  const unread = useStore((s) => s.threads.some((t) => t.unread_for_user));
  const online = useStore((s) => s.agentOnline);
  const label = online ? 'Ask Claude' : 'Ask Claude (offline: requests wait)';
  if (compact) return <IconButton icon="spark" label={label} dot={unread} onClick={() => focusComposer()} className="v2-ask-ic" />;
  return (
    <Tooltip text={online ? 'Ask Claude' : 'Claude is offline: requests wait'} kbd={`${MOD}J`}>
      <Button variant="claude" size="sm" icon="spark" onClick={() => focusComposer()} aria-label={label} className="v2-ask">
        {short ? 'Ask' : 'Ask Claude'}
        {unread && <span className="ui-dot" style={{ background: 'var(--claude-9)', width: 7, height: 7 }} aria-label="unread reply" />}
      </Button>
    </Tooltip>
  );
}

export function TopBar({ title, children, right }: { title?: ReactNode; children?: ReactNode; right?: ReactNode }) {
  const narrow = useV2((s) => s.narrow);
  // On a phone: the app mark and a large title, Claude's spark and Settings.
  if (narrow)
    return (
      <header className="v2-top v2-ptop">
        <AppMark size={30} />
        {title && <h1 className="ui-ell">{title}</h1>}
        {children}
        <span className="sp" />
        <AskClaude compact />
        <IconButton icon="sliders" label="Settings" onClick={() => go({ view: 'settings', section: 'general' })} />
      </header>
    );
  return (
    <header className="v2-top">
      {title && <h1 className="ui-ell">{title}</h1>}
      {children}
      <span className="sp" />
      {right}
      <AskClaude />
    </header>
  );
}

/** The path bar (COMPONENTS §2): the place's icon and name, chevrons, the current folder with ▾ (its menu); the middle
 * collapses into "…" (a menu of the hidden levels); every crumb is a drop target. */
function Crumbs({ cwd }: { cwd: string }) {
  const roots = useStore((s) => s.roots);
  const dropTarget = useStore((s) => s.dropTarget);
  const root = [...roots].sort((a, b) => b.path.length - a.path.length).find((r) => cwd === r.path || cwd.startsWith(r.path === '/' ? '/' : r.path + '/'));
  const parts: { name: string; path: string }[] = [];
  if (root) {
    parts.push({ name: root.name, path: root.path });
    const rest = cwd.slice(root.path === '/' ? 1 : root.path.length + 1);
    let cur = root.path === '/' ? '' : root.path;
    for (const seg of rest.split('/').filter(Boolean)) {
      cur += '/' + seg;
      parts.push({ name: seg, path: cur });
    }
  } else parts.push({ name: baseName(cwd) || cwd, path: cwd });
  const hidden = parts.length > 3 ? parts.slice(1, -2) : [];
  const shown = parts.length > 3 ? [parts[0], { name: '…', path: '' }, ...parts.slice(-2)] : parts;
  const placeIcon = root?.kind === 'share' ? 'server' : 'drive';
  return (
    <nav className="v2-crumbs" aria-label="Folder path">
      {shown.map((p, i) => (
        <span key={p.path + i} style={{ display: 'contents' }}>
          {i > 0 && <Icon name="chevron" size={12} />}
          {i === shown.length - 1 ? (
            <button
              className={'cur' + (dropTarget === p.path ? ' drop' : '')}
              aria-current="page"
              aria-haspopup="menu"
              title={`${p.name} (folder menu)`}
              onClick={(e) => {
                const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                set({ menu: { x: r.left, y: r.bottom + 6, paths: [cwd], folder: cwd, background: true } });
              }}
            >
              {i === 0 && <Icon name={placeIcon} size={14} className="place" />}
              <span className="ui-ell">{p.name}</span>
              <Icon name="chevronDown" size={12} />
            </button>
          ) : p.name === '…' ? (
            <button
              aria-haspopup="menu"
              aria-label={`${hidden.length} more folders`}
              onClick={(e) => {
                const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                openMenu({ x: r.left, y: r.bottom + 6 }, [hidden.map((h) => ({ label: h.name, icon: 'folder', run: () => browse(h.path) }))], 'Folders above');
              }}
            >
              …
            </button>
          ) : (
            <button className={dropTarget === p.path ? 'drop' : ''} onClick={() => browse(p.path)} title={p.name} {...dropProps(p.path)}>
              {i === 0 && <Icon name={placeIcon} size={14} className="place" />}
              {p.name}
            </button>
          )}
        </span>
      ))}
    </nav>
  );
}

const VIEWS: { value: ViewMode; icon: string; aria: string }[] = [
  { value: 'list', icon: 'list', aria: 'List' },
  { value: 'icons', icon: 'grid', aria: 'Icons' },
  { value: 'photos', icon: 'image', aria: 'Photos' },
  { value: 'columns', icon: 'columns', aria: 'Columns' },
];

export function BrowseTopBar() {
  const cwd = useStore((s) => s.cwd);
  const view = useStore((s) => s.view);
  const hIndex = useStore((s) => s.hIndex);
  const hLen = useStore((s) => s.history.length);
  const searchQ = useStore((s) => s.searchQ);
  const selection = useStore((s) => s.selection);
  const inspector = useV2((s) => s.inspectorOpen);
  const narrow = useV2((s) => s.narrow);
  const selDirs = [...selection].filter((p) => entryMap.get(p)?.type === 'dir');
  const target = selDirs.length ? selDirs : [cwd];
  const here = baseName(cwd) || cwd;
  const search = (
    <Input
      wrapClass={'v2-search' + (searchQ ? ' has-q' : '')}
      icon="search"
      placeholder={narrow ? 'Search here and below' : `Search in ${here}`}
      aria-label="Search this folder and below"
      value={searchQ}
      onChange={(e) => setSearch(e.target.value, { searchScope: 'here' })}
      onKeyDown={(e) => e.key === 'Escape' && (setSearch(''), (e.target as HTMLInputElement).blur())}
      data-v2-search
    />
  );
  // Two or more selected: the selection bar (the photo view has its own floating bar instead).
  if (!narrow && selection.size >= 2 && view !== 'photos') return <SelectionBar />;
  const orgLabel = selDirs.length > 1 ? `Organize these ${selDirs.length} folders` : `Organize ${baseName(target[0])}`;
  return (
    <>
      <header className="v2-top">
        {narrow ? (
          <IconButton icon="drive" label="Places and favorites" onClick={() => setV2({ navOpen: true })} />
        ) : (
          <span style={{ display: 'flex', gap: 0 }}>
            <IconButton icon="back" label="Back" size="sm" iconSize={18} disabled={hIndex <= 0} onClick={back} />
            <IconButton icon="forward" label="Forward" size="sm" iconSize={18} disabled={hIndex >= hLen - 1} onClick={forward} />
          </span>
        )}
        <Crumbs cwd={cwd} />
        <span className="sp" />
        <Segmented<ViewMode> label="View" iconOnly value={view} onChange={setView} className="v2-hide-narrow" options={VIEWS} />
        {!narrow && search}
        {narrow ? (
          <IconButton icon="wand" label={orgLabel} disabled={isShare(cwd) && !selDirs.length} onClick={() => void organize(target)} />
        ) : (
          <>
            <Tooltip text={orgLabel}>
              <Button size="sm" icon="wand" className="v2-wide-only" disabled={isShare(cwd) && !selDirs.length} onClick={() => void organize(target)}>
                Organize
              </Button>
            </Tooltip>
            <IconButton icon="wand" label={orgLabel} size="sm" iconSize={18} className="v2-narrow-only" disabled={isShare(cwd) && !selDirs.length} onClick={() => void organize(target)} />
          </>
        )}
        {!narrow && <NotesView />}
        {!narrow && <IconButton icon="panelRight" label="Inspector" size="sm" iconSize={18} on={inspector} onClick={() => setInspector(!inspector)} title={`Inspector (${MOD}I)`} />}
        {narrow ? <AskClaude compact /> : <ResponsiveAsk />}
      </header>
      {narrow && <div className="v2-psearch">{search}</div>}
    </>
  );
}

function ResponsiveAsk() {
  return (
    <>
      <span className="v2-wide-only">
        <AskClaude />
      </span>
      <span className="v2-narrow-only">
        <AskClaude short />
      </span>
    </>
  );
}

/** The selection bar (COMPONENTS §3): replaces the path bar while two or more items are selected. */
function SelectionBar() {
  const selection = useStore((s) => s.selection);
  const roots = useStore((s) => s.roots);
  const paths = [...selection];
  const entries = paths.map((p) => entryMap.get(p)).filter((e): e is NonNullable<typeof e> => !!e);
  const dirs = entries.filter((e) => e.type === 'dir').length;
  const files = entries.length - dirs;
  const bytes = entries.reduce((a, e) => a + ((e.type === 'dir' ? e.totalSize : e.size) ?? 0), 0);
  const ro = roots.some((r) => r.writable === false && paths.some((p) => p === r.path || p.startsWith(r.path + '/')));
  const parts = [dirs && plural(dirs, 'folder'), files && plural(files, 'file'), bytes > 0 && fmtBytes(bytes)].filter(Boolean).join(', ');
  return (
    <header className="v2-top selbar" aria-label="Selection">
      <IconButton icon="x" label="Clear the selection (Esc)" size="sm" iconSize={18} onClick={clearSelection} />
      <span className="count ui-num">{paths.length.toLocaleString()} selected</span>
      <span className="meta ui-num">· {parts}</span>
      <span className="sp" />
      <Button size="sm" icon="move" disabled={ro} title={ro ? 'Read-only: plans never change this place' : undefined} onClick={() => set({ dialog: { kind: 'picker', sources: paths } })}>
        Move to…
      </Button>
      <Button size="sm" icon="eye" onClick={() => set({ quickLook: getState().focus ?? paths[0] })}>
        Quick Look
      </Button>
      <Button size="sm" icon="tag" onClick={() => setInspector(true)}>
        Note
      </Button>
      <Button size="sm" variant="danger" icon="trash" disabled={ro || paths.some(isShare)} onClick={() => set({ sheet: { action: { type: 'trash', sources: paths } } })}>
        Recycle
      </Button>
      <Button size="sm" variant="claude" icon="spark" onClick={() => askClaude(paths)}>
        Ask about these
      </Button>
    </header>
  );
}

/** Notes on rows (the former annotations, PRODUCT.md §14): show or hide them, a second line under the name, only items
 * with notes, and Summarize this folder. On a phone notes are a second line by default. */
function NotesView() {
  const show = useStore((s) => s.annShow);
  const line = useStore((s) => s.annLine);
  const only = useStore((s) => s.annOnly);
  const count = useStore((s) => s.listings[s.cwd]?.data?.annotations?.length ?? 0);
  return (
    <IconButton
      icon="lines"
      label={count ? `Notes: ${count} here` : 'Notes'}
      on={show && (line || only)}
      dot={show && count > 0}
      aria-haspopup="menu"
      onClick={(e) =>
        openMenu(
          e,
          [
            [
              { label: 'Show notes', checked: show, run: () => setAnnView({ annShow: !show, annOnly: show ? false : only }) },
              { label: 'Second line under the name', checked: line, disabled: !show, run: () => setAnnView({ annLine: !line }) },
              { label: 'Only items with notes', checked: only, disabled: !show, run: () => setAnnView({ annOnly: !only }) },
            ],
            [{ label: 'Summarize this folder…', icon: 'lines', run: () => void requestSummary('folders', [getState().cwd], false, true) }],
          ],
          count ? `${count} note${count === 1 ? '' : 's'} here` : 'Notes',
        )
      }
    />
  );
}
