// The new shell (WP-S1; ui.shell = v2, Settings: "Try the new design"). Same API and stores as v1; v1 keeps working.
// The sidebar, the main surface (Home, Browse, an organization, Settings, or a registered view), the inspector, the
// chat drawer (closed until asked), the command palette, Activity and the toasts. Keys: ⌘K palette, ⌘J Claude,
// ⌘I inspector, ⌘Z undo the last change, ⌘\ sidebar, G then H / A / S, / search; the file keys as in v1.
import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import '../ui/ui.css';
import './shell.css';
import './phone.css';
import { Icon, setKindIconStyle } from '../icons';
import { MotionProvider } from '../motion';
import { Toaster, ProgressRing, Sheet } from '../ui';
import { api } from '../api';
import { installExternalDropGuard } from '../dnd';
import { handleKey } from '../App';
import { ContextMenu, Dialogs, ExternalDropHint, QuickLook, RequestSheet } from '../components/Overlays';
import { AnnCard } from '../components/Annotations';
import { MenuLayer } from '../menu';
import { PhotosOverlays } from '../photos/Viewer';
import { FilesOverlays } from '../organize/FilesOrganizer';
import { qHooks } from '../questions/qstore';
import {
  closeOverlays, connectEvents, dismissToast, focusComposer, getState, loadRoots, navigate, pauseToasts, resumeToasts, set, setClaudeOpen, shellHooks,
  subscribeMain, undoFromToast, usePhotoDefault, useStore,
} from '../store';
import { Sidebar } from './Sidebar';
import { Browse } from './Browse';
import { Inspector } from './Inspector';
import './UnderstandingPanel';
import { ChatDrawer } from './ChatDrawer';
import { ActivityPopover } from './ActivityPopover';
import { Palette } from './Palette';
import { OrgView, orgForLegacyHash } from './OrgView';
import { viewFor } from './registry';
import { browse, getV2, go, organize, parseHash, setInspector, setSidebarCollapsed, setV2, startFollowing, useV2, type StageKey } from './v2store';
import { Home } from './Home';
import { Organizing } from './Organizing';
import { WelcomeNote } from './Welcome';

const SettingsPage = lazy(() => import('../settings2/SettingsPage'));
const ActivityPage = lazy(() => import('./ActivityPage').then((m) => ({ default: m.ActivityPage })));
// The organize workspace (redesign wave 2: WP-O2, WP-Q1, WP-P1..P4); OrgView is its fallback while it loads.
const Workspace = lazy(() => import('../organize/workspace'));

setKindIconStyle('tile');

export default function ShellV2() {
  return (
    <MotionProvider features="max">
      <Shell />
    </MotionProvider>
  );
}

function useMinWidth(px: number) {
  const [on, setOn] = useState(() => window.matchMedia(`(min-width: ${px}px)`).matches);
  useEffect(() => {
    const mq = window.matchMedia(`(min-width: ${px}px)`);
    const ch = (e: MediaQueryListEvent) => setOn(e.matches);
    mq.addEventListener('change', ch);
    return () => mq.removeEventListener('change', ch);
  }, [px]);
  return on;
}

function applyHash() {
  const h = location.hash;
  if (h.startsWith('#photos') || h.startsWith('#organize/')) {
    const o = orgForLegacyHash(h);
    if (o) go({ view: 'org', id: o.id }, { replace: true });
    return;
  }
  const r = parseHash(h);
  if (r.view === 'browse') {
    const p = decodeURIComponent(h.slice(1)).replace(/\/+$/, '');
    set({ feature: 'files' });
    setV2({ route: r });
    // The remembered folder may equal the link's, yet not be loaded in this page: navigate whenever it isn't.
    if (p && (p !== getState().cwd || !getState().listings[p])) navigate(p, { push: false });
  } else setV2({ route: r });
}

