import { useEffect, useMemo } from 'react';
import { api } from './api';
import { installExternalDropGuard } from './dnd';
import {
  back,
  clearSelection,
  closeOverlays,
  connectEvents,
  entryMap,
  forward,
  getState,
  loadListing,
  loadRoots,
  moveFocus,
  nav,
  navigate,
  openEntry,
  requestRename,
  selectAll,
  set,
  setCwdQuiet,
  setFeature,
  setSearch,
  photoEvents,
  questionEvents,
  toggleExpand,
  up,
  useStore,
} from './store';
import { isShare, parentOf, sortEntries } from './util';
import { Sidebar, Toolbar, SearchBar, StatusBar } from './components/Chrome';
import { buildTreeRows, ListView, type Row } from './components/ListView';
import { IconsView } from './components/IconsView';
import { ColumnsView } from './components/ColumnsView';
import { ClaudePanel } from './components/ClaudePanel';
import { ContextMenu, Dialogs, ExternalDropHint, QuickLook, RequestSheet, Toasts } from './components/Overlays';
import { PhotosMain } from './photos/PhotosMain';
import { FilesOrganizer, FilesOverlays } from './organize/FilesOrganizer';
import { getF, openFilesOrganizerImpl, refreshRun } from './organize/fstore';
import { QuestionStack } from './questions/QuestionStack';
import { afterAnswer, getQ, refreshCounts } from './questions/qstore';
import { PhotosOverlays } from './photos/Viewer';
import { Settings } from './components/Settings';
import { AnnBanner, AnnCard } from './components/Annotations';
import { MenuLayer } from './menu';
import { ensurePolling, loadBoard, loadCategories, loadJobs, routeFromHash, syncPhotosHash } from './photos/pstore';

export function App() {
  const view = useStore((s) => s.view);
  const searchQ = useStore((s) => s.searchQ);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const isMobile = useStore((s) => s.isMobile);
  const claudeOpen = useStore((s) => s.claudeOpen);
  const feature = useStore((s) => s.feature);

  useEffect(() => {
    void loadRoots();
    connectEvents();
    installExternalDropGuard();
    void loadJobs();
    void loadCategories();
    if (location.hash.startsWith('#organize/')) void openFilesOrganizerImpl(decodeURI(location.hash.slice('#organize'.length)));
    else if (getState().feature === 'photos' && location.hash.startsWith('#photos')) routeFromHash(location.hash);
    else if (getState().feature === 'photos') routeFromHash('#photos/' + (localStorage.getItem('afs.photos.job') ?? ''));
    navigate(getState().cwd, { push: false });
    api.indexStatus().then((index) => set({ index }), () => {});
    const onPhotos = () => {
      void loadBoard();
      void loadCategories();
    };
    photoEvents.add(onPhotos);
    questionEvents.add(refreshCounts);
    // An answer (or a forgotten rule) re-plans: follow the Files organizer run again.
    const onAnswer = (_q: unknown, effects: Record<string, unknown>) => {
      if (effects.replan && getF().run) setTimeout(() => void refreshRun(), 250);
      if (effects.photos) onPhotos();
    };
    afterAnswer.add(onAnswer);
    const onHash = () => {
      if (location.hash.startsWith('#organize/')) {
        void openFilesOrganizerImpl(decodeURI(location.hash.slice('#organize'.length)));
        return;
      }
      if (location.hash.startsWith('#photos')) {
        setFeature('photos');
        routeFromHash(location.hash);
        return;
      }
      const h = decodeURIComponent(location.hash.slice(1)).replace(/\/+$/, '');
      if (h.startsWith('/')) {
        setFeature('files');
        if (h !== getState().cwd) navigate(h);
      }
    };
    window.addEventListener('hashchange', onHash);
    const onKey = (ev: KeyboardEvent) => handleKey(ev);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('keydown', onKey);
      photoEvents.delete(onPhotos);
      questionEvents.delete(refreshCounts);
      afterAnswer.delete(onAnswer);
    };
  }, []);

  useEffect(() => {
    if (feature === 'photos') {
      syncPhotosHash();
      ensurePolling();
    }
  }, [feature]);

  return (
    <div className={'app' + (claudeOpen ? ' with-claude' : '') + (isMobile ? ' is-mobile' : '') + ' mode-' + feature}>
      <div className={'sidebar-wrap' + (sidebarOpen ? ' open' : '')}>
        <Sidebar />
      </div>
      {isMobile && sidebarOpen && <div className="drawer-scrim" onClick={() => set({ sidebarOpen: false })} />}
      <main className="browser">
        {feature === 'files' ? (
          <>
            <Toolbar />
            <SearchBar />
            {!searchQ && <AnnBanner />}
            <div className="view-area">{searchQ ? <SearchResults /> : view === 'list' ? <TreeList /> : view === 'icons' || view === 'photos' ? <IconsView /> : <ColumnsView />}</div>
            <StatusBar />
          </>
        ) : feature === 'organize' ? (
          <FilesOrganizer />
        ) : (
          <PhotosMain />
        )}
      </main>
      <ClaudePanel />
      <ContextMenu />
      <RequestSheet />
      <Dialogs />
      <QuickLook />
      <Toasts />
      <ExternalDropHint />
      <PhotosOverlays />
      <FilesOverlays />
      <Settings />
      <QuestionStack />
      <AnnCard />
      <MenuLayer />
    </div>
  );
}

export function TreeList() {
  const cwd = useStore((s) => s.cwd);
  const listings = useStore((s) => s.listings);
  const expanded = useStore((s) => s.expanded);
  const sort = useStore((s) => s.sort);
  const rows = useMemo(() => buildTreeRows({ cwd, listings, expanded, sort }), [cwd, listings, expanded, sort]);
  return <ListView rows={rows} mode="tree" />;
}

