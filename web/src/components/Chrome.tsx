import { useEffect, useMemo, useRef } from 'react';
import { QuestionsButton } from '../questions/QuestionStack';
import type React from 'react';
import type { Root } from '../api';
import { dropProps } from '../dnd';
import { ClaudeMark, Icon, KindIcon } from '../icons';
import { AppMark, Wordmark } from '../brand';
import { OrganizerPlaces, PhotosStatus } from '../photos/Sidebar';
import { AnnToggle } from './Annotations';
import { ctxProps, openMenu } from '../menu';
import { reindexFolder } from './Overlays';
import { analyse } from '../photos/pstore';
import { openFilesOrganizer } from '../organize/fstore';
import {
  ancestors,
  back,
  entryMap,
  forward,
  loadListing,
  loadRoots,
  navigate,
  openThread,
  setClaudeOpen,
  setSearch,
  setTheme,
  setView,
  set,
  toggleFavorite,
  up,
  setShowHidden,
  setFeature,
  requestSummary,
  useStore,
  askClaude,
  toast,
  type ViewMode,
} from '../store';
import { baseName, copyText, fmtBytes, fmtCount, fmtTime, isShare, modKey, parentOf, shortPath, timeAgo } from '../util';
import { StatusPill, threadMenu } from './ClaudePanel';

// ------------------------------------------------------------------ sidebar

export function Sidebar() {
  return (
    <nav className="sidebar" aria-label="Places">
      <div className="brand">
        <AppMark size={28} />
        <Wordmark />
      </div>
      <div className="side-scroll">
        <FilesPlaces />
        <OrganizerPlaces />
        <Conversations />
      </div>
      <SideFooter />
    </nav>
  );
}

function FilesPlaces() {
  const roots = useStore((s) => s.roots);
  const favorites = useStore((s) => s.favorites);
  const cwd = useStore((s) => (s.feature === 'files' ? s.cwd : ''));
  const dropTarget = useStore((s) => s.dropTarget);
  const trash = useStore((s) => s.trash);
  const sameVolume = roots.length > 1 && roots.every((r) => r.total === roots[0].total && r.free === roots[0].free);
  const places = roots.some((r) => r.kind && r.kind !== 'share');
  return (
    <>
      <SideSection title={places ? 'Places' : 'Shares'}>
        {roots.map((r) => (
          <ShareItem key={r.path} r={r} active={cwd === r.path || cwd.startsWith(r.path + '/')} volumeTotal={r.total} dropping={dropTarget === r.path} />
        ))}
        {roots.length === 0 && <div className="side-note">Connecting…</div>}
        {sameVolume && roots[0].total != null && (
          <div className="volume-note mono">
            {fmtBytes(roots[0].free)} free of {fmtBytes(roots[0].total)}
          </div>
        )}
      </SideSection>
      <SideSection title="Favorites">
        {favorites.map((f) => (
          <button
            key={f}
            className={'side-item' + (cwd === f ? ' active' : '') + (dropTarget === f ? ' drop-target' : '')}
            onClick={() => (setFeature('files'), navigate(f))}
            onContextMenu={(e) => {
              e.preventDefault();
              set({ menu: { x: e.clientX, y: e.clientY, paths: [f], folder: f, background: false } });
            }}
            title={f}
            {...dropProps(f)}
          >
            <KindIcon kind="folder" size={16} />
            <span className="side-label">{baseName(f)}</span>
            <span className="side-sub mono">{shortPath(parentOf(f), 1)}</span>
          </button>
        ))}
        {favorites.length === 0 && <div className="side-note">Pin folders with the star in the toolbar, or right-click → Add to Favorites.</div>}
      </SideSection>
      {trash.some((t) => t.exists) && (
        <SideSection title="Trash">
          {trash
            .filter((t) => t.exists)
            .map((t) => (
              <button
                key={t.path}
                className={'side-item' + (cwd === t.path ? ' active' : '')}
                onClick={() => (setFeature('files'), navigate(t.path))}
                title={`${t.kind === 'recycle' ? 'Recycle Bin' : 'Trash'} for ${t.for}`}
                {...ctxProps(() => [[{ label: 'Open', icon: 'open', run: () => (setFeature('files'), navigate(t.path)) }, { label: 'Copy path', icon: 'clipboard', run: () => toast(copyText(t.path) ? 'Path copied' : 'Could not copy', { tone: 'ok', ms: 2000 }) }]], baseName(t.for))}
              >
                <Icon name="trash" size={15} />
                <span className="side-label">{baseName(t.for)}</span>
                <span className="side-sub mono">{t.kind === 'recycle' ? baseName(t.path) : 'Trash'}</span>
              </button>
            ))}
        </SideSection>
      )}
    </>
  );
}