function Shell() {
  const route = useV2((s) => s.route);
  const inspector = useV2((s) => s.inspectorOpen);
  const collapsed = useV2((s) => s.sidebarCollapsed);
  const narrow = useV2((s) => s.narrow);
  const navOpen = useV2((s) => s.navOpen);
  const chatOpen = useStore((s) => s.claudeOpen);
  const toasts = useStore((s) => s.toasts);
  // The Claude panel docks beside the main view from 1100 px (an overlay with a scrim below that), in the inspector's
  // place up to 1600 px and next to it above (Lagoon 2, COMPONENTS §13 and §20).
  const dock = useMinWidth(1100);
  const wide = useMinWidth(1600);

  useEffect(() => {
    // Folders that are mostly photos open in the photo view (Lagoon 2); the view switch changes it per folder.
    usePhotoDefault(true);
    void loadRoots().then(() => {
      // A first visit lands on Home; a folder link opens the folder.
      if (getV2().route.view === 'browse' && !getState().cwd && getState().roots[0]) navigate(getState().roots[0].path, { push: false });
    });
    connectEvents();
    installExternalDropGuard();
    startFollowing();
    api.indexStatus().then((index) => set({ index }), () => {});
    // The chat starts closed in the new shell, whatever v1 remembered.
    set({ claudeOpen: false, feature: 'files' });
    shellHooks.organize = (folders, lens) => void organize(folders, lens);
    // Info (the item's menu): the inspector, a bottom sheet on a phone (PRODUCT.md §12).
    shellHooks.info = () => (getV2().narrow ? setV2({ inspectorSheet: true }) : setInspector(true));
    // No global question stack or badge here (WP-Q1): an old path that opens questions goes to Clarify instead.
    qHooks.hideBadge = true;
    qHooks.route = (ctx) => {
      const o = getV2().orgs.find((x) => x.sections.some((s) => (ctx.job != null && s.source?.kind === 'photos_job' && s.source.id === ctx.job) || (ctx.folder && s.folder === ctx.folder)));
      if (o) go({ view: 'org', id: o.id, stage: 'clarify' });
      return true;
    };
    applyHash();
    const onHash = () => applyHash();
    window.addEventListener('hashchange', onHash);
    window.addEventListener('popstate', onHash);
    // v1 code paths that open the old Settings sheet (a download card's "Settings -> Tools") open the page.
    const unsub = subscribeMain(() => {
      if (getState().settingsOpen) {
        set({ settingsOpen: false });
        go({ view: 'settings', section: 'ai' });
      }
    });
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('popstate', onHash);
      shellHooks.organize = undefined;
      shellHooks.info = undefined;
      qHooks.route = undefined;
      qHooks.hideBadge = false;
      usePhotoDefault(false);
      unsub();
    };
  }, []);

  // A legacy link (#photos/<job>) resolves once the organizations are loaded.
  const loaded = useV2((s) => s.orgsLoaded);
  useEffect(() => {
    if (loaded && (location.hash.startsWith('#photos') || location.hash.startsWith('#organize/'))) applyHash();
  }, [loaded]);

  useEffect(() => {
    let g = 0;
    const onKey = (ev: KeyboardEvent) => {
      const t = (ev.target instanceof Element ? ev.target : document.body) as HTMLElement;
      const typing = !!t.closest('input, textarea, select, [contenteditable="true"]');
      const mod = ev.metaKey || ev.ctrlKey;
      const k = ev.key.toLowerCase();
      if (mod && k === 'k') {
        ev.preventDefault();
        return setV2((s) => ({ paletteOpen: !s.paletteOpen, activityOpen: false }));
      }
      if (mod && k === 'j') {
        ev.preventDefault();
        return getState().claudeOpen ? setClaudeOpen(false) : focusComposer();
      }
      if (mod && k === 'i' && !ev.shiftKey) {
        ev.preventDefault();
        return setInspector(!getV2().inspectorOpen);
      }
      if (mod && k === '\\') {
        ev.preventDefault();
        return setSidebarCollapsed(!getV2().sidebarCollapsed);
      }
      if (getV2().paletteOpen) return;
      if (mod && k === 'z' && !ev.shiftKey && !typing) {
        ev.preventDefault();
        if (!undoFromToast()) go({ view: 'activity' });
        return;
      }
      if (!typing && !mod && !ev.altKey) {
        if (g && Date.now() - g < 1200) {
          g = 0;
          if (k === 'h') return go({ view: 'home' });
          if (k === 'a') return go({ view: 'activity' });
          if (k === 's') return go({ view: 'settings', section: 'general' });
        }
        if (k === 'g' && !getState().quickLook) {
          g = Date.now();
          return;
        }
        if (k === '/' && getV2().route.view === 'browse') {
          const el = document.querySelector<HTMLInputElement>('[data-v2-search]');
          if (el) {
            ev.preventDefault();
            el.focus();
            return;
          }
        }
      }
      if (ev.key === 'Escape' && getV2().activityOpen) return setV2({ activityOpen: false });
      if (getV2().route.view === 'browse') handleKey(ev);
      else if (ev.key === 'Escape') closeOverlays();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const push = chatOpen && dock && !narrow;
  const showInsp = route.view === 'browse' && inspector && !narrow && (!push || wide);
  const cls = ['v2-app', showInsp && 'insp', push && 'chat-push', collapsed && !narrow && route.view !== 'settings' && 'collapsed', narrow && navOpen && 'nav-open'].filter(Boolean).join(' ');
  const R = route as Record<string, unknown>;
  const BUILTIN = ['home', 'browse', 'org', 'settings', 'organizing', 'activity'];
  const Custom = !BUILTIN.includes(route.view) ? viewFor(route.view) : null;

  return (
    <div className={cls}>
      <a className="v2-skip" href="#v2-main-content" onClick={(e) => (e.preventDefault(), document.getElementById('v2-main-content')?.focus())}>
        Skip to the main view
      </a>
      <Sidebar />
      {narrow && navOpen && <div className="v2-scrim" onClick={() => setV2({ navOpen: false })} />}
      <main className="v2-main" aria-label="Main view">
        <WelcomeNote />
        {route.view === 'home' && <Home />}
        {route.view === 'organizing' && <Organizing />}
        {route.view === 'activity' && (
          <Suspense fallback={<div className="ui-skel" style={{ margin: 24, height: 200 }} />}>
            <ActivityPage />
          </Suspense>
        )}
        {route.view === 'browse' && <Browse />}
        {route.view === 'org' && (
          <Suspense fallback={<OrgView key={String(R.id)} id={String(R.id)} stage={R.stage as StageKey | undefined} />}>
            <Workspace route={R} />
          </Suspense>
        )}
        {route.view === 'settings' && (
          <Suspense fallback={<div className="ui-skel" style={{ margin: 24, height: 200 }} />}>
            <SettingsPage section={String(R.section ?? 'general')} />
          </Suspense>
        )}
        {Custom && <Custom route={R} />}
        {!Custom && !BUILTIN.includes(route.view) && (
          <div style={{ padding: 24 }}>
            <p className="ui-muted">This page doesn’t exist.</p>
            <button className="ui-btn" onClick={() => go({ view: 'home' })}>
              Go home
            </button>
          </div>
        )}
      </main>
      {showInsp && <Inspector />}
      {push && <div aria-hidden="true" />}
      {narrow && <PhoneTabs />}
      {narrow && <InspectorSheet />}

      <ChatDrawer push={push} />
      <Palette />
      <ActivityPopover />
      <Toaster toasts={toasts} onDismiss={dismissToast} onPause={pauseToasts} onResume={resumeToasts} />

      {/* Reused from v1: menus, the move/recycle sheet, dialogs, Quick Look, the organizers' overlays. Questions are asked at Clarify. */}
      <ContextMenu />
      <RequestSheet />
      <Dialogs />
      <QuickLook />
      <ExternalDropHint />
      <PhotosOverlays />
      <FilesOverlays />
      <AnnCard />
      <MenuLayer />
    </div>
  );
}

function PhoneTabs() {
  const route = useV2((s) => s.route);
  const needs = useV2((s) => s.orgs.filter((o) => o.status.needs_you).length);
  const summary = useV2((s) => s.activity?.summary);
  const activityOpen = useV2((s) => s.activityOpen);
  const roots = useStore((s) => s.roots);
  const cwd = useStore((s) => s.cwd);
  const tab = (icon: ReactNode, label: string, on: boolean, run: () => void, badge?: number, aria?: string) => (
    <button className={on ? 'on' : ''} onClick={run} aria-current={on ? 'page' : undefined} aria-label={aria}>
      <span className="ico-wrap" style={{ display: 'grid' }}>
        {icon}
      </span>
      <span className="lbl">{label}</span>
      {!!badge && (
        <span className="badge">
          {badge}
          <span className="ui-sr"> need{badge === 1 ? 's' : ''} you</span>
        </span>
      )}
    </button>
  );
  const running = summary?.running ? summary : null;
  const frac = running && running.ring != null ? running.ring : null;
  return (
    <nav className="v2-tabs" aria-label="Sections">
      {tab(<Icon name="home" size={24} weight={route.view === 'home' ? 'fill' : 'regular'} />, 'Home', route.view === 'home' && !activityOpen, () => (setV2({ activityOpen: false }), go({ view: 'home' })))}
      {tab(<Icon name="folder" size={24} weight={route.view === 'browse' ? 'fill' : 'regular'} />, 'Browse', route.view === 'browse' && !activityOpen, () => (setV2({ activityOpen: false }), browse(cwd || roots[0]?.path || '/')))}
      {tab(<Icon name="wand" size={24} weight={route.view === 'org' || route.view === 'organizing' ? 'fill' : 'regular'} />, 'Organize', (route.view === 'org' || route.view === 'organizing') && !activityOpen, () => (setV2({ activityOpen: false }), go({ view: 'organizing' })), needs)}
      {tab(
        running ? <ProgressRing value={frac} size={24} label={running.line} /> : <Icon name="activity" size={24} weight={route.view === 'activity' ? 'fill' : 'regular'} />,
        running ? running.line : 'Activity',
        route.view === 'activity' || activityOpen,
        () => (setV2({ activityOpen: false }), go({ view: 'activity' })),
        undefined,
        running ? `Activity: ${running.line}` : 'Activity',
      )}
    </nav>
  );
}

function InspectorSheet() {
  const open = useV2((s) => s.inspectorSheet && s.route.view === 'browse');
  return (
    <Sheet open={open} onClose={() => setV2({ inspectorSheet: false })} title="Info" className="v2-insp-sheet">
      <Inspector sheet />
    </Sheet>
  );
}
