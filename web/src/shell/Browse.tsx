// Browse in the new design (Lagoon 2, COMPONENTS §3-6): the list, the grid, the photo view and columns from
// web/src/browse (the previous design's views ported, same behaviour), in the inset surface; the status bar has the
// counts, the selection, whether plans may change this place, its Recycle Bin, Claude's work on this folder (clay),
// and the icon size for the grid.
import { lazy, Suspense } from 'react';
import { Icon, ClaudeMark } from '../icons';
import { useStore, entryMap, setShowHidden } from '../store';
import { plural } from '../util';
import { FileTable } from '../browse/FileTable';
import { setTileSize, useTileSize } from '../browse/common';
import { Skeleton } from '../ui';
import '../browse/browse.css';
import { BrowseTopBar } from './TopBar';
import { FolderTidyBar } from './TidyBar';
import { browse, useV2 } from './v2store';

// The list is the first view; the grid, the photo view and columns load when chosen.
const PhotoGrid = lazy(() => import('../browse/PhotoGrid').then((m) => ({ default: m.PhotoGrid })));
const FileGrid = lazy(() => import('../browse/FileGrid').then((m) => ({ default: m.FileGrid })));
const ColumnView = lazy(() => import('../browse/ColumnView').then((m) => ({ default: m.ColumnView })));

export function Browse() {
  return (
    <>
      <BrowseTopBar />
      <div className="v2-body view-area" id="v2-main-content">
        <BrowseBody />
      </div>
      <BrowseStatus />
      <FolderTidyBar />
    </>
  );
}

/** The folder in its view (list, icons, photos, columns) or the search results: Browse's body, and the real folder
 * under a tidy's tray (organize/workspace/Tidy.tsx). */
export function BrowseBody({ search = true }: { search?: boolean }) {
  const view = useStore((s) => s.view);
  const searchQ = useStore((s) => s.searchQ);
  return search && searchQ ? (
    <FileTable mode="search" />
  ) : view === 'list' ? (
    <FileTable mode="tree" />
  ) : (
    <Suspense fallback={<Skeleton kind={view === 'columns' ? 'row' : 'tile'} count={12} />}>
      {view === 'icons' ? <FileGrid /> : view === 'photos' ? <PhotoGrid /> : <ColumnView />}
    </Suspense>
  );
}

function BrowseStatus() {
  const cwd = useStore((s) => s.cwd);
  const roots = useStore((s) => s.roots);
  const trash = useStore((s) => s.trash);
  const listing = useStore((s) => s.listings[s.cwd]);
  const selection = useStore((s) => s.selection);
  const searching = useStore((s) => !!s.searchQ);
  const results = useStore((s) => s.searchResults);
  const showHidden = useStore((s) => s.showHidden);
  const view = useStore((s) => s.view);
  const pending = useStore((s) => s.pending[s.cwd]);
  const orgs = useV2((s) => s.orgs);
  const size = useTileSize();
  const root = [...roots].sort((a, b) => b.path.length - a.path.length).find((r) => cwd === r.path || cwd.startsWith(r.path === '/' ? '/' : r.path + '/'));
  const bin = [...trash].sort((a, b) => b.for.length - a.for.length).find((t) => cwd === t.for || cwd.startsWith(t.for + '/'));
  let left = '';
  if (searching) left = results ? plural(results.length, 'result') : 'Searching…';
  else if (listing?.data) {
    const n = listing.data.entries.length;
    const dirs = listing.data.entries.filter((e) => e.type === 'dir').length;
    left = `${plural(n, 'item')} · ${plural(dirs, 'folder')}`;
  }
  const hidden = listing?.data?.hiddenCount ?? 0;
  // Claude's work on this folder: an organization of it, or a request waiting for Claude.
  const org = orgs.find((o) => o.scope.folders.includes(cwd) && !['done', 'done_with_skips', 'undone'].includes(o.state));
  // An organization of this folder shows in the floating bar (TidyBar.tsx) on a desktop; the status bar says it on a phone.
  const narrow = useV2((s) => s.narrow);
  const claude = org && !narrow ? null : org ? (org.state === 'ready' ? 'Claude has a plan for this folder' : org.state === 'clarifying' ? 'Claude has questions about this folder' : `Organizing this folder · ${org.status.text}`) : pending ? 'Claude is working on this folder' : null;
  return (
    <footer className="v2-status">
      <span className="ui-num">{left}</span>
      {selection.size > 0 && (
        <span className="sel ui-num">
          {selection.size.toLocaleString()} selected
        </span>
      )}
      {!searching && (hidden > 0 || showHidden) && (
        <button className="ui-btn ghost xs" onClick={() => setShowHidden(!showHidden)}>
          {showHidden ? 'Hide system folders' : `${hidden} hidden · Show`}
        </button>
      )}
      <span className="sp" />
      {claude && (
        <span className="clay">
          <ClaudeMark size={13} />
          {claude}
        </span>
      )}
      {view === 'icons' && !searching && (
        <label className="v2-tilesize">
          <span>Icon size</span>
          <input type="range" min={112} max={240} step={4} value={size} onChange={(e) => setTileSize(Number(e.target.value))} aria-label="Icon size" />
        </label>
      )}
      {root && !claude && (
        <span className="v2-safety">
          <Icon name={root.writable === false ? 'lock' : 'shieldCheck'} size={14} />
          {root.writable === false ? 'Read-only: plans never change this place' : 'Writable · plans can change this place'}
        </span>
      )}
      {root && root.writable !== false && (
        bin?.exists ? (
          <button type="button" className="v2-link" onClick={() => browse(bin.path)} title="Open this place's Recycle Bin">
            Recycle Bin
          </button>
        ) : (
          <span>Recycle Bin: empty</span>
        )
      )}
      {[...selection].length === 1 && entryMap.get([...selection][0])?.isLink && <span>Link</span>}
    </footer>
  );
}