function Conversations() {
  const threads = useStore((s) => s.threads);
  const openId = useStore((s) => s.openThread);
  const claudeOpen = useStore((s) => s.claudeOpen);
  const recent = threads.slice(0, 7);
  return (
    <SideSection
      title="Conversations"
      action={
        <button className="icon-btn xs" title="New conversation" onClick={() => openThread(null)}>
          <Icon name="plus" size={13} />
        </button>
      }
    >
      {recent.map((t) => (
        <button
          key={t.id}
          className={'side-item side-thread' + (openId === t.id && claudeOpen ? ' active' : '')}
          onClick={() => openThread(t.id)}
          title={t.title}
          {...ctxProps(() => threadMenu(t), t.title)}
        >
          <StatusPill status={t.status} dot />
          {t.last_action === 'apply_plan' && <Icon name="sparkle" size={12} className="side-kind" />}
          <span className="side-label">{t.title}</span>
          {t.unread_for_user ? <span className="unread-dot" aria-label="unread" /> : <span className="side-sub mono">{timeAgo(t.updated_at)}</span>}
        </button>
      ))}
      {recent.length === 0 && <div className="side-note">Requests you send to Claude show up here.</div>}
    </SideSection>
  );
}

export function SideSection({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="side-section">
      <header>
        <h3>{title}</h3>
        {action}
      </header>
      {children}
    </section>
  );
}

function ShareItem({ r, active, volumeTotal, dropping }: { r: Root; active: boolean; volumeTotal: number | null; dropping: boolean }) {
  const frac = r.totalSize != null && volumeTotal ? r.totalSize / volumeTotal : r.used != null && r.total ? r.used / r.total : 0;
  return (
    <button
      className={'side-item share' + (active ? ' active' : '') + (dropping ? ' drop-target' : '') + (r.available ? '' : ' offline')}
      onClick={() => (setFeature('files'), navigate(r.path))}
      title={r.path}
      {...dropProps(r.path)}
      {...ctxProps(
        () => [
          [
            { label: 'Open', icon: 'open', run: () => (setFeature('files'), navigate(r.path)) },
            { label: 'Copy path', icon: 'clipboard', run: () => toast(copyText(r.path) ? 'Path copied' : 'Could not copy', { tone: 'ok', detail: r.path, ms: 2000 }) },
            { label: 'Ask Claude about this share…', icon: 'chat', run: () => askClaude([r.path]) },
          ],
          [
            { label: 'Summarize this share', icon: 'lines', run: () => void requestSummary('selected', [r.path], false) },
            { label: 'Re-index', icon: 'refresh', run: () => void reindexFolder(r.path) },
          ],
        ],
        r.name,
      )}
    >
      {r.kind === 'home' ? <Icon name="folderOpen" size={18} /> : r.kind === 'volume' ? <Icon name="drive" size={18} /> : <KindIcon kind="folder" special="share" size={18} />}
      <span className="share-body">
        <span className="share-top">
          <span className="side-label">{r.name}</span>
          <span className="side-sub mono">{r.totalSize != null ? fmtBytes(r.totalSize) : r.available ? '' : 'offline'}</span>
        </span>
        <span className="usage" aria-hidden="true">
          <span style={{ width: `${Math.max(1.5, Math.min(100, frac * 100))}%` }} />
        </span>
      </span>
    </button>
  );
}