export function SearchResults() {
  const results = useStore((s) => s.searchResults);
  const loading = useStore((s) => s.searchLoading);
  const rows = useMemo<Row[]>(() => (results ?? []).map((e) => ({ key: e.path, entry: e, depth: 0 })), [results]);
  if (!results && loading)
    return (
      <div className="list-empty">
        <span className="spinner" /> Searching…
      </div>
    );
  if (results && !results.length) return <div className="list-empty">No matches</div>;
  return <ListView rows={rows} mode="search" />;
}

// ------------------------------------------------------------------ keyboard

export function handleKey(ev: KeyboardEvent) {
  const s = getState();
  if (getQ().open) return;
  if (s.feature !== 'files') {
    if (ev.key === 'Escape' && (s.menu || s.ctx || s.sheet || s.dialog || s.annCard)) closeOverlays();
    return;
  }
  const t = (ev.target instanceof Element ? ev.target : document.body) as HTMLElement;
  const typing = !!t.closest('input, textarea, select, [contenteditable="true"]');
  const mod = ev.metaKey || ev.ctrlKey;

  if (ev.key === 'Escape') {
    if (s.menu || s.ctx || s.sheet || s.dialog || s.quickLook || s.annCard) return closeOverlays();
    if (s.renaming) return set({ renaming: null });
    if (typing) return t.blur();
    if (s.sidebarOpen) return set({ sidebarOpen: false });
    if (s.selection.size) return clearSelection();
    if (s.searchQ) return setSearch('');
    return;
  }
  if (typing || s.menu || s.ctx || s.sheet || s.dialog || s.annCard) return;

  const focusEntry = s.focus ? entryMap.get(s.focus) : undefined;

  if (s.quickLook) {
    if (ev.key === ' ') {
      ev.preventDefault();
      set({ quickLook: null });
    } else if (['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(ev.key)) {
      ev.preventDefault();
      const d = ev.key === 'ArrowDown' ? (s.view === 'icons' && !s.searchQ ? nav.cols : 1) : ev.key === 'ArrowUp' ? -(s.view === 'icons' && !s.searchQ ? nav.cols : 1) : ev.key === 'ArrowRight' ? 1 : -1;
      moveFocus(d, false);
      set({ quickLook: getState().focus });
    }
    return;
  }

  const grid = (s.view === 'icons' || s.view === 'photos') && !s.searchQ;
  const columns = s.view === 'columns' && !s.searchQ;
  const tree = s.view === 'list' && !s.searchQ;

  switch (ev.key) {
    case 'ArrowDown':
      ev.preventDefault();
      if (mod) {
        if (focusEntry) openEntry(focusEntry);
      } else if (grid && nav.vstep) moveFocus(nav.vstep(s.focus, 1), ev.shiftKey);
      else moveFocus(grid ? nav.cols : 1, ev.shiftKey);
      return;
    case 'ArrowUp':
      ev.preventDefault();
      if (mod) up();
      else if (grid && nav.vstep) moveFocus(nav.vstep(s.focus, -1), ev.shiftKey);
      else moveFocus(grid ? -nav.cols : -1, ev.shiftKey);
      return;
    case 'ArrowRight':
      ev.preventDefault();
      if (grid) return moveFocus(1, ev.shiftKey);
      if (!focusEntry || focusEntry.type !== 'dir') return;
      if (tree) {
        if (!s.expanded.has(focusEntry.path)) toggleExpand(focusEntry.path, true);
        else moveFocus(1, false);
      } else if (columns) {
        void loadListing(focusEntry.path).then(() => {
          const st = getState();
          const l = st.listings[focusEntry.path]?.data;
          const first = l ? sortEntries(l.entries, st.sort.key, st.sort.dir)[0]?.path : undefined;
          if (first) set({ selection: new Set([first]), anchor: first, focus: first });
        });
      }
      return;
    case 'ArrowLeft':
      ev.preventDefault();
      if (grid) return moveFocus(-1, ev.shiftKey);
      if (!focusEntry) return;
      if (tree) {
        if (focusEntry.type === 'dir' && s.expanded.has(focusEntry.path)) toggleExpand(focusEntry.path, false);
        else {
          const p = parentOf(focusEntry.path);
          if (nav.order.includes(p)) set({ selection: new Set([p]), anchor: p, focus: p });
        }
      } else if (columns) {
        const p = parentOf(focusEntry.path);
        if (!isShare(p)) {
          set({ selection: new Set([p]), anchor: p, focus: p });
          setCwdQuiet(p);
        }
      }
      return;
    case 'Enter':
    case 'F2':
      if (s.selection.size === 1) {
        const p = [...s.selection][0];
        if (!isShare(p)) {
          ev.preventDefault();
          requestRename(p);
        }
      }
      return;
    case ' ':
      ev.preventDefault();
      if (s.focus || s.selection.size) set({ quickLook: s.focus ?? [...s.selection][0] });
      return;
    case 'Backspace':
    case 'Delete':
      if ((mod || ev.key === 'Delete') && s.selection.size && ![...s.selection].some(isShare)) {
        ev.preventDefault();
        set({ sheet: { action: { type: 'trash', sources: [...s.selection] } } });
      }
      return;
    case '[':
      if (mod) {
        ev.preventDefault();
        back();
      }
      return;
    case ']':
      if (mod) {
        ev.preventDefault();
        forward();
      }
      return;
    default:
      if (mod && (ev.key === 'a' || ev.key === 'A')) {
        ev.preventDefault();
        selectAll();
      }
  }
}