function ThemeSwitch() {
  const theme = useStore((s) => s.theme);
  return (
    <div className="theme-switch" role="radiogroup" aria-label="Theme">
      {(['system', 'light', 'dark'] as const).map((t) => (
        <button key={t} role="radio" aria-checked={theme === t} className={theme === t ? 'on' : ''} title={t[0].toUpperCase() + t.slice(1)} onClick={() => setTheme(t)}>
          <Icon name={t === 'system' ? 'monitor' : t === 'light' ? 'sun' : 'moon'} size={13} />
        </button>
      ))}
    </div>
  );
}

function SideFooter() {
  const feature = useStore((s) => s.feature);
  return (
    <footer className="side-footer">
      {feature === 'files' ? <IndexStatus /> : <PhotosStatus />}
      <button className="icon-btn xs side-gear" title="Settings" onClick={() => set({ settingsOpen: true })}>
        <Icon name="settings" size={13} />
      </button>
      <ThemeSwitch />
    </footer>
  );
}

function IndexStatus() {
  const ix = useStore((s) => s.index);
  let label: React.ReactNode = 'Index · starting…';
  let busy = false;
  if (ix) {
    if (ix.state === 'crawling') {
      busy = true;
      label = (
        <>
          Indexing · <span className="mono">{fmtCount(ix.jobs.includes('full') ? ix.scanned : ix.items)}</span> items
        </>
      );
    } else if (ix.state === 'totals') {
      busy = true;
      label = 'Index · adding up folder sizes…';
    } else if (ix.state === 'idle') {
      const at = ix.lastFullAt;
      const when = at ? (Date.now() - at < 86_400_000 ? fmtTime(at) : new Date(at).toLocaleDateString()) : 'never';
      label = (
        <>
          <span className="mono">{fmtCount(ix.items)}</span> items · <span className="mono">{when}</span>
        </>
      );
    }
  }
  return (
    <div className={'index-status' + (busy ? ' busy' : '')} title={ix?.current ?? 'Search index'}>
      <span className="index-dot" />
      <span className="index-text">{label}</span>
    </div>
  );
}

// ------------------------------------------------------------------ toolbar

export function Toolbar() {
  const cwd = useStore((s) => s.cwd);
  const view = useStore((s) => s.view);
  const hIndex = useStore((s) => s.hIndex);
  const hLen = useStore((s) => s.history.length);
  const q = useStore((s) => s.searchQ);
  const loading = useStore((s) => !!s.listings[s.cwd]?.loading);
  const favorites = useStore((s) => s.favorites);
  const isMobile = useStore((s) => s.isMobile);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key === '/' && !t.closest('input, textarea')) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const fav = favorites.includes(cwd);
  return (
    <header className="toolbar">
      {isMobile && (
        <button className="icon-btn" title="Places" onClick={() => set({ sidebarOpen: true })}>
          <Icon name="menu" />
        </button>
      )}
      <div className="nav-group">
        <button className="icon-btn" title={`Back (${modKey}[)`} disabled={hIndex <= 0} onClick={back}>
          <Icon name="back" />
        </button>
        <button className="icon-btn hide-sm" title={`Forward (${modKey}])`} disabled={hIndex >= hLen - 1} onClick={forward}>
          <Icon name="forward" />
        </button>
        <button className="icon-btn" title={`Enclosing folder (${modKey}↑)`} disabled={isShare(cwd)} onClick={up}>
          <Icon name="up" />
        </button>
      </div>
      <Breadcrumbs cwd={cwd} />
      <button className={'icon-btn star hide-sm' + (fav ? ' on' : '')} title={fav ? 'Remove from Favorites' : 'Add to Favorites'} onClick={() => toggleFavorite(cwd)}>
        <Icon name="star" fill={fav} />
      </button>
      <div className="seg view-switch" role="radiogroup" aria-label="View">
        {(
          [
            ['list', 'list', 'List'],
            ['columns', 'columns', 'Columns'],
            ['icons', 'grid', 'Icons'],
          ] as [ViewMode, string, string][]
        ).map(([v, icon, label]) => (
          <button key={v} role="radio" aria-checked={view === v} className={view === v ? 'on' : ''} title={label} onClick={() => setView(v)}>
            <Icon name={icon} />
          </button>
        ))}
      </div>
      <label className={'search' + (q ? ' has-q' : '')}>
        <Icon name="search" size={14} />
        <input
          ref={searchRef}
          value={q}
          placeholder="Search"
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setSearch('');
              (e.target as HTMLInputElement).blur();
            }
          }}
          aria-label="Search"
          spellCheck={false}
        />
        {q ? (
          <button className="search-clear" onClick={() => setSearch('')} aria-label="Clear search">
            <Icon name="x" size={12} />
          </button>
        ) : (
          <kbd className="hide-sm">/</kbd>
        )}
      </label>
      <AnnToggle />
      <OrganizeButton cwd={cwd} />
      <QuestionsButton ctx={{}} />
      <button
        className={'icon-btn hide-sm' + (loading ? ' spinning' : '')}
        title="Refresh"
        onClick={() => {
          void loadListing(cwd, { force: true });
          void loadRoots();
        }}
      >
        <Icon name="refresh" />
      </button>
      <ClaudeButton />
    </header>
  );
}

/** Organizers and summaries for the open folder. */
function OrganizeButton({ cwd }: { cwd: string }) {
  return (
    <button
      className="icon-btn org-btn"
      title="Organize or summarize this folder"
      onClick={(e) =>
        openMenu(
          e,
          [
            [
              { label: 'Organize photos here…', icon: 'photo', disabled: isShare(cwd), run: () => void analyse(cwd) },
              { label: 'Organize files here…', icon: 'folders', disabled: isShare(cwd), run: () => void openFilesOrganizer(cwd) },
            ],
            [
              { label: 'Summarize this folder', icon: 'lines', run: () => void requestSummary('selected', [cwd], false) },
              { label: 'Summarize every file here', icon: 'lines', run: () => void requestSummary('files', [cwd], false) },
              { label: 'Summarize every file here and below', icon: 'lines', run: () => void requestSummary('files', [cwd], true) },
              { label: 'Summarize every folder here', icon: 'folders', run: () => void requestSummary('folders', [cwd], false) },
              { label: 'Summarize every folder here and below', icon: 'folders', run: () => void requestSummary('folders', [cwd], true) },
            ],
          ],
          baseName(cwd),
        )
      }
    >
      <Icon name="wand" />
      <Icon name="sparkle" size={9} className="org-btn-spark" />
    </button>
  );
}

export function ClaudeButton() {
  const claudeOpen = useStore((s) => s.claudeOpen);
  const unread = useStore((s) => s.threads.filter((t) => t.unread_for_user).length);
  return (
    <button className={'claude-toggle' + (claudeOpen ? ' on' : '')} title={claudeOpen ? 'Hide Claude' : 'Show Claude'} onClick={() => setClaudeOpen(!claudeOpen)}>
      <ClaudeMark size={15} />
      {!claudeOpen && <span className="hide-sm">Claude</span>}
      {unread > 0 && <span className="badge">{unread}</span>}
    </button>
  );
}

function Breadcrumbs({ cwd }: { cwd: string }) {
  const parts = useMemo(() => ancestors(cwd), [cwd]);
  const dropTarget = useStore((s) => s.dropTarget);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => el.classList.toggle('overflowing', el.scrollWidth > el.clientWidth + 1);
    el.scrollLeft = el.scrollWidth;
    update();
    const ro = new ResizeObserver(() => {
      el.scrollLeft = el.scrollWidth;
      update();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [cwd]);
  return (
    <div className="crumbs" ref={ref} aria-label="Path">
      {parts.map((p, i) => {
        const last = i === parts.length - 1;
        return (
          <span key={p} className="crumb-wrap">
            {i > 0 && <Icon name="chevron" size={11} className="crumb-sep" />}
            <button
              className={'crumb' + (last ? ' current' : '') + (dropTarget === p ? ' drop-target' : '')}
              onClick={() => navigate(p, { select: parts[i + 1] ? [parts[i + 1]] : [] })}
              onContextMenu={(e) => {
                e.preventDefault();
                set({ menu: { x: e.clientX, y: e.clientY, paths: [p], folder: p, background: true } });
              }}
              title={p}
              {...dropProps(p)}
            >
              {i === 0 && <KindIcon kind="folder" special="share" size={15} />}
              <span>{baseName(p)}</span>
            </button>
          </span>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------ search bar and status bar

export function SearchBar() {
  const q = useStore((s) => s.searchQ);
  const scope = useStore((s) => s.searchScope);
  const kind = useStore((s) => s.searchKind);
  const results = useStore((s) => s.searchResults);
  const loading = useStore((s) => s.searchLoading);
  const ms = useStore((s) => s.searchMs);
  const cwd = useStore((s) => s.cwd);
  const ix = useStore((s) => s.index);
  if (!q) return null;
  return (
    <div className="searchbar">
      <div className="seg sm">
        <button className={scope === 'all' ? 'on' : ''} onClick={() => setSearch(q, { searchScope: 'all' })}>
          All shares
        </button>
        <button className={scope === 'here' ? 'on' : ''} onClick={() => setSearch(q, { searchScope: 'here' })} title={cwd}>
          {baseName(cwd)}
        </button>
      </div>
      <select className="kind-select" value={kind} onChange={(e) => setSearch(q, { searchKind: e.target.value })} aria-label="Kind">
        <option value="">Any kind</option>
        <option value="folder">Folders</option>
        <option value="video">Video</option>
        <option value="audio">Audio</option>
        <option value="image">Images</option>
        <option value="subtitle">Subtitles</option>
        <option value="doc">Documents</option>
        <option value="archive">Archives</option>
        <option value="code">Code</option>
      </select>
      <span className="search-meta">
        {loading ? 'Searching…' : results ? `${results.length >= 300 ? '300+' : results.length} results · ${ms} ms` : ''}
      </span>
      {ix && ix.state !== 'idle' && <span className="search-warn">Index still building, so results may be incomplete</span>}
    </div>
  );
}

const plural = (n: number, w: string) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;

export function StatusBar() {
  const selection = useStore((s) => s.selection);
  const listing = useStore((s) => s.listings[s.cwd]);
  const searching = useStore((s) => !!s.searchQ);
  const results = useStore((s) => s.searchResults);
  const pendingCount = useStore((s) => Object.keys(s.pending).length);
  const showHidden = useStore((s) => s.showHidden);
  const hiddenCount = listing?.data?.hiddenCount ?? 0;
  let left: string;
  if (selection.size) {
    const items = [...selection].map((p) => entryMap.get(p));
    const dirs = items.filter((e) => e?.type === 'dir').length;
    const files = selection.size - dirs;
    const bytes = items.reduce((n, e) => n + (e ? (e.type === 'dir' ? (e.totalSize ?? 0) : e.size) : 0), 0);
    const unknown = items.some((e) => e?.type === 'dir' && e.totalSize == null);
    const parts = [dirs && `${dirs} folder${dirs > 1 ? 's' : ''}`, files && `${files} file${files > 1 ? 's' : ''}`].filter(Boolean).join(', ');
    left = `${selection.size} item${selection.size > 1 ? 's' : ''} · ${parts} · ${unknown && !bytes ? 'size unknown' : (unknown ? '≥ ' : '') + fmtBytes(bytes)}`;
  } else if (searching) {
    left = results ? `${results.length} results` : 'Searching…';
  } else if (listing?.data) {
    const n = listing.data.entries.length;
    const dirs = listing.data.entries.filter((e) => e.type === 'dir').length;
    left = `${n.toLocaleString()} item${n === 1 ? '' : 's'} · ${plural(dirs, 'folder')}, ${plural(n - dirs, 'file')}`;
  } else left = '';
  return (
    <div className="statusbar">
      <span className="mono-num">{left}</span>
      {!searching && (hiddenCount > 0 || showHidden) && (
        <button className="link-btn" onClick={() => setShowHidden(!showHidden)} title="#snapshot and @eaDir (Synology snapshots and thumbnails)">
          {showHidden ? 'Hide system folders' : `${hiddenCount} hidden · Show`}
        </button>
      )}
      {pendingCount > 0 && (
        <span className="status-pending">
          <Icon name="clock" size={12} /> {pendingCount} item{pendingCount > 1 ? 's' : ''} waiting for Claude
        </span>
      )}
    </div>
  );
}
